"""Run by tests/prepare.test.mjs: checks of scripts/prepare.py that need no NYC data and no network (the upgrade check
compiles the C solver)."""
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'scripts'))
import prepare  # noqa: E402


class Reached(Exception):
    pass


def fresh_checkout():
    """With an empty data directory, the CLI chooses its runs without reading any input and gets to the stage that
    downloads them; the tide is read only then."""
    with tempfile.TemporaryDirectory() as tmp:
        prepare.RAW, prepare.OUT = Path(tmp) / 'data-raw', Path(tmp) / 'public' / 'data'

        def download(force):
            raise Reached
        real, prepare.prepare_geometry = prepare.prepare_geometry, download
        sys.argv = ['prepare.py', '--only=pluvial', '--solver=julia']
        try:
            prepare.main()
            raise AssertionError('main() returned without preparing the inputs')
        except Reached:
            pass
        finally:
            prepare.prepare_geometry = real

        # The download stage would write this NOAA file; with it the coastal forcing loads, sea level rise added.
        prepare.RAW.mkdir(parents=True)
        (prepare.RAW / 'battery_sandy.csv').write_text(
            'Date Time, Water Level, Sigma\n2012-10-29 00:00,1.000,0\n2012-10-30 01:30,2.500,0\n')
        coastal = next(s for s in prepare.scenarios() if s['id'] == 'nyc-coastal-2050')
        level, rain = prepare.forcing(coastal)
        assert rain is None
        assert list(level.times) == [0, 86400 + 5400], level.times
        assert list(level.values) == [round(1 + prepare.SLR['2050'], 3), round(2.5 + prepare.SLR['2050'], 3)]
        pluvial = next(s for s in prepare.scenarios() if s['driver'] == 'pluvial')
        level, rain = prepare.forcing(pluvial)
        assert level.at(0) == prepare.PLUVIAL_LEVEL and rain is not None


def upgrades():
    """An old C executable is compiled again, and a complete run made by another model version, or from before runs
    were stamped, is run again; --accept-runs takes it as it is."""
    import shutil
    import subprocess
    import numpy as np
    calls = []
    real_run = subprocess.run

    def counting(cmd, **kw):
        calls.append(Path(cmd[0]).name)
        return real_run(cmd, **kw)
    prepare.subprocess.run = counting
    try:
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            prepare.SIM = tmp / 'flood-sim'
            source = tmp / 'flood-sim.c'
            shutil.copy(Path(__file__).resolve().parent.parent / 'scripts' / 'flood-sim.c', source)

            def compiles(**kw):
                calls.clear()
                solver = prepare.choose_solver('c', 1, **kw)
                return calls.count('cc'), solver
            assert compiles()[0] == 1
            assert compiles()[0] == 0, 'an up-to-date executable is reused'
            source.write_text(source.read_text() + '\n// a fix\n')
            assert compiles()[0] == 1, 'a changed source is compiled again'
            (tmp / 'flood-sim.version').unlink()
            assert compiles()[0] == 1, 'an executable built before versions were recorded is compiled again'
            _, solver = compiles()

            # A three-cell row: harbor, low land, high land; the coastal run with the ESCR (no frames).
            prepare.RAW = tmp / 'data-raw'
            prepare.RAW.mkdir()
            (prepare.RAW / 'battery_sandy.csv').write_text('Date Time, Water Level\n2012-10-29 00:00,0.5\n2012-10-30 12:00,1.5\n')
            ground = np.array([[-5.0, 0.4, 3.0]], np.float32)
            grids = prepare.ModelGrids(ground, ground, np.array([[True, False, False]]), np.zeros((1, 3), bool), ground)
            scenario = next(s for s in prepare.scenarios() if s['id'] == 'nyc-coastal-2050-escr')

            def runs(solver):
                calls.clear()
                prepare.run(scenario, grids, solver)
                return calls.count('flood-sim')
            assert runs(solver) == 1
            assert runs(solver) == 0, 'a run of this version on these inputs is reused'
            stamp = prepare.RAW / 'runs' / f"{scenario['id']}.stamp"
            stamp.unlink()
            assert runs(solver) == 1, 'a run from before runs were stamped is made again'
            upgraded = solver._replace(version='new model')
            assert runs(upgraded) == 1, 'a run of another model version is made again'
            assert runs(solver) == 1
            assert runs(upgraded._replace(accept_runs=True)) == 0, '--accept-runs takes the run as it is'
            assert runs(upgraded) == 0, 'and records it as current'
            grids = grids._replace(ground_escr=ground + 0.1)
            assert runs(upgraded) == 1, 'a run from other inputs is made again'
    finally:
        prepare.subprocess.run = real_run


def partial_catalog():
    """A catalog with only the rain run keeps another region and lists no paper figure (they all show coastal runs);
    a run whose raster was cut short is left out."""
    import numpy as np
    with tempfile.TemporaryDirectory() as tmp:
        prepare.OUT = Path(tmp)
        (prepare.OUT / 'routing').mkdir()
        (prepare.OUT / 'exposure').mkdir()
        grid = np.ones((4, 4), np.float32)
        prepare.to_cog([grid], prepare.OUT / 'nyc-dem.tif', ['ground'])
        prepare.to_cog([grid] * 3, prepare.OUT / 'rain.tif', ['depth', 'velocity', 'class'])
        prepare.to_cog([grid] * 2, prepare.OUT / 'rain-frames.tif', ['0', '1'], band_interleave=True)
        (prepare.OUT / 'routing' / 'rain.bin').write_bytes(bytes(3 * 5))
        (prepare.OUT / 'exposure' / 'rain.bin').write_bytes(bytes(2 * 7))
        dem = prepare.gdal.Open(str(prepare.OUT / 'nyc-dem.tif'))
        sizes = prepare.Sizes((dem.RasterYSize, dem.RasterXSize), 5, 7)
        (prepare.OUT / 'scenarios.json').write_text(json.dumps({'regions': [{'id': 'elsewhere', 'scenarios': []}]}))
        entry = {'id': 'nyc-pluvial-current', 'driver': 'pluvial', 'slr': 'current', 'escr': False, 'file': 'rain.tif',
                 'routing': 'routing/rain.bin', 'exposure': 'exposure/rain.bin',
                 'frames': {'file': 'rain-frames.tif', 'count': 2}}
        order = [s['id'] for s in prepare.scenarios()]

        def published():
            prepare.publish_catalog({entry['id']: entry}, order, sizes)
            return json.loads((prepare.OUT / 'scenarios.json').read_text())['regions']
        regions = published()
        nyc = next(r for r in regions if r['id'] == 'nyc')
        assert [s['id'] for s in nyc['scenarios']] == ['nyc-pluvial-current']
        assert nyc['figures'] == [], [f['label'] for f in nyc['figures']]
        assert [r['id'] for r in regions] == ['nyc', 'elsewhere']

        assert prepare.products_valid(entry, sizes)
        for bad in ({'frames': {'file': 'rain-frames.tif', 'count': 49}}, {'exposure': 'routing/rain.bin'}):
            assert not prepare.products_valid({**entry, **bad}, sizes), bad
        tif = prepare.OUT / 'rain.tif'
        tif.write_bytes(tif.read_bytes()[:len(tif.read_bytes()) // 2])
        assert not prepare.products_valid(entry, sizes), 'a truncated raster'
        tif.write_bytes(b'')
        nyc = next(r for r in published() if r['id'] == 'nyc')
        assert nyc['scenarios'] == [], 'an empty raster'


fresh_checkout()
upgrades()
partial_catalog()
print('ok')
