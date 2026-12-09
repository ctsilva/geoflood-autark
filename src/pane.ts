// One map: basemap, terrain, buildings, the protection outline, and the flood raster of one scenario. The split view
// is two panes whose cameras follow each other (autk-map's layer swipe clips layers only on the flat map, and the
// comparison should work in 3D).
import { AutkMap, MapRuntimeEvent, TERRAIN_TILE_SOURCES, TILE_SOURCES, createCogTileSource } from '@urban-toolkit/autk-map';
import type { CustomTileSource, MapView } from '@urban-toolkit/autk-map';
import type { FeatureCollection, Geometry } from 'geojson';
import type { Region, Scenario, Variable } from './catalog';
import { ALPHA, OVER_ALPHA, colorStyle } from './styles';
import { frameChunk } from './frames';

export type Mode = '3d' | '2d';

/** How long a new flood layer may take to load before the old one is removed anyway. */
const SWAP_WAIT_MS = 2500;
const PROTECTION = 'protection';
const WALL = 'protection-wall';
const BUILDINGS = 'buildings';
const BASEMAP = 'basemap';
const ROUTE_SHORTEST = 'route-shortest';
const ROUTE = 'route';
const ROUTE_START = 'route-start';
const ROUTE_END = 'route-end';

/** COG sources are opened once per file (or chunk of frame bands) and shared by the panes. */
const sources = new Map<string, Promise<CustomTileSource>>();
export function cogSource(file: string, bands?: number[]): Promise<CustomTileSource> {
  const key = sourceKey(file, bands);
  let source = sources.get(key);
  if (!source) {
    source = createCogTileSource({
      attribution: 'Flood model: illustrative local-inertial runs on USGS 3DEP and NOAA data',
      files: [{ url: `/data/${file}`, ...(bands === undefined ? {} : { bands }) }],
      sampling: 'nearest',
      maxZoom: 18,
    });
    source.catch(() => sources.delete(key));
    sources.set(key, source);
  }
  return source;
}

function sourceKey(file: string, bands?: number[]) {
  return bands === undefined ? file : `${file}#${bands.join(',')}`;
}

const geojson = new Map<string, Promise<FeatureCollection<Geometry>>>();
function fetchGeojson(file: string) {
  let data = geojson.get(file);
  if (!data) {
    data = fetch(`/data/${file}`).then(r => {
      if (!r.ok) throw new Error(`Missing /data/${file}`);
      return r.json();
    });
    geojson.set(file, data);
  }
  return data;
}

export interface Shown { scenario: Scenario; layers: Variable[]; frame: number | null }

const BAND: Record<Variable, number> = { depth: 0, velocity: 1, vulnerability: 2 };

export class Pane {
  readonly map: AutkMap;
  shown: Shown | null = null;
  mode: Mode = '3d';
  private region: Region | null = null;
  private request = 0;
  private protectionShown = false;
  /**
   * The newest flood layers, bottom first (one per variable shown, all from the same COG), and every flood layer
   * still loaded: older ones are removed once the newest have their tiles.
   */
  private flood: string[] = [];
  /** The source of the newest flood layers, and the band on screen while animating (the frame within a chunk). */
  private floodSource: string | null = null;
  private band = 0;
  private floods: string[] = [];
  private floodCount = 0;

  constructor(readonly canvas: HTMLCanvasElement) {
    this.map = new AutkMap(canvas, { crs: 'EPSG:3857', showUi: false });
  }

  /** Start the map at `view`, or at the region's default view. */
  async init(region: Region, mode: Mode, view?: MapView) {
    await this.map.init();
    if (!this.map.isInitialized) throw new Error('This page needs a browser with WebGPU (a recent Chrome or Edge).');
    this.region = region;
    this.mode = mode;
    const [lon, lat] = region.view.center;
    this.map.setView(view ?? { center: { longitude: lon, latitude: lat }, zoom: region.view.zoom,
      pitch: mode === '3d' ? region.view.pitch : 0, bearing: mode === '3d' ? region.view.bearing : 0 });
    this.map.loadTiles(BASEMAP, { source: TILE_SOURCES.esriWorldImagery });
    if (mode === '3d') this.map.loadTerrain({ source: TERRAIN_TILE_SOURCES.awsTerrarium });
    if (region.buildings) {
      const buildings = await fetchGeojson(region.buildings);
      this.map.loadCollection(BUILDINGS, { collection: buildings, sourceCrs: 'EPSG:4326', type: 'buildings' });
      this.map.updateRenderInfo(BUILDINGS, { renderInfo: { color: { r: 226, g: 222, b: 214, alpha: 1 }, opacity: 1 } });
    }
    this.map.draw();
  }

  /** Switch between the 3D view (terrain and tilted camera) and the flat 2D map. */
  setMode(mode: Mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    const view = this.map.getView();
    if (mode === '3d') this.map.loadTerrain({ source: TERRAIN_TILE_SOURCES.awsTerrarium });
    else this.map.removeTerrain();
    if (view) this.map.setView({ ...view, pitch: mode === '3d' ? (this.region?.view.pitch ?? 50) : 0, bearing: mode === '3d' ? view.bearing : 0 });
  }

  /**
   * Show a scenario's layers (bottom first), or one depth frame of its animation. Resolves once the new tiles are
   * loaded. Other layers of the same scenario, as many as before, or another frame of the same chunk, only recolor the
   * layers on screen; layers above the lowest are drawn partly transparent.
   */
  async show(scenario: Scenario, layers: Variable[], frame: number | null = null) {
    const mine = ++this.request;
    const animating = frame !== null && !!scenario.frames;
    const file = animating ? scenario.frames!.file : scenario.file;
    const chunk = animating ? frameChunk(frame!, scenario.frames!.count) : null;
    const drawn: Variable[] = animating ? ['depth'] : layers;
    const bands = drawn.map(v => chunk ? chunk.index : BAND[v]);
    const styles = drawn.map((v, i) => colorStyle(v, bands[i], i === 0 ? ALPHA : OVER_ALPHA));
    const key = sourceKey(file, chunk?.bands);
    this.shown = { scenario, layers: drawn, frame: animating ? frame : null };
    void this.showProtection(scenario.escr);
    let ids = this.flood;
    if (ids.length === drawn.length && key === this.floodSource) {
      ids.forEach((id, i) => this.map.setRasterColorStyle(id, styles[i]));
      this.band = bands[0];
    } else {
      const source = await cogSource(file, chunk?.bands);
      if (mine !== this.request) return;
      ids = styles.map(style => {
        const id = `flood-${++this.floodCount}`;
        this.map.loadTiles(id, { source, colorStyle: style, maxCachedBytes: 128 * 2 ** 20 });
        return id;
      });
      this.flood = ids;
      this.floodSource = key;
      this.band = bands[0];
      this.floods.push(...ids);
    }
    await Promise.all(ids.map(id => this.loaded(id)));
    // Older layers stay on screen until the newest have their tiles, so switching does not flash the bare map.
    if (mine !== this.request) return;
    for (const old of this.floods) if (!ids.includes(old)) this.map.removeLayer(old);
    this.floods = [...ids];
  }

  /** Wait until a tile layer has no pending tiles, or SWAP_WAIT_MS. */
  private async loaded(id: string) {
    const start = performance.now();
    await new Promise(r => requestAnimationFrame(r));
    while (performance.now() - start < SWAP_WAIT_MS) {
      const stats = this.map.getTileStats(id);
      if (!stats || stats.idle) return;
      await new Promise(r => setTimeout(r, 40));
    }
  }

  /** The protective infrastructure: the raised parks in green and the wall with its tie-ins in red, as in the paper. */
  private async showProtection(on: boolean) {
    const region = this.region;
    if (on === this.protectionShown || !region?.protection) return;
    this.protectionShown = on;
    if (!on) {
      this.map.removeLayer(PROTECTION);
      if (region.wall) this.map.removeLayer(WALL);
      return;
    }
    const [parks, wall] = await Promise.all([fetchGeojson(region.protection), region.wall ? fetchGeojson(region.wall) : null]);
    if (!this.protectionShown) return; // turned off while loading
    this.map.loadCollection(PROTECTION, { collection: parks, sourceCrs: 'EPSG:4326', type: 'polygons' });
    this.map.updateRenderInfo(PROTECTION, { renderInfo: { color: { r: 46, g: 160, b: 67, alpha: 1 }, opacity: 0.55,
      strokeColor: { r: 30, g: 110, b: 45, alpha: 1 }, borderWidth: 1, showBorders: true } });
    if (wall) {
      this.map.loadCollection(WALL, { collection: wall, sourceCrs: 'EPSG:4326', type: 'polygons' });
      this.map.updateRenderInfo(WALL, { renderInfo: { color: { r: 210, g: 35, b: 35, alpha: 1 }, opacity: 0.95,
        strokeColor: { r: 210, g: 35, b: 35, alpha: 1 }, borderWidth: 2, showBorders: true } });
    }
  }

  /**
   * The values at a canvas position: depth, velocity and class, or while animating only the depth of the frame on
   * screen; null where dry or outside the data.
   */
  async identify(x: number, y: number): Promise<(number | null)[] | null> {
    if (!this.shown || !this.flood.length) return null;
    const result = await this.map.identifyRasterTile(this.flood[0], x, y);
    if (!result) return null;
    return this.shown.frame !== null ? [result[this.band] ?? null] : [...result];
  }

  /** The longitude and latitude under a canvas position, from the map's own picking. */
  lonLatAt(x: number, y: number): [number, number] | null {
    return this.map.screenToLonLat(x, y);
  }

  /**
   * Draw a route: the flood-aware one in green over the shortest dry-weather one in grey (either may be missing), the
   * start as a green point and the end as a red one. Anything drawn before is replaced; call with nothing to clear.
   */
  showRoute(route?: FeatureCollection<Geometry> | null, shortest?: FeatureCollection<Geometry> | null,
            start?: [number, number] | null, end?: [number, number] | null) {
    for (const id of [ROUTE_SHORTEST, ROUTE, ROUTE_START, ROUTE_END]) {
      try { this.map.removeLayer(id); } catch { /* not drawn */ }
    }
    const line = (id: string, collection: FeatureCollection<Geometry>, color: { r: number; g: number; b: number }, width: number) => {
      this.map.loadCollection(id, { collection, sourceCrs: 'EPSG:4326', type: 'polylines' });
      this.map.updateRenderInfo(id, { renderInfo: { color: { ...color, alpha: 1 }, opacity: 0.95, polylinesWidth: width, sizeUnits: 'pixels' } });
    };
    const point = (id: string, at: [number, number], color: { r: number; g: number; b: number }) => {
      const collection: FeatureCollection<Geometry> = { type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: at } }] };
      this.map.loadCollection(id, { collection, sourceCrs: 'EPSG:4326', type: 'points' });
      this.map.updateRenderInfo(id, { renderInfo: { color: { ...color, alpha: 1 }, opacity: 1, pointSize: 7, sizeUnits: 'pixels',
        strokeColor: { r: 255, g: 255, b: 255, alpha: 1 }, pointStrokeWidth: 2 } });
    };
    if (shortest) line(ROUTE_SHORTEST, shortest, { r: 70, g: 70, b: 70 }, 3);
    if (route) line(ROUTE, route, { r: 22, g: 163, b: 74 }, 6);
    if (start) point(ROUTE_START, start, { r: 22, g: 163, b: 74 });
    if (end) point(ROUTE_END, end, { r: 210, g: 35, b: 35 });
  }

  getView(): MapView | null { return this.map.getView(); }
  setView(view: MapView) { this.map.setView(view); }
  onUserView(listener: (view: MapView) => void) {
    this.map.events.on(MapRuntimeEvent.VIEW_CHANGE, ({ source }) => {
      if (source !== 'user') return;
      const view = this.map.getView();
      if (view) listener(view);
    });
  }

  destroy() { this.map.destroy(); }
}
