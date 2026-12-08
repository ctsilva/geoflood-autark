// What the page remembers, and the view as a readable URL hash, so a link reproduces it:
//   #region=nyc&left=coastal.2080.escr&right=coastal.2080&layer=depth,vulnerability&split=1&mode=3d&frame=12
//    &cam=-73.97750,40.71750,16.20,60.0,29.0&point=-73.97679,40.72368
// layer lists the layers drawn, bottom first; cam is longitude, latitude, zoom, pitch and bearing; point is the
// inspected location; from and to are the ends of the flood-aware route, rw its weights when not the defaults
// (depth, velocity, vulnerability, first closed class).
import type { Catalog, Choice, Driver, Region, Variable } from './catalog';
import type { Mode } from './pane';
import { DEFAULT_WEIGHTS } from './routing';
import type { Weights } from './routing';

export const S = {
  catalog: null as Catalog | null,
  regionId: '',
  region: null as Region | null,
  left: { driver: 'coastal', slr: 'current', escr: false } as Choice,
  right: { driver: 'coastal', slr: 'current', escr: true } as Choice,
  /** The layers drawn, bottom to top, in the order of VARIABLES; never empty. */
  layers: ['depth'] as Variable[],
  split: false,
  mode: '3d' as Mode,
  /** The depth frame shown, or null for the scenario's maximum. */
  frame: null as number | null,
  /** The inspected point, lon/lat, and where it was clicked. */
  point: null as [number, number] | null,
  pointXY: null as [number, number] | null,
  inspectMode: 'human' as 'human' | 'map',
  /** The camera, when it has moved from the region's default view (or the URL gave one). */
  camera: null as Camera | null,
  /** The ends of the flood-aware route, lon/lat, and how streets are weighted and closed. */
  from: null as [number, number] | null,
  to: null as [number, number] | null,
  weights: { ...DEFAULT_WEIGHTS } as Weights,
};

export interface Camera { lon: number; lat: number; zoom: number; pitch: number; bearing: number }

/** Every layer, in drawing order: depth at the bottom, the vulnerability classes on top. */
export const VARIABLES: Variable[] = ['depth', 'velocity', 'vulnerability'];

/** Layers in drawing order, without repeats or unknown names. */
export const orderLayers = (layers: readonly string[]): Variable[] => VARIABLES.filter(v => layers.includes(v));

/** Turn one layer on or off; the last layer stays on. */
export function toggleLayer(layers: readonly Variable[], v: Variable): Variable[] {
  if (!layers.includes(v)) return orderLayers([...layers, v]);
  return layers.length > 1 ? layers.filter(x => x !== v) : [...layers];
}
const DRIVERS: Driver[] = ['coastal', 'pluvial', 'compound'];

export const encodeChoice = (c: Choice) => `${c.driver}.${c.slr}${c.escr ? '.escr' : ''}`;

export function decodeChoice(text: string | null): Choice | null {
  if (!text) return null;
  const [driver, slr, escr] = text.split('.');
  if (!DRIVERS.includes(driver as Driver) || !slr) return null;
  return { driver: driver as Driver, slr, escr: escr === 'escr' };
}

export function encodeHash(): string {
  const p = new URLSearchParams();
  if (S.region) p.set('region', S.region.id);
  p.set('left', encodeChoice(S.left));
  if (S.split) p.set('right', encodeChoice(S.right));
  p.set('layer', S.layers.join(','));
  if (S.split) p.set('split', '1');
  p.set('mode', S.mode);
  if (S.frame !== null) p.set('frame', String(S.frame));
  if (S.camera) {
    const c = S.camera;
    p.set('cam', [c.lon.toFixed(5), c.lat.toFixed(5), c.zoom.toFixed(2), c.pitch.toFixed(1), c.bearing.toFixed(1)].join(','));
  }
  if (S.point) p.set('point', `${S.point[0].toFixed(5)},${S.point[1].toFixed(5)}`);
  if (S.from) p.set('from', `${S.from[0].toFixed(5)},${S.from[1].toFixed(5)}`);
  if (S.to) p.set('to', `${S.to[0].toFixed(5)},${S.to[1].toFixed(5)}`);
  const w = S.weights, d = DEFAULT_WEIGHTS;
  if ((S.from || S.to) && (w.depth !== d.depth || w.velocity !== d.velocity || w.vulnerability !== d.vulnerability || w.closed !== d.closed)) {
    p.set('rw', [w.depth, w.velocity, w.vulnerability, w.closed].join(','));
  }
  // Keep commas readable: URLSearchParams escapes them, and the hash does not need it.
  return p.toString().replaceAll('%2C', ',');
}

/**
 * Put the state in the address bar. `push` adds a history entry, so the browser's Back returns to the previous view;
 * nothing is added when the hash has not changed.
 */
export function writeHash(push = false) {
  const hash = `#${encodeHash()}`;
  if (hash === location.hash) return;
  if (push) history.pushState(null, '', hash);
  else history.replaceState(null, '', hash);
}

export function decodeHash(hash: string) {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  S.regionId = p.get('region') ?? '';
  S.left = decodeChoice(p.get('left')) ?? S.left;
  S.right = decodeChoice(p.get('right')) ?? S.right;
  const layers = orderLayers(p.get('layer')?.split(',') ?? []);
  if (layers.length) S.layers = layers;
  S.split = p.get('split') === '1';
  S.mode = p.get('mode') === '2d' ? '2d' : '3d';
  const frame = Number(p.get('frame'));
  S.frame = p.has('frame') && Number.isInteger(frame) && frame >= 0 ? frame : null;
  S.camera = decodeCamera(p.get('cam'));
  const point = numbers(p.get('point'), 2);
  S.point = point && Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90 ? [point[0], point[1]] : null;
  S.pointXY = null;
  S.from = lonLat(p.get('from'));
  S.to = lonLat(p.get('to'));
  const rw = numbers(p.get('rw'), 4);
  S.weights = rw && rw.slice(0, 3).every(x => x >= 0) && rw[3] >= 1 && rw[3] <= 5
    ? { depth: rw[0], velocity: rw[1], vulnerability: rw[2], closed: Math.round(rw[3]) } : { ...DEFAULT_WEIGHTS };
}

function lonLat(text: string | null): [number, number] | null {
  const v = numbers(text, 2);
  return v && Math.abs(v[0]) <= 180 && Math.abs(v[1]) <= 90 ? [v[0], v[1]] : null;
}

function numbers(text: string | null, count: number): number[] | null {
  const values = text?.split(',').map(Number);
  return values && values.length === count && values.every(Number.isFinite) ? values : null;
}

export function decodeCamera(text: string | null): Camera | null {
  const v = numbers(text, 5);
  if (!v) return null;
  const [lon, lat, zoom, pitch, bearing] = v as [number, number, number, number, number];
  if (Math.abs(lon) > 180 || Math.abs(lat) > 85 || zoom < 0 || zoom > 24 || pitch < 0 || pitch > 85) return null;
  return { lon, lat, zoom, pitch, bearing };
}

export function readHash() {
  decodeHash(location.hash);
}
