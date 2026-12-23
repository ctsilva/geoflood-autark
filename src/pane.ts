// Everything that talks to Autark is in this file: the rest of the app works with scenarios, longitudes and
// latitudes, and never with layers or pixels.
//
// A Pane is one map of one scenario: aerial imagery, terrain, extruded buildings, the protective infrastructure, the
// scenario's flood layers and a route. The split view is two Panes whose cameras follow each other. (autk-map's layer
// swipe would clip layers within one map, but only on the flat map, and the comparison should work in 3D.)
//
// The Autark calls, in the order a Pane makes them:
//   new AutkMap, init, setView                          a WebGPU map in Web Mercator
//   loadTiles(TILE_SOURCES...), loadTerrain             imagery and terrain from public tile servers
//   loadCollection(type 'buildings'), updateRenderInfo  OSM footprints extruded to their heights
//   createCogTileSource, loadTiles({ colorStyle })      a flood COG read by HTTP range requests and colored on the GPU
//   setRasterColorStyle                                 recolor a layer (another variable, the next animation frame)
//   the COG source's identify                           the values under a point, without a map
//   screenToLonLat                                      the point under the pointer
//   style.setHighlightColor, setSelection, setTooltip,
//   events.on(HOVER)                                    buildings linked to the buildings-at-risk chart
//   getView, flyTo, events.on(CAMERA)                   camera
import { AutkMap, MapEvent, TERRAIN_TILE_SOURCES, TILE_SOURCES, createCogTileSource } from '@urban-toolkit/autk-map';
import { EARTH_RADIUS } from '@urban-toolkit/autk-core';
import type { AutkId } from '@urban-toolkit/autk-core';
import type { CogTileSource, MapView } from '@urban-toolkit/autk-map';
import type { FeatureCollection, Geometry } from 'geojson';
import { BAND } from './catalog';
import type { Display, Region, Scenario, Variable } from './catalog';
import { ALPHA, OVER_ALPHA, colorStyle } from './styles';
import { frameChunk } from './frames';
import type { LonLat } from './state';

export type Mode = '3d' | '2d';
type RGB = { r: number; g: number; b: number };

/** How long a new flood layer may take to load before the layer it replaces is removed anyway. */
const SWAP_WAIT_MS = 2500;
/** Flood tiles kept in memory per layer: about 128 MB for a chunk of animation frames. */
const FLOOD_TILES = 85;
const BASEMAP = TILE_SOURCES.esriWorldImagery;
const HIGHLIGHT = '#f97316';
const TERRAIN = TERRAIN_TILE_SOURCES.awsTerrarium;

const GREEN: RGB = { r: 22, g: 163, b: 74 };
const RED: RGB = { r: 210, g: 35, b: 35 };
const opaque = (c: RGB) => ({ ...c, alpha: 1 });

/** Layer ids. Flood layers are numbered (flood-1, flood-2, ...) because a new one loads while the old one shows. */
const LAYER = {
  basemap: 'basemap',
  buildings: 'buildings',
  parks: 'protection',
  wall: 'protection-wall',
  shortest: 'route-shortest',
  route: 'route',
  start: 'route-start',
  end: 'route-end',
  marker: 'marker',
} as const;

/** The region's default camera: tilted in 3D, straight down in 2D. */
export function regionView(region: Region, mode: Mode): MapView {
  const v = region.view;
  return { center: { longitude: v.center[0], latitude: v.center[1] }, zoom: v.zoom,
    pitch: mode === '3d' ? v.pitch : 0, bearing: mode === '3d' ? v.bearing : 0 };
}

export class Pane {
  readonly map: AutkMap;
  private region: Region | null = null;
  private mode: Mode = '3d';
  /** Whether the flood layers show an animation frame (only its depth band) or the scenario's maxima. */
  private animating = false;
  /** Counts show() calls, so a slow call that was overtaken does not undo a newer one. */
  private request = 0;
  private protectionShown = false;
  /** The newest flood layers (one per variable, bottom first), the source key they read, and the band they show. */
  private flood: string[] = [];
  private floodSource: string | null = null;
  private floodBand = 0;
  private floodCog: CogTileSource | null = null;
  /** Every flood layer on the map: the newest, and older ones that stay until the newest have their tiles. */
  private floodLayers: string[] = [];
  private floodCount = 0;
  /** Sizes in screen pixels, by layer: Autark's sizes are in map units, so they follow the zoom. */
  private pixelSizes = new Map<string, { polylinesWidth: number } | { pointSize: number }>();
  private errorListener: ((message: string) => void) | null = null;

  constructor(readonly canvas: HTMLCanvasElement) {
    this.map = new AutkMap(canvas, { crs: 'EPSG:3857', showUi: false });
  }

  /** Start the map at `view`, or at the region's default view. */
  async init(region: Region, mode: Mode, view?: MapView) {
    await this.map.init();
    this.region = region;
    this.mode = mode;
    this.map.setView(view ?? regionView(region, mode));
    this.map.events.on(MapEvent.CAMERA, () => { for (const id of this.pixelSizes.keys()) this.resize(id); });
    // Highlighted buildings in orange, apart from the blues of the flood.
    this.map.style.setHighlightColor(HIGHLIGHT);
    this.map.loadTiles(LAYER.basemap, { source: BASEMAP });
    if (mode === '3d') this.map.loadTerrain({ source: TERRAIN });
    if (region.buildings) {
      const collection = await fetchGeojson(region.buildings);
      // The charts and exposure files number the buildings by their place in the file.
      collection.features.forEach((feature, i) => Object.assign(feature, { autkId: i }));
      this.map.loadCollection(LAYER.buildings, { collection, sourceCrs: 'EPSG:4326', type: 'buildings' });
      this.map.updateRenderInfo(LAYER.buildings, { renderInfo: { color: { r: 226, g: 222, b: 214, alpha: 1 }, opacity: 1 } });
    }
    this.map.draw();
  }

  /** Switch between the 3D view (terrain, tilted camera) and the flat 2D map. */
  setMode(mode: Mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    if (mode === '3d') this.map.loadTerrain({ source: TERRAIN });
    else this.map.removeTerrain();
    const view = this.map.getView();
    if (view) this.map.setView({ ...view, pitch: mode === '3d' ? (this.region?.view.pitch ?? 50) : 0, bearing: mode === '3d' ? view.bearing : 0 });
  }

  /**
   * Show a scenario's layers (bottom first), or one depth frame of its animation (see display() in catalog.ts), and
   * resolve once the new tiles are in. When only the colors change (another variable from the same COG, or another
   * frame of the same chunk), the layers on screen are recolored on the GPU and nothing is fetched. Layers above the
   * lowest are partly transparent.
   */
  async show({ scenario, layers, frame }: Display) {
    const mine = ++this.request;
    this.animating = frame !== null;   // display() gives a frame only to a scenario that has frames
    const file = this.animating ? scenario.frames!.file : scenario.file;
    const chunk = this.animating ? frameChunk(frame!, scenario.frames!.count) : null;
    const drawn: readonly Variable[] = this.animating ? ['depth'] : layers;
    const bands = drawn.map(v => chunk ? chunk.index : BAND[v]);
    const styles = drawn.map((v, i) => colorStyle(v, bands[i], i === 0 ? ALPHA : OVER_ALPHA));
    const key = sourceKey(file, chunk?.bands);
    this.floodBand = bands[0];
    void this.showProtection(scenario.escr);

    if (this.flood.length === drawn.length && key === this.floodSource) {
      this.flood.forEach((id, i) => this.map.setRasterColorStyle(id, styles[i]));
    } else {
      let source: CogTileSource;
      try {
        source = await cogSource(file, chunk?.bands);
      } catch (error) {
        this.errorListener?.(`${file}: ${error instanceof Error ? error.message : error}`);
        return;
      }
      if (mine !== this.request) return;
      this.floodCog = source;
      this.flood = styles.map(colorStyle => {
        const id = `flood-${++this.floodCount}`;
        this.map.loadTiles(id, { source, colorStyle, maxCachedTiles: FLOOD_TILES });
        return id;
      });
      this.floodSource = key;
      this.floodLayers.push(...this.flood);
    }
    const newest = this.flood;
    await Promise.all(newest.map(id => this.tilesIn(id)));
    // Older layers stay on screen until the newest have their tiles, so a switch never flashes the bare map.
    if (mine !== this.request) return;
    for (const old of this.floodLayers) if (!newest.includes(old)) this.map.removeLayer(old);
    this.floodLayers = [...newest];
  }

  /**
   * The flood at a point: maximum depth (m), velocity (m/s) and class (1-4), or while animating only the depth of the
   * frame on screen. A value is null where dry; the result is null when the point is outside the data or the view.
   */
  async valuesAt([lon, lat]: LonLat): Promise<(number | null)[] | null> {
    const values = await this.floodCog?.identify(lon, lat);
    if (!values) return null;
    return this.animating ? [values[this.floodBand] ?? null] : [...values];
  }

  /** The longitude and latitude under a canvas position (on the terrain in 3D), or null for the sky. */
  lonLatAt(x: number, y: number): LonLat | null {
    return this.map.screenToLonLat(x, y);
  }

  /** Circle the inspected point in green, or clear the marker. */
  markPoint(point: LonLat | null) {
    outline(this.map, point, 9, { r: 20, g: 180, b: 60 });
  }

  /**
   * Draw a route: the flood-aware one in green over the shortest dry-weather one in grey (either may be missing), the
   * start as a green point and the end as a red one. Replaces what was drawn before; call with nothing to clear.
   */
  showRoute(route?: FeatureCollection | null, shortest?: FeatureCollection | null, start?: LonLat | null, end?: LonLat | null) {
    for (const id of [LAYER.shortest, LAYER.route, LAYER.start, LAYER.end]) { this.map.removeLayer(id); this.pixelSizes.delete(id); }
    const line = (id: string, collection: FeatureCollection, color: RGB, width: number) => {
      this.map.loadCollection(id, { collection, sourceCrs: 'EPSG:4326', type: 'polylines' });
      this.map.updateRenderInfo(id, { renderInfo: { color: opaque(color), opacity: 0.95 } });
      this.pixelSizes.set(id, { polylinesWidth: width });
      this.resize(id);
    };
    const point = (id: string, at: LonLat, color: RGB) => {
      const collection: FeatureCollection = { type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [...at] } }] };
      this.map.loadCollection(id, { collection, sourceCrs: 'EPSG:4326', type: 'points' });
      this.map.updateRenderInfo(id, { renderInfo: { color: opaque(color), opacity: 1 } });
      this.pixelSizes.set(id, { pointSize: 7 });
      this.resize(id);
    };
    if (shortest) line(LAYER.shortest, shortest, { r: 70, g: 70, b: 70 }, 3);
    if (route) line(LAYER.route, route, GREEN, 6);
    if (start) point(LAYER.start, start, GREEN);
    if (end) point(LAYER.end, end, RED);
  }

  // ---------- buildings ----------

  /** Highlight buildings, by their index in the region's buildings file; [] clears. */
  selectBuildings(ids: number[]) {
    this.map.setSelection(LAYER.buildings, ids as AutkId[]);
  }

  /**
   * Follow the building under the pointer: `listener` gets its index, or null when the pointer leaves the buildings,
   * and `describe` gives the text of its tooltip.
   */
  onBuildingHover(listener: (id: number | null) => void, describe: (id: number) => string | null) {
    this.map.updateRenderInfo(LAYER.buildings, { isHover: true });
    this.map.setTooltip(LAYER.buildings, describe);
    this.map.events.on(MapEvent.HOVER, ({ layerId, selection, source }) => {
      if (layerId === LAYER.buildings && source !== 'api') listener(selection[0] ?? null);
    });
  }

  // ---------- camera and events ----------

  getView(): MapView | null { return this.map.getView(); }
  setView(view: MapView) { this.map.setView(view); }
  /** Animate the camera to a view; resolves when it arrives. */
  flyTo(view: MapView): Promise<void> { return this.map.flyTo(view); }

  /** Called with the new view whenever the user moves the camera (not when the app does). */
  onUserView(listener: (view: MapView) => void) {
    this.map.events.on(MapEvent.CAMERA, ({ source }) => {
      const view = source === 'pointer' ? this.map.getView() : null;
      if (view) listener(view);
    });
  }

  /** Called with the canvas position of each click (not of a drag). */
  onClick(listener: (x: number, y: number) => void) {
    // The map keeps pointer events to itself, except from listeners on the window; `click` also follows a drag.
    let down = [0, 0];
    window.addEventListener('pointerdown', event => { down = [event.clientX, event.clientY]; }, { capture: true });
    this.canvas.addEventListener('click', event => {
      if (Math.hypot(event.clientX - down[0], event.clientY - down[1]) < 4) listener(event.offsetX, event.offsetY);
    });
  }

  /** Called when a layer fails to load, such as a missing COG. */
  onError(listener: (message: string) => void) {
    this.errorListener = listener;
  }

  setCursor(cursor: string) { this.canvas.style.cursor = cursor; }

  destroy() { this.map.destroy(); }

  // ---------- internals ----------

  /** Give a layer its size in screen pixels at the current zoom. */
  private resize(id: string) {
    const zoom = this.map.getView()?.zoom;
    if (zoom === undefined) return;
    const metersPerPixel = 2 * Math.PI * EARTH_RADIUS / (256 * 2 ** zoom);
    const size = Object.entries(this.pixelSizes.get(id)!).map(([key, pixels]) => [key, pixels * metersPerPixel]);
    this.map.updateRenderInfo(id, { renderInfo: Object.fromEntries(size) });
  }

  /** Wait until a tile layer has no pending tiles, or SWAP_WAIT_MS. */
  private async tilesIn(id: string) {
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
      this.map.removeLayer(LAYER.parks);
      this.map.removeLayer(LAYER.wall);
      return;
    }
    const [parks, wall] = await Promise.all([fetchGeojson(region.protection), region.wall ? fetchGeojson(region.wall) : null]);
    if (!this.protectionShown) return; // turned off while loading
    this.map.loadCollection(LAYER.parks, { collection: parks, sourceCrs: 'EPSG:4326', type: 'polygons' });
    this.map.updateRenderInfo(LAYER.parks, { renderInfo: { color: { r: 46, g: 160, b: 67, alpha: 1 }, opacity: 0.55,
      strokeColor: { r: 30, g: 110, b: 45, alpha: 1 }, showBorders: true } });
    if (wall) {
      this.map.loadCollection(LAYER.wall, { collection: wall, sourceCrs: 'EPSG:4326', type: 'polygons' });
      this.map.updateRenderInfo(LAYER.wall, { renderInfo: { color: opaque(RED), opacity: 0.95,
        strokeColor: opaque(RED), showBorders: true } });
    }
  }
}

/**
 * The small flat map of the point card: the whole region with the top layer of a scenario, and the inspected point
 * circled in red. It is made on first use.
 */
export class Overview {
  private map: AutkMap | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {}

  async show(region: Region, scenario: Scenario, layer: Variable, point: LonLat | null) {
    if (!this.map) {
      this.map = new AutkMap(this.canvas, { crs: 'EPSG:3857', showUi: false });
      await this.map.init();
      this.map.setView({ ...regionView(region, '2d'), zoom: region.view.zoom - 1.6 });
      this.map.loadTiles(LAYER.basemap, { source: BASEMAP });
      this.map.draw();
    }
    const source = await cogSource(scenario.file);
    this.map.removeLayer('flood');
    this.map.loadTiles('flood', { source, colorStyle: colorStyle(layer, BAND[layer]) });
    outline(this.map, point, 120, { r: 220, g: 30, b: 30 });
  }
}

// ---------- data shared by every map ----------

/** COG sources are opened once per file (or chunk of animation bands) and shared by the panes. */
const sources = new Map<string, Promise<CogTileSource>>();

function cogSource(file: string, bands?: number[]): Promise<CogTileSource> {
  const key = sourceKey(file, bands);
  let source = sources.get(key);
  if (!source) {
    source = createCogTileSource({
      attribution: 'Flood model: illustrative local-inertial runs on USGS 3DEP and NOAA data',
      url: `/data/${file}`, bands,
      maxZoom: 18,
    });
    source.catch(() => sources.delete(key));
    sources.set(key, source);
  }
  return source;
}

/**
 * The depth at a point in every frame of a scenario's animation (0 where dry), read from its frames COG by range
 * requests at full resolution, without a map; null outside the data or for a scenario without frames.
 */
export async function depthSeries(scenario: Scenario, [lon, lat]: LonLat): Promise<number[] | null> {
  if (!scenario.frames) return null;
  const source = await cogSource(scenario.frames.file);
  const values = await source.identify(lon, lat);
  return values ? values.map(v => v ?? 0) : null;
}

function sourceKey(file: string, bands?: number[]) {
  return bands === undefined ? file : `${file}#${bands.join(',')}`;
}

const geojson = new Map<string, Promise<FeatureCollection>>();

function fetchGeojson(file: string): Promise<FeatureCollection> {
  let data = geojson.get(file);
  if (!data) {
    data = fetch(`/data/${file}`).then(r => {
      if (!r.ok) throw new Error(`Missing /data/${file}`);
      return r.json();
    });
    data.catch(() => geojson.delete(file));
    geojson.set(file, data);
  }
  return data;
}

/** Draw the marker of an inspected point, or clear it. */
function outline(map: AutkMap, point: LonLat | null, meters: number, color: RGB) {
  map.removeLayer(LAYER.marker);
  if (!point) return;
  const collection: FeatureCollection = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: circle(point, meters) }] };
  map.loadCollection(LAYER.marker, { collection, sourceCrs: 'EPSG:4326', type: 'polygons' });
  map.updateRenderInfo(LAYER.marker, { renderInfo: { color: opaque(color), strokeColor: opaque(color), opacity: 1, showFill: false, showBorders: true } });
}

/** A circle of `meters` radius around a point, as a GeoJSON polygon in EPSG:4326. */
function circle([lon, lat]: LonLat, meters: number): Geometry {
  const ring = [];
  for (let i = 0; i <= 32; i++) {
    const a = (i / 32) * 2 * Math.PI;
    ring.push([lon + (meters * Math.cos(a)) / (111320 * Math.cos((lat * Math.PI) / 180)), lat + (meters * Math.sin(a)) / 110540]);
  }
  return { type: 'Polygon', coordinates: [ring] };
}
