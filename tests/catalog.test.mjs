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

test('display: a frame only for a scenario with frames, at most its last', () => {
  const animated = { ...scenario('coastal', 'current', false), frames: { file: 'f.tif', count: 49, every: 600, start: null } };
  const still = scenario('coastal', 'current', true);
  assert.equal(catalog.display(animated, ['depth'], 12).frame, 12);
  assert.equal(catalog.display(animated, ['depth'], 80).frame, 48);
  assert.equal(catalog.display(animated, ['depth'], null).frame, null);
  assert.equal(catalog.display(still, ['depth'], 12).frame, null, 'the maxima, not a frame it does not have');
});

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
  const { settings, viewHash, readView } = state;
  settings.update({ region: 'r', left: { driver: 'coastal', slr: '2080', escr: true }, right: { driver: 'pluvial', slr: 'current', escr: false },
    layer: ['depth', 'vulnerability'], split: true, mode: '2d', frame: 7 });
  const hash = viewHash();
  assert.equal(hash, 'region=r&left=coastal.2080.escr&right=pluvial.current&layer=depth,vulnerability&split=1&mode=2d&frame=7');
  const view = readView(`#${hash}`);
  assert.deepEqual(view.left, { driver: 'coastal', slr: '2080', escr: true });
  assert.deepEqual(view.right, { driver: 'pluvial', slr: 'current', escr: false });
  assert.deepEqual(view.layer, ['depth', 'vulnerability']);
  assert.equal(view.split, true);
  assert.equal(view.mode, '2d');
  assert.equal(view.frame, 7);
  assert.ok(state.isShown(`#${hash}`));
  assert.ok(!state.isShown(`#${hash.replace('frame=7', 'frame=8')}`));
});

test('a bad hash gives the defaults', () => {
  const view = state.readView('#left=tsunami.1&layer=nonsense&frame=-2');
  assert.deepEqual(view.left, { driver: 'coastal', slr: 'current', escr: false });
  assert.deepEqual(view.layer, ['depth']);
  assert.equal(view.frame, null);
});

test('layers are drawn depth first, and old one-layer links still open', () => {
  assert.deepEqual(state.readView('#layer=').layer, ['depth']);
  assert.throws(() => state.settings.set('layer', []), RangeError);
  assert.deepEqual(state.readView('#layer=velocity').layer, ['velocity']);
  assert.deepEqual(state.readView('#layer=vulnerability,velocity').layer, ['velocity', 'vulnerability']);
  assert.equal(state.viewHash({ ...state.readView(''), layer: ['vulnerability', 'depth'] }).match(/layer=([^&]*)/)[1], 'depth,vulnerability');
});

test('editing layers exits animation in one snapshot; an explicit frame in a saved link survives', () => {
  const { settings } = state;
  const saved = settings.params();
  settings.restore(new URLSearchParams('layer=depth&frame=7'));
  const seen = [];
  const off = settings.onChange((next, _old, options) => seen.push([next.layer, next.frame, options.history]));
  try {
    settings.set('layer', ['depth']);
    settings.set('layer', ['velocity'], { history: 'push' });
    settings.restore(new URLSearchParams('layer=vulnerability&frame=4'));
    assert.deepEqual(seen, [[['velocity'], null, 'push'], [['vulnerability'], 4, undefined]]);
  } finally {
    off();
    settings.restore(saved);
  }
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

test('the camera and the inspected point round-trip through the URL hash, rounded', () => {
  const { settings, viewHash, readView } = state;
  settings.update({ split: false, frame: null, cam: [-73.977501, 40.7175, 16.2, 55, -29], point: [-74.008021, 40.7172] });
  const hash = viewHash();
  assert.match(hash, /&cam=-73\.9775,40\.7175,16\.2,55,-29&point=-74\.00802,40\.7172$/);
  assert.deepEqual(settings.value.cam, [-73.9775, 40.7175, 16.2, 55, -29], 'the view holds what the link restores');
  const view = readView(`#${hash}`);
  assert.deepEqual(view.cam, [-73.9775, 40.7175, 16.2, 55, -29]);
  assert.deepEqual(view.point, [-74.00802, 40.7172]);
  assert.equal(readView('#left=coastal.current').cam, null, 'a hash without a camera means the default view');
  assert.equal(readView('#left=coastal.current').point, null);
  assert.deepEqual(readView('#cam=-73.97900,40.71800,15.70,55.0,15.0').cam, [-73.979, 40.718, 15.7, 55, 15], 'links written before');
});

test('a malformed camera is ignored', () => {
  for (const text of ['1,2,3', '-74,40,16,95,0', '-74,95,16,50,0', 'a,b,c,d,e', '-74,40,16,50,0,9']) {
    assert.equal(state.readView(`#cam=${text}`).cam, null, text);
  }
});

test('route weights are written only when they differ from the defaults', () => {
  const { settings, viewHash } = state;
  settings.update({ rw: { depth: 2, velocity: 1, vulnerability: 1, closed: 2 } });
  assert.doesNotMatch(viewHash(), /rw=/);
  settings.update({ rw: { depth: 5, velocity: 1, vulnerability: 1, closed: 4 } });
  assert.match(viewHash(), /rw=5,1,1,4/);
  assert.deepEqual(state.readView('#rw=5,1,1,9').rw, { depth: 2, velocity: 1, vulnerability: 1, closed: 2 });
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
  const { readView, viewHash } = state;
  for (const figure of nyc.figures) {
    const view = readView(figure.hash);
    assert.ok(view.cam, figure.label);
    for (const choice of view.split ? [view.left, view.right] : [view.left]) {
      const found = catalog.findScenario(nyc, choice);
      assert.deepEqual([found.driver, found.slr, found.escr], [choice.driver, choice.slr, choice.escr], figure.label);
    }
    assert.equal(`#${viewHash(view)}`, figure.hash, `${figure.label} is written as the viewer writes it`);
  }
});

const routing = await server.ssrLoadModule('/src/routing.ts');

// A square of four streets, 100 m each, plus a 150 m diagonal: 0-1-2 along the bottom and right, 0-3-2 along the
// left and top, and 0-2 straight across.
//   3 --- 2
//   |   / |
//   0 --- 1
const square = routing.parseGraph({
  nodes: [0, 0, 0.001, 0, 0.001, 0.001, 0, 0.001],
  edges: [0, 1, 1, 2, 0, 3, 3, 2, 0, 2],
  length: [100, 100, 100, 100, 150],
});
const flood = (depthCm2, cls) => {
  const n = cls.length, buf = new Uint8Array(3 * n);
  depthCm2.forEach((d, i) => { buf[i] = d; });
  cls.forEach((c, i) => { buf[2 * n + i] = c; });
  return routing.parseFlood(buf.buffer, n);
};

test('without water the route takes the shortest way', () => {
  const r = routing.shortestPath(square, routing.edgeCosts(square, null, routing.DEFAULT_WEIGHTS), 0, 2);
  assert.deepEqual(r.nodes, [0, 2]);
  assert.equal(r.cost, 150);
});

test('a closed street is avoided, water makes a street dearer, and a cut-off end has no route', () => {
  // The diagonal is V3 (closed by default at V2): go around, through the dry bottom and right side.
  const f = flood([0, 0, 25, 25, 50], [0, 0, 1, 1, 3]);
  const r = routing.shortestPath(square, routing.edgeCosts(square, f, routing.DEFAULT_WEIGHTS), 0, 2);
  assert.deepEqual(r.nodes, [0, 1, 2]);
  assert.deepEqual(routing.summarize(square, f, r), { lengthM: 200, wetM: 0, maxDepth: 0, maxSpeed: 0, worstClass: 0 });
  // With V3 allowed, the diagonal (1 m deep, class 3) costs 150 * (1 + 2 + 3) = 900 against 200 around it.
  const open = { ...routing.DEFAULT_WEIGHTS, closed: 5 };
  assert.deepEqual(routing.shortestPath(square, routing.edgeCosts(square, f, open), 0, 2).nodes, [0, 1, 2]);
  // With no weight on the water, it takes the diagonal and the summary says what it crosses.
  const free = { depth: 0, velocity: 0, vulnerability: 0, closed: 5 };
  const across = routing.shortestPath(square, routing.edgeCosts(square, f, free), 0, 2);
  assert.deepEqual(across.nodes, [0, 2]);
  assert.deepEqual(routing.summarize(square, f, across), { lengthM: 150, wetM: 150, maxDepth: 1, maxSpeed: 0, worstClass: 3 });
  // Every street at vertex 2 closed: no route.
  const cut = flood([0, 50, 0, 50, 50], [0, 4, 0, 4, 4]);
  assert.equal(routing.shortestPath(square, routing.edgeCosts(square, cut, routing.DEFAULT_WEIGHTS), 0, 2), null);
});

test('a picked point snaps to the nearest street vertex', () => {
  const near = routing.nearestNode(square, 0.00098, 0.00003);
  assert.equal(near.node, 1);
  assert.ok(near.distanceM < 5);
});

test('the route ends and its weights round-trip through the URL hash; default weights are not written', () => {
  const { settings, viewHash, readView } = state;
  settings.update({ region: 'r', left: { driver: 'coastal', slr: 'current', escr: false }, split: false, frame: null, mode: '3d',
    cam: null, point: null, layer: ['depth'], from: [-73.98, 40.72], to: [-73.97, 40.73], rw: { ...routing.DEFAULT_WEIGHTS } });
  assert.match(viewHash(), /&from=-73\.98,40\.72&to=-73\.97,40\.73$/);
  settings.set('rw', { depth: 4, velocity: 0, vulnerability: 1.5, closed: 3 });
  const hash = viewHash();
  assert.match(hash, /&rw=4,0,1\.5,3$/);
  const view = readView(`#${hash}`);
  assert.deepEqual([view.from, view.to, view.rw], [[-73.98, 40.72], [-73.97, 40.73], { depth: 4, velocity: 0, vulnerability: 1.5, closed: 3 }]);
  const plain = readView('#left=coastal.current&rw=1,2,3,9');
  assert.deepEqual([plain.from, plain.rw], [null, routing.DEFAULT_WEIGHTS]);
});

test('viewAvailable: a figure needs exactly the scenario of each side it shows', () => {
  const region = { scenarios: [
    { driver: 'coastal', slr: '2080', escr: false },
    { driver: 'pluvial', slr: 'current', escr: false },
  ] };
  assert.equal(state.viewAvailable(region, '#left=coastal.2080&layer=depth'), true);
  assert.equal(state.viewAvailable(region, '#left=coastal.2080&right=coastal.2080.escr&split=1'), false);
  assert.equal(state.viewAvailable(region, 'left=coastal.2080&right=coastal.2080.escr'), true, 'the right side counts only in a split view');
  assert.equal(state.viewAvailable(region, '#left=coastal.current'), false, 'no stand-in from the same driver');
  assert.equal(state.viewAvailable(region, '#layer=depth'), false);
});

test('an omitted right scenario uses its default; a malformed explicit scenario never qualifies a figure', () => {
  const compare = '#left=coastal.current&split=1';
  assert.ok(state.viewAvailable(region, compare));
  for (const bad of ['', 'nonsense', 'coastal.current.unknown', 'coastal.current.escr.ignored']) {
    assert.equal(state.viewAvailable(region, '#left=' + bad), false);
    assert.equal(state.viewAvailable(region, compare + '&right=' + bad), false);
  }
  assert.ok(state.viewAvailable(region, '#left=coastal.current&right=nonsense'), 'a hidden side is irrelevant');
});
