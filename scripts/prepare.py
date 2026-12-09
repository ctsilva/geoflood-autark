#!/usr/bin/env python3
"""Prepare the open-data flood scenarios for GeoFlood in Autark.

Steps (each is skipped when its output exists; --force redoes them):

1. Elevation: the USGS 3DEP 1 m DEM (NY CMPG 2013, NAVD88) over Lower Manhattan, averaged to 5 m in UTM 18N.
2. Context: OSM building footprints (with heights), the ESCR waterfront parks and the street network, from Overpass.
3. Model grid: open water (the DEM's no-data connected to the edge), buildings burned in as obstacles, and an ESCR
   variant with the East River shore from Montgomery St to E 25th St and the waterfront parks raised to 5.0 m.
4. Runs: scripts/flood-sim (local-inertial shallow water) for coastal (Sandy-like, four sea levels, with and without
   ESCR), pluvial (Ida-like rain on the grid with the 1.75 in/h drainage sink) and compound scenarios.
5. Products: one COG per scenario with three bands (maximum depth, maximum velocity, vulnerability class), a COG of
   depth frames for the animated scenario, the street graph with each scenario's flood along every street segment
   (for flood-aware routing in the viewer), each building's worst flood per scenario (for the buildings-at-risk
   chart), and public/data/scenarios.json.

The model is illustrative: it is not calibrated, and its results are not the GeoFlood Studio HEC-RAS outputs.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import NamedTuple

import numpy as np
from osgeo import gdal, ogr, osr

gdal.UseExceptions()

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / 'data-raw'
OUT = ROOT / 'public' / 'data'
SIM = ROOT / 'scripts' / 'flood-sim'          # the C solver, compiled from flood-sim.c
SIM_JL = ROOT / 'scripts' / 'flood-sim.jl'    # the same model in Julia, multithreaded

UTM = 'EPSG:32618'
EXTENT = (582000, 4505200, 587600, 4513200)   # xmin, ymin, xmax, ymax in UTM 18N: the Battery to about 58th St
CELL = 5.0
DEM_TILES = [
    'https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/1m/Projects/NY_CMPG_2013/TIFF/USGS_one_meter_x58y451_NY_CMPG_2013.tif',
    'https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/1m/Projects/NY_CMPG_2013/TIFF/USGS_one_meter_x58y452_NY_CMPG_2013.tif',
]
BBOX = '40.6936,-74.0295,40.7651,-73.9621'          # south, west, north, east of EXTENT, for Overpass
OVERPASS = 'https://overpass-api.de/api/interpreter'
OVERPASS_MIRRORS = [OVERPASS, 'https://overpass.private.coffee/api/interpreter']   # tried in turn when one is busy
NOAA = ('https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?begin_date=20121029%2012:00&end_date=20121030%2012:00'
        '&station=8518750&product=water_level&datum=NAVD&units=metric&time_zone=gmt&format=csv&application=geoflood_autark')

BUILDING_RISE = 30.0     # m added to building cells, so water flows around them
WATER_BELOW = -0.5      # m; hydro-flattened water surfaces lie below this
LAND_FLOOR = -1.0        # m; deeper land pits (excavations, ramps) are raised to this
SEA_BED = -3.0           # m; open water depth below which the bed is not modelled
ESCR_CREST = 5.0         # m NAVD88, the raised park and floodwall crest used here
ESCR_LAT = (40.7105, 40.7395)                       # Montgomery St to E 25th St
MANHATTAN_SEED = (-73.9973, 40.7308)                 # Washington Square, a cell on Manhattan's land
MANNING = 0.035
T0 = 21 * 3600                                      # 2012-10-29 21:00 UTC, as seconds from 2012-10-29 00:00 UTC
T1 = 29 * 3600                                      # 2012-10-30 05:00 UTC
FLOOD_MIN = 0.05         # m; shallower cells are dry in the products
# NPCC4 (Braneon et al. 2024) 90th percentile sea level rise for NYC, as used by GeoFlood Studio's runs.
SLR = {'current': 0.0, '2050': 0.76, '2080': 1.47, '2100': 1.91}
# Ida-like hyetograph, in/h per hour. The peak hour is the 3.15 in recorded in Central Park on 2021-09-01; the other
# hours are an approximation of the event's shape, not a gauge record.
IDA_IN_PER_HOUR = [0.3, 1.0, 3.15, 1.6, 0.6, 0.2]
IDA_START = T0 + 3600                               # peak hour 00:00 to 01:00 UTC, beside the surge peak
DRAINAGE_IN_PER_HOUR = 1.75
PLUVIAL_LEVEL = 0.6      # m NAVD88, a constant harbor level for the rain-only scenario
FRAME_EVERY = 600        # s

# Vulnerability classes (--vulnerability chooses; milanesi is the default).
#
# milanesi: the people-stability curves of Milanesi, Pilotti & Ranzi (2015), as GeoFlood Studio's live site prints them
# (https://geofloodstudio.cusp.nyu.edu/background), with D the maximum depth (m) and V the maximum speed (m/s):
#   h_adults(V)   = min(1.4, 2.809 / (V + 1.102) - 0.416)
#   h_children(V) = min(1.0, 1.565 / (V + 0.884) - 0.275)
#   V4 adults' lives in danger:            D > h_adults(V)
#   V3 children's lives in danger:         h_children(V) < D <= h_adults(V)
#   V2 safe for children, not for cars:    D <= h_children(V), cars not stable
#   V1 people safe and cars stable:        D <= h_children(V), cars stable
# Neither the paper nor the site gives the vehicle limit between V1 and V2, so it is ARR (2019)'s for small cars
# (D <= 0.3, V <= 2.0, DV <= 0.3). The site also prints a velocity limit that depends on street slope; how it enters
# the classes is not stated, so it is not applied. Checked against 63 points read from the site's own rasters: the
# adult curve separates V3 from V4 at every point and the child curve V2 from V3 at all but two exactly at 1.000 m;
# the site's V1 reaches deeper than ARR's (V1 at D = 0.44 m, V = 0.08 m/s and at D = 0.27 m, V = 1.76 m/s).
#
# arr: the ARR (2019) combined hazard thresholds, used before the curves were found:
#   V1 D <= 0.3, V <= 2.0, DV <= 0.3;  V2 D <= 0.5, V <= 2.0, DV <= 0.6;  V3 D <= 1.2, V <= 2.0, DV <= 0.6;  V4 otherwise
VULNERABILITY_METHODS = ('milanesi', 'arr')


def h_adults(v):
    return np.minimum(1.4, 2.809 / (v + 1.102) - 0.416)


def h_children(v):
    return np.minimum(1.0, 1.565 / (v + 0.884) - 0.275)


def cars_stable(d, v):
    return (d <= 0.3) & (v <= 2.0) & (d * v <= 0.3)


def vulnerability(d, v, method='milanesi'):
    cls = np.full(d.shape, 4, np.float32)
    if method == 'milanesi':
        cls[d <= h_adults(v)] = 3
        child_safe = d <= h_children(v)
        cls[child_safe] = 2
        cls[child_safe & cars_stable(d, v)] = 1
    elif method == 'arr':
        dv = d * v
        cls[(d <= 1.2) & (v <= 2.0) & (dv <= 0.6)] = 3
        cls[(d <= 0.5) & (v <= 2.0) & (dv <= 0.6)] = 2
        cls[cars_stable(d, v)] = 1
    else:
        raise ValueError(f'unknown vulnerability method {method!r}')
    return cls


def log(*args):
    print(*args, file=sys.stderr, flush=True)


def fetch(url, path, data=None, attempts=4):
    """Download url to path unless it exists. Retries with a growing wait, since the public Overpass servers often
    answer 429 or 504 when busy, and tries the Overpass mirrors in turn."""
    if path.exists():
        return
    urls = OVERPASS_MIRRORS if url == OVERPASS else [url]
    part = path.with_name(path.name + '.part')
    for attempt in range(attempts):
        u = urls[attempt % len(urls)]
        log('fetching', path.name, f'from {u.split("/")[2]}' if len(urls) > 1 else '',
            f'(attempt {attempt + 1} of {attempts})' if attempt else '')
        cmd = ['curl', '-sSf', '-A', 'geoflood-autark-prepare', '-o', str(part), u]
        if data:
            cmd[1:1] = ['--data-urlencode', f'data={data}']
        ok = subprocess.run(cmd).returncode == 0
        # Overpass can answer HTTP 200 with an HTML error page, or with a partial result and a "remark" when the query
        # ran out of time or memory.
        if ok and url == OVERPASS:
            text = part.read_text()
            try:
                remark = json.loads(text).get('remark')
            except ValueError:
                remark = ' '.join(re.sub(r'<[^>]+>', ' ', text).split())[-200:] or 'empty response'
            if remark:
                log('  bad result:', remark)
                ok = False
        if ok:
            part.rename(path)
            return
        part.unlink(missing_ok=True)
        if attempt + 1 < attempts:
            wait = 30 * (attempt + 1)
            log(f'  failed; trying again in {wait} s')
            time.sleep(wait)
    sys.exit(f'could not download {path.name} after {attempts} attempts; run the script again later')


def grid_shape():
    return int(round((EXTENT[3] - EXTENT[1]) / CELL)), int(round((EXTENT[2] - EXTENT[0]) / CELL))


def geotransform():
    return (EXTENT[0], CELL, 0, EXTENT[3], 0, -CELL)


def write_grid(path, arrays, nodata=None, dtype=gdal.GDT_Float32):
    ny, nx = grid_shape()
    ds = gdal.GetDriverByName('GTiff').Create(str(path), nx, ny, len(arrays), dtype, ['COMPRESS=DEFLATE', 'TILED=YES'])
    ds.SetGeoTransform(geotransform())
    srs = osr.SpatialReference()
    srs.SetFromUserInput(UTM)
    ds.SetProjection(srs.ExportToWkt())
    for i, a in enumerate(arrays):
        band = ds.GetRasterBand(i + 1)
        if nodata is not None:
            band.SetNoDataValue(nodata)
        band.WriteArray(a)
    ds = None


def rasterize(vector, all_touched=True):
    """Cells of the model grid covered by the features of a GeoJSON file: every touched cell, or cell centers only."""
    ny, nx = grid_shape()
    mem = gdal.GetDriverByName('MEM').Create('', nx, ny, 1, gdal.GDT_Byte)
    mem.SetGeoTransform(geotransform())
    srs = osr.SpatialReference()
    srs.SetFromUserInput(UTM)
    mem.SetProjection(srs.ExportToWkt())
    gdal.Rasterize(mem, str(vector), burnValues=[1], allTouched=all_touched)
    return mem.GetRasterBand(1).ReadAsArray().astype(bool)


def connected_to_edge(mask):
    """The cells of `mask` connected (4-neighbour) to the grid edge."""
    seed = np.zeros_like(mask)
    seed[0, :], seed[-1, :], seed[:, 0], seed[:, -1] = mask[0, :], mask[-1, :], mask[:, 0], mask[:, -1]
    return grow(seed, mask)


def grow(seed, mask):
    """The cells of `mask` connected (4-neighbour) to `seed`, by repeated dilation."""
    seed = seed & mask
    while True:
        grown = seed.copy()
        grown[1:, :] |= seed[:-1, :]
        grown[:-1, :] |= seed[1:, :]
        grown[:, 1:] |= seed[:, :-1]
        grown[:, :-1] |= seed[:, 1:]
        grown &= mask
        if (grown == seed).all():
            return seed
        seed = grown


def join_rings(lines):
    """Join OSM member ways into closed rings, end to end, reversing ways as needed (a multipolygon's outer or inner
    boundary may be split over several ways). Lines that do not close are closed where they end."""
    lines = [list(l) for l in lines if len(l) >= 2]
    rings = []
    while lines:
        ring = lines.pop(0)
        while ring[0] != ring[-1]:
            for i, l in enumerate(lines):
                if l[0] == ring[-1]:
                    ring += l[1:]
                elif l[-1] == ring[-1]:
                    ring += l[-2::-1]
                elif l[-1] == ring[0]:
                    ring = l[:-1] + ring
                elif l[0] == ring[0]:
                    ring = l[:0:-1] + ring
                else:
                    continue
                lines.pop(i)
                break
            else:
                ring.append(ring[0])   # nothing continues it
        if len(ring) >= 4:
            rings.append(ring)
    return rings


def ring_polygon(ring):
    """An OGR polygon of one closed ring of [lon, lat] points."""
    r = ogr.Geometry(ogr.wkbLinearRing)
    for x, y in ring:
        r.AddPoint_2D(x, y)
    poly = ogr.Geometry(ogr.wkbPolygon)
    poly.AddGeometry(r)
    return poly


def multipolygon(members):
    """The polygons of an OSM multipolygon relation: its outer rings, each with the inner rings (courtyards) inside it."""
    def coords(m):
        return [[round(p['lon'], 7), round(p['lat'], 7)] for p in m['geometry']]
    outers = join_rings(coords(m) for m in members if m.get('role') == 'outer' and m.get('geometry'))
    inners = join_rings(coords(m) for m in members if m.get('role') == 'inner' and m.get('geometry'))
    polys = [[o] for o in outers]
    shells = [ring_polygon(o) for o in outers]
    for inner in inners:
        # The hole goes in the outer ring that contains it: a test of the whole ring, since a concave courtyard's
        # vertices may all lie on that ring and their mean outside it. Failing that (bad data), one it overlaps.
        hole = ring_polygon(inner)
        owner = next((i for i, shell in enumerate(shells) if shell.Contains(hole)), None)
        if owner is None:
            owner = next((i for i, shell in enumerate(shells) if shell.Intersects(hole)), None)
        if owner is not None:
            polys[owner].append(inner)
    return polys


def osm_to_geojson(src, dst, height=False):
    """Overpass JSON (out geom) to GeoJSON polygons, courtyards kept as holes; buildings get a `height` in metres."""
    elements = json.loads(src.read_text())['elements']
    features = []

    def ring(geom):
        coords = [[round(p['lon'], 7), round(p['lat'], 7)] for p in geom]
        if len(coords) >= 3 and coords[0] != coords[-1]:
            coords.append(coords[0])
        return coords if len(coords) >= 4 else None

    for e in elements:
        tags = e.get('tags', {})
        polys = []
        if e['type'] == 'way' and 'geometry' in e:
            r = ring(e['geometry'])
            if r:
                polys.append([r])
        elif e['type'] == 'relation':
            polys = multipolygon(e.get('members', []))
        if not polys:
            continue
        props = {'name': tags.get('name')}
        if height:
            h = None
            for key in ('height', 'building:height'):
                try:
                    h = float(str(tags.get(key, '')).replace('m', '').strip())
                    break
                except ValueError:
                    pass
            if h is None:
                try:
                    h = float(tags.get('building:levels', '')) * 3.2
                except ValueError:
                    h = 10.0
            props = {'height': round(max(h, 3.0), 1)}
        geom = {'type': 'Polygon', 'coordinates': polys[0]} if len(polys) == 1 else \
            {'type': 'MultiPolygon', 'coordinates': polys}
        features.append({'type': 'Feature', 'properties': props, 'geometry': geom})
    dst.write_text(json.dumps({'type': 'FeatureCollection', 'features': features}, separators=(',', ':')))
    log(f'{dst.name}: {len(features)} features')


def prepare_inputs(force):
    RAW.mkdir(exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    dem_path = RAW / 'dem5.tif'
    if force or not dem_path.exists():
        log('warping the USGS 1 m DEM to 5 m')
        gdal.Warp(str(dem_path), [f'/vsicurl/{u}' for u in DEM_TILES], dstSRS=UTM, outputBounds=EXTENT,
                  xRes=CELL, yRes=CELL, resampleAlg='average', multithread=True,
                  creationOptions=['COMPRESS=DEFLATE', 'TILED=YES'])
    fetch(NOAA, RAW / 'battery_sandy.csv')
    fetch(OVERPASS, RAW / 'buildings.osm.json',
          f'[out:json][timeout:180];(way["building"]({BBOX});relation["building"]({BBOX}););out geom;')
    fetch(OVERPASS, RAW / 'escr_parks.osm.json',
          '[out:json][timeout:60];way["leisure"="park"]["name"~"East River Park|Stuyvesant Cove"](40.70,-73.99,40.75,-73.96);out geom;')
    if force or not (OUT / 'buildings.geojson').exists():
        osm_to_geojson(RAW / 'buildings.osm.json', OUT / 'buildings.geojson', height=True)
    if force or not (OUT / 'escr.geojson').exists():
        osm_to_geojson(RAW / 'escr_parks.osm.json', OUT / 'escr.geojson')
    fetch(OVERPASS, RAW / 'streets.osm.json',
          f'[out:json][timeout:180];way["highway"~"{STREET_TYPES}"]({BBOX});out geom;')


# ---------- streets, for flood-aware routing ----------
#
# The street graph is OSM's drivable streets (the vehicles of the paper's emergency-routing outlook), split at every
# OSM node: a node is a graph vertex and each piece of a way between two nodes is an edge, in both directions (one-way
# restrictions are ignored). Tunnels are left out, because the surface flood says nothing about them, and bridges are
# kept but count as dry. Only the largest connected part is kept. For each scenario, the flood along an edge is the
# maximum depth, speed and vulnerability class of the model cells under points every 2.5 m along it.
#
# Files, in public/data/routing/:
#   streets.json   {"nodes": [lon, lat, ...], "edges": [u, v, ...], "length": [m, ...]}
#   <scenario>.bin three byte arrays of one value per edge, one after the other: depth in 2 cm steps, speed in
#                  2 cm/s steps (both capped at 255, 5.1 m and 5.1 m/s) and the class (0 dry, 1-4)
STREET_TYPES = '^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$'
STREET_SAMPLE = 2.5      # m between the points sampled along a street segment
ROUTING = OUT / 'routing'


def street_graph():
    """The street graph: lon/lat and UTM coordinates of the vertices, edges (u, v), their lengths, and bridges."""
    ways = [e for e in json.loads((RAW / 'streets.osm.json').read_text())['elements']
            if e['type'] == 'way' and 'geometry' in e and 'nodes' in e]
    index, lonlat, pairs, bridge = {}, [], {}, set()
    for w in ways:
        tags = w.get('tags', {})
        if tags.get('tunnel') in ('yes', 'culvert') or tags.get('service') in ('parking_aisle', 'drive-through'):
            continue
        ids = []
        for nid, g in zip(w['nodes'], w['geometry']):
            if g is None:
                ids.append(None)
                continue
            if nid not in index:
                index[nid] = len(lonlat)
                lonlat.append((g['lon'], g['lat']))
            ids.append(index[nid])
        for a, b in zip(ids, ids[1:]):
            if a is None or b is None or a == b:
                continue
            key = (min(a, b), max(a, b))
            pairs[key] = True
            if tags.get('bridge') not in (None, 'no'):
                bridge.add(key)
    lonlat = np.array(lonlat)
    tr = osr.CoordinateTransformation(_srs('EPSG:4326'), _srs(UTM))
    xy = np.array([p[:2] for p in tr.TransformPoints(lonlat.tolist())])
    inside = (xy[:, 0] > EXTENT[0]) & (xy[:, 0] < EXTENT[2]) & (xy[:, 1] > EXTENT[1]) & (xy[:, 1] < EXTENT[3])
    edges = np.array([k for k in pairs if inside[k[0]] and inside[k[1]]])
    # Largest connected part, by union-find.
    parent = np.arange(len(lonlat))

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i
    for a, b in edges:
        ra, rb = root(a), root(b)
        if ra != rb:
            parent[ra] = rb
    roots = np.array([root(i) for i in range(len(lonlat))])
    main = np.bincount(roots[edges[:, 0]]).argmax()
    edges = edges[roots[edges[:, 0]] == main]
    used = np.unique(edges)
    renumber = np.full(len(lonlat), -1)
    renumber[used] = np.arange(len(used))
    is_bridge = np.array([tuple(e) in bridge for e in edges])
    edges = renumber[edges]
    lonlat, xy = lonlat[used], xy[used]
    length = np.hypot(*(xy[edges[:, 1]] - xy[edges[:, 0]]).T)
    return lonlat, xy, edges, length, is_bridge


def write_street_graph(graph):
    lonlat, _xy, edges, length, _bridge = graph
    ROUTING.mkdir(exist_ok=True)
    data = {'nodes': [round(float(v), 6) for v in lonlat.ravel()], 'edges': edges.ravel().tolist(),
            'length': [round(float(v), 1) for v in length]}
    (ROUTING / 'streets.json').write_text(json.dumps(data, separators=(',', ':')))
    log(f'streets.json: {len(lonlat)} vertices, {len(edges)} edges, {length.sum() / 1000:.0f} km')


class Flood(NamedTuple):
    """A run's flood on the model grid: where it is wet (at least FLOOD_MIN deep, on land), and there its maximum depth,
    maximum speed (capped at 10 m/s) and vulnerability class; 0 where dry."""
    wet: np.ndarray
    depth: np.ndarray
    speed: np.ndarray
    cls: np.ndarray


def load_flood(prefix, sea, method):
    """Read a run's maxima and classify them with the given vulnerability method."""
    ny, nx = sea.shape
    hmax = np.fromfile(f'{prefix}.hmax', np.float32).reshape(ny, nx)
    vmax = np.fromfile(f'{prefix}.vmax', np.float32).reshape(ny, nx)
    wet = (hmax >= FLOOD_MIN) & ~sea
    return Flood(wet=wet, depth=np.where(wet, hmax, 0).astype(np.float32),
                 speed=np.where(wet, np.minimum(vmax, 10.0), 0).astype(np.float32),
                 cls=np.where(wet, vulnerability(hmax, vmax, method), 0).astype(np.uint8))


def street_flood(graph, flood):
    """Per edge: the maximum depth, speed and class of the cells under points every STREET_SAMPLE m along it."""
    _lonlat, xy, edges, length, is_bridge = graph
    counts = np.maximum(2, np.ceil(length / STREET_SAMPLE).astype(int) + 1)
    edge = np.repeat(np.arange(len(edges)), counts)
    start = np.repeat(np.cumsum(counts) - counts, counts)
    t = (np.arange(counts.sum()) - start) / (np.repeat(counts, counts) - 1)
    p = xy[edges[edge, 0]] * (1 - t)[:, None] + xy[edges[edge, 1]] * t[:, None]
    ny, nx = flood.wet.shape
    col = np.clip(((p[:, 0] - EXTENT[0]) / CELL).astype(int), 0, nx - 1)
    row = np.clip(((EXTENT[3] - p[:, 1]) / CELL).astype(int), 0, ny - 1)
    offsets = np.cumsum(counts) - counts
    out = [np.maximum.reduceat(a[row, col], offsets) for a in (flood.depth, flood.speed, flood.cls)]
    for a in out:
        a[is_bridge] = 0
    return out


def routing_products(name, graph, flood):
    depth, speed, cls = street_flood(graph, flood)
    data = np.concatenate([np.minimum(255, np.round(depth / 0.02)), np.minimum(255, np.round(speed / 0.02)), cls])
    path = ROUTING / f'{name}.bin'
    data.astype(np.uint8).tofile(path)
    return f'routing/{path.name}'


# ---------- buildings at risk ----------
# For each OSM building, the worst flood against it in each scenario: the maximum depth and the worst vulnerability
# class over the model cells its footprint touches, and their four neighbours. The model raises the cells whose centers
# fall inside a footprint, so water flows around buildings and those cells stay dry: this reads the water at the walls.
#
# Files, in public/data/exposure/:
#   <scenario>.bin  two byte arrays of one value per feature of buildings.geojson, in its order, one after the other:
#                   the class (0 dry, 1-4) and the depth in 2 cm steps (capped at 255, 5.1 m)
EXPOSURE = OUT / 'exposure'


def building_labels():
    """The model grid with 1 + the index of a building whose footprint touches each cell (0 for none)."""
    collection = json.loads((OUT / 'buildings.geojson').read_text())
    for i, f in enumerate(collection['features']):
        f['properties'] = {'bid': i + 1}
    tmp = RAW / 'buildings-numbered.geojson'
    tmp.write_text(json.dumps(collection))
    ny, nx = grid_shape()
    mem = gdal.GetDriverByName('MEM').Create('', nx, ny, 1, gdal.GDT_Int32)
    mem.SetGeoTransform(geotransform())
    mem.SetProjection(_srs(UTM).ExportToWkt())
    # Where footprints share a cell, the last one drawn gets it; its neighbours still reach the others.
    gdal.Rasterize(mem, str(tmp), attribute='bid', allTouched=True)
    tmp.unlink()
    return mem.GetRasterBand(1).ReadAsArray(), len(collection['features'])


def building_exposure(name, labels, count, flood):
    ny, nx = labels.shape
    depth, cls = flood.depth, flood.cls
    worst_depth, worst_cls = np.zeros(count, np.float32), np.zeros(count, np.uint8)
    # Each building reads its own cells and the cells beside them: the labels shifted by one cell each way.
    for dy, dx in ((0, 0), (1, 0), (-1, 0), (0, 1), (0, -1)):
        shifted = np.zeros_like(labels)
        shifted[max(dy, 0):ny + min(dy, 0), max(dx, 0):nx + min(dx, 0)] = labels[max(-dy, 0):ny - max(dy, 0), max(-dx, 0):nx - max(dx, 0)]
        cells = shifted > 0
        ids = shifted[cells] - 1
        np.maximum.at(worst_depth, ids, depth[cells])
        np.maximum.at(worst_cls, ids, cls[cells])
    EXPOSURE.mkdir(exist_ok=True)
    path = EXPOSURE / f'{name}.bin'
    np.concatenate([worst_cls, np.minimum(255, np.round(worst_depth / 0.02)).astype(np.uint8)]).tofile(path)
    log(f'{name}: {int((worst_cls > 0).sum())} of {count} buildings flooded, by class',
        [int((worst_cls == c).sum()) for c in (1, 2, 3, 4)])
    return f'exposure/{path.name}'


class ModelGrids(NamedTuple):
    """The model's grids, all of the same shape: the elevations the water sees (m NAVD88; buildings raised by
    BUILDING_RISE), the same with the ESCR crest, open water, building cells, and the bare-earth elevation."""
    ground: np.ndarray
    ground_escr: np.ndarray
    sea: np.ndarray
    buildings: np.ndarray
    bare: np.ndarray


def model_grids():
    ds = gdal.Open(str(RAW / 'dem5.tif'))
    band = ds.GetRasterBand(1)
    z = band.ReadAsArray().astype(np.float32)
    nodata = band.GetNoDataValue()
    missing = ~np.isfinite(z) | (z < -1e30) | ((z == nodata) if nodata is not None else False)
    # The DEM is hydro-flattened: rivers and the harbor are flat surfaces near -1.2 to -1.6 m. Open water is every
    # missing or lower cell connected to the grid edge.
    sea = connected_to_edge(missing | (z < WATER_BELOW))
    inland = missing & ~sea
    z[inland] = 0.0                       # small voids in the land data
    z[sea] = SEA_BED
    land = ~sea
    z[land] = np.maximum(z[land], LAND_FLOOR)
    # Cell centers only, so that streets keep their width at 5 m.
    buildings = rasterize(OUT / 'buildings.geojson', all_touched=False) & land
    z_bare = z.copy()
    z[buildings] += BUILDING_RISE

    # ESCR: raise the waterfront parks and a two-cell shoreline wall along the East River stretch it protects.
    parks = rasterize(OUT / 'escr.geojson') & land
    ny, nx = z.shape
    lats = np.empty(ny)
    tr = osr.CoordinateTransformation(_srs(UTM), _srs('EPSG:4326'))
    for j in range(ny):
        _lon, lat, _ = tr.TransformPoint(EXTENT[0] + (nx // 2) * CELL, EXTENT[3] - (j + 0.5) * CELL)
        lats[j] = lat
    lon_of_col = np.array([tr.TransformPoint(EXTENT[0] + (i + 0.5) * CELL, EXTENT[3] - (ny // 2) * CELL)[0] for i in range(nx)])
    shore = land & (np.roll(sea, 1, 0) | np.roll(sea, -1, 0) | np.roll(sea, 1, 1) | np.roll(sea, -1, 1))
    shore |= land & (np.roll(shore, 1, 1) | np.roll(shore, -1, 1) | np.roll(shore, 1, 0) | np.roll(shore, -1, 0))
    stretch = (lats[:, None] >= ESCR_LAT[0]) & (lats[:, None] <= ESCR_LAT[1]) & (lon_of_col[None, :] > -73.985)
    # Manhattan only: the same latitudes and longitudes also take in part of the Brooklyn shore.
    seed = np.zeros_like(land)
    seed[_cell(*MANHATTAN_SEED)] = True
    manhattan = grow(seed, land)
    escr = (parks | (shore & stretch)) & manhattan
    # Close the line at both ends, so water cannot go around them: from the last wall cell of the northern and southern
    # rows, a two-cell tie-in runs west until the ground has been above the crest for three cells. In the north it
    # follows E 25th St from the FDR Drive to First Avenue (330 m); in the south it runs inland of the waterfront from
    # Montgomery St to near the Brooklyn Bridge (1.7 km), where the Two Bridges project continues ESCR's line.
    rows = np.where(escr.any(1))[0]
    for r in (rows.min(), rows.max()):
        c, high = np.where(escr[r])[0].min(), 0
        while c > 0 and high < 3:
            escr[max(r - 1, 0):r + 1, c] |= manhattan[max(r - 1, 0):r + 1, c]
            high = high + 1 if z_bare[r, c] >= ESCR_CREST else 0
            c -= 1
    z_escr = z.copy()
    z_escr[escr] = np.maximum(z_escr[escr], ESCR_CREST)
    log(f'grid {nx} x {ny}: {sea.sum()} open-water cells, {buildings.sum()} building cells, {escr.sum()} ESCR cells')
    return ModelGrids(ground=z, ground_escr=z_escr, sea=sea, buildings=buildings, bare=z_bare)


def write_wall(z, z_escr, path):
    """The ESCR cells outside the two parks (the shoreline wall and the tie-ins) as GeoJSON polygons, to draw."""
    wall = (z_escr != z) & ~rasterize(OUT / 'escr.geojson')
    grid = gdal.GetDriverByName('MEM').Create('', wall.shape[1], wall.shape[0], 1, gdal.GDT_Byte)
    grid.SetGeoTransform(geotransform())
    grid.SetProjection(_srs(UTM).ExportToWkt())
    grid.GetRasterBand(1).WriteArray(wall.astype(np.uint8))
    shapes = ogr.GetDriverByName('Memory').CreateDataSource('')
    layer = shapes.CreateLayer('wall', _srs(UTM), ogr.wkbPolygon)
    layer.CreateField(ogr.FieldDefn('wall', ogr.OFTInteger))
    gdal.Polygonize(grid.GetRasterBand(1), grid.GetRasterBand(1), layer, 0)
    path.unlink(missing_ok=True)
    gdal.VectorTranslate(str(path), shapes, format='GeoJSON', dstSRS='EPSG:4326', layerName='wall',
                         layerCreationOptions=['COORDINATE_PRECISION=6'])
    log(f'wrote {path.name}: {layer.GetFeatureCount()} polygons')


def _cell(lon, lat):
    """The grid row and column of a longitude and latitude."""
    x, y, _ = osr.CoordinateTransformation(_srs('EPSG:4326'), _srs(UTM)).TransformPoint(lon, lat)
    return int((EXTENT[3] - y) // CELL), int((x - EXTENT[0]) // CELL)


def _srs(code):
    s = osr.SpatialReference()
    s.SetFromUserInput(code)
    s.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return s


class Series(NamedTuple):
    """A time series for the solver: times in seconds from 2012-10-29 00:00 UTC, and values. The solver interpolates a
    water level (m NAVD88) and holds a rain rate (mm/h) until the next time."""
    times: np.ndarray
    values: np.ndarray

    def at(self, t):
        """The value at time t, interpolated, and held beyond the ends."""
        return float(np.interp(t, self.times, self.values))

    def text(self, digits):
        """The solver's input format: one `time value` line per sample."""
        return ''.join(f'{t:g} {v:.{digits}f}\n' for t, v in zip(self.times, self.values))


def battery_series(offset):
    """The NOAA water level at the Battery during Sandy, raised by `offset` m of sea level rise."""
    times, levels = [], []
    for row in (RAW / 'battery_sandy.csv').read_text().strip().splitlines()[1:]:
        stamp, level = row.split(',')[:2]
        day, hm = stamp.split(' ')
        h, m = map(int, hm.split(':'))
        times.append((int(day[-2:]) - 29) * 86400 + h * 3600 + m * 60)
        levels.append(round(float(level) + offset, 3))
    return Series(np.array(times, float), np.array(levels))


def constant_level(level):
    return Series(np.array([0.0]), np.array([level]))


def rain_series():
    """Ida-like rain, in mm/h: dry, then IDA_IN_PER_HOUR hour by hour from IDA_START, then dry."""
    times = [0.0] + [IDA_START + 3600 * i for i in range(len(IDA_IN_PER_HOUR) + 1)]
    rates = [0.0] + [round(v * 25.4, 2) for v in IDA_IN_PER_HOUR] + [0.0]
    return Series(np.array(times, float), np.array(rates))


def initial_depth(z, sea, buildings, level):
    """Still water at the boundary level at T0, on land that is lower and connected to open water, so the run does not
    start with a dam-break wave over land that the harbor already covers."""
    eta0 = level.at(T0)
    wet = grow(sea, sea | ((z < eta0) & ~buildings))
    return np.where(wet & ~sea, eta0 - z, 0).astype(np.float32)


FRAME_COUNT = (T1 - T0) // FRAME_EVERY + 1   # the solver writes a frame at T0 and every FRAME_EVERY s up to T1


def run_complete(prefix, cells, frames):
    """Whether a run's outputs are all there and of full size, so an interrupted run is not taken as done."""
    sizes = {'hmax': 4 * cells, 'vmax': 4 * cells, 'tmax': 4 * cells}
    if frames:
        sizes['frames'] = 4 * cells * FRAME_COUNT
    for ext, size in sizes.items():
        path = Path(f'{prefix}.{ext}')
        if not path.exists() or path.stat().st_size != size:
            return False
    return True


class Solver(NamedTuple):
    """How to run the model: the command, to which the run's config is appended; the model's version, a hash of its
    source, recorded with each run; whether to keep the input grids after a run; and whether to take complete runs
    as they are, whatever made them (`--accept-runs`)."""
    command: list
    version: str
    keep_inputs: bool = False
    accept_runs: bool = False


def digest(*parts):
    """A short hash of some bytes or text."""
    h = hashlib.sha256()
    for part in parts:
        h.update(part if isinstance(part, bytes) else str(part).encode())
    return h.hexdigest()[:16]


def solver_inputs(scenario, grids, prefix):
    """The files the solver reads for a run, by extension, with its config: grids, boundary level, rain."""
    level, rain = forcing(scenario)
    z = grids.ground_escr if scenario['escr'] else grids.ground
    ny, nx = z.shape
    files = {'dem': z.astype(np.float32).tobytes(), 'sea': grids.sea.astype(np.uint8).tobytes(),
             'level': level.text(3).encode(), 'roof': grids.buildings.astype(np.uint8).tobytes(),
             'init': initial_depth(z, grids.sea, grids.buildings, level).tobytes()}
    cfg = [f'nx {nx}', f'ny {ny}', f'dx {CELL}', f'dem {prefix}.dem', f'sea {prefix}.sea', f't0 {T0}', f't1 {T1}',
           f'level {prefix}.level', f'roof {prefix}.roof', f'init {prefix}.init', f'manning {MANNING}',
           f'frame_every {FRAME_EVERY if scenario["frames"] else 0}', f'out {prefix}']
    if rain:
        files['rain'] = rain.text(2).encode()
        cfg += [f'rain {prefix}.rain', f'sink {scenario.get("sink", 0.0)}']
    files['cfg'] = ('\n'.join(cfg) + '\n').encode()
    return files


def run(scenario, grids, solver):
    """Run the model for one scenario, unless data-raw/runs has a complete run of this model version on these inputs;
    returns the output prefix. The version and inputs of a finished run are in its .stamp file."""
    name, frames = scenario['id'], scenario['frames']
    work = RAW / 'runs'
    work.mkdir(exist_ok=True)
    prefix = work / name
    stamp_path = work / f'{name}.stamp'
    files = solver_inputs(scenario, grids, prefix)
    stamp = json.dumps({'model': solver.version, 'inputs': digest(*(k.encode() + v for k, v in sorted(files.items())))})
    complete = run_complete(prefix, grids.ground.size, frames)
    if complete and solver.accept_runs:
        stamp_path.write_text(stamp)
    done = complete and stamp_path.exists() and stamp_path.read_text() == stamp
    if complete and not done:
        log(name, 'is not recorded as made by this model version from these inputs: running it again')
    if done and not solver.keep_inputs:
        return prefix
    for ext, data in files.items():
        (work / f'{name}.{ext}').write_bytes(data)
    if done:
        return prefix   # only the inputs were asked for
    stamp_path.unlink(missing_ok=True)   # an interrupted run must not keep an earlier stamp
    log('running', name)
    subprocess.run([*solver.command, str(work / f'{name}.cfg')], check=True)
    stamp_path.write_text(stamp)
    if not solver.keep_inputs:
        for ext in ('dem', 'sea', 'roof', 'init'):
            (work / f'{name}.{ext}').unlink()
    return prefix


def to_cog(arrays, path, descriptions, band_interleave=False):
    """Warp UTM grids to a Web Mercator COG; dry cells are NaN (Autark's default no-data)."""
    tmp = path.with_suffix('.utm.tif')
    write_grid(tmp, arrays, nodata=float('nan'))
    ds = gdal.Open(str(tmp), gdal.GA_Update)
    for i, d in enumerate(descriptions):
        ds.GetRasterBand(i + 1).SetDescription(d)
    ds = None
    gdal.Warp(str(path), str(tmp), dstSRS='EPSG:3857', xRes=CELL, yRes=CELL, resampleAlg='near', format='COG',
              srcNodata='nan', dstNodata='nan',
              creationOptions=['COMPRESS=DEFLATE', 'PREDICTOR=YES', 'BLOCKSIZE=256', 'OVERVIEW_RESAMPLING=NEAREST']
              # Frames are read one band at a time, so store each band's blocks apart.
              + (['INTERLEAVE=BAND'] if band_interleave else []))
    tmp.unlink()


def products(name, flood):
    """The scenario's COG: maximum depth, maximum velocity and class, NaN where dry; and its statistics."""
    wet = flood.wet
    depth = np.where(wet, flood.depth, np.nan).astype(np.float32)
    speed = np.where(wet, flood.speed, np.nan).astype(np.float32)
    vul = np.where(wet, flood.cls, np.nan).astype(np.float32)
    path = OUT / f'{name}.tif'
    to_cog([depth, speed, vul], path, ['max depth (m)', 'max velocity (m/s)', 'vulnerability class'])
    stats = {'floodedKm2': round(float(wet.sum()) * CELL * CELL / 1e6, 3),
             'p99Depth': round(float(np.nanpercentile(depth, 99)) if wet.any() else 0, 2),
             'p95Velocity': round(float(np.nanpercentile(speed, 95)) if wet.any() else 0, 2),
             'classKm2': [round(float((vul == c).sum()) * CELL * CELL / 1e6, 3) for c in (1, 2, 3, 4)]}
    log(name, stats)
    return path.name, stats


def frame_products(name, prefix, sea):
    """The scenario's depth frames as the bands of one COG, NaN where dry."""
    ny, nx = sea.shape
    raw = np.fromfile(f'{prefix}.frames', np.float32)
    count = raw.size // (ny * nx)
    frames = raw.reshape(count, ny, nx)
    arrays = [np.where((f >= FLOOD_MIN) & ~sea, f, np.nan).astype(np.float32) for f in frames]
    path = OUT / f'{name}-frames.tif'
    to_cog(arrays, path, [f'depth at +{i * FRAME_EVERY // 60} min' for i in range(count)], band_interleave=True)
    return path.name, count


class Sizes(NamedTuple):
    """What a scenario's products must match: the shape of the published rasters (rows, columns: the model grid warped
    to Web Mercator, as nyc-dem.tif), and the number of street edges and of buildings."""
    grid: tuple
    edges: int
    buildings: int


def products_valid(entry, sizes):
    """Whether every generated file a catalog entry names is in public/data and whole: rasters that open and read, with
    their bands at the grid's size, and routing and exposure files with their values for every street edge and building."""
    def raster(file, bands):
        try:
            ds = gdal.Open(str(OUT / file))
            ds.GetRasterBand(ds.RasterCount).ReadAsArray()   # the last band, written last
        except RuntimeError:
            return False
        return ds.RasterCount == bands and (ds.RasterYSize, ds.RasterXSize) == sizes.grid

    def length(file, size):
        return (OUT / file).exists() and (OUT / file).stat().st_size == size
    frames = entry.get('frames')
    return (raster(entry['file'], 3)
            and (not frames or raster(frames['file'], frames['count']))
            and (not entry.get('routing') or length(entry['routing'], 3 * sizes.edges))
            and (not entry.get('exposure') or length(entry['exposure'], 2 * sizes.buildings)))


def figure_scenarios(hash):
    """The scenario ids a figure's view shows: its left side, and its right side in a split view."""
    sides = re.findall(r'(?:left|right)=([\w.]+)', hash)
    return [f"nyc-{side.replace('.escr', '-escr').replace('.', '-')}" for side in sides]


def url_number(value, digits):
    """A number as the viewer writes it in a link: rounded to `digits` decimals, without trailing zeros."""
    text = f'{value:.{digits}f}'.rstrip('0').rstrip('.')
    return '0' if text in ('', '-0') else text


# The right side's scenario when a link leaves it out (see `right` in src/state.ts).
DEFAULT_RIGHT = 'coastal.current.escr'


def figure_hash(left, layer='depth', cam=(), right=None, point=None):
    """A view as the viewer writes it in the URL (see src/state.ts): scenarios, layer, camera and inspected point."""
    parts = ['region=nyc', f'left={left}'] + ([f'right={right}'] if right and right != DEFAULT_RIGHT else [])
    parts += [f'layer={layer}'] + (['split=1'] if right else []) + ['mode=3d']
    parts.append('cam=' + ','.join(url_number(v, d) for v, d in zip(cam, (5, 5, 2, 1, 1))))
    if point:
        parts.append(f'point={url_number(point[0], 5)},{url_number(point[1], 5)}')
    return '#' + '&'.join(parts)


# Views that recreate the NYC figures of the GeoFlood Studio paper, as far as these open-data runs allow: the same
# places, scenarios and layers, framed by eye from the paper's images. Figures 8 and 9 are left out: their locations
# cannot be read from the images.
LES = (-73.97900, 40.71800, 15.70, 55.0, 15.0)
BARUCH = (-73.97700, 40.71700, 16.10, 55.0, 20.0)
CON_ED = (-73.97350, 40.72800, 16.40, 55.0, 30.0)
FIGURES = [
    {'label': 'Fig. 4a: Coastal flooding, Lower Manhattan',
     'note': 'Sandy-like surge at today\'s sea level, seen from the harbor over Battery Park.',
     'hash': figure_hash('coastal.current', cam=(-74.01450, 40.70350, 16.50, 62.0, 20.0))},
    {'label': 'Fig. 5a: Sandy-like storm, current sea level',
     'note': 'The Lower East Side and the East River. Figures 5b and 5c raise the sea level.',
     'hash': figure_hash('coastal.current', cam=LES)},
    {'label': 'Fig. 5b: Sandy-like storm, 2080 sea level',
     'note': 'The same view with 1.47 m of sea level rise (NPCC4 90th percentile).',
     'hash': figure_hash('coastal.2080', cam=LES)},
    {'label': 'Fig. 5c: Sandy-like storm, 2100 sea level',
     'note': 'The same view with 1.91 m of sea level rise (NPCC4 90th percentile).',
     'hash': figure_hash('coastal.2100', cam=LES)},
    {'label': 'Fig. 6: Split view, 2080 without and with ESCR',
     'note': 'With ESCR the East Village stays dry, as in the paper: the 2080 peak (4.9 m) stays just under the 5.0 m '
             'crest. The red line is the wall with its tie-ins to high ground at both ends.',
     'hash': figure_hash('coastal.2080', right='coastal.2080.escr', cam=(-73.97600, 40.72200, 14.60, 60.0, 10.0))},
    {'label': 'Fig. 7: Point information, Church St',
     'note': 'The point clicked in the paper (-74.00802, 40.71720). The paper does not name the scenario; this is 2080. '
             'Switch the layer to velocity and vulnerability for panels c and d.',
     'hash': figure_hash('coastal.2080', cam=(-74.00800, 40.71640, 17.40, 50.0, 30.0), point=(-74.00802, 40.71720))},
    {'label': 'Fig. 14: Baruch Houses, 2050, depth',
     'note': 'Sandy with 2050 sea level, without and with ESCR. Without it the Baruch Houses flood by about 1.7 m; with '
             'it they stay dry, as in the paper.',
     'hash': figure_hash('coastal.2050', right='coastal.2050.escr', cam=BARUCH)},
    {'label': 'Fig. 14: Baruch Houses, 2050, vulnerability',
     'note': 'The same comparison by vulnerability class (V3 and V4 are the high-risk classes).',
     'hash': figure_hash('coastal.2050', right='coastal.2050.escr', layer='vulnerability', cam=BARUCH)},
    {'label': 'Fig. 15: Con Edison complex, today, without and with ESCR',
     'note': 'Without ESCR the plant floods by about 0.7 m at today\'s sea level; with it the plant stays dry, as in the '
             'paper.',
     'hash': figure_hash('coastal.current', right='coastal.current.escr', cam=CON_ED)},
    {'label': 'Fig. 15: Con Edison complex, 2080, without and with ESCR',
     'note': 'Without ESCR the plant floods by about 2.1 m in 2080; with it the plant stays dry, as in the paper. (In 2100 '
             'the 5.35 m peak tops the 5.0 m crest.)',
     'hash': figure_hash('coastal.2080', right='coastal.2080.escr', cam=CON_ED)},
]


def scenarios():
    """Every run, described without reading any input: id, driver, sea level, ESCR, frames, and its forcing, which
    `forcing` loads once the inputs are downloaded. `tide` is the sea level rise added to the Sandy tide at the Battery,
    or None for the still harbor of the rain run."""
    out = []
    for slr, offset in SLR.items():
        for escr in (False, True):
            out.append({'driver': 'coastal', 'slr': slr, 'escr': escr, 'tide': offset, 'rain': False,
                        'frames': not escr and slr in ('current', '2080')})
    out.append({'driver': 'pluvial', 'slr': 'current', 'escr': False, 'tide': None, 'rain': True,
                'sink': DRAINAGE_IN_PER_HOUR * 25.4, 'frames': True})
    # Compound at every sea level, as on GeoFlood Studio's site (the paper's Table 4 lists only the current one).
    for slr, offset in SLR.items():
        for escr in (False, True):
            out.append({'driver': 'compound', 'slr': slr, 'escr': escr, 'tide': offset, 'rain': True,
                        'sink': 0.0, 'frames': False})
    for s in out:
        s['id'] = f"nyc-{s['driver']}-{s['slr']}{'-escr' if s['escr'] else ''}"
    return out


def forcing(scenario):
    """A scenario's water level at the open boundary and its rain (None without), read from the downloaded inputs."""
    tide = scenario['tide']
    level = constant_level(PLUVIAL_LEVEL) if tide is None else battery_series(tide)
    return level, rain_series() if scenario['rain'] else None


def prepare_geometry(force):
    """Stage 1: the inputs, the model grids, the ESCR wall, the ground COG, the street graph and the building labels."""
    prepare_inputs(force)
    grids = model_grids()
    write_wall(grids.ground, grids.ground_escr, OUT / 'escr-wall.geojson')
    if force or not (OUT / 'nyc-dem.tif').exists():
        to_cog([np.where(grids.sea, np.nan, grids.bare).astype(np.float32)], OUT / 'nyc-dem.tif',
               ['ground elevation (m NAVD88)'])
    graph = street_graph()
    write_street_graph(graph)
    labels, building_count = building_labels()
    return grids, graph, labels, building_count


def choose_solver(name, jobs, keep_inputs=False, accept_runs=False):
    """The solver command: Julia or the C build of the same model, with threads shared between parallel runs. The C
    executable is compiled again when its source or the compile command changed since it was built."""
    if name == 'julia':
        # One run takes Julia's own choice, the performance cores: on CPUs with efficiency cores, using those too makes
        # each step wait for them. Several runs at once share the cores as threads.
        threads = 'auto' if jobs == 1 else max(1, (os.cpu_count() or 2) // jobs)
        return Solver(['julia', f'--threads={threads}', str(SIM_JL)], digest(SIM_JL.read_bytes()), keep_inputs,
                      accept_runs)
    source = Path(str(SIM) + '.c')
    options = ['-O3', '-march=native', '-lm']
    version = digest(source.read_bytes(), ' '.join(options))
    built = Path(str(SIM) + '.version')
    if not SIM.exists() or not built.exists() or built.read_text() != version:
        log('compiling', SIM.name)
        built.unlink(missing_ok=True)
        subprocess.run(['cc', '-o', str(SIM), str(source), *options], check=True)
        built.write_text(version)
    return Solver([str(SIM)], digest(source.read_bytes()), keep_inputs, accept_runs)


def execute(chosen, grids, solver, jobs, force):
    """Stage 2: run the chosen scenarios, several at once (each run is one process, multithreaded with Julia)."""
    log('solver:', ' '.join(solver.command), f'({jobs} runs at once)')
    if force:
        for s in chosen:
            for f in (RAW / 'runs').glob(f"{s['id']}.*"):
                f.unlink()
    with ThreadPoolExecutor(max_workers=jobs) as pool:
        return list(pool.map(lambda s: run(s, grids, solver), chosen))


def write_products(chosen, prefixes, grids, graph, labels, building_count, method):
    """Stage 3: each run's COGs, street flood and building exposure; returns their catalog entries."""
    entries = {}
    for s, prefix in zip(chosen, prefixes):
        flood = load_flood(prefix, grids.sea, method)
        file, stats = products(s['id'], flood)
        entry = {'id': s['id'], 'driver': s['driver'], 'slr': s['slr'], 'escr': s['escr'], 'file': file, 'stats': stats,
                 'routing': routing_products(s['id'], graph, flood),
                 'exposure': building_exposure(s['id'], labels, building_count, flood)}
        if s['frames']:
            frames, count = frame_products(s['id'], prefix, grids.sea)
            entry['frames'] = {'file': frames, 'count': count, 'every': FRAME_EVERY, 'start': '2012-10-29T21:00Z'
                               if s['driver'] != 'pluvial' else None}
        entries[s['id']] = entry
    return entries


def publish_catalog(new_entries, order, sizes):
    """Stage 4: merge the new entries into public/data/scenarios.json, ours in `order` (their ids), and write it. A
    paper figure is listed only when the catalog has each scenario it shows: the viewer would show another one."""
    catalog_path = OUT / 'scenarios.json'
    catalog = json.loads(catalog_path.read_text()) if catalog_path.exists() else None
    old_regions = catalog['regions'] if catalog else []
    old_nyc = next((r for r in old_regions if r['id'] == 'nyc'), None)
    entries = {s['id']: s for s in (old_nyc['scenarios'] if old_nyc else [])}
    entries.update(new_entries)

    # Ours are listed only when every file they name is whole (a run left out by --only may never have been made, and
    # a write may have been cut short); entries someone added by hand, pointing at their own model outputs, are kept
    # as they are, after ours.
    ours = [entries[i] for i in order if i in entries and products_valid(entries[i], sizes)]
    for i in order:
        if i in entries and entries[i] not in ours:
            log(i, 'left out of the catalog: its files are missing or incomplete')
    added = [e for i, e in entries.items() if i not in order]
    listed = {e['id'] for e in ours + added}
    figures = [f for f in FIGURES if all(i in listed for i in figure_scenarios(f['hash']))]
    nyc = {
        'id': 'nyc', 'label': 'New York City, Lower Manhattan',
        'view': {'center': [-73.993, 40.721], 'zoom': 14.2, 'pitch': 55, 'bearing': -29},
        'dem': 'nyc-dem.tif', 'buildings': 'buildings.geojson', 'protection': 'escr.geojson', 'wall': 'escr-wall.geojson',
        'streets': 'routing/streets.json',
        'locations': [
            {'label': 'Battery Park', 'center': [-74.0158, 40.7035], 'zoom': 16.3},
            {'label': 'Financial District, Water St', 'center': [-74.0075, 40.7055], 'zoom': 16.5},
            {'label': 'South Street Seaport', 'center': [-74.0030, 40.7066], 'zoom': 16.5},
            {'label': 'East Village, Baruch Houses', 'center': [-73.9775, 40.7175], 'zoom': 16.2},
            {'label': 'Con Edison East River complex', 'center': [-73.9735, 40.7285], 'zoom': 16.3},
            {'label': 'Stuyvesant Town', 'center': [-73.9775, 40.7317], 'zoom': 16},
            {'label': 'Tribeca, West Side Hwy', 'center': [-74.0125, 40.7190], 'zoom': 16.2},
        ],
        'figures': figures,
        'scenarios': ours + added,
    }
    # Other regions in the catalog are someone else's: keep them, and New York in its place.
    regions = [nyc if r['id'] == 'nyc' else r for r in old_regions] if old_nyc else [nyc, *old_regions]
    catalog = {
        'about': 'Illustrative runs of a local-inertial flood model on open data; not calibrated. Replace or extend with '
                 'model outputs (HEC-RAS, PRIMo, ...) by adding entries that point at their COGs.',
        'variables': {
            'depth': {'band': 0, 'label': 'Maximum flood depth', 'unit': 'm'},
            'velocity': {'band': 1, 'label': 'Maximum flow velocity', 'unit': 'm/s'},
            'vulnerability': {'band': 2, 'label': 'Physical vulnerability', 'unit': 'class'},
        },
        'regions': regions,
    }
    # Write beside it and rename, so an interrupted write never leaves half a catalog.
    tmp = catalog_path.with_suffix('.json.tmp')
    tmp.write_text(json.dumps(catalog, indent=1))
    os.replace(tmp, catalog_path)
    log('wrote', catalog_path)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--force', action='store_true', help='redo inputs and runs')
    parser.add_argument('--only', help='run only scenarios whose id contains this text')
    parser.add_argument('--keep-inputs', action='store_true',
                        help='keep each run\'s input grids in data-raw/runs, to rerun scripts/flood-sim by hand')
    parser.add_argument('--accept-runs', action='store_true',
                        help='take complete runs in data-raw/runs as they are, such as runs edited or made by hand, and '
                             'record them as current (otherwise a run of another model version or inputs is redone)')
    parser.add_argument('--solver', choices=['julia', 'c'],
                        help='flood model: scripts/flood-sim.jl (default when julia is installed) or scripts/flood-sim.c')
    parser.add_argument('--jobs', type=int, default=max(1, (os.cpu_count() or 2) // 2), help='model runs at once')
    parser.add_argument('--vulnerability', choices=VULNERABILITY_METHODS, default='milanesi',
                        help='vulnerability classes: Milanesi et al. (2015) stability curves (default) or ARR (2019) thresholds')
    args = parser.parse_args()

    every = scenarios()
    chosen = [s for s in every if not args.only or args.only in s['id']]
    jobs = max(1, min(args.jobs, len(chosen)))
    solver = choose_solver(args.solver or ('julia' if shutil.which('julia') else 'c'), jobs, args.keep_inputs,
                           args.accept_runs)

    grids, graph, labels, building_count = prepare_geometry(args.force)
    prefixes = execute(chosen, grids, solver, jobs, args.force)
    entries = write_products(chosen, prefixes, grids, graph, labels, building_count, args.vulnerability)
    dem = gdal.Open(str(OUT / 'nyc-dem.tif'))
    sizes = Sizes((dem.RasterYSize, dem.RasterXSize), len(graph[2]), building_count)
    publish_catalog(entries, [s['id'] for s in every], sizes)


if __name__ == '__main__':
    main()
