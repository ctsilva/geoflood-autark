// GeoFlood in Autark. A scenario viewer for flood model outputs: pick a region, a flood driver, a sea level and the
// protective infrastructure; see maximum depth, velocity or vulnerability over 3D terrain and buildings; click to read
// the values at a point; compare two scenarios side by side; play a flood's depth over time; route between two points
// around the flooded streets.
//
//   src/catalog.ts  the scenario catalog and how a choice finds its scenario
//   src/pane.ts     one map: basemap, terrain, buildings and the flood raster (a COG colored on the GPU)
//   src/styles.ts   colors and legends per variable
//   src/human.ts    the human-depth figure of the point card
//   src/routing.ts  flood-aware routing on the street graph
//   src/state.ts    what the page remembers, and the view as a URL hash
//   src/views.ts    views the user saved in the browser
import { AutkMap, MapRuntimeEvent, TILE_SOURCES } from '@urban-toolkit/autk-map';
import type { MapView } from '@urban-toolkit/autk-map';
import type { Geometry } from 'geojson';
import { DRIVER_LABELS, findScenario, label, loadCatalog, options, slrLabel } from './src/catalog';
import type { Choice, Driver, Scenario, Variable } from './src/catalog';
import { Pane, cogSource } from './src/pane';
import type { Mode } from './src/pane';
import { CLASSES, colorStyle, legendHtml } from './src/styles';
import { humanDepthSvg } from './src/human';
import { S, encodeHash, readHash, toggleLayer, writeHash } from './src/state';
import type { Camera } from './src/state';
import { deleteView, saveView, savedViews } from './src/views';
import { DEFAULT_WEIGHTS, edgeCosts, isolated, nearestNode, parseFlood, parseGraph, routeLine, shortestPath, summarize } from './src/routing';
import type { RouteSummary, StreetFlood, StreetGraph } from './src/routing';

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const VARIABLES: [Variable, string][] = [['depth', 'Depth'], ['velocity', 'Velocity'], ['vulnerability', 'Vulnerability']];
const MODES: [Mode, string][] = [['3d', '3D'], ['2d', '2D']];
const FRAME_MS = 700;
/** How long the camera must rest before its position becomes a history entry. */
const CAMERA_SETTLE_MS = 700;

let left: Pane;
let right: Pane | null = null;
let overview: AutkMap | null = null;
let timer: number | null = null;
/** False until the first view is shown: the start replaces the history entry instead of adding one. */
let started = false;
let cameraTimer: number | undefined;

function setStatus(text: string, error = false) {
  const el = $('#status');
  el.textContent = text;
  el.classList.toggle('error', error);
  el.hidden = !text;
}

function scenarioFor(side: 'left' | 'right'): Scenario {
  return findScenario(S.region!, side === 'left' ? S.left : S.right);
}

// ---------- controls ----------

function segmented(container: HTMLElement, items: [string, string][], current: () => string, choose: (id: string) => void) {
  container.replaceChildren(...items.map(([id, text]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.dataset.id = id;
    b.addEventListener('click', () => choose(id));
    return b;
  }));
  const render = () => container.querySelectorAll<HTMLButtonElement>('button').forEach(b => b.classList.toggle('on', b.dataset.id === current()));
  render();
  return render;
}

/** Buttons that each turn one item on or off; `current` lists the items on. */
function toggles(container: HTMLElement, items: [string, string][], current: () => readonly string[], toggle: (id: string) => void) {
  container.replaceChildren(...items.map(([id, text]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.dataset.id = id;
    b.addEventListener('click', () => toggle(id));
    return b;
  }));
  const render = () => container.querySelectorAll<HTMLButtonElement>('button').forEach(b => {
    const on = current().includes(b.dataset.id!);
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
    b.title = on && current().length === 1 ? 'At least one layer stays on' : on ? 'Hide this layer' : 'Draw this layer on top';
  });
  render();
  return render;
}

/** Fill one side's driver, sea level and ESCR controls from the region's scenarios. */
function renderScenarioControls(side: 'left' | 'right') {
  const box = $(`#scenario-${side}`);
  const choice = side === 'left' ? S.left : S.right;
  const scenario = scenarioFor(side);
  Object.assign(choice, { driver: scenario.driver, slr: scenario.slr, escr: scenario.escr });
  const opts = options(S.region!, choice.driver);
  const driver = box.querySelector<HTMLSelectElement>('[data-field=driver]')!;
  driver.replaceChildren(...opts.drivers.map(d => new Option(DRIVER_LABELS[d], d, false, d === choice.driver)));
  const slr = box.querySelector<HTMLSelectElement>('[data-field=slr]')!;
  slr.replaceChildren(...opts.slrs.map(s => new Option(slrLabel(s), s, false, s === choice.slr)));
  slr.disabled = opts.slrs.length < 2;
  const escr = box.querySelector<HTMLInputElement>('[data-field=escr]')!;
  escr.checked = choice.escr;
  escr.disabled = !opts.escr;
}

function wireScenarioControls(side: 'left' | 'right') {
  const box = $(`#scenario-${side}`);
  const choice = () => side === 'left' ? S.left : S.right;
  box.querySelector<HTMLSelectElement>('[data-field=driver]')!.addEventListener('change', e => {
    choice().driver = (e.target as HTMLSelectElement).value as Driver;
    void update();
  });
  box.querySelector<HTMLSelectElement>('[data-field=slr]')!.addEventListener('change', e => {
    choice().slr = (e.target as HTMLSelectElement).value;
    void update();
  });
  box.querySelector<HTMLInputElement>('[data-field=escr]')!.addEventListener('change', e => {
    choice().escr = (e.target as HTMLInputElement).checked;
    void update();
  });
}

let renderVariable = () => {};
let renderMode = () => {};
let renderInspectMode = () => {};

// ---------- the maps ----------

/** Write the state to the URL (see writeHash), and show in the Views menu whether it is a figure or saved view. */
function commitHash(push = false) {
  writeHash(push);
  renderViewList(viewMatching(location.hash));
}

const toView = (c: Camera): MapView => ({ center: { longitude: c.lon, latitude: c.lat }, zoom: c.zoom, pitch: c.pitch, bearing: c.bearing });
const toCamera = (v: MapView): Camera => ({ lon: v.center.longitude, lat: v.center.latitude, zoom: v.zoom, pitch: v.pitch ?? 0, bearing: v.bearing ?? 0 });

function defaultView(): MapView {
  const v = S.region!.view;
  return { center: { longitude: v.center[0], latitude: v.center[1] }, zoom: v.zoom,
    pitch: S.mode === '3d' ? v.pitch : 0, bearing: S.mode === '3d' ? v.bearing : 0 };
}

/** Remember where the camera is; once it rests, the position becomes a history entry (Back returns to it). */
function cameraMoved(view: MapView | null = left.getView()) {
  if (!view) return;
  S.camera = toCamera(view);
  window.clearTimeout(cameraTimer);
  cameraTimer = window.setTimeout(() => commitHash(true), CAMERA_SETTLE_MS);
}

/** Show the same camera in both panes. */
function setCamera(view: MapView) {
  left.setView(view);
  right?.setView(view);
}

async function ensureRight() {
  if (right) return right;
  const pane = $('#pane-right');
  pane.hidden = false;
  right = new Pane(pane.querySelector('canvas')!);
  await right.init(S.region!, S.mode);
  const view = left.getView();
  if (view) right.setView(view);
  // Each camera follows the other's user navigation.
  left.onUserView(v => right?.setView(v));
  right.onUserView(v => { left.setView(v); cameraMoved(v); });
  right.map.events.on(MapRuntimeEvent.POINTER_CLICK, ({ x, y }) => void mapClick(right!, x, y));
  return right;
}

function closeRight() {
  if (!right) return;
  right.destroy();
  right = null;
  $('#pane-right').hidden = true;
  // The left canvas grew; a redraw at the new size follows from the resize observer of autk-map.
}

/** Bring the maps, legend, summary and controls in line with the state. */
async function update() {
  stopAnimation(false);
  renderScenarioControls('left');
  $('#scenario-left').classList.toggle('split', S.split);
  $('#side-left-title').hidden = !S.split;
  $('#scenario-right').hidden = !S.split;
  if (S.split) renderScenarioControls('right');
  renderVariable();
  renderMode();

  const a = scenarioFor('left');
  const tasks: Promise<unknown>[] = [left.show(a, S.layers, S.frame)];
  $('#label-left').textContent = S.split ? label(a) : '';
  if (S.split) {
    const pane = await ensureRight();
    const b = scenarioFor('right');
    tasks.push(pane.show(b, S.layers, S.frame !== null && b.frames ? Math.min(S.frame, b.frames.count - 1) : null));
    $('#label-right').textContent = label(b);
  } else closeRight();
  $('#animate').toggleAttribute('disabled', !a.frames);
  $('#animate').title = a.frames ? 'Play the depth of this scenario over time' : 'This scenario has no time steps';
  $('#player').hidden = S.frame === null;
  renderFrameLabel();
  $('#legend').innerHTML = S.frame !== null ? legendHtml('depth', 'Flood depth at this time')
    : [...S.layers].reverse().map(v => legendHtml(v)).join(''); // top layer first, as stacked on the map
  renderSummary();
  commitHash(started);
  started = true;
  setStatus(S.split ? '' : label(a));
  try {
    await Promise.all(tasks);
  } catch (e) {
    console.error(e);
    setStatus(`Could not show the scenario: ${e instanceof Error ? e.message : e}`, true);
  }
  if (S.point) void reinspect();
  void renderRoute();
}

// ---------- animation ----------

function renderFrameLabel() {
  const frames = scenarioFor('left').frames;
  if (!frames || S.frame === null) return;
  const slider = $<HTMLInputElement>('#frame');
  slider.max = String(frames.count - 1);
  slider.value = String(S.frame);
  const minutes = Math.round((S.frame * frames.every) / 60);
  const elapsed = `+${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
  if (frames.start) {
    const t = new Date(Date.parse(frames.start) + S.frame * frames.every * 1000);
    const local = t.toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    $('#frame-label').textContent = `${local} (${elapsed})`;
  } else $('#frame-label').textContent = elapsed;
  $<HTMLButtonElement>('#play').innerHTML = timer !== null ? '&#10074;&#10074;' : '&#9654;';
}

async function showFrame(frame: number) {
  S.frame = frame;
  renderFrameLabel();
  const tasks = [left.show(scenarioFor('left'), S.layers, frame)];
  const b = right && scenarioFor('right');
  if (right && b?.frames) tasks.push(right.show(b, S.layers, Math.min(frame, b.frames.count - 1)));
  await Promise.all(tasks);
  if (S.point) void reinspect();
}

/** Step through the frames, each shown for at least FRAME_MS and only after its tiles are in. */
function play() {
  const frames = scenarioFor('left').frames;
  if (!frames) return;
  if (S.frame === null) { S.frame = 0; void update().then(play); return; }
  const run = timer = window.setTimeout(() => {}, 0);
  renderFrameLabel();
  void (async () => {
    while (timer === run) {
      const start = performance.now();
      const next = S.frame === null || S.frame >= frames.count - 1 ? 0 : S.frame + 1;
      await showFrame(next);
      const rest = FRAME_MS - (performance.now() - start);
      if (rest > 0) await new Promise(r => setTimeout(r, rest));
    }
  })();
}

function stopAnimation(render = true) {
  timer = null;
  if (render) renderFrameLabel();
}

// ---------- flood-aware routing ----------

/** Farthest a picked point may be from a street. */
const SNAP_M = 250;
const CLASS_NAMES = ['dry', 'V1', 'V2', 'V3', 'V4'];
/** Which end the next map click sets, if any. */
let picking: 'from' | 'to' | null = null;
let graphLoad: Promise<StreetGraph> | null = null;
const floodLoads = new Map<string, Promise<StreetFlood>>();
let routeRequest = 0;

function loadGraph(): Promise<StreetGraph> {
  if (!graphLoad) {
    graphLoad = fetch(`/data/${S.region!.streets}`).then(r => {
      if (!r.ok) throw new Error(`Missing street graph /data/${S.region!.streets}: run "npm run prepare-data"`);
      return r.json();
    }).then(parseGraph);
    graphLoad.catch(() => { graphLoad = null; });
  }
  return graphLoad;
}

function loadFlood(file: string, graph: StreetGraph): Promise<StreetFlood> {
  let load = floodLoads.get(file);
  if (!load) {
    load = fetch(`/data/${file}`).then(r => {
      if (!r.ok) throw new Error(`Missing /data/${file}`);
      return r.arrayBuffer();
    }).then(b => parseFlood(b, graph.length.length));
    load.catch(() => floodLoads.delete(file));
    floodLoads.set(file, load);
  }
  return load;
}

function setPicking(which: 'from' | 'to' | null) {
  picking = which;
  $('#pick-from').classList.toggle('on', which === 'from');
  $('#pick-to').classList.toggle('on', which === 'to');
  for (const p of [left, right]) if (p) p.canvas.style.cursor = which ? 'crosshair' : '';
  $('#route-hint').textContent = which
    ? `Click the map to set the ${which === 'from' ? 'start' : 'end'} (Esc to cancel). It moves to the nearest street.`
    : 'Pick a start and an end on the map. The green route avoids the streets this scenario floods; the grey one is ' +
      'the shortest route in dry weather. In the split view each side gets its own route.';
}

/** A map click sets a route end while picking, and otherwise reads the values at the point. */
async function mapClick(pane: Pane, x: number, y: number) {
  if (!picking) return inspect(pane, x, y);
  const at = pane.lonLatAt(x, y);
  if (!at) return;
  const graph = await loadGraph();
  const near = nearestNode(graph, at[0], at[1]);
  if (!near || near.distanceM > SNAP_M) {
    $('#route-result').innerHTML = `<p class="hint">No street within ${SNAP_M} m of that point; pick another.</p>`;
    return;
  }
  const end: [number, number] = [graph.lon[near.node], graph.lat[near.node]];
  if (picking === 'from') S.from = end; else S.to = end;
  setPicking(picking === 'from' && !S.to ? 'to' : null);
  commitHash(true);
  await renderRoute();
}

function renderWeights() {
  const w = S.weights;
  for (const key of ['depth', 'velocity', 'vulnerability'] as const) {
    $<HTMLInputElement>(`#route-${key}`).value = String(w[key]);
    $(`#route-${key}-value`).textContent = String(w[key]);
  }
  $<HTMLSelectElement>('#route-closed').value = String(w.closed);
}

function wireRoute() {
  setPicking(null);
  $('#pick-from').addEventListener('click', () => setPicking(picking === 'from' ? null : 'from'));
  $('#pick-to').addEventListener('click', () => setPicking(picking === 'to' ? null : 'to'));
  $('#clear-route').addEventListener('click', () => {
    S.from = S.to = null;
    setPicking(null);
    commitHash(true);
    void renderRoute();
  });
  $('#reset-weights').addEventListener('click', () => {
    S.weights = { ...DEFAULT_WEIGHTS };
    commitHash(true);
    void renderRoute();
  });
  for (const key of ['depth', 'velocity', 'vulnerability'] as const) {
    const input = $<HTMLInputElement>(`#route-${key}`);
    input.addEventListener('input', () => { $(`#route-${key}-value`).textContent = input.value; });
    input.addEventListener('change', () => {
      S.weights = { ...S.weights, [key]: Number(input.value) };
      commitHash(true);
      void renderRoute();
    });
  }
  $('#route-closed').addEventListener('change', e => {
    S.weights = { ...S.weights, closed: Number((e.target as HTMLSelectElement).value) };
    commitHash(true);
    void renderRoute();
  });
}

/** Compute and draw the route on each pane with that pane's scenario, and list what each route meets. */
async function renderRoute() {
  const mine = ++routeRequest;
  const card = $('#route-card');
  card.hidden = !S.region?.streets;
  if (card.hidden) return;
  renderWeights();
  const panes: ['left' | 'right', Pane][] = [['left', left]];
  if (S.split && right) panes.push(['right', right]);
  $('#clear-route').hidden = !S.from && !S.to;
  if (!S.from && !S.to) {
    for (const [, pane] of panes) pane.showRoute();
    $('#route-result').innerHTML = '';
    return;
  }
  try {
    const graph = await loadGraph();
    const node = (p: [number, number] | null) => p ? nearestNode(graph, p[0], p[1])?.node ?? null : null;
    const from = node(S.from), to = node(S.to);
    const rows: string[] = [];
    for (const [side, pane] of panes) {
      const scenario = scenarioFor(side);
      if (from === null || to === null) { pane.showRoute(null, null, S.from, S.to); continue; }
      const flood = scenario.routing ? await loadFlood(scenario.routing, graph) : null;
      if (mine !== routeRequest) return;
      const shortest = shortestPath(graph, edgeCosts(graph, null, S.weights), from, to);
      const costs = flood ? edgeCosts(graph, flood, S.weights) : null;
      const aware = costs ? shortestPath(graph, costs, from, to) : shortest;
      const cutOff = costs ? [isolated(graph, costs, from) && 'start', isolated(graph, costs, to) && 'end'].filter(Boolean) as string[] : [];
      pane.showRoute(aware ? routeLine(graph, aware) : null, shortest ? routeLine(graph, shortest) : null, S.from, S.to);
      rows.push(routeTable(S.split ? label(scenario) : '', flood !== null,
        aware && summarize(graph, flood, aware), shortest && summarize(graph, flood, shortest), cutOff));
    }
    if (mine !== routeRequest) return;
    $('#route-result').innerHTML = rows.join('') ||
      `<p class="hint">Now pick the ${S.from ? 'end' : 'start'}.</p>`;
  } catch (e) {
    console.error(e);
    $('#route-result').innerHTML = `<p class="hint error">Routing failed: ${e instanceof Error ? e.message : e}</p>`;
  }
}

function routeTable(title: string, hasFlood: boolean, aware: RouteSummary | null, shortest: RouteSummary | null,
                    cutOff: string[] = []): string {
  const km = (m: number) => `${(m / 1000).toFixed(2)} km`;
  const cell = (s: RouteSummary | null, f: (s: RouteSummary) => string) => `<td>${s ? f(s) : '–'}</td>`;
  const head = title ? `<h3>${title}</h3>` : '';
  if (!hasFlood) return `${head}<p class="hint">This scenario has no street data; only the shortest route is drawn.</p>`;
  const closed = aware ? '' : `<p class="hint">${cutOff.length
    ? `The ${cutOff.join(' and the ')} ${cutOff.length > 1 ? 'are' : 'is'} on streets the flood closes.`
    : 'Every way between these points is closed by the flood.'} Open more streets under <i>Closed to traffic</i>, or move an end.</p>`;
  return `${head}${closed}<table class="values route"><tr><th></th><th class="aware">Avoiding the flood</th><th>Shortest</th></tr>` +
    `<tr><th>Length</th>${cell(aware, s => km(s.lengthM))}${cell(shortest, s => km(s.lengthM))}</tr>` +
    `<tr><th>Through water</th>${cell(aware, s => km(s.wetM))}${cell(shortest, s => km(s.wetM))}</tr>` +
    `<tr><th>Deepest</th>${cell(aware, s => s.wetM ? `${s.maxDepth.toFixed(2)} m` : 'dry')}${cell(shortest, s => s.wetM ? `${s.maxDepth.toFixed(2)} m` : 'dry')}</tr>` +
    `<tr><th>Worst class</th>${cell(aware, s => CLASS_NAMES[s.worstClass])}${cell(shortest, s => CLASS_NAMES[s.worstClass])}</tr></table>`;
}

// ---------- point information ----------

/** Inspect a longitude and latitude, as a click there would (also a hook for scripted checks: window.geoflood). */
async function inspectLonLat(lon: number, lat: number) {
  S.point = [lon, lat];
  S.pointXY = null;
  commitHash(true);
  await reinspect();
}

async function inspect(pane: Pane, x: number, y: number) {
  const point = pane.lonLatAt(x, y);
  if (!point) return;
  S.point = point;
  S.pointXY = [x, y];
  commitHash(true);
  await reinspect();
}

/** Forget the inspected point (a view without one was opened). */
function clearInspect() {
  for (const p of [left, right]) p?.map.setGeometryHighlight(null);
  $('#inspect-hint').hidden = false;
  $('#inspect-body').hidden = true;
}

async function reinspect() {
  if (!S.point) return;
  // Both panes share one camera, so a canvas position names the same place in each.
  const [x, y] = left.map.lonLatToScreen(S.point[0], S.point[1]) ?? S.pointXY ?? [0, 0];
  const panes: [string, Pane][] = [['', left]];
  if (right) panes.push(['', right]);
  const values = await Promise.all(panes.map(([, p]) => p.identify(x, y).catch(() => null)));
  const marker = circle(S.point, 9);
  for (const [, p] of panes) p.map.setGeometryHighlight(marker, { sourceCrs: 'EPSG:4326', color: { r: 20, g: 180, b: 60, alpha: 1 } });

  const animating = S.frame !== null;
  const rows = (v: (number | null)[] | null) => {
    if (!v) return '<tr><td colspan="2">No flood data here</td></tr>';
    if (animating) return `<tr><td>Depth at this time</td><td>${fmt(v[0], 'm')}</td></tr>`;
    const cls = v[2] === null ? null : CLASSES[Math.round(v[2]) - 1];
    return `<tr><td>Maximum depth</td><td>${fmt(v[0], 'm')}</td></tr>
      <tr><td>Maximum velocity</td><td>${fmt(v[1], 'm/s')}</td></tr>
      <tr><td>Vulnerability</td><td>${cls ? `<span class="badge" style="background:${cls.color}">${cls.label}</span>` : 'dry'}</td></tr>
      ${cls ? `<tr><td colspan="2" class="hint">${cls.text}</td></tr>` : ''}`;
  };
  const names = S.split ? [label(scenarioFor('left')), label(scenarioFor('right'))] : [label(scenarioFor('left'))];
  $('#inspect-values').innerHTML =
    `<tr><td>Location</td><td>${S.point[1].toFixed(5)}, ${S.point[0].toFixed(5)}</td></tr>` +
    values.map((v, i) => `${S.split ? `<tr><th colspan="2">${i ? 'Right' : 'Left'}: ${names[i]}</th></tr>` : ''}${rows(v)}`).join('');
  $('#inspect-hint').hidden = true;
  $('#inspect-body').hidden = false;
  const depth = values[0]?.[0] ?? null;
  $('#human').hidden = S.inspectMode !== 'human';
  $('#human').innerHTML = humanDepthSvg(depth);
  $('#overview').hidden = S.inspectMode !== 'map';
  if (S.inspectMode === 'map') await showOverview();
}

/** The 2D overview of the information card: the whole region flat, with the inspected point circled in red. */
async function showOverview() {
  const canvas = $<HTMLCanvasElement>('#overview');
  if (!overview) {
    overview = new AutkMap(canvas, { crs: 'EPSG:3857', showUi: false });
    await overview.init();
    const [lon, lat] = S.region!.view.center;
    overview.setView({ center: { longitude: lon, latitude: lat }, zoom: S.region!.view.zoom - 1.6 });
    overview.loadTiles('basemap', { source: TILE_SOURCES.esriWorldImagery });
    overview.draw();
  }
  const scenario = scenarioFor('left');
  const top = S.layers[S.layers.length - 1];
  try { overview.removeLayer('flood'); } catch { /* first time */ }
  overview.loadTiles('flood', { source: await cogSource(scenario.file),
    // The overview shows the top layer only: it is small, and stacked colors would not read at that size.
    colorStyle: colorStyle(top, ({ depth: 0, velocity: 1, vulnerability: 2 } as const)[top]) });
  if (S.point) overview.setGeometryHighlight(circle(S.point, 120), { sourceCrs: 'EPSG:4326', color: { r: 220, g: 30, b: 30, alpha: 1 } });
}

const fmt = (v: number | null | undefined, unit: string) => v === null || v === undefined || !Number.isFinite(v) ? 'dry' : `${v.toFixed(2)} ${unit}`;

/** A circle of `meters` radius around a lon/lat point, as a GeoJSON polygon in EPSG:4326. */
function circle([lon, lat]: [number, number], meters: number): Geometry {
  const ring = [];
  for (let i = 0; i <= 32; i++) {
    const a = (i / 32) * 2 * Math.PI;
    ring.push([lon + (meters * Math.cos(a)) / (111320 * Math.cos((lat * Math.PI) / 180)), lat + (meters * Math.sin(a)) / 110540]);
  }
  return { type: 'Polygon', coordinates: [ring] };
}

// ---------- summary ----------

function renderSummary() {
  const shown = S.split ? [scenarioFor('left'), scenarioFor('right')] : [scenarioFor('left')];
  $('#summary').innerHTML = shown.map((s, i) => {
    const st = s.stats;
    if (!st) return `<p class="hint">${label(s)}: no statistics in the catalog.</p>`;
    const total = st.classKm2.reduce((a, b) => a + b, 0) || 1;
    return `${S.split ? `<b>${i ? 'Right' : 'Left'}</b>: ` : ''}${label(s)}
      <table><tr><td>Flooded area</td><td>${st.floodedKm2.toFixed(2)} km²</td></tr>
      <tr><td>99th percentile depth</td><td>${st.p99Depth.toFixed(2)} m</td></tr>
      <tr><td>95th percentile velocity</td><td>${st.p95Velocity.toFixed(2)} m/s</td></tr></table>
      <div class="bar" title="Flooded area by vulnerability class">${st.classKm2.map((km, k) =>
        `<i style="width:${(km / total) * 100}%;background:${CLASSES[k].color}" title="${CLASSES[k].label}: ${km.toFixed(2)} km²"></i>`).join('')}</div>`;
  }).join('');
}

// ---------- views: the URL, the browser history, saved views and the paper's figures ----------

let appliedHash = '';

/** Show what the URL hash describes: on Back and Forward, and when a saved view or figure is chosen. */
async function applyHash() {
  if (location.hash === appliedHash || location.hash === `#${encodeHash()}`) return;
  appliedHash = location.hash;
  window.clearTimeout(cameraTimer);
  stopAnimation(false);
  readHash();
  $<HTMLInputElement>('#split').checked = S.split;
  left.setMode(S.mode);
  right?.setMode(S.mode);
  setCamera(S.camera ? toView(S.camera) : defaultView());
  if (!S.point) clearInspect();
  started = false; // the hash is already in the history: rewrite it in place, do not add an entry
  await update();
  // The right pane may have opened now; it starts from the left camera.
  if (S.camera) right?.setView(toView(S.camera));
  renderViewList(viewMatching(location.hash));
}

/** The figure or saved view whose hash is `hash`, as a menu value, or '' for none. */
function viewMatching(hash: string): string {
  const same = (h: string) => (h.startsWith('#') ? h : `#${h}`) === hash;
  const figure = (S.region!.figures ?? []).findIndex(f => same(f.hash));
  if (figure >= 0) return `figure:${figure}`;
  const saved = savedViews(S.region!.id).find(v => same(v.hash));
  return saved ? `saved:${saved.name}` : '';
}

function renderViewList(selected = '') {
  const select = $<HTMLSelectElement>('#view-list');
  const figures = S.region!.figures ?? [];
  const saved = savedViews(S.region!.id);
  const group = (label: string, items: { label: string; value: string }[]) => {
    const g = document.createElement('optgroup');
    g.label = label;
    g.append(...items.map(i => new Option(i.label, i.value, false, i.value === selected)));
    return g;
  };
  select.replaceChildren(new Option('Choose a view...', ''),
    ...(figures.length ? [group('Figures of the GeoFlood Studio paper', figures.map((f, i) => ({ label: f.label, value: `figure:${i}` })))] : []),
    ...(saved.length ? [group('Saved in this browser', saved.map(v => ({ label: v.name, value: `saved:${v.name}` })))] : []));
  select.value = selected;
  const figure = selected.startsWith('figure:') ? figures[Number(selected.slice(7))] : null;
  $('#view-note').textContent = figure?.note ?? '';
  $('#view-note').hidden = !figure;
  $('#delete-view').hidden = !selected.startsWith('saved:');
}

function wireViews() {
  renderViewList(viewMatching(location.hash));
  $('#view-list').addEventListener('change', e => {
    const value = (e.target as HTMLSelectElement).value;
    renderViewList(value);
    const hash = value.startsWith('figure:') ? S.region!.figures?.[Number(value.slice(7))]?.hash
      : value.startsWith('saved:') ? savedViews(S.region!.id).find(v => v.name === value.slice(6))?.hash : undefined;
    if (!hash) return;
    history.pushState(null, '', hash.startsWith('#') ? hash : `#${hash}`);
    void applyHash();
  });
  $('#save-view').addEventListener('click', () => {
    const input = $<HTMLInputElement>('#view-name');
    const name = input.value.trim() || `View ${savedViews(S.region!.id).length + 1}`;
    cameraMoved();
    window.clearTimeout(cameraTimer);
    commitHash(true);
    saveView(S.region!.id, { name, hash: `#${encodeHash()}` });
    input.value = '';
    renderViewList(`saved:${name}`);
  });
  $('#view-name').addEventListener('keydown', e => { if ((e as KeyboardEvent).key === 'Enter') $('#save-view').click(); });
  $('#delete-view').addEventListener('click', () => {
    const value = $<HTMLSelectElement>('#view-list').value;
    if (!value.startsWith('saved:')) return;
    deleteView(S.region!.id, value.slice(6));
    renderViewList();
  });
  window.addEventListener('popstate', () => void applyHash());
  window.addEventListener('hashchange', () => void applyHash());
}

// ---------- start ----------

async function main() {
  const catalog = await loadCatalog();
  S.catalog = catalog;
  readHash();
  S.region = catalog.regions.find(r => r.id === S.regionId) ?? catalog.regions[0];
  $('#provenance').textContent = catalog.about + ' Elevation: USGS 3DEP 1 m DEM (2013). Water level: NOAA, The Battery (8518750). ' +
    'Buildings and parks: © OpenStreetMap contributors. Terrain tiles: Mapzen/AWS. Imagery: Esri World Imagery.';
  $('#about-data').textContent = 'The bundled scenarios come from a simple open-data flood model, not from GeoFlood Studio.';

  $<HTMLSelectElement>('#region').replaceChildren(...catalog.regions.map(r => new Option(r.label, r.id, false, r === S.region)));
  $<HTMLSelectElement>('#location').append(...S.region.locations.map((l, i) => new Option(l.label, String(i))));
  wireScenarioControls('left');
  wireScenarioControls('right');
  renderVariable = toggles($('#variable'), VARIABLES, () => S.layers, id => {
    S.layers = toggleLayer(S.layers, id as Variable);
    S.frame = null;
    void update();
  });
  renderMode = segmented($('#mode'), MODES, () => S.mode, id => {
    S.mode = id as Mode;
    left.setMode(S.mode);
    right?.setMode(S.mode);
    renderMode();
    cameraMoved();
  });
  renderInspectMode = segmented($('#inspect-mode'), [['human', 'Human depth'], ['map', '2D map']], () => S.inspectMode, id => {
    S.inspectMode = id as 'human' | 'map';
    renderInspectMode();
    void reinspect();
  });

  $<HTMLInputElement>('#split').checked = S.split;
  $('#split').addEventListener('change', e => {
    S.split = (e.target as HTMLInputElement).checked;
    if (S.split && S.right.driver === S.left.driver && S.right.slr === S.left.slr && S.right.escr === S.left.escr) S.right.escr = !S.left.escr;
    void update();
  });
  $('#location').addEventListener('change', e => {
    const loc = S.region!.locations[Number((e.target as HTMLSelectElement).value)];
    if (!loc) return;
    const view = left.getView();
    void left.map.flyTo({ center: { longitude: loc.center[0], latitude: loc.center[1] }, zoom: loc.zoom,
      pitch: view?.pitch ?? 0, bearing: view?.bearing ?? 0 }, { duration: 1200 }).then(() => {
      const v = left.getView();
      if (v) right?.setView(v);
      cameraMoved(v);
    });
    (e.target as HTMLSelectElement).value = '';
  });
  $('#reset-view').addEventListener('click', () => {
    setCamera(defaultView());
    S.camera = null;
    commitHash(true);
  });
  $('#animate').addEventListener('click', () => { if (timer === null) play(); });
  $('#play').addEventListener('click', () => { if (timer === null) play(); else stopAnimation(); });
  $('#frame').addEventListener('input', e => {
    const frame = Number((e.target as HTMLInputElement).value); // before stopAnimation redraws the slider
    stopAnimation();
    void showFrame(frame);
  });
  $('#leave-animation').addEventListener('click', () => { S.frame = null; void update(); });
  wireRoute();
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape' && picking) setPicking(null);
    if (e.key === ' ' && S.frame !== null && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement)) {
      e.preventDefault();
      if (timer === null) play(); else stopAnimation();
    }
  });

  left = new Pane($<HTMLCanvasElement>('#pane-left canvas'));
  await left.init(S.region, S.mode, S.camera ? toView(S.camera) : undefined);
  left.onUserView(v => cameraMoved(v));
  left.map.events.on(MapRuntimeEvent.POINTER_CLICK, ({ x, y }) => void mapClick(left, x, y));
  left.map.events.on(MapRuntimeEvent.LAYER_ERROR, ({ layerId, message }) => setStatus(`${layerId}: ${message}`, true));
  appliedHash = location.hash;
  wireViews();
  await update();
  if (S.camera) right?.setView(toView(S.camera));
  appliedHash = location.hash;
  Object.assign(window, { geoflood: { S, inspectLonLat, panes: () => [left, right] } });
}

main().catch(e => {
  console.error(e);
  setStatus(e instanceof Error ? e.message : String(e), true);
});

export type { Choice };
