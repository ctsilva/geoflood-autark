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
const views = await server.ssrLoadModule('/src/views.ts');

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
    layers: ['depth', 'vulnerability'], split: true, mode: '2d', frame: 7 });
  const hash = encodeHash();
  assert.equal(hash, 'region=r&left=coastal.2080.escr&right=pluvial.current&layer=depth,vulnerability&split=1&mode=2d&frame=7');
  Object.assign(S, { left: null, right: null, layers: ['velocity'], split: false, mode: '3d', frame: null });
  decodeHash(`#${hash}`);
  assert.deepEqual(S.left, { driver: 'coastal', slr: '2080', escr: true });
  assert.deepEqual(S.right, { driver: 'pluvial', slr: 'current', escr: false });
  assert.deepEqual(S.layers, ['depth', 'vulnerability']);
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

test('layers are drawn depth first, the last one stays on, and old one-layer links still open', () => {
  const { S, decodeHash, orderLayers, toggleLayer } = state;
  assert.deepEqual(orderLayers(['vulnerability', 'depth', 'depth', 'nonsense']), ['depth', 'vulnerability']);
  assert.deepEqual(toggleLayer(['vulnerability'], 'depth'), ['depth', 'vulnerability']);
  assert.deepEqual(toggleLayer(['depth', 'vulnerability'], 'depth'), ['vulnerability']);
  assert.deepEqual(toggleLayer(['velocity'], 'velocity'), ['velocity']);
  S.layers = ['depth'];
  decodeHash('#left=coastal.current&layer=velocity');
  assert.deepEqual(S.layers, ['velocity']);
  decodeHash('#left=coastal.current&layer=vulnerability,velocity');
  assert.deepEqual(S.layers, ['velocity', 'vulnerability']);
  decodeHash('#left=coastal.current&layer=nonsense');
  assert.deepEqual(S.layers, ['velocity', 'vulnerability'], 'an unknown layer keeps the current ones');
});

test('layers over the lowest are drawn partly transparent', () => {
  assert.match(styles.colorStyle('depth', 0).colorMap.stops[0].color, new RegExp(`${styles.ALPHA}$`));
  assert.match(styles.colorStyle('vulnerability', 2, styles.OVER_ALPHA).colorMap.stops[0].color, new RegExp(`${styles.OVER_ALPHA}$`));
});

test('each variable reads its own band and the classes step at their boundaries', () => {
  assert.deepEqual(styles.colorStyle('velocity', 1).expression, ['band', 1]);
  const vul = styles.colorStyle('vulnerability', 2);
  assert.equal(vul.colorMap.interpolation, 'step');
  assert.deepEqual(vul.colorMap.stops.map(s => s.value), [0.5, 1.5, 2.5, 3.5]);
});

test('the human depth figure says where the water reaches', () => {
  assert.match(humanDepthSvg(0.4), /Adult, 1\.8 m<\/text>\s*<text[^>]*>below the knees</);
  assert.match(humanDepthSvg(0.4), /Child, 1\.1 m<\/text>\s*<text[^>]*>above the knees</);
  assert.match(humanDepthSvg(1.5), /Child, 1\.1 m<\/text>\s*<text[^>]*>over the head</);
  assert.match(humanDepthSvg(null), /dry/);
});

test('frames are read in chunks, the last one shorter', () => {
  assert.deepEqual(frames.frameChunk(0, 49), { bands: [0, 1, 2, 3, 4, 5], index: 0 });
  assert.deepEqual(frames.frameChunk(13, 49), { bands: [12, 13, 14, 15, 16, 17], index: 1 });
  assert.deepEqual(frames.frameChunk(48, 49), { bands: [48], index: 0 });
});

test('the camera and the inspected point round-trip through the URL hash', () => {
  const { S, encodeHash, decodeHash } = state;
  Object.assign(S, { region, left: { driver: 'coastal', slr: 'current', escr: false }, split: false, frame: null, mode: '3d',
    camera: { lon: -73.977501, lat: 40.7175, zoom: 16.2, pitch: 55, bearing: -29 }, point: [-74.00802, 40.7172] });
  const hash = encodeHash();
  assert.match(hash, /&cam=-73\.97750,40\.71750,16\.20,55\.0,-29\.0&point=-74\.00802,40\.71720$/);
  Object.assign(S, { camera: null, point: null });
  decodeHash(`#${hash}`);
  assert.deepEqual(S.camera, { lon: -73.9775, lat: 40.7175, zoom: 16.2, pitch: 55, bearing: -29 });
  assert.deepEqual(S.point, [-74.00802, 40.7172]);
  decodeHash('#left=coastal.current');
  assert.equal(S.camera, null, 'a hash without a camera means the default view');
  assert.equal(S.point, null);
});

test('a malformed camera is ignored', () => {
  for (const text of ['1,2,3', '-74,40,16,95,0', '-74,95,16,50,0', 'a,b,c,d,e', '-74,40,16,50,0,9']) {
    assert.equal(state.decodeCamera(text), null, text);
  }
});

test('saved views are kept per region, replaced by name and deleted', () => {
  const data = new Map();
  const store = { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  assert.deepEqual(views.savedViews('nyc', store), []);
  views.saveView('nyc', { name: 'Baruch', hash: '#a' }, store);
  views.saveView('nyc', { name: 'Con Ed', hash: '#b' }, store);
  views.saveView('miami', { name: 'Beach', hash: '#c' }, store);
  assert.deepEqual(views.saveView('nyc', { name: 'Baruch', hash: '#d' }, store).map(v => [v.name, v.hash]), [['Con Ed', '#b'], ['Baruch', '#d']]);
  assert.deepEqual(views.deleteView('nyc', 'Con Ed', store).map(v => v.name), ['Baruch']);
  assert.deepEqual(views.savedViews('miami', store).map(v => v.name), ['Beach']);
  data.set('geoflood.views', 'not json');
  assert.deepEqual(views.savedViews('nyc', store), [], 'a damaged store reads as empty');
});

test('every figure view of the catalog opens an existing scenario with a camera', async () => {
  const { readFile } = await import('node:fs/promises');
  const cat = JSON.parse(await readFile(new URL('../public/data/scenarios.json', import.meta.url), 'utf8'));
  const nyc = cat.regions[0];
  assert.ok(nyc.figures.length >= 8);
  const { S, decodeHash, encodeHash } = state;
  S.region = nyc;
  for (const figure of nyc.figures) {
    decodeHash(figure.hash);
    assert.ok(S.camera, figure.label);
    for (const choice of S.split ? [S.left, S.right] : [S.left]) {
      const found = catalog.findScenario(nyc, choice);
      assert.deepEqual([found.driver, found.slr, found.escr], [choice.driver, choice.slr, choice.escr], figure.label);
    }
    assert.equal(`#${encodeHash()}`, figure.hash, `${figure.label} is written as the viewer writes it`);
  }
});
