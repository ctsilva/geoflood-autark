// GeoFlood in Autark. A scenario viewer for flood model outputs: pick a region, a flood driver, a sea level and the
// protective infrastructure; see maximum depth, velocity or vulnerability over 3D terrain and buildings; click to read
// the values at a point; compare two scenarios side by side; play a flood's depth over time.
//
//   src/catalog.ts  the scenario catalog and how a choice finds its scenario
//   src/pane.ts     one map: basemap, terrain, buildings and the flood raster (a COG colored on the GPU)
//   src/styles.ts   colors and legends per variable
//   src/human.ts    the human-depth figure of the point card
//   src/state.ts    what the page remembers, and the view as a URL hash
import { AutkMap, MapRuntimeEvent, TILE_SOURCES } from '@urban-toolkit/autk-map';
import type { Geometry } from 'geojson';
import { DRIVER_LABELS, findScenario, label, loadCatalog, options, slrLabel } from './src/catalog';
import type { Choice, Driver, Scenario, Variable } from './src/catalog';
import { Pane, cogSource } from './src/pane';
import type { Mode } from './src/pane';
import { CLASSES, colorStyle, legendHtml } from './src/styles';
import { humanDepthSvg } from './src/human';
import { S, readHash, writeHash } from './src/state';

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const VARIABLES: [Variable, string][] = [['depth', 'Depth'], ['velocity', 'Velocity'], ['vulnerability', 'Vulnerability']];
const MODES: [Mode, string][] = [['3d', '3D'], ['2d', '2D']];
const FRAME_MS = 700;

let left: Pane;
let right: Pane | null = null;
let overview: AutkMap | null = null;
let timer: number | null = null;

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
  right.onUserView(v => left.setView(v));
  right.map.events.on(MapRuntimeEvent.POINTER_CLICK, ({ x, y }) => void inspect(right!, x, y));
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
  const tasks: Promise<unknown>[] = [left.show(a, S.variable, S.frame)];
  $('#label-left').textContent = S.split ? label(a) : '';
  if (S.split) {
    const pane = await ensureRight();
    const b = scenarioFor('right');
    tasks.push(pane.show(b, S.variable, S.frame !== null && b.frames ? Math.min(S.frame, b.frames.count - 1) : null));
    $('#label-right').textContent = label(b);
  } else closeRight();
  $('#animate').toggleAttribute('disabled', !a.frames);
  $('#animate').title = a.frames ? 'Play the depth of this scenario over time' : 'This scenario has no time steps';
  $('#player').hidden = S.frame === null;
  renderFrameLabel();
  $('#legend').innerHTML = legendHtml(S.frame !== null ? 'depth' : S.variable, S.frame !== null ? 'Flood depth at this time' : undefined);
  renderSummary();
  writeHash();
  setStatus(S.split ? '' : label(a));
  try {
    await Promise.all(tasks);
  } catch (e) {
    console.error(e);
    setStatus(`Could not show the scenario: ${e instanceof Error ? e.message : e}`, true);
  }
  if (S.point) void reinspect();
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
  const tasks = [left.show(scenarioFor('left'), S.variable, frame)];
  const b = right && scenarioFor('right');
  if (right && b?.frames) tasks.push(right.show(b, S.variable, Math.min(frame, b.frames.count - 1)));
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

// ---------- point information ----------

/** Inspect a longitude and latitude, as a click there would (also a hook for scripted checks: window.geoflood). */
async function inspectLonLat(lon: number, lat: number) {
  S.point = [lon, lat];
  S.pointXY = null;
  await reinspect();
}

async function inspect(pane: Pane, x: number, y: number) {
  const point = pane.lonLatAt(x, y);
  if (!point) return;
  S.point = point;
  S.pointXY = [x, y];
  await reinspect();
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
    overview.loadTiles('basemap', { source: TILE_SOURCES.osmLight });
    overview.draw();
  }
  const scenario = scenarioFor('left');
  try { overview.removeLayer('flood'); } catch { /* first time */ }
  overview.loadTiles('flood', { source: await cogSource(scenario.file),
    colorStyle: colorStyle(S.variable, ({ depth: 0, velocity: 1, vulnerability: 2 } as const)[S.variable]) });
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

// ---------- start ----------

async function main() {
  const catalog = await loadCatalog();
  S.catalog = catalog;
  readHash();
  S.region = catalog.regions.find(r => r.id === S.regionId) ?? catalog.regions[0];
  $('#provenance').textContent = catalog.about + ' Elevation: USGS 3DEP 1 m DEM (2013). Water level: NOAA, The Battery (8518750). ' +
    'Buildings and parks: © OpenStreetMap contributors. Terrain tiles: Mapzen/AWS.';
  $('#about-data').textContent = 'The bundled scenarios come from a simple open-data flood model, not from GeoFlood Studio.';

  $<HTMLSelectElement>('#region').replaceChildren(...catalog.regions.map(r => new Option(r.label, r.id, false, r === S.region)));
  $<HTMLSelectElement>('#location').append(...S.region.locations.map((l, i) => new Option(l.label, String(i))));
  wireScenarioControls('left');
  wireScenarioControls('right');
  renderVariable = segmented($('#variable'), VARIABLES, () => S.variable, id => {
    S.variable = id as Variable;
    S.frame = null;
    void update();
  });
  renderMode = segmented($('#mode'), MODES, () => S.mode, id => {
    S.mode = id as Mode;
    left.setMode(S.mode);
    right?.setMode(S.mode);
    renderMode();
    writeHash();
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
    });
    (e.target as HTMLSelectElement).value = '';
  });
  $('#reset-view').addEventListener('click', () => {
    const [lon, lat] = S.region!.view.center;
    const view = { center: { longitude: lon, latitude: lat }, zoom: S.region!.view.zoom,
      pitch: S.mode === '3d' ? S.region!.view.pitch : 0, bearing: S.mode === '3d' ? S.region!.view.bearing : 0 };
    left.setView(view);
    right?.setView(view);
  });
  $('#animate').addEventListener('click', () => { if (timer === null) play(); });
  $('#play').addEventListener('click', () => { if (timer === null) play(); else stopAnimation(); });
  $('#frame').addEventListener('input', e => {
    const frame = Number((e.target as HTMLInputElement).value); // before stopAnimation redraws the slider
    stopAnimation();
    void showFrame(frame);
  });
  $('#leave-animation').addEventListener('click', () => { S.frame = null; void update(); });
  window.addEventListener('keydown', e => {
    if (e.key === ' ' && S.frame !== null && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement)) {
      e.preventDefault();
      if (timer === null) play(); else stopAnimation();
    }
  });

  left = new Pane($<HTMLCanvasElement>('#pane-left canvas'));
  await left.init(S.region, S.mode);
  left.map.events.on(MapRuntimeEvent.POINTER_CLICK, ({ x, y }) => void inspect(left, x, y));
  left.map.events.on(MapRuntimeEvent.LAYER_ERROR, ({ layerId, message }) => setStatus(`${layerId}: ${message}`, true));
  await update();
  Object.assign(window, { geoflood: { S, inspectLonLat, panes: () => [left, right] } });
}

main().catch(e => {
  console.error(e);
  setStatus(e instanceof Error ? e.message : String(e), true);
});

export type { Choice };
