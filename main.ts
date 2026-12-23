// GeoFlood in Autark: a scenario viewer for flood model outputs. Pick a flood driver, a sea level and the protective
// infrastructure; see maximum depth, velocity and vulnerability over 3D terrain and buildings; compare two scenarios
// side by side; play the flood over time; click for the values at a point; route around the flooded streets.
//
// This file holds the page together: the scenario controls, the split view, the animation, and the URL (every view
// is a link, and Back returns to the previous one). The parts:
//   src/pane.ts        one map, and the only module that calls Autark (autk-map)
//   src/catalog.ts     the scenario catalog, and how a choice finds its scenario
//   src/state.ts       what the page remembers: the view as an autk-ui state model, kept in the URL hash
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
import { Latest, Opening, bindUrl } from '@urban-toolkit/autk-ui';
import { segmented, toggles } from '@urban-toolkit/autk-ui/dom';
import { $, errorText, setStatus } from './src/page';
import type { App } from './src/page';
import { Pane, regionView } from './src/pane';
import { PointCard } from './src/point-card';
import { RiskCard } from './src/risk-card';
import { RouteCard } from './src/route-card';
import { isShown, page, settings, viewAvailable, viewHash } from './src/state';
import type { Side, View } from './src/state';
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
let cameraTimer: number | undefined;
/** The right pane's map, which takes a while to start and may be closed meanwhile. */
const rightMap = new Opening<Pane>(pane => pane.destroy());
/** The view on screen: the state model's current value. */
const view = () => settings.value;
/**
 * The source of a change that is already on screen and only needs recording: a frame the animation drew, a camera the
 * user moved, a choice corrected while redrawing. The view listener (followView) redraws for every other change.
 */
const DRAWN = 'drawn';

const app: App = {
  panes: () => right ? [['left', left], ['right', right]] : [['left', left]],
  scenario: side => findScenario(page.region!, view()[side]),
  display: side => display(app.scenario(side), view().layer, view().frame),
  goToFrame: frame => void goToFrame(frame),
};

// ---------- the maps ----------

/** The map view of a `cam` value: longitude, latitude, zoom, pitch, bearing. */
const toMapView = ([lon, lat, zoom, pitch, bearing]: readonly number[]): MapView =>
  ({ center: { longitude: lon, latitude: lat }, zoom, pitch, bearing });
const toCam = (v: MapView) => [v.center.longitude, v.center.latitude, v.zoom, v.pitch ?? 0, v.bearing ?? 0];

/** Once the camera rests, its position becomes a history entry (Back returns to it). */
function cameraMoved(mapView: MapView | null = left.getView()) {
  window.clearTimeout(cameraTimer);
  if (!mapView) return;
  cameraTimer = window.setTimeout(() => settings.set('cam', toCam(mapView), { history: 'push', source: DRAWN }), CAMERA_SETTLE_MS);
}

/** Record the camera now, not once it rests (before saving the view). */
function cameraNow() {
  window.clearTimeout(cameraTimer);
  const mapView = left.getView();
  if (mapView) settings.set('cam', toCam(mapView), { history: 'push', source: DRAWN });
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
      await pane.init(page.region!, view().mode, left.getView() ?? undefined);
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

const redraws = new Latest();
let scheduled: Promise<boolean> | null = null;

/** Run update() once for all the changes made in this turn; resolves when it is done. */
function scheduleUpdate(): Promise<boolean> {
  if (scheduled) return scheduled;
  const current = redraws.start();
  scheduled = Promise.resolve().then(() => { scheduled = null; return update(current); });
  return scheduled;
}

/** Bring the page in line with the view. A superseded redraw returns false to its caller. */
async function update(current: () => boolean) {
  stopAnimation();
  const { split } = view();
  renderScenarioControls('left');
  $('#scenario-left').classList.toggle('split', split);
  $('#side-left-title').hidden = !split;
  $('#scenario-right').hidden = !split;
  $<HTMLInputElement>('#split').checked = split;
  if (split) renderScenarioControls('right');

  const a = app.scenario('left');
  // The animation follows the left scenario: one without frames ends it, and a frame past its end is its last.
  settings.set('frame', app.display('left').frame, { source: DRAWN });
  $('#label-left').textContent = split ? label(a) : '';
  if (split) $('#label-right').textContent = label(app.scenario('right'));
  else closeRight();
  $('#animate').toggleAttribute('disabled', !a.frames);
  $('#animate').title = a.frames ? 'Play the depth of this scenario over time' : 'This scenario has no time steps';
  $('#player').hidden = view().frame === null;
  renderFrameLabel();
  renderLegend();
  renderSummary();
  setStatus(split ? '' : label(a));
  async function showRight() {
    const pane = await openRight();
    if (current() && pane) await pane.show(app.display('right'));
  }
  try {
    await Promise.all([left.show(app.display('left')), split ? showRight() : undefined]);
  } catch (e) {
    if (!current()) return false;
    console.error(e);
    setStatus(`Could not show the scenario: ${errorText(e)}`, true);
  }
  if (!current()) return false;
  void points.refresh();
  void routes.refresh();
  void risk.refresh();
  return true;
}

// ---------- scenario controls ----------

/** Fill one side's driver, sea level and ESCR controls with the choices the region's scenarios offer. */
function renderScenarioControls(side: Side) {
  const box = $(`#scenario-${side}`);
  // The choice may have had no exact scenario: show the one that is on the map, and make it the choice.
  const scenario = app.scenario(side);
  settings.set(side, { driver: scenario.driver, slr: scenario.slr, escr: scenario.escr }, { source: DRAWN });
  const chosen = view()[side];
  const opts = options(page.region!, chosen.driver);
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
    const chosen = view()[side];
    const field = input.dataset.field;
    if (field === 'driver') settings.set(side, { ...chosen, driver: input.value as Driver }, { history: 'push' });
    else if (field === 'slr') settings.set(side, { ...chosen, slr: input.value }, { history: 'push' });
    else if (field === 'escr') settings.set(side, { ...chosen, escr: (input as HTMLInputElement).checked }, { history: 'push' });
  });
}

/** The area flooded and the share in each vulnerability class, from the catalog's statistics. */
function renderSummary() {
  const split = view().split;
  const sides: Side[] = split ? ['left', 'right'] : ['left'];
  $('#summary').innerHTML = sides.map(side => {
    const s = app.scenario(side), st = s.stats;
    if (!st) return `<p class="hint">${label(s)}: no statistics in the catalog.</p>`;
    const total = st.classKm2.reduce((a, b) => a + b, 0) || 1;
    return `${split ? `<b>${side === 'left' ? 'Left' : 'Right'}</b>: ` : ''}${label(s)}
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
  const frame = view().frame;
  if (!frames || frame === null) return;
  const slider = $<HTMLInputElement>('#frame');
  slider.max = String(frames.count - 1);
  slider.value = String(frame);
  const minutes = Math.round((frame * frames.every) / 60);
  const elapsed = `+${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
  if (frames.start) {
    const t = new Date(Date.parse(frames.start) + frame * frames.every * 1000);
    const local = t.toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    $('#frame-label').textContent = `${local} (${elapsed})`;
  } else $('#frame-label').textContent = elapsed;
  $('#play').innerHTML = playing ? '&#10074;&#10074;' : '&#9654;';
}

/** One legend per kind of display on screen: a frame's depth, and the layers of the maxima (top layer first). */
function renderLegend() {
  const sides: Side[] = view().split ? ['left', 'right'] : ['left'];
  const legends = sides.map(side => app.display(side).frame !== null ? legendHtml('depth', 'Flood depth at this time')
    : [...view().layer].reverse().map(v => legendHtml(v)).join(''));
  $('#legend').innerHTML = [...new Set(legends)].join('');
}

async function showFrame(frame: number) {
  settings.set('frame', frame, { source: DRAWN });
  renderFrameLabel();
  // A side without frames keeps its maxima, already on screen.
  await Promise.all(app.panes().map(([side, pane]) => app.display(side).frame !== null ? pane.show(app.display(side)) : undefined));
  void points.refresh();
}

/** Show one frame, paused: from the depth chart. Outside the animation view this opens it. */
async function goToFrame(frame: number) {
  stopAnimation();
  if (view().frame === null) { settings.set('frame', frame, { history: 'push' }); await scheduleUpdate(); } else await showFrame(frame);
  renderFrameLabel();
}

/** Step through the frames in a loop, each shown for at least FRAME_MS and only once its tiles are in. */
function play() {
  const frames = app.scenario('left').frames;
  if (!frames) return;
  if (view().frame === null) {
    settings.set('frame', 0, { history: 'push' });
    void scheduleUpdate().then(current => { if (current && view().frame !== null) play(); });
    return;
  }
  const run = playing = Symbol('play');
  renderFrameLabel();
  void (async () => {
    while (playing === run) {
      const start = performance.now();
      const frame = view().frame;
      await showFrame(frame === null || frame >= frames.count - 1 ? 0 : frame + 1);
      const rest = FRAME_MS - (performance.now() - start);
      if (rest > 0) await new Promise(r => setTimeout(r, rest));
    }
  })();
}

/** Stop the player, on the frame on screen (the URL follows the frames as they play). */
function stopAnimation() {
  playing = null;
  renderFrameLabel();
}

const togglePlay = () => { if (playing) stopAnimation(); else play(); };

// ---------- views: the URL, the browser history, saved views and the paper's figures ----------

/** Show a view restored from the URL: on Back and Forward, and when a saved view or figure is chosen. */
async function applyView() {
  window.clearTimeout(cameraTimer);
  stopAnimation();
  const { cam, mode, point } = view();
  for (const [, pane] of app.panes()) pane.setMode(mode);
  const target = cam ? toMapView(cam) : regionView(page.region!, mode);
  const hadRight = right !== null;
  void flyCamera(target);
  if (!point) points.clear();
  const applied = await scheduleUpdate();
  // A right pane that opened just now started from the left camera in mid-flight: put it where the flight ends.
  if (applied && !hadRight && view().cam === cam && view().mode === mode) right?.setView(target);
}

/** The figure or saved view on screen, as a menu value ("figure:3", "saved:name"), or '' for none. */
function viewMatching(): string {
  const figure = (page.region!.figures ?? []).findIndex(f => isShown(f.hash) && viewAvailable(page.region!, f.hash));
  if (figure >= 0) return `figure:${figure}`;
  const saved = savedViews(page.region!.id).find(v => isShown(v.hash));
  return saved ? `saved:${saved.name}` : '';
}

/** The Views menu: the paper's figures, then the views saved in this browser. */
function renderViewList(selected = '') {
  const select = $<HTMLSelectElement>('#view-list');
  const figures = page.region!.figures ?? [];
  const saved = savedViews(page.region!.id);
  const group = (name: string, items: { label: string; value: string; disabled?: boolean }[]) => {
    const g = document.createElement('optgroup');
    g.label = name;
    g.append(...items.map(i => Object.assign(new Option(i.label, i.value, false, i.value === selected), { disabled: !!i.disabled })));
    return g;
  };
  // A figure whose scenarios this catalog lacks is listed but disabled: the closest scenario would be a different view.
  const figureItems = figures.map((f, i) => viewAvailable(page.region!, f.hash)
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
  renderViewList(viewMatching());
  $('#view-list').addEventListener('change', e => {
    const value = (e.target as HTMLSelectElement).value;
    renderViewList(value);
    const hash = value.startsWith('figure:') ? page.region!.figures?.[Number(value.slice(7))]?.hash
      : value.startsWith('saved:') ? savedViews(page.region!.id).find(v => v.name === value.slice(6))?.hash : undefined;
    if (!hash) return;
    // As if the URL had changed: a history step, which the view listener applies.
    settings.restore(new URLSearchParams(hash.replace(/^#/, '')), { history: 'push', source: 'url' });
  });
  $('#save-view').addEventListener('click', () => {
    const input = $<HTMLInputElement>('#view-name');
    const name = input.value.trim() || `View ${savedViews(page.region!.id).length + 1}`;
    cameraNow();
    saveView(page.region!.id, { name, hash: `#${viewHash()}` });
    input.value = '';
    renderViewList(`saved:${name}`);
  });
  $('#view-name').addEventListener('keydown', e => { if (e.key === 'Enter') $('#save-view').click(); });
  $('#delete-view').addEventListener('click', () => {
    const value = $<HTMLSelectElement>('#view-list').value;
    if (!value.startsWith('saved:')) return;
    deleteView(page.region!.id, value.slice(6));
    renderViewList();
  });
}

/**
 * Follow the view: every control only changes the model, and the page is redrawn here. A view restored from the URL
 * (Back, Forward, a figure or saved view) is applied whole; a change already on screen (DRAWN) is only recorded.
 */
function followView() {
  settings.onChange((next, previous, { source }) => {
    if (source === 'url') { void applyView().then(() => renderViewList(viewMatching())); return; }
    if (source !== DRAWN) redraw(next, previous);
    renderViewList(viewMatching());
  });
}

/** Redraw what a control changed. Changes made in the same turn are drawn by one update(). */
function redraw(next: View, previous: View) {
  const changed = (...keys: (keyof View)[]) => keys.some(key => next[key] !== previous[key]);
  if (changed('mode')) {
    for (const [, pane] of app.panes()) pane.setMode(next.mode);
    cameraMoved();
  }
  if (changed('region', 'left', 'right', 'layer', 'split', 'frame')) void scheduleUpdate();   // refreshes the cards too
  else {
    if (changed('point')) { if (next.point) void points.refresh(); else points.clear(); }
    if (changed('from', 'to', 'rw')) void routes.refresh();
  }
}

// ---------- start ----------

function wireControls(catalog: Catalog) {
  const region = $<HTMLSelectElement>('#region');
  region.replaceChildren(...catalog.regions.map(r => new Option(r.label, r.id, false, r === page.region)));
  // Another region has other data and another camera: start the page again there.
  region.addEventListener('change', () => { location.hash = `region=${region.value}`; location.reload(); });
  wireScenarioControls('left');
  wireScenarioControls('right');
  mount('#variable', toggles(settings, 'layer', {
    label: 'Layers drawn', className: 'seg', text: v => VARIABLE_LABELS[v], history: 'push',
    title: (_, on) => on && view().layer.length === 1 ? 'At least one layer stays on' : on ? 'Hide this layer' : 'Draw this layer on top',
  }));
  mount('#mode', segmented(settings, 'mode', { label: 'Map view', className: 'seg', text: m => m.toUpperCase() }));

  $('#split').addEventListener('change', e => {
    const split = (e.target as HTMLInputElement).checked;
    const { left: l, right: r } = view();
    // A split on the same scenario twice would show nothing new: compare with and without ESCR instead.
    const same = r.driver === l.driver && r.slr === l.slr && r.escr === l.escr;
    settings.update({ split, ...(split && same ? { right: { ...r, escr: !l.escr } } : {}) }, { history: 'push' });
  });
  const locations = $<HTMLSelectElement>('#location');
  locations.append(...page.region!.locations.map((l, i) => new Option(l.label, String(i))));
  locations.addEventListener('change', () => {
    const loc = page.region!.locations[Number(locations.value)];
    locations.value = '';
    if (!loc) return;
    const now = left.getView();
    void flyCamera({ center: { longitude: loc.center[0], latitude: loc.center[1] }, zoom: loc.zoom,
      pitch: now?.pitch ?? 0, bearing: now?.bearing ?? 0 }).then(() => cameraMoved());
  });
  $('#reset-view').addEventListener('click', () => {
    window.clearTimeout(cameraTimer);
    void flyCamera(regionView(page.region!, view().mode));
    settings.set('cam', null, { history: 'push', source: DRAWN });
  });

  $('#animate').addEventListener('click', () => { if (!playing) play(); });
  $('#play').addEventListener('click', togglePlay);
  $('#frame').addEventListener('input', e => {
    const frame = Number((e.target as HTMLInputElement).value); // read before stopAnimation redraws the slider
    stopAnimation();
    void showFrame(frame);
  });
  $('#leave-animation').addEventListener('click', () => settings.set('frame', null, { history: 'push' }));
  window.addEventListener('keydown', e => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement;
    if (e.key === ' ' && view().frame !== null && !typing) { e.preventDefault(); togglePlay(); }
  });
}

/** Put an autk-ui button group where the page has its placeholder, under the placeholder's id. */
function mount(selector: string, control: { element: HTMLElement }) {
  const placeholder = $(selector);
  control.element.id = placeholder.id;
  placeholder.replaceWith(control.element);
}

async function main() {
  const catalog = await loadCatalog();
  bindUrl(settings, { part: 'hash' });   // the view starts from the link, and the link follows the view
  page.region = catalog.regions.find(r => r.id === view().region) ?? catalog.regions[0];
  settings.set('region', page.region.id);
  $('#provenance').textContent = catalog.about + ' Elevation: USGS 3DEP 1 m DEM (2013). Water level: NOAA, The Battery (8518750). ' +
    'Buildings and parks: © OpenStreetMap contributors. Terrain tiles: Mapzen/AWS. Imagery: Esri World Imagery.';
  $('#about-data').textContent = 'The bundled scenarios come from a simple open-data flood model, not from GeoFlood Studio.';

  left = new Pane($<HTMLCanvasElement>('#pane-left canvas'));
  const { cam } = view();
  await left.init(page.region, view().mode, cam ? toMapView(cam) : undefined);
  left.onUserView(v => { right?.setView(v); cameraMoved(v); });
  left.onError(message => setStatus(message, true));
  points = new PointCard(app);
  routes = new RouteCard(app);
  risk = new RiskCard(app);
  wirePane(left);
  wireControls(catalog);
  wireViews();
  followView();
  await scheduleUpdate();
  // A hook for scripted checks (scripts/screenshot.mjs): the view, the panes, and inspecting a point.
  Object.assign(window, { geoflood: { settings, panes: () => [left, right], inspectLonLat: (lon: number, lat: number) => points.inspect([lon, lat]) } });
}

main().catch(e => {
  console.error(e);
  setStatus(errorText(e), true);
});
