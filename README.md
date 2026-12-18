# GeoFlood in Autark

A 3D flood scenario viewer in the browser, built with [Autark](https://autarkjs.org/) (`autk-map`, a WebGPU map). It follows
GeoFlood Studio (Nolde, Benetti, Law, Duvuru, Bonomelli, Pilotti and Miura, *GeoFlood Studio: An Interactive,
Model-Agnostic Web Platform for 3D Flood Risk Visualization*, SSRN 7292962), which is built on React and CesiumJS with
TiTiler. Here the browser reads the flood rasters itself: each scenario is one Cloud Optimized GeoTIFF, read by range
requests and colored on the GPU, so no tile server is needed.

![Split view of the East Village and the Lower East Side: coastal flooding in 2080 with ESCR (left) and without (right), colored by vulnerability class over aerial imagery. On the left, ESCR's raised parks are green and its wall and tie-ins red; behind them the neighbourhood stays dry, while on the right V4 water fills the streets near the river](docs/images/split-view.jpg)

*Coastal flooding in 2080 with ESCR (left) and without it (right), by vulnerability class. The green areas are ESCR's
raised parks and the red line its wall and tie-ins.*

## Running

Needs a browser with WebGPU (recent Chrome or Edge). Autark is linked from a sibling checkout (`../autark`), because
what the viewer uses (the COG reader, GPU raster coloring, raster Identify, `setRasterColorStyle`, and `autk-plot`'s
linked hover) is not all in the published `5.0.0-rc.3`. The view's state, its link, the button groups and the guards
against late map reads come from `autk-ui`, a prototype of shared Autark UI utilities, also linked from a sibling
checkout (`../autark-ui`, commit `bb5b7bd`; not on npm yet). Build both first, then the app:

    git clone https://github.com/ctsilva/autark.git ../autark
    (cd ../autark && git checkout 4bfd0b3b && npm install && make build)   # feat/set-raster-color-style
    git clone https://github.com/ctsilva/autark-ui.git ../autark-ui
    (cd ../autark-ui && git checkout bb5b7bd && npm ci && npm run build)
    npm install
    brew install gdal        # once: the GDAL library that the Python bindings compile against
    npm run prepare-data     # once: elevation, buildings, model runs, COGs and the catalog (about an hour)
    npm run dev              # http://localhost:5173

These steps were checked from fresh clones of both repositories. Switch `package.json` to the published version once a
release has these APIs.

Verification:

    npm test                 # catalog lookup, URL state, color styles, the human-depth figure, and both flood solvers
    npm run build            # TypeScript check and production bundle
    node scripts/screenshot.mjs "http://127.0.0.1:5173/#layer=vulnerability" shot.png   # headless Chrome with WebGPU

The page exposes `window.geoflood.inspectLonLat(lon, lat)` for scripted checks of the point card. The solver test needs
a C compiler, and runs the Julia solver too when `julia` is installed.

## What it does

| GeoFlood Studio | Here |
| --- | --- |
| Scenario viewer: region, flood driver, sea level rise, protective measures | The same choices, from `public/data/scenarios.json` |
| Depth, velocity and vulnerability layers, which can be stacked | One COG per scenario with three bands. Each layer turned on is drawn from the same COG, depth at the bottom and the classes on top, the upper ones partly transparent. Switching between as many layers changes the GPU color styles, not the data |
| Cesium World Terrain, Cesium World Imagery (Bing aerial) and Cesium OSM Buildings | AWS Terrain Tiles, Esri World Imagery (aerial, no key needed), and OSM buildings extruded by `autk-map` |
| Point and click information | `identifyRasterTile` reads the three bands at full resolution |
| Information card: 2D map and human depth view | The same two overlays; the 2D map is a third, flat Autark map |
| Split view | Two maps whose cameras follow each other, so the comparison also works in 3D (Autark's layer swipe clips only the flat map) |
| Animated flood evolution | Depth frames as bands of one COG, read six at a time; within those six the player only changes the band the GPU reads |
| Location drop-down | Fly-to views from the catalog, plus saved views, Back and Forward, and the paper's figures as views |
| Flood-aware routing (the site's hidden `/routes` page; the paper's outlook for emergency routing) | Routes on OSM's drivable streets around the flood of the scenario on screen, next to the shortest dry-weather route, one per pane in the split view |
| Not in GeoFlood Studio | Buildings at risk: an `autk-plot` bar chart of buildings by vulnerability class, linked both ways with the 3D buildings |
| Not in GeoFlood Studio | Depth over time at the inspected point: an `autk-plot` line chart of every animation frame that steps the animation when clicked |

### Flood rasters without a tile server

The largest difference from GeoFlood Studio is where the flood values become colors. Both store the rasters as Cloud
Optimized GeoTIFFs (COGs): GeoTIFFs stored as small tiles with lower-resolution overviews and an index at the start, so
a reader can fetch only the tiles on screen with HTTP range requests. GeoFlood Studio applies its color maps before
making the COGs and serves them as image tiles through TiTiler, a tile server (§2.1 and Fig. 1 of the paper). Here each
scenario's COG keeps the raw values; Autark's COG reader fetches its tiles in the browser, and the GPU colors them.
What follows from it:

- The whole site is static files. `public/data` can be served from anything that supports range requests and CORS
  (S3, GitHub Pages, Vite's dev server); there is no server process to run or scale.
- The browser holds the values, not a picture of them. Switching between depth, velocity and vulnerability changes the
  color style of tiles already loaded, and a click reads the exact values at that point from the COG.
- Colors and thresholds live in `src/styles.ts`, on the client: a ramp changes without making the COGs again.
- The cost: it needs WebGPU, and Autark reads every band of a source for each tile, which is why the animation frames
  are read six bands at a time (`src/frames.ts`).

### What Autark does, and what is left to write

The viewer is about 1,900 lines of TypeScript with no framework and no dependency besides Autark (`autk-map`,
`autk-plot` and `autk-core`), because the hard parts are Autark's. Every map call (`autk-map`) is in one file, `src/pane.ts`
(about 350 lines), and the two charts (`autk-plot`) are in `src/risk-card.ts` and `src/depth-chart.ts`; the rest of
the app works with scenarios, longitudes and latitudes, never with layers or pixels. The view's state, its link and
the button groups come from `autk-ui`.

| Autark | Calls here |
| --- | --- |
| WebGPU rendering of a map, in 3D over terrain or flat | `new AutkMap`, `init`, `loadTerrain`, `removeTerrain`, `draw` |
| Basemap and terrain tiles from public sources | `loadTiles` with `TILE_SOURCES`, `loadTerrain` with `TERRAIN_TILE_SOURCES` |
| GeoJSON as extruded buildings or styled polygons, and a highlighted geometry (the clicked point) | `loadCollection`, `updateRenderInfo`, `setGeometryHighlight` |
| Reading COGs by range requests, with tile caching | `createCogTileSource`, `loadTiles`, `getTileStats` |
| Coloring raster bands on the GPU, and recoloring loaded tiles | the `colorStyle` of `loadTiles`, `setRasterColorStyle` |
| Reading raster values at a screen position | `identifyRasterTile` |
| Camera, picking and view events | `getView`, `setView`, `flyTo`, `screenToLonLat`, `lonLatToScreen`, `MapRuntimeEvent` |
| Highlighting features from elsewhere, hover picking and tooltips | `setSelection`, `style.setHighlightColor`, `setTooltip`, `MapEvent.HOVER` |
| A chart of the same features, with linked selection and hover (`autk-plot`) | `new AutkPlot` (a `binning-1d` count bar chart), `setSelection`, `setHover`, `PlotEvent.CLICK` and `BRUSH_X` |
| A time series read from a COG at one pixel, without a map, and charted (`autk-plot`) | the COG source's `identify`, `new AutkPlot` (a `reduce-series` line chart), `setAnnotations`, `PlotEvent.CLICK` |

That is about thirty calls. What remains in this repo is the application: the scenario catalog and the controls that
choose from it, keeping two maps' cameras together, swapping flood layers without a blank frame, stepping the
animation, the point card and its human-depth figure, and the view in the URL. Where the viewer needed something Autark
lacked, it was added to Autark rather than worked around here: `setRasterColorStyle`, for instance, is what lets a layer
or frame change without reading the data again (see Running for the branch).

### Views, links and the paper's figures

The address bar always holds the whole view: scenarios, layers (bottom first), split, 2D or 3D, animation frame, camera and inspected
point, for example

    #region=nyc&left=coastal.2050&right=coastal.2050.escr&layer=vulnerability&split=1&mode=3d
     &cam=-73.97700,40.71700,16.10,55.0,20.0&point=-73.97679,40.72368

(`cam` is longitude, latitude, zoom, tilt and heading). A link therefore reopens exactly what was on screen, and each
change, including the camera once it rests, is a browser history entry: Back returns to the previous view.

The **Views** card saves the current view under a name (in the browser's local storage) and lists the saved views next
to ten views that recreate the NYC figures of the GeoFlood Studio paper: Figures 4a, 5a-c, 6, 7, 14 (depth and
vulnerability) and 15 (today and 2080). They use the same places, scenarios and layers, framed by eye from the paper's
images, and each comes with a note on what to compare. Because the flood results here come from a different model,
the images resemble the paper's rather than reproduce them, and the notes say what to look for. The ESCR outcomes
agree with the paper's: there, with ESCR, the Con Edison plant stays dry under Sandy at today's sea level and in 2080
(Fig. 15), and the flooding at the Baruch Houses in 2050 is significantly reduced (Fig. 14). Here both stay dry under
Sandy at today's sea level, in 2050 and in 2080; only the 2100 peak (5.35 m) tops the 5.0 m crest. Figures 8 and 9 are left out
because their locations cannot be read from the images. The figure views are listed in `scripts/prepare.py`
(`FIGURES`) and written to the catalog.

![The Fig. 14 view: the Baruch Houses under Sandy with 2050 sea level, without ESCR (left, V3 and V4 water between the towers) and with it (right, dry behind the raised East River Park)](docs/images/paper-figure-14.jpg)

*The Fig. 14 view, picked from the Views menu: without ESCR (left) V3 and V4 water fills the Baruch Houses; with it
(right) the raised East River Park keeps them dry. The menu's note says what the paper's figure shows.*

| | |
| --- | --- |
| ![The animation player stepping through coastal flooding at today's sea level, seen from the south over Lower Manhattan](docs/images/animation.jpg) | ![The pluvial scenario in the flat 2D view over aerial imagery](docs/images/pluvial-2d.jpg) |
| The animation: flood depth every 10 minutes through the night of Sandy at today's sea level, here at 10 PM on 29 October, five hours in. The water already lines the Battery, the Lower East Side and the Brooklyn waterfront | Rain only (Ida-like), in the flat 2D view: water collects in low streets and underpasses across the island rather than along the shore |

<img src="docs/images/point-information.png" alt="Point information at the Baruch Houses in Sandy with 2050 sea level: 2.25 m deep, 0.11 m/s, class V4, drawn over an adult and a child" width="300" align="right">

**Point information.** Clicking the map reads the maximum depth, maximum velocity and vulnerability class at that point
(for both scenarios in the split view) and draws the depth against an adult and a child. The other overlay is a flat
map of the whole region with the point circled. For an animated scenario, a line chart (`autk-plot`) shows the depth
there in every frame, read from the frames COG at that one pixel by range requests (one line per animated side in the
split view); clicking it shows that frame on the maps, and a vertical line follows the frame on screen.
<br clear="right">

**Flood-aware routing.** Pick a start and an end on the map. The green route avoids the streets the scenario floods;
the grey one is the shortest route in dry weather, and the table says how much of each runs through water, how deep and
in which vulnerability class. Streets in V2 and above (cars no longer stable) are closed by default; the menu opens
them up to V3, V4 or none, and the sliders set how much each metre of depth, each m/s of speed and each class adds to
the cost of a metre of street. In the split view each side routes on its own scenario, so the same trip can be compared
with and without ESCR. The ends and the weights are in the URL (`from`, `to`, `rw`).

The streets are OSM's drivable ones (motorway to service roads), split at every OSM node into 28,372 segments (585 km),
each drivable both ways: one-way rules are ignored, as an emergency vehicle may. Tunnels are left out, since the
surface flood says nothing about them, and bridges count as dry. `prepare.py` samples each scenario's maximum depth,
speed and class every 2.5 m along each segment and keeps the maximum; the browser runs Dijkstra on the graph. A
segment's cost is its length × (1 + w_depth·depth + w_speed·speed + w_class·class), infinite when closed. In Sandy
with 2050 sea level, the shortest way from Bellevue Hospital to Grand St at the FDR Drive (3.4 km) runs 3.0 km through
V4 water along the FDR; the flood-aware route takes the avenues inland, 3.9 km with 170 m of V1 water at most 0.24 m
deep.

![The flood-aware route from Bellevue Hospital to Grand St in Sandy with 2050 sea level: the green route keeps to the avenues inland, the grey shortest route runs along the flooded FDR Drive](docs/images/flood-aware-route.jpg)

*Bellevue Hospital (top) to Grand St at the FDR Drive (red point) in Sandy with 2050 sea level. The green route keeps
to the avenues inland; the grey shortest route, under the dark blue water along the FDR, is 3.0 km in V4 water.*

### Buildings at risk

The Buildings at risk card counts the buildings by the worst vulnerability class of the water at their walls, as an
`autk-plot` bar chart linked with the maps' 3D buildings. Click a bar, or drag across bars, and those buildings turn
orange on the maps; point at a building and its bar turns orange, with its class and depth in a tooltip. The
highlighted buildings stay highlighted when the scenario changes, to follow the same buildings from one to the next.
In the split view each side has its chart, over the buildings flooded on either side, so the left chart's V4 bar can be
selected and the right chart shows which classes the same buildings fall in with ESCR (in Sandy with 2050 sea level,
447 of the 1,780 stay dry and all but one of the rest stay V4). The chart's features are the buildings themselves, in the order the maps draw them,
so a selection passes between the chart and the maps as it is.

`prepare.py` rasterizes each footprint onto the model grid and, for each scenario, keeps the maximum depth and the
worst class of the cells it touches and of their neighbours: the model raises building cells, so the water is beside
them. In Sandy with 2050 sea level, 3,361 of the 26,858 buildings get wet, 1,780 of them in V4 water; with ESCR, 2,593
and 1,332.

![Split view over the East Village and the Lower East Side in Sandy with 2050 sea level, without ESCR (left) and with it (right). The 1,780 buildings in V4 water on the left are selected in the left chart and drawn in orange on both maps; the right chart shows where they fall with ESCR, 447 of them dry](docs/images/buildings-at-risk.jpg)

*The V4 bar of the left chart (Sandy, 2050 sea level) is selected: its 1,780 buildings turn orange on both maps, and
the right chart (with ESCR) shows that 447 of them stay dry (the blue part of its Dry bar) and the rest are still V4.*

## Data

GeoFlood Studio's model outputs are not public (the paper offers them from the corresponding author on request), so `scripts/prepare.py` makes illustrative scenarios from open data
with a small flood model, `scripts/flood-sim.jl` (also in C, `scripts/flood-sim.c`). It solves the local-inertial form of the shallow water equations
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
| ESCR | The East River Park and Stuyvesant Cove park polygons from OpenStreetMap, plus the Manhattan shoreline of the East River from Montgomery St to E 25th St, raised to 5.0 m NAVD88. The line is closed at both ends by tie-ins to ground above the crest: 330 m along E 25th St to First Avenue, and 1.7 km inland of the waterfront from Montgomery St to near the Brooklyn Bridge, where the Two Bridges project continues it. Without them the water went around the ends of the wall |

Scenarios (as in GeoFlood Studio's NYC set; Table 4 of the paper):

| Driver | Forcing |
| --- | --- |
| Coastal | The Sandy water levels at the Battery, plus NPCC4 90th percentile sea level rise for 2050 (0.76 m), 2080 (1.47 m) and 2100 (1.91 m), each with and without ESCR |
| Pluvial | Ida-like rain on the grid (peak hour 3.15 in, the Central Park record; the other hours approximate the event), minus a 1.75 in/h drainage sink, with a constant harbor level |
| Compound | Sandy surge with the Ida rain at its peak and no drainage (illustrative, as in the paper), at current sea level and with the 2050, 2080 and 2100 rises (as on GeoFlood Studio's site; the paper's Table 4 gives no sea level rise for it), each with and without ESCR |

Vulnerability classes combine the maximum depth D (m) and the maximum velocity V (m/s). They use the stability curves of
Milanesi, Pilotti & Ranzi (2015) for people, in the form GeoFlood Studio's site prints them
([background page](https://geofloodstudio.cusp.nyu.edu/background)); the paper names the curves but does not print
them:

    h_adults(V)   = min(1.4, 2.809 / (V + 1.102) − 0.416)
    h_children(V) = min(1.0, 1.565 / (V + 0.884) − 0.275)

| Class | Meaning | Here |
| --- | --- | --- |
| V1 | People are safe and cars are stable | D ≤ h_children(V), and cars stable: D ≤ 0.3 m, V ≤ 2 m/s, D·V ≤ 0.3 m²/s |
| V2 | Safe for children's lives, not for people in cars | D ≤ h_children(V), cars not stable |
| V3 | Children's lives are in danger | h_children(V) < D ≤ h_adults(V) |
| V4 | Adults' lives are in danger | D > h_adults(V) |

The paper cites Milanesi & Pilotti (2020) for the stability of vehicles but prints no limit, nor does the site, so the
limit for cars is the ARR (2019) limit for small cars. The site
also prints a velocity limit that depends on street slope; it is not applied, because how it enters the classes is not
stated. Checked against 63 points read from the site's own rasters, these rules give the site's class at 59. The four
misses are two points exactly at the 1.0 m child limit and two shallow points that the site counts as V1 (cars stable)
and ARR does not. `--vulnerability arr` gives the earlier classes, from the ARR (2019) combined hazard thresholds alone
(V1 as above; V2 D ≤ 0.5 m, V ≤ 2 m/s, D·V ≤ 0.6 m²/s; V3 D ≤ 1.2 m, same V and D·V; V4 otherwise); they match 49 of
the 63 points.

Generated files are not in git: `data-raw/` (downloads and model runs) and `public/data/*.tif`, `buildings.geojson`,
`routing/`, `exposure/` (one file per scenario: each building's class and depth, one byte each).
`scenarios.json`, `escr.geojson` and `escr-wall.geojson` (the wall and its tie-ins, drawn in red) are.

## The flood simulator

The model exists twice, with the same inputs and outputs: `scripts/flood-sim.jl` in Julia, multithreaded, and
`scripts/flood-sim.c`, a single C file with no dependencies beyond the C library. `prepare.py` uses the Julia version
when `julia` is installed and the C one otherwise (`--solver c` or `--solver julia` chooses). The two agree to float
rounding: on the full rain scenario (1120 × 1600 cells, 8 hours, 55,025 steps) 99.9% of the maximum depths match within
0.6 mm, and the flooded area to 0.0001 km². On an Apple M5 (4 performance and 6 efficiency cores), two simulated hours
of that scenario take 136 s in C, 157 s in Julia on one thread and 77 s in Julia on four threads (`--threads=auto`
picks the performance cores). Using all ten cores is slower: each step waits for the rows given to the efficiency
cores. The model moves water across a grid of
cells: each time step it computes the flow across every cell face from the difference in water surface between the two
cells, slowed by bed friction (Manning's n), then updates each cell's depth from what flows in and out, plus rain and
minus drainage. The time step adapts to the deepest water so that the scheme stays stable. Cells marked as open water
are not simulated; their level is set from a time series, which is how the storm surge enters.

### What goes in

The simulator reads one config file of `key value` lines; the grids are raw binary files (`nx × ny` values, row 0 at
the north, no header) and the time series are text files.

| Key | Contents | Here, from `prepare.py` |
| --- | --- | --- |
| `nx`, `ny`, `dx` | Grid columns, rows and cell size (m) | 1120 × 1600 cells of 5 m: x 582000–587600, y 4505200–4513200 in UTM 18N, the Battery to about 58th Street |
| `dem` | float32 ground elevation (m) | The USGS 3DEP 1 m DEM averaged to 5 m, NAVD88. Buildings are raised by 30 m so water flows around them; with ESCR, the parks, a two-cell shoreline wall and its tie-ins are raised to 5.0 m. Land pits are filled to −1 m |
| `sea` | uint8, 1 = open water | Cells below −0.5 m (the DEM's flattened rivers) or without data, connected to the grid edge; their bed is set to −3 m |
| `t0`, `t1` | Simulated span (s) | 21:00 to 05:00 UTC, 29–30 October 2012, as seconds from 29 October 00:00 UTC |
| `level` | `time level` lines (s, m), linearly interpolated: the open-water level | Coastal and compound: the 6-minute NOAA water level at the Battery during Sandy (peak 3.44 m NAVD88 at 01:24 UTC), plus 0.76, 1.47 or 1.91 m of sea level rise. Pluvial: a constant 0.6 m |
| `rain` | `time mm_per_hour` lines, a step function (optional) | Pluvial and compound: six hours of Ida-like rain, 0.3, 1.0, 3.15, 1.6, 0.6 and 0.2 in/h, from 22:00 UTC |
| `sink` | Drainage removed from wet land cells (mm/h, optional) | Pluvial: 1.75 in/h (44.45 mm/h), the city's sewer design rate. Compound: none |
| `roof` | uint8, 1 = building (optional) | OSM footprints by cell center: rain on roofs goes to the sewer, not the street |
| `init` | float32 initial depth (m, optional) | Still water at the first boundary level on low land already connected to open water |
| `manning` | Manning's n | 0.035 everywhere |
| `frame_every` | Seconds between saved depth frames, 0 for none | 600 for the animated scenarios |
| `out` | Output prefix | `data-raw/runs/<scenario id>` |

### What comes out

Raw float32 grids of the same size: `<out>.hmax` (maximum depth, m), `<out>.vmax` (maximum speed where the water is at
least 10 cm deep, m/s), `<out>.tmax` (time of the maximum depth, s) and, with `frame_every`, `<out>.frames` (the depth
grids one after another, the first at `t0`, before any step). The maxima start from the initial water, so a cell that
starts wet and drains peaks at time zero. `prepare.py` turns them into the viewer's COGs: depth, velocity and the vulnerability class
for each scenario, and the frames as bands of a second COG.

### Running it

`npm run prepare-data` (that is, `uv run scripts/prepare.py`) compiles the simulator if needed, downloads the
inputs, builds the grids, runs every scenario, writes the COGs and updates `public/data/scenarios.json`. It needs
[uv](https://docs.astral.sh/uv/), GDAL (`brew install gdal`), Julia (or a C compiler) and network access. uv makes a
`.venv` with NumPy and GDAL's Python bindings from `pyproject.toml` on the first run. The bindings compile against the
installed GDAL and must match its version, so after `brew upgrade gdal` set the `gdal==` pin in `pyproject.toml` to
`gdal-config --version` and run `uv sync`. Each step is skipped when
its output exists. Runs go in parallel; with Julia each run also uses its share of the cores as threads.

    uv run scripts/prepare.py --jobs 8               # every scenario, 8 runs at once
    uv run scripts/prepare.py --only=2080            # scenarios whose id contains "2080"
    uv run scripts/prepare.py --only=pluvial --force # run again, ignoring earlier results
    uv run scripts/prepare.py --keep-inputs          # also keep each run's grids, to run the simulator by hand

Each finished run records, in `data-raw/runs/<id>.stamp`, a hash of the model's source and of its inputs. A run made
by another version of the model or from other inputs is made again, and the C executable is compiled again when
`flood-sim.c` changes. To change one scenario by hand, keep its inputs, edit its config, run the simulator, and rebuild
the COGs from that run with `--accept-runs`, which takes complete runs as they are:

    uv run scripts/prepare.py --keep-inputs --only=nyc-pluvial-current
    $EDITOR data-raw/runs/nyc-pluvial-current.cfg     # for example: manning 0.02, or another rain file
    julia --threads=auto scripts/flood-sim.jl data-raw/runs/nyc-pluvial-current.cfg
    # or: cc -O3 -o scripts/flood-sim scripts/flood-sim.c -lm && scripts/flood-sim data-raw/runs/nyc-pluvial-current.cfg
    uv run scripts/prepare.py --only=nyc-pluvial-current --accept-runs

The simulator also runs on its own. This makes a 1 km × 500 m beach that rises 1 m every 100 m, with a building on it,
and raises the sea to 2 m over an hour; it runs in about a second:

```python
import numpy as np
nx, ny = 200, 100                                        # 5 m cells
x = np.arange(nx) * 5.0
z = np.tile(-2 + x / 100, (ny, 1)).astype(np.float32)    # ground: -2 m at the left edge, +8 m at the right
z[40:60, 120:140] += 10                                  # a building
sea = np.repeat((x < 100)[None, :], ny, 0).astype(np.uint8)  # open water: the first 100 m
z.tofile('toy.dem'); sea.tofile('toy.sea')
open('toy.level', 'w').write('0 0\n3600 2.0\n7200 0\n')  # the sea rises to 2 m in an hour, then falls
open('toy.cfg', 'w').write('nx 200\nny 100\ndx 5\ndem toy.dem\nsea toy.sea\nt0 0\nt1 7200\n'
                           'level toy.level\nmanning 0.035\nframe_every 0\nout toy\n')
```

    julia scripts/flood-sim.jl toy.cfg               # or scripts/flood-sim toy.cfg
    uv run python -c "import numpy as np; h = np.fromfile('toy.hmax', np.float32).reshape(100, 200); print(h.max(axis=0)[::20].round(2))"

It prints the deepest water every 100 m from the left edge (`[0. 3. 2.01 1.02 0.04 0. ...]`: open water is reported
as 0). The flood reaches about 395 m inland, where the ground is just under 2 m.

### Adding model outputs

The viewer only reads the catalog. To show other model results, for example GeoFlood Studio's HEC-RAS runs, write each
scenario as a COG with three float bands (maximum depth in m, maximum velocity in m/s, vulnerability class 1-4; NaN where
dry), put it in `public/data` (or any server that allows range requests and CORS), and add an entry:

```json
{ "id": "nyc-coastal-2080-escr", "driver": "coastal", "slr": "2080", "escr": true, "file": "nyc-coastal-2080-escr.tif",
  "frames": { "file": "nyc-coastal-2080-frames.tif", "count": 48, "every": 600, "start": "2012-10-29T21:00Z" } }
```

`frames` is optional: a COG whose bands are depth at successive times. `routing` is optional too: the flood along the
region's street graph (`streets` in the region; formats at the top of the routing section of `scripts/prepare.py`).
Without it a scenario shows only the shortest route. A new region is a new entry in `regions`, with its view,
locations and scenarios.

## Files

| File | Role |
| --- | --- |
| `main.ts` | Startup, the scenario controls, the split view, the animation, the summary, and views in the URL |
| `src/pane.ts` | One map: imagery, terrain, buildings and their highlights, the protection outline, a scenario's COGs with their GPU color styles, the route and the inspected point. The only module that calls `autk-map` |
| `src/catalog.ts` | Catalog types, the variables and their bands, and how a choice of driver, sea level and protection finds its scenario |
| `src/point-card.ts` | The point information card: values at a clicked point in each pane, the human-depth figure or a flat overview map |
| `src/route-card.ts` | The routing card: picking the ends, loading the street data, drawing the routes and their tables |
| `src/risk-card.ts` | The buildings-at-risk card: an `autk-plot` bar chart per pane, linked with the maps' buildings |
| `src/depth-chart.ts` | Depth over time at the inspected point: an `autk-plot` line chart that shows the clicked frame |
| `src/page.ts` | DOM helpers, and the `App` interface through which the cards reach the panes |
| `src/frames.ts` | Which bands of the frames COG are read together |
| `src/styles.ts` | Color stops and legends for depth, velocity and the vulnerability classes |
| `src/human.ts` | The human-depth figure (adult 1.8 m, child 1.1 m) |
| `src/routing.ts` | Flood-aware routing: the street graph, edge costs, Dijkstra and route summaries |
| `src/state.ts` | The view as an `autk-ui` state model (scenarios, layers, frame, camera, point, route), its fields' URL form, and comparing views |
| `src/views.ts` | Views saved in the browser |
| `scripts/prepare.py` | Downloads, model grid, runs, COGs, the street graph and its flood per scenario, each building's flood per scenario, and `scenarios.json` |
| `scripts/flood-sim.jl` | The local-inertial flood model, in Julia (multithreaded) |
| `scripts/flood-sim.c` | The same model in C |
| `tests/` | Node tests of the modules above |

## License and acknowledgements

MIT (see `LICENSE`). Copyright (c) 2026 Claudio Silva and New York University. Developed by the OSCUR team at
[VIDA-NYU](https://github.com/VIDA-NYU).

This work was done as part of [OSCUR](https://oscur.org/), the Open-Source Cyberinfrastructure for Urban Computing
project, supported by the National Science Foundation under Awards
[#2411221](https://www.nsf.gov/awardsearch/show-award/?AWD_ID=2411221),
[#2411222](https://www.nsf.gov/awardsearch/show-award/?AWD_ID=2411222) and
[#2411223](https://www.nsf.gov/awardsearch/show-award/?AWD_ID=2411223). Any opinions, findings, and conclusions or
recommendations expressed in this material are those of the authors and do not necessarily reflect the views of the
National Science Foundation.

<a href="https://oscur.org/"><img src="docs/images/oscur-logo-gray.png" alt="OSCUR: Open-Source Cyberinfrastructure for Urban Computing" width="220"></a>
