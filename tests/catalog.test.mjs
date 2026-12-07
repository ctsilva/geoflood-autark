import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

// Load the app's TypeScript modules in Node without a browser; nothing here touches WebGPU.
const server = await createServer({ server: { middlewareMode: true, watch: null, ws: false }, appType: 'custom', logLevel: 'error' });
after(() => server.close());
const catalog = await server.ssrLoadModule('/src/catalog.ts');
const frames = await server.ssrLoadModule('/src/frames.ts');
const state = await server.ssrLoadModule('/src/state.ts');
const styles = await server.ssrLoadModule('/src/styles.ts');
const { humanDepthSvg } = await server.ssrLoadModule('/src/human.ts');

const scenario = (driver, slr, escr) => ({ id: `${driver}-${slr}${escr ? '-escr' : ''}`, driver, slr, escr, file: 'x.tif' });
const region = {
  id: 'r', label: 'R', view: { center: [0, 0], zoom: 1, pitch: 0, bearing: 0 }, locations: [],
  scenarios: [scenario('coastal', 'current', false), scenario('coastal', 'current', true), scenario('coastal', '2080', false),
    scenario('pluvial', 'current', false)],
};

test('a choice finds its scenario, or the closest one', () => {
  assert.equal(catalog.findScenario(region, { driver: 'coastal', slr: 'current', escr: true }).id, 'coastal-current-escr');
  // 2080 has no ESCR run: keep the sea level, drop the protection.
  assert.equal(catalog.findScenario(region, { driver: 'coastal', slr: '2080', escr: true }).id, 'coastal-2080');
  // Pluvial has no 2100 run: keep the driver.
  assert.equal(catalog.findScenario(region, { driver: 'pluvial', slr: '2100', escr: false }).id, 'pluvial-current');
});

test('the options follow the driver', () => {
  const coastal = catalog.options(region, 'coastal');
  assert.deepEqual(coastal.drivers, ['coastal', 'pluvial']);
  assert.deepEqual(coastal.slrs, ['current', '2080']);
  assert.equal(coastal.escr, true);
  assert.equal(catalog.options(region, 'pluvial').escr, false);
});

test('the view round-trips through the URL hash', () => {
  const { S, encodeHash, decodeHash } = state;
  Object.assign(S, { region, left: { driver: 'coastal', slr: '2080', escr: true }, right: { driver: 'pluvial', slr: 'current', escr: false },
    variable: 'vulnerability', split: true, mode: '2d', frame: 7 });
  const hash = encodeHash();
  assert.equal(hash, 'region=r&left=coastal.2080.escr&right=pluvial.current&layer=vulnerability&split=1&mode=2d&frame=7');
  Object.assign(S, { left: null, right: null, variable: 'depth', split: false, mode: '3d', frame: null });
  decodeHash(`#${hash}`);
  assert.deepEqual(S.left, { driver: 'coastal', slr: '2080', escr: true });
  assert.deepEqual(S.right, { driver: 'pluvial', slr: 'current', escr: false });
  assert.equal(S.variable, 'vulnerability');
  assert.equal(S.split, true);
  assert.equal(S.mode, '2d');
  assert.equal(S.frame, 7);
});

test('a bad hash keeps the defaults', () => {
  const { S, decodeHash } = state;
  S.left = { driver: 'coastal', slr: 'current', escr: false };
  decodeHash('#left=tsunami.1&layer=nonsense&frame=-2');
  assert.deepEqual(S.left, { driver: 'coastal', slr: 'current', escr: false });
  assert.equal(S.frame, null);
});

test('each variable reads its own band and the classes step at their boundaries', () => {
  assert.deepEqual(styles.colorStyle('velocity', 1).expression, ['band', 1]);
  const vul = styles.colorStyle('vulnerability', 2);
  assert.equal(vul.colorMap.interpolation, 'step');
  assert.deepEqual(vul.colorMap.stops.map(s => s.value), [0.5, 1.5, 2.5, 3.5]);
});

test('the human depth figure says where the water reaches', () => {
  assert.match(humanDepthSvg(0.4), /Adult 1.8 m: below the knees/);
  assert.match(humanDepthSvg(0.4), /Child 1.1 m: above the knees/);
  assert.match(humanDepthSvg(1.5), /Child 1.1 m: over the head/);
  assert.match(humanDepthSvg(null), /dry/);
});

test('frames are read in chunks, the last one shorter', () => {
  assert.deepEqual(frames.frameChunk(0, 49), { bands: [0, 1, 2, 3, 4, 5], index: 0 });
  assert.deepEqual(frames.frameChunk(13, 49), { bands: [12, 13, 14, 15, 16, 17], index: 1 });
  assert.deepEqual(frames.frameChunk(48, 49), { bands: [48], index: 0 });
});
