// What the page remembers, and the view as a readable URL hash, so a link reproduces it:
//   #region=nyc&left=coastal.2080.escr&right=coastal.2080&layer=depth,vulnerability&split=1&mode=3d&frame=12
//    &cam=-73.97750,40.71750,16.20,60.0,29.0&point=-73.97679,40.72368
// layer lists the layers drawn, bottom first; cam is longitude, latitude, zoom, pitch and bearing; point is the
// inspected location; from and to are the ends of the flood-aware route, rw its weights when not the defaults
// (depth, velocity, vulnerability, first closed class).
import { VARIABLES } from './catalog';
import type { Choice, Driver, Region, Variable } from './catalog';
import type { Mode } from './pane';
import { DEFAULT_WEIGHTS } from './routing';
import type { Weights } from './routing';

export type Side = 'left' | 'right';
export type LonLat = [number, number];

/** The page's state. Everything in it except the region object and inspectMode is in the URL hash. */
export const S = {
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
  /** The inspected point, and what the point card draws under its values. */
  point: null as LonLat | null,
  inspectMode: 'human' as 'human' | 'map',
  /** The camera, when it has moved from the region's default view (or the URL gave one). */
  camera: null as Camera | null,
  /** The ends of the flood-aware route, lon/lat, and how streets are weighted and closed. */
  from: null as LonLat | null,
  to: null as LonLat | null,
  weights: { ...DEFAULT_WEIGHTS } as Weights,
};

export interface Camera { lon: number; lat: number; zoom: number; pitch: number; bearing: number }

/** Layers in drawing order, without repeats or unknown names. */
export const orderLayers = (layers: readonly string[]): Variable[] => VARIABLES.filter(v => layers.includes(v));

/** Turn one layer on or off; the last layer stays on. */
export function toggleLayer(layers: readonly Variable[], v: Variable): Variable[] {
  if (!layers.includes(v)) return orderLayers([...layers, v]);
  return layers.length > 1 ? layers.filter(x => x !== v) : [...layers];
}

/** The choice of one side of the view. */
export const choice = (side: Side): Choice => side === 'left' ? S.left : S.right;

const DRIVERS: Driver[] = ['coastal', 'pluvial', 'compound'];

export const encodeChoice = (c: Choice) => `${c.driver}.${c.slr}${c.escr ? '.escr' : ''}`;

export function decodeChoice(text: string | null): Choice | null {
  if (!text) return null;
  const [driver, slr, escr] = text.split('.');
  if (!DRIVERS.includes(driver as Driver) || !slr) return null;
  return { driver: driver as Driver, slr, escr: escr === 'escr' };
}

/**
 * Whether the region has exactly the scenario of each side a view's hash shows. The scenario controls fall back to
 * the closest scenario; a paper figure must not, since it would show something else under the figure's name.
 */
export function viewAvailable(region: Region, hash: string): boolean {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  return (p.get('split') === '1' ? ['left', 'right'] : ['left']).every(side => {
    const c = decodeChoice(p.get(side));
    return !!c && region.scenarios.some(s => s.driver === c.driver && s.slr === c.slr && s.escr === c.escr);
  });
}

/** The state as a URL hash (without the #). */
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
  const lonLatText = ([lon, lat]: LonLat) => `${lon.toFixed(5)},${lat.toFixed(5)}`;
  if (S.point) p.set('point', lonLatText(S.point));
  if (S.from) p.set('from', lonLatText(S.from));
  if (S.to) p.set('to', lonLatText(S.to));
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

/** Set the state from a URL hash; anything missing or invalid takes its default. */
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
  S.point = lonLat(p.get('point'));
  S.from = lonLat(p.get('from'));
  S.to = lonLat(p.get('to'));
  const rw = numbers(p.get('rw'), 4);
  S.weights = rw && rw.slice(0, 3).every(x => x >= 0) && rw[3] >= 1 && rw[3] <= 5
    ? { depth: rw[0], velocity: rw[1], vulnerability: rw[2], closed: Math.round(rw[3]) } : { ...DEFAULT_WEIGHTS };
}

function lonLat(text: string | null): LonLat | null {
  const v = numbers(text, 2);
  return v && Math.abs(v[0]) <= 180 && Math.abs(v[1]) <= 90 ? [v[0], v[1]] : null;
}

function numbers(text: string | null, count: number): number[] | null {
  const values = text?.split(',').map(Number);
  return values && values.length === count && values.every(Number.isFinite) ? values : null;
}

/** A camera from the hash's `cam` value, or null when it is missing or out of range. */
export function decodeCamera(text: string | null): Camera | null {
  const v = numbers(text, 5);
  if (!v) return null;
  const [lon, lat, zoom, pitch, bearing] = v as [number, number, number, number, number];
  if (Math.abs(lon) > 180 || Math.abs(lat) > 85 || zoom < 0 || zoom > 24 || pitch < 0 || pitch > 85) return null;
  return { lon, lat, zoom, pitch, bearing };
}

/** Set the state from the address bar. */
export function readHash() {
  decodeHash(location.hash);
}
