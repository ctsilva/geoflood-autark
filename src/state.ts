// What the page remembers. The view is one autk-ui state model, `settings`, kept in the URL hash so a link
// reproduces it (main.ts binds it):
//   #region=nyc&left=coastal.2080.escr&right=coastal.2080&layer=depth,vulnerability&split=1&mode=3d&frame=12
//    &cam=-73.9775,40.7175,16.2,60,29&point=-73.97679,40.72368
// layer lists the layers drawn, bottom first; cam is longitude, latitude, zoom, pitch and bearing; point is the
// inspected location; from and to are the ends of the flood-aware route, rw its weights when not the defaults
// (depth, velocity, vulnerability, first closed class). What a link does not hold is in `page` and `inspect`.
import { choice, choices, custom, flag, integer, list, numbers, omitDefault } from '@urban-toolkit/autk-ui';
import type { Values } from '@urban-toolkit/autk-ui';
import { VARIABLES } from './catalog';
import type { Choice, Driver, Region } from './catalog';
import { DEFAULT_WEIGHTS } from './routing';
import type { Weights } from './routing';

export type Side = 'left' | 'right';
export type LonLat = readonly number[];

const DRIVERS: Driver[] = ['coastal', 'pluvial', 'compound'];

export const encodeChoice = (c: Choice) => `${c.driver}.${c.slr}${c.escr ? '.escr' : ''}`;

export function decodeChoice(text: string | null): Choice | null {
  if (!text) return null;
  const [driver, slr, escr, extra] = text.split('.');
  if (!DRIVERS.includes(driver as Driver) || !slr) return null;
  if (extra !== undefined || (escr !== undefined && escr !== 'escr')) return null;
  return { driver: driver as Driver, slr, escr: escr === 'escr' };
}

/** One side's scenario choice, written as driver.slr[.escr]. */
const scenario = (fallback: Choice) => custom<Choice>(raw => decodeChoice(raw) ?? fallback, encodeChoice);

/** A longitude and latitude, to 5 decimals (about 1 m). */
const lonLat = numbers(2, { digits: 5, valid: ([lon, lat]) => Math.abs(lon) <= 180 && Math.abs(lat) <= 90 });

/** The route's street weights, written only when they are not the defaults. */
const weights = custom<Weights>(raw => {
  const w = raw?.split(',').map(Number);
  return w && w.length === 4 && w.every(Number.isFinite) && w.slice(0, 3).every(x => x >= 0) && w[3] >= 1 && w[3] <= 5
    ? { depth: w[0], velocity: w[1], vulnerability: w[2], closed: Math.round(w[3]) } : DEFAULT_WEIGHTS;
}, w => {
  const d = DEFAULT_WEIGHTS;
  const same = w.depth === d.depth && w.velocity === d.velocity && w.vulnerability === d.vulnerability && w.closed === d.closed;
  return same ? null : [w.depth, w.velocity, w.vulnerability, w.closed].join(',');
});

export const fields = {
  region: custom<string>(raw => raw ?? '', id => id || null),
  left: scenario({ driver: 'coastal', slr: 'current', escr: false }),
  right: omitDefault(scenario({ driver: 'coastal', slr: 'current', escr: true })),
  /** The visible layers, bottom to top. An empty layer parameter restores depth. */
  layer: list(choice(VARIABLES, 'depth'), ['depth'], { order: 'options', minimum: 1 }),
  split: flag(),
  mode: choice(['3d', '2d'], '3d'),
  /** The depth frame shown, or null for the scenario's maximum. */
  frame: integer({ min: 0, fallback: null }),
  /** The camera, when it has moved from the region's default view (or the URL gave one). */
  cam: numbers(5, {
    digits: [5, 5, 2, 1, 1],
    valid: ([lon, lat, zoom, pitch]) => Math.abs(lon) <= 180 && Math.abs(lat) <= 85 && zoom >= 0 && zoom <= 24 && pitch >= 0 && pitch <= 85,
  }),
  /** The inspected point. */
  point: lonLat,
  /** The ends of the flood-aware route, and how streets are weighted and closed. */
  from: lonLat,
  to: lonLat,
  rw: weights,
};

/** The view: everything a link reproduces. Read `settings.value`; change it with `settings.set` or `settings.update`. */
export const settings = choices(fields, {
  edit(patch, previous) {
    // Picking layers during playback returns to the maxima. A saved view may explicitly include a frame.
    if (!patch.layer || patch.frame !== undefined || previous.frame === null) return patch;
    const changed = fields.layer.format(patch.layer) !== fields.layer.format(previous.layer);
    return changed ? { ...patch, frame: null } : patch;
  },
});
export type View = Values<typeof fields>;

/** What the page holds beyond the view: the region's catalog entry. */
export const page = { region: null as Region | null };

/** What the point card draws under its values: not part of a link. */
export const inspect = choices({ mode: choice(['human', 'map'], 'human') });

/** The parameters of a hash (with or without the #). */
const hashParams = (hash: string) => new URLSearchParams(hash.replace(/^#/, ''));

/** A view stored as a hash (a figure, a saved view), as the model would hold it. */
export const readView = (hash: string): View => settings.read(hashParams(hash));

/** Whether a view stored as a hash is the view on screen. */
export const isShown = (hash: string) => settings.same(readView(hash), settings.value);

/** A view as a hash (without the #), as the URL would show it: for saving the view now. */
export const viewHash = (view: View = settings.value) => settings.params(view).toString().replaceAll('%2C', ',');

/**
 * Whether the region has exactly the scenario of each side a view's hash shows. The scenario controls fall back to
 * the closest scenario; a paper figure must not, since it would show something else under the figure's name.
 */
export function viewAvailable(region: Region, hash: string): boolean {
  const params = hashParams(hash);
  const has = (c: Choice | null) => c !== null && region.scenarios.some(s => s.driver === c.driver && s.slr === c.slr && s.escr === c.escr);
  if (!has(decodeChoice(params.get('left')))) return false;
  if (!fields.split.parse(params.get('split'))) return true;
  // Only an omitted right side means the default. An explicit side must name a real scenario.
  const right = params.get('right');
  return has(right === null ? fields.right.parse(null) : decodeChoice(right));
}

