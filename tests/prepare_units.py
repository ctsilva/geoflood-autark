"""Run by tests/prepare.test.mjs: checks of scripts/prepare.py that need no NYC data and no network."""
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


fresh_checkout()
print('ok')
