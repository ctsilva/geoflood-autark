# GeoFlood in Autark

A 3D flood scenario viewer in the browser, built with [Autark](https://autarkjs.org/) (`autk-map`, a WebGPU map). It follows
GeoFlood Studio (Nolde, Benetti, Law, Duvuru, Bonomelli, Pilotti and Miura, *GeoFlood Studio: An Interactive,
Model-Agnostic Web Platform for 3D Flood Risk Visualization*, SSRN 7292962), which is built on React and CesiumJS with
TiTiler. Here the browser reads the flood rasters itself: each scenario is one Cloud Optimized GeoTIFF, read by range
requests and colored on the GPU, so no tile server is needed.

## Running

    npm install
    npm run prepare-data     # once: elevation, buildings, model runs, COGs and the catalog (about an hour)
    npm run dev              # http://localhost:5173

Verification:

    npm test                 # catalog lookup, URL state, color styles and the human-depth figure, in Node
    npm run build            # TypeScript check and production bundle
    node scripts/screenshot.mjs "http://127.0.0.1:5173/#layer=vulnerability" shot.png   # headless Chrome with WebGPU

The page exposes `window.geoflood.inspectLonLat(lon, lat)` for scripted checks of the point card.

Needs a browser with WebGPU (recent Chrome or Edge). Autark is linked from a sibling checkout (`../autark`, branch
`jupytergis`): the COG reader, GPU raster coloring, raster Identify and `setRasterColorStyle` (recoloring loaded
tiles without reading them again) used here are not in the published `5.0.0-rc.3`. Build it there first (`make build`), and switch `package.json` to the published version once it has them.

## What it does

| GeoFlood Studio | Here |
| --- | --- |
| Scenario viewer: region, flood driver, sea level rise, protective measures | The same choices, from `public/data/scenarios.json` |
| Depth, velocity and vulnerability layers | One COG per scenario with three bands; switching layers changes the GPU color style, not the data |
| Cesium terrain, imagery and OSM Buildings | AWS Terrain Tiles, OpenStreetMap tiles, and OSM buildings extruded by `autk-map` |
| Point and click information | `identifyRasterTile` reads the three bands at full resolution |
| Information card: 2D map and human depth view | The same two overlays; the 2D map is a third, flat Autark map |
| Split view | Two maps whose cameras follow each other, so the comparison also works in 3D (Autark's layer swipe clips only the flat map) |
| Animated flood evolution | Depth frames as bands of one COG, read six at a time; within those six the player only changes the band the GPU reads |
| Location drop-down | Fly-to views from the catalog |

The view is in the URL (`#region=nyc&left=coastal.2080.escr&right=coastal.2080&layer=vulnerability&split=1&mode=3d`), so
a link reproduces it.

## Data

GeoFlood Studio's HEC-RAS outputs are not public, so `scripts/prepare.py` makes illustrative scenarios from open data
with a small flood model, `scripts/flood-sim.c`. It solves the local-inertial form of the shallow water equations
(Bates et al. 2010) with the flux weighting of de Almeida et al. (2012), on a 5 m grid. Buildings are obstacles and
their roofs drain to the sewer; each run starts with still water on low land already connected to the harbor, so it
does not begin with a dam-break wave. **It is not calibrated or validated**: use the results to exercise the viewer,
not to judge flood risk. A few enclosed pockets near the shore (about 0.05% of the flooded cells) still overshoot the
harbor level, so the scenario summary gives the 99th percentile depth rather than the maximum.

| Input | Source |
| --- | --- |
| Ground elevation | USGS 3DEP 1 m DEM, NY CMPG 2013 (NAVD88), averaged to 5 m |
| Water level | NOAA CO-OPS, The Battery (8518750), 29-30 October 2012 (Sandy), NAVD88 |
| Buildings | OpenStreetMap, burned into the grid as obstacles and extruded on the map |
| ESCR | The East River Park and Stuyvesant Cove park polygons from OpenStreetMap, plus the East River shoreline from Montgomery St to E 25th St, raised to 5.0 m NAVD88 |

Scenarios (as in GeoFlood Studio's NYC set; Table 4 of the paper):

| Driver | Forcing |
| --- | --- |
| Coastal | The Sandy water levels at the Battery, plus NPCC4 90th percentile sea level rise for 2050 (0.76 m), 2080 (1.47 m) and 2100 (1.91 m), each with and without ESCR |
| Pluvial | Ida-like rain on the grid (peak hour 3.15 in, the Central Park record; the other hours approximate the event), minus a 1.75 in/h drainage sink, with a constant harbor level |
| Compound | Sandy surge with the Ida rain at its peak and no drainage (illustrative, as in the paper), with and without ESCR |

Vulnerability classes combine maximum depth and maximum velocity. GeoFlood Studio uses the stability curves of Milanesi
et al. (2015) and Pilotti et al. (2019); this preparation approximates them with the ARR (2019) combined hazard
thresholds:

| Class | Meaning | Here |
| --- | --- | --- |
| V1 | People are safe and cars are stable | D ≤ 0.3 m, V ≤ 2 m/s, D·V ≤ 0.3 m²/s |
| V2 | Safe for children's lives, not for people in cars | D ≤ 0.5 m, V ≤ 2 m/s, D·V ≤ 0.6 m²/s |
| V3 | Children's lives are in danger | D ≤ 1.2 m, V ≤ 2 m/s, D·V ≤ 0.6 m²/s |
| V4 | Adults' lives are in danger | otherwise |

Generated files are not in git: `data-raw/` (downloads and model runs) and `public/data/*.tif`, `buildings.geojson`.
`scenarios.json` and `escr.geojson` are.

### Adding model outputs

The viewer only reads the catalog. To show other model results, for example GeoFlood Studio's HEC-RAS runs, write each
scenario as a COG with three float bands (maximum depth in m, maximum velocity in m/s, vulnerability class 1-4; NaN where
dry), put it in `public/data` (or any server that allows range requests and CORS), and add an entry:

```json
{ "id": "nyc-coastal-2080-escr", "driver": "coastal", "slr": "2080", "escr": true, "file": "nyc-coastal-2080-escr.tif",
  "frames": { "file": "nyc-coastal-2080-frames.tif", "count": 48, "every": 600, "start": "2012-10-29T21:00Z" } }
```

`frames` is optional: a COG whose bands are depth at successive times. A new region is a new entry in `regions`, with
its view, locations and scenarios.

## Files

| File | Role |
| --- | --- |
| `main.ts` | Startup, controls, the split view, animation, point information and the summary |
| `src/catalog.ts` | Catalog types, and how a choice of driver, sea level and protection finds its scenario |
| `src/pane.ts` | One map: basemap, terrain, buildings, the protection outline, and a scenario's COG with its GPU color style |
| `src/frames.ts` | Which bands of the frames COG are read together |
| `src/styles.ts` | Color stops and legends for depth, velocity and the vulnerability classes |
| `src/human.ts` | The human-depth figure (adult 1.8 m, child 1.1 m) |
| `src/state.ts` | What the page remembers, and the view as a URL hash |
| `scripts/prepare.py` | Downloads, model grid, runs, COGs and `scenarios.json` |
| `scripts/flood-sim.c` | The local-inertial flood model |
| `tests/` | Node tests of the modules above |
