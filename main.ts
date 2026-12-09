// GeoFlood in Autark: a scenario viewer for flood model outputs. Pick a flood driver, a sea level and the protective
// infrastructure; see maximum depth, velocity and vulnerability over 3D terrain and buildings; compare two scenarios
// side by side; play the flood over time; click for the values at a point; route around the flooded streets.
//
// This file holds the page together: the scenario controls, the split view, the animation, and the URL (every view
// is a link, and Back returns to the previous one). The parts:
//   src/pane.ts        one map, and the only module that calls Autark (autk-map)
//   src/catalog.ts     the scenario catalog, and how a choice finds its scenario
//   src/state.ts       what the page remembers, and the view as a URL hash
//   src/styles.ts      colors and legends of the variables
//   src/point-card.ts  the values at a clicked point; src/human.ts draws them against an adult and a child
//   src/route-card.ts  flood-aware routing; src/routing.ts is the graph search
//   src/depth-chart.ts depth over time at the inspected point: an autk-plot line chart that steps the animation
//   src/risk-card.ts   buildings at risk: an autk-plot bar chart linked to the maps' buildings
//   src/views.ts       views saved in the browser
//   src/frames.ts      how animation frames are read from their COG
//   src/page.ts        DOM helpers and the App interface the cards use
import type { MapView } from '@urban-toolkit/autk-map';
import { DRIVER_LABELS, VARIABLES, VARIABLE_LABELS, display, findScenario, label, loadCatalog, options, slrLabel } from './src/catalog';
import type { Catalog, Driver, Variable } from './src/catalog';
import { Opening } from './src/latest';
import { $, buttonGroup, errorText, setStatus } from './src/page';
import type { App } from './src/page';
import { Pane, regionView } from './src/pane';
import type { Mode } from './src/pane';
import { PointCard } from './src/point-card';
import { RiskCard } from './src/risk-card';
import { RouteCard } from './src/route-card';
import { S, choice, encodeHash, readHash, toggleLayer, viewAvailable, writeHash } from './src/state';
import type { Camera, Side } from './src/state';
import { CLASSES, legendHtml } from './src/styles';
import { deleteView, saveView, savedViews } from './src/views';

/** Shortest time a frame of the animation stays on screen. */
const FRAME_MS = 700;
/** How long the camera must rest before its position becomes a history entry. */
const CAMERA_SETTLE_MS = 700;

let left: Pane;
let right: Pane | null = null;
let points: PointCard;
let routes: RouteCard;
let risk: RiskCard;
/** While the animation plays, the token of its loop; stopAnimation clears it and the loop ends. */
let playing: symbol | null = null;
/** False until the first view is shown: the start replaces the history entry instead of adding one. */
let started = false;
let cameraTimer: number | undefined;
/** The right pane's map, which takes a while to start and may be closed meanwhile. */
const rightMap = new Opening<Pane>(pane => pane.destroy());
/** The hash of the state on screen: a hash that equals it (because the app wrote it) is not applied again. */
let shownHash = '';
let renderLayers = () => {};
let renderMode = () => {};

const app: App = {
  panes: () => right ? [['left', left], ['right', right]] : [['left', left]],
  scenario: side => findScenario(S.region!, choice(side)),
  display: side => display(app.scenario(side), S.layers, S.frame),
  goToFrame: frame => void goToFrame(frame),
  commit: (push = false) => {
    writeHash(push);
    shownHash = location.hash;
    renderViewList(viewMatching(location.hash));
  },
};

// ---------- the maps ----------

const toView = (c: Camera): MapView => ({ center: { longitude: c.lon, latitude: c.lat }, zoom: c.zoom, pitch: c.pitch, bearing: c.bearing });
const toCamera = (v: MapView): Camera => ({ lon: v.center.longitude, lat: v.center.latitude, zoom: v.zoom, pitch: v.pitch ?? 0, bearing: v.bearing ?? 0 });

/** Remember where the camera is; once it rests, the position becomes a history entry (Back returns to it). */
function cameraMoved(view: MapView | null = left.getView()) {
  if (!view) return;
  S.camera = toCamera(view);
  window.clearTimeout(cameraTimer);
  cameraTimer = window.setTimeout(() => app.commit(true), CAMERA_SETTLE_MS);
}

/** Fly both panes to the same camera. They start from the same view and take the same path, so they stay together. */
function flyCamera(view: MapView): Promise<void> {
  return Promise.all(app.panes().map(([, pane]) => pane.flyTo(view))).then(() => undefined);
}

/** A click inspects the point, or sets a route end while one is being picked. */
function wirePane(pane: Pane) {
  pane.onClick((x, y) => {
    if (routes.isPicking) { void routes.pick(pane, x, y); return; }
    const point = pane.lonLatAt(x, y);
    if (point) void points.inspect(point);
  });
}

/**
 * Open the right pane of the split view, at the left pane's camera; from then on each camera follows the other.
 * Resolves to null when the split view was closed while the map was starting: that map is dropped.
 */
function openRight(): Promise<Pane | null> {
  $('#pane-right').hidden = false;
  return rightMap.open(async () => {
    const pane = new Pane($<HTMLCanvasElement>('#pane-right canvas'));
    try {
      await pane.init(S.region!, S.mode, left.getView() ?? undefined);
    } catch (e) {
      pane.destroy();
      throw e;
    }
    return pane;
  }, pane => {
    right = pane;
    pane.onUserView(v => { left.setView(v); cameraMoved(v); });
    wirePane(pane);
  });
}

function closeRight() {
  rightMap.close();   // a map still starting is dropped when it is ready
  right = null;
  $('#pane-right').hidden = true; // the left canvas grows, and autk-map redraws it at the new size
}

function setMode(mode: Mode) {
  S.mode = mode;
  for (const [, pane] of app.panes()) pane.setMode(mode);
}

/** Bring the maps, legend, summary and cards in line with the state. */
async function update() {
  stopAnimation(false);
  renderScenarioControls('left');
  $('#scenario-left').classList.toggle('split', S.split);
  $('#side-left-title').hidden = !S.split;
  $('#scenario-right').hidden = !S.split;
  if (S.split) renderScenarioControls('right');
  renderLayers();
  renderMode();

  const a = app.scenario('left');
  // The animation follows the left scenario: one without frames ends it, and a frame past its end is its last.
  S.frame = app.display('left').frame;
  const tasks: Promise<unknown>[] = [left.show(app.display('left'))];
  $('#label-left').textContent = S.split ? label(a) : '';
  if (S.split) {
    const pane = await openRight();
    if (pane && S.split) {
      tasks.push(pane.show(app.display('right')));
      $('#label-right').textContent = label(app.scenario('right'));
    }
  } else closeRight();
  $('#animate').toggleAttribute('disabled', !a.frames);
  $('#animate').title = a.frames ? 'Play the depth of this scenario over time' : 'This scenario has no time steps';
  $('#player').hidden = S.frame === null;
  renderFrameLabel();
  renderLegend();
  renderSummary();
  app.commit(started);
  started = true;
  setStatus(S.split ? '' : label(a));
  try {
    await Promise.all(tasks);
  } catch (e) {
    console.error(e);
    setStatus(`Could not show the scenario: ${errorText(e)}`, true);
  }
  void points.refresh();
  void routes.refresh();
  void risk.refresh();
}

// ---------- scenario controls ----------

/** Fill one side's driver, sea level and ESCR controls with the choices the region's scenarios offer. */
function renderScenarioControls(side: Side) {
  const box = $(`#scenario-${side}`);
  const chosen = choice(side);
  // The choice may have had no exact scenario: show the one that is on the map.
  const scenario = app.scenario(side);
  Object.assign(chosen, { driver: scenario.driver, slr: scenario.slr, escr: scenario.escr });
  const opts = options(S.region!, chosen.driver);
  const driver = box.querySelector<HTMLSelectElement>('[data-field=driver]')!;
  driver.replaceChildren(...opts.drivers.map(d => new Option(DRIVER_LABELS[d], d, false, d === chosen.driver)));
  const slr = box.querySelector<HTMLSelectElement>('[data-field=slr]')!;
  slr.replaceChildren(...opts.slrs.map(s => new Option(slrLabel(s), s, false, s === chosen.slr)));
  slr.disabled = opts.slrs.length < 2;
  const escr = box.querySelector<HTMLInputElement>('[data-field=escr]')!;
  escr.checked = chosen.escr;
  escr.disabled = !opts.escr;
}

function wireScenarioControls(side: Side) {
  $(`#scenario-${side}`).addEventListener('change', e => {
    const input = e.target as HTMLSelectElement | HTMLInputElement;
    const chosen = choice(side);
    if (input.dataset.field === 'driver') chosen.driver = input.value as Driver;
    else if (input.dataset.field === 'slr') chosen.slr = input.value;
    else if (input.dataset.field === 'escr') chosen.escr = (input as HTMLInputElement).checked;
    else return;
    void update();
  });
}

/** The area flooded and the share in each vulnerability class, from the catalog's statistics. */
function renderSummary() {
  const sides: Side[] = S.split ? ['left', 'right'] : ['left'];
  $('#summary').innerHTML = sides.map(side => {
    const s = app.scenario(side), st = s.stats;
    if (!st) return `<p class="hint">${label(s)}: no statistics in the catalog.</p>`;
    const total = st.classKm2.reduce((a, b) => a + b, 0) || 1;
    return `${S.split ? `<b>${side === 'left' ? 'Left' : 'Right'}</b>: ` : ''}${label(s)}
      <table><tr><td>Flooded area</td><td>${st.floodedKm2.toFixed(2)} km²</td></tr>
      <tr><td>99th percentile depth</td><td>${st.p99Depth.toFixed(2)} m</td></tr>
      <tr><td>95th percentile velocity</td><td>${st.p95Velocity.toFixed(2)} m/s</td></tr></table>
      <div class="bar" title="Flooded area by vulnerability class">${st.classKm2.map((km, k) =>
        `<i style="width:${(km / total) * 100}%;background:${CLASSES[k].color}" title="${CLASSES[k].label}: ${km.toFixed(2)} km²"></i>`).join('')}</div>`;
  }).join('');
}

// ---------- animation ----------

/** The slider and the time of the frame shown. */
function renderFrameLabel() {
  const frames = app.scenario('left').frames;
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
  $('#play').innerHTML = playing ? '&#10074;&#10074;' : '&#9654;';
}

/** One legend per kind of display on screen: a frame's depth, and the layers of the maxima (top layer first). */
function renderLegend() {
  const legends = app.panes().map(([side]) => app.display(side).frame !== null ? legendHtml('depth', 'Flood depth at this time')
    : [...S.layers].reverse().map(v => legendHtml(v)).join(''));
  $('#legend').innerHTML = [...new Set(legends)].join('');
}

async function showFrame(frame: number) {
  S.frame = frame;
  renderFrameLabel();
  // A side without frames keeps its maxima, already on screen.
  await Promise.all(app.panes().map(([side, pane]) => app.display(side).frame !== null ? pane.show(app.display(side)) : undefined));
  void points.refresh();
}

/** Show one frame, paused: from the depth chart. Outside the animation view this opens it. */
async function goToFrame(frame: number) {
  stopAnimation(false);
  if (S.frame === null) { S.frame = frame; await update(); } else await showFrame(frame);
  renderFrameLabel();
  app.commit();
}

/** Step through the frames in a loop, each shown for at least FRAME_MS and only once its tiles are in. */
function play() {
  const frames = app.scenario('left').frames;
  if (!frames) return;
  if (S.frame === null) { S.frame = 0; void update().then(play); return; }
  const run = playing = Symbol('play');
  renderFrameLabel();
  void (async () => {
    while (playing === run) {
      const start = performance.now();
      await showFrame(S.frame === null || S.frame >= frames.count - 1 ? 0 : S.frame + 1);
      const rest = FRAME_MS - (performance.now() - start);
      if (rest > 0) await new Promise(r => setTimeout(r, rest));
    }
  })();
}

/** Stop the player; with `render`, the user paused it, so the frame on screen goes into the URL. */
function stopAnimation(render = true) {
  const wasPlaying = playing !== null;
  playing = null;
  if (!render) return;
  renderFrameLabel();
  if (wasPlaying) app.commit();
}

const togglePlay = () => { if (playing) stopAnimation(); else play(); };

// ---------- views: the URL, the browser history, saved views and the paper's figures ----------

/** Show what the URL hash describes: on Back and Forward, and when a saved view or figure is chosen. */
async function applyHash() {
  if (location.hash === shownHash) return;
  shownHash = location.hash;
  window.clearTimeout(cameraTimer);
  stopAnimation(false);
  readHash();
  $<HTMLInputElement>('#split').checked = S.split;
  setMode(S.mode);
  const view = S.camera ? toView(S.camera) : regionView(S.region!, S.mode);
  const hadRight = right !== null;
  void flyCamera(view);
  if (!S.point) points.clear();
  started = false; // the hash is already in the history: rewrite it in place, do not add an entry
  await update();
  // A right pane that opened just now started from the left camera in mid-flight: put it where the flight ends.
  if (!hadRight) right?.setView(view);
  renderViewList(viewMatching(location.hash));
}

/** The figure or saved view whose hash is `hash`, as a menu value ("figure:3", "saved:name"), or '' for none. */
function viewMatching(hash: string): string {
  const same = (h: string) => (h.startsWith('#') ? h : `#${h}`) === hash;
  const figure = (S.region!.figures ?? []).findIndex(f => same(f.hash));
  if (figure >= 0) return `figure:${figure}`;
  const saved = savedViews(S.region!.id).find(v => same(v.hash));
  return saved ? `saved:${saved.name}` : '';
}

/** The Views menu: the paper's figures, then the views saved in this browser. */
function renderViewList(selected = '') {
  const select = $<HTMLSelectElement>('#view-list');
  const figures = S.region!.figures ?? [];
  const saved = savedViews(S.region!.id);
  const group = (name: string, items: { label: string; value: string; disabled?: boolean }[]) => {
    const g = document.createElement('optgroup');
    g.label = name;
    g.append(...items.map(i => Object.assign(new Option(i.label, i.value, false, i.value === selected), { disabled: !!i.disabled })));
    return g;
  };
  // A figure whose scenarios this catalog lacks is listed but disabled: the closest scenario would be a different view.
  const figureItems = figures.map((f, i) => viewAvailable(S.region!, f.hash)
    ? { label: f.label, value: `figure:${i}` }
    : { label: `${f.label} (scenario not prepared)`, value: `figure:${i}`, disabled: true });
  select.replaceChildren(new Option('Choose a view...', ''),
    ...(figures.length ? [group('Figures of the GeoFlood Studio paper', figureItems)] : []),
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
    cameraMoved(); // record the camera now, not after it settles
    window.clearTimeout(cameraTimer);
    app.commit(true);
    saveView(S.region!.id, { name, hash: `#${encodeHash()}` });
    input.value = '';
    renderViewList(`saved:${name}`);
  });
  $('#view-name').addEventListener('keydown', e => { if (e.key === 'Enter') $('#save-view').click(); });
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

function wireControls(catalog: Catalog) {
  const region = $<HTMLSelectElement>('#region');
  region.replaceChildren(...catalog.regions.map(r => new Option(r.label, r.id, false, r === S.region)));
  // Another region has other data and another camera: start the page again there.
  region.addEventListener('change', () => { location.hash = `region=${region.value}`; location.reload(); });
  wireScenarioControls('left');
  wireScenarioControls('right');
  renderLayers = buttonGroup($('#variable'), VARIABLES.map(v => [v, VARIABLE_LABELS[v]]), id => S.layers.includes(id as Variable), id => {
    S.layers = toggleLayer(S.layers, id as Variable);
    S.frame = null;
    void update();
  }, (_, on) => on && S.layers.length === 1 ? 'At least one layer stays on' : on ? 'Hide this layer' : 'Draw this layer on top');
  renderMode = buttonGroup($('#mode'), [['3d', '3D'], ['2d', '2D']], id => S.mode === id, id => {
    setMode(id as Mode);
    renderMode();
    cameraMoved();
  });

  $<HTMLInputElement>('#split').checked = S.split;
  $('#split').addEventListener('change', e => {
    S.split = (e.target as HTMLInputElement).checked;
    // A split on the same scenario twice would show nothing new: compare with and without ESCR instead.
    const same = S.right.driver === S.left.driver && S.right.slr === S.left.slr && S.right.escr === S.left.escr;
    if (S.split && same) S.right.escr = !S.left.escr;
    void update();
  });
  const locations = $<HTMLSelectElement>('#location');
  locations.append(...S.region!.locations.map((l, i) => new Option(l.label, String(i))));
  locations.addEventListener('change', () => {
    const loc = S.region!.locations[Number(locations.value)];
    locations.value = '';
    if (!loc) return;
    const view = left.getView();
    void flyCamera({ center: { longitude: loc.center[0], latitude: loc.center[1] }, zoom: loc.zoom,
      pitch: view?.pitch ?? 0, bearing: view?.bearing ?? 0 }).then(() => cameraMoved());
  });
  $('#reset-view').addEventListener('click', () => {
    void flyCamera(regionView(S.region!, S.mode));
    S.camera = null;
    app.commit(true);
  });

  $('#animate').addEventListener('click', () => { if (!playing) play(); });
  $('#play').addEventListener('click', togglePlay);
  $('#frame').addEventListener('input', e => {
    const frame = Number((e.target as HTMLInputElement).value); // read before stopAnimation redraws the slider
    stopAnimation();
    void showFrame(frame).then(() => app.commit());
  });
  $('#leave-animation').addEventListener('click', () => { S.frame = null; void update(); });
  window.addEventListener('keydown', e => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement;
    if (e.key === ' ' && S.frame !== null && !typing) { e.preventDefault(); togglePlay(); }
  });
}

async function main() {
  const catalog = await loadCatalog();
  readHash();
  S.region = catalog.regions.find(r => r.id === S.regionId) ?? catalog.regions[0];
  $('#provenance').textContent = catalog.about + ' Elevation: USGS 3DEP 1 m DEM (2013). Water level: NOAA, The Battery (8518750). ' +
    'Buildings and parks: © OpenStreetMap contributors. Terrain tiles: Mapzen/AWS. Imagery: Esri World Imagery.';
  $('#about-data').textContent = 'The bundled scenarios come from a simple open-data flood model, not from GeoFlood Studio.';

  left = new Pane($<HTMLCanvasElement>('#pane-left canvas'));
  await left.init(S.region, S.mode, S.camera ? toView(S.camera) : undefined);
  left.onUserView(v => { right?.setView(v); cameraMoved(v); });
  left.onError(message => setStatus(message, true));
  points = new PointCard(app);
  routes = new RouteCard(app);
  risk = new RiskCard(app);
  wirePane(left);
  wireControls(catalog);
  wireViews();
  await update();
  // A hook for scripted checks (scripts/screenshot.mjs): the state, the panes, and inspecting a point.
  Object.assign(window, { geoflood: { S, panes: () => [left, right], inspectLonLat: (lon: number, lat: number) => points.inspect([lon, lat]) } });
}

main().catch(e => {
  console.error(e);
  setStatus(errorText(e), true);
});
