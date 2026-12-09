"""Run by tests/prepare.test.mjs: a building relation whose outline is split over two ways and has a courtyard keeps the
courtyard as a hole, in the GeoJSON and in the model grid (so the 30 m building rise leaves it open)."""
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'scripts'))
import prepare  # noqa: E402

LON, LAT = -73.99, 40.72          # inside the model grid
M_LON, M_LAT = 1 / 84_400, 1 / 111_000   # degrees per metre here


def node(x, y):
    """A node x, y metres from the building's south-west corner."""
    return {'lon': LON + x * M_LON, 'lat': LAT + y * M_LAT}


square = lambda a, b: [node(a, a), node(b, a), node(b, b), node(a, b), node(a, a)]
outline = square(0, 100)
osm = {'elements': [{
    'type': 'relation', 'tags': {'building': 'yes', 'type': 'multipolygon', 'height': '20'},
    'members': [
        {'type': 'way', 'role': 'outer', 'geometry': outline[:3]},         # south and east walls
        {'type': 'way', 'role': 'outer', 'geometry': outline[2:][::-1]},   # north and west walls, drawn backwards
        {'type': 'way', 'role': 'inner', 'geometry': square(30, 70)},      # the courtyard
    ]}]}

with tempfile.TemporaryDirectory() as tmp:
    src, dst = Path(tmp) / 'b.osm.json', Path(tmp) / 'b.geojson'
    src.write_text(json.dumps(osm))
    prepare.osm_to_geojson(src, dst, height=True)
    features = json.loads(dst.read_text())['features']
    assert len(features) == 1, features
    geom = features[0]['geometry']
    assert geom['type'] == 'Polygon', geom['type']
    assert len(geom['coordinates']) == 2, 'one outline and one courtyard'
    assert len(geom['coordinates'][0]) == 5, 'the two outer ways joined into one closed ring'

    grid = prepare.rasterize(dst, all_touched=False)
    tr = prepare.osr.CoordinateTransformation(prepare._srs('EPSG:4326'), prepare._srs(prepare.UTM))

    def cell(x, y):
        p = node(x, y)
        ux, uy, _ = tr.TransformPoint(p['lon'], p['lat'])
        return grid[int((prepare.EXTENT[3] - uy) // prepare.CELL), int((ux - prepare.EXTENT[0]) // prepare.CELL)]
    assert cell(15, 50), 'a wall cell is building'
    assert not cell(50, 50), 'the courtyard cell is open'
print('ok')
