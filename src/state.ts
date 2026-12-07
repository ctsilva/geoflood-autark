// What the page remembers, and the view as a readable URL hash, so a link reproduces it:
//   #region=nyc&left=coastal.2080.escr&right=coastal.2080&layer=depth&split=1&mode=3d&frame=12
import type { Catalog, Choice, Driver, Region, Variable } from './catalog';
import type { Mode } from './pane';

export const S = {
  catalog: null as Catalog | null,
  regionId: '',
  region: null as Region | null,
  left: { driver: 'coastal', slr: 'current', escr: false } as Choice,
  right: { driver: 'coastal', slr: 'current', escr: true } as Choice,
  variable: 'depth' as Variable,
  split: false,
  mode: '3d' as Mode,
  /** The depth frame shown, or null for the scenario's maximum. */
  frame: null as number | null,
  /** The inspected point, lon/lat, and where it was clicked. */
  point: null as [number, number] | null,
  pointXY: null as [number, number] | null,
  inspectMode: 'human' as 'human' | 'map',
};

const VARIABLES: Variable[] = ['depth', 'velocity', 'vulnerability'];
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
  p.set('layer', S.variable);
  if (S.split) p.set('split', '1');
  p.set('mode', S.mode);
  if (S.frame !== null) p.set('frame', String(S.frame));
  return p.toString();
}

export function writeHash() {
  history.replaceState(null, '', `#${encodeHash()}`);
}

export function decodeHash(hash: string) {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  S.regionId = p.get('region') ?? '';
  S.left = decodeChoice(p.get('left')) ?? S.left;
  S.right = decodeChoice(p.get('right')) ?? S.right;
  const layer = p.get('layer') as Variable;
  if (VARIABLES.includes(layer)) S.variable = layer;
  S.split = p.get('split') === '1';
  S.mode = p.get('mode') === '2d' ? '2d' : '3d';
  const frame = Number(p.get('frame'));
  S.frame = p.has('frame') && Number.isInteger(frame) && frame >= 0 ? frame : null;
}

export function readHash() {
  decodeHash(location.hash);
}
