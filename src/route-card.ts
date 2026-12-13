// The flood-aware route card: pick a start and an end on the map, and each pane draws two routes on its own
// scenario, the one that avoids the flood (green) and the shortest in dry weather (grey), with a table of what each
// meets. The graph search is in routing.ts; this file loads the data, handles the picking and renders the results.
import { Latest } from '@urban-toolkit/autk-ui';
import { label } from './catalog';
import { $, errorText } from './page';
import type { App } from './page';
import type { Pane } from './pane';
import { DEFAULT_WEIGHTS, edgeCosts, isolated, nearestNode, parseFlood, parseGraph, routeLine, shortestPath, summarize } from './routing';
import type { RouteSummary, StreetFlood, StreetGraph } from './routing';
import { page, settings } from './state';
import type { LonLat, View } from './state';

type End = 'from' | 'to';

/** Farthest a picked point may be from a street. */
const SNAP_M = 250;
const CLASS_NAMES = ['dry', 'V1', 'V2', 'V3', 'V4'];
const WEIGHTS = ['depth', 'velocity', 'vulnerability'] as const;

export class RouteCard {
  /** Which end the next map click sets, if any. */
  private picking: End | null = null;
  private readonly picks = new Latest();
  /** Counts refresh() calls, so a slow one that was overtaken does not draw over a newer one. */
  private request = 0;
  private graph: Promise<StreetGraph> | null = null;
  private floods = new Map<string, Promise<StreetFlood>>();

  constructor(private readonly app: App) {
    this.setPicking(null);
    $('#pick-from').addEventListener('click', () => this.setPicking(this.picking === 'from' ? null : 'from'));
    $('#pick-to').addEventListener('click', () => this.setPicking(this.picking === 'to' ? null : 'to'));
    $('#clear-route').addEventListener('click', () => {
      this.setPicking(null);
      this.changed({ from: null, to: null });
    });
    $('#reset-weights').addEventListener('click', () => {
      this.changed({ rw: DEFAULT_WEIGHTS });
    });
    for (const key of WEIGHTS) {
      const input = $<HTMLInputElement>(`#route-${key}`);
      input.addEventListener('input', () => { $(`#route-${key}-value`).textContent = input.value; });
      input.addEventListener('change', () => {
        this.changed({ rw: { ...settings.value.rw, [key]: Number(input.value) } });
      });
    }
    $<HTMLSelectElement>('#route-closed').addEventListener('change', e => {
      this.changed({ rw: { ...settings.value.rw, closed: Number((e.target as HTMLSelectElement).value) } });
    });
    window.addEventListener('keydown', e => { if (e.key === 'Escape') this.setPicking(null); });
  }

  /** Whether the next map click sets a route end (instead of inspecting the point). */
  get isPicking() { return this.picking !== null; }

  /** Set the end being picked to the street vertex nearest the clicked point. */
  async pick(pane: Pane, x: number, y: number) {
    const end = this.picking;
    const at = pane.lonLatAt(x, y);
    if (!at || !end) return;
    const current = this.picks.start();
    let graph: StreetGraph;
    try {
      graph = await this.loadGraph();
    } catch (error) {
      if (current()) this.showError(error);
      return;
    }
    if (!current()) return;
    const near = nearestNode(graph, at[0], at[1]);
    if (!near || near.distanceM > SNAP_M) {
      $('#route-result').innerHTML = `<p class="hint">No street within ${SNAP_M} m of that point; pick another.</p>`;
      return;
    }
    // After the start, go on to the end unless it is set.
    this.setPicking(end === 'from' && !settings.value.to ? 'to' : null);
    this.changed({ [end]: [graph.lon[near.node], graph.lat[near.node]] });
  }

  /** Compute and draw the routes on each pane with that pane's scenario, and list what each route meets. */
  async refresh() {
    const mine = ++this.request;
    const card = $('#route-card');
    card.hidden = !page.region?.streets;
    if (card.hidden) return;
    const v = settings.value;
    this.renderWeights();
    const panes = this.app.panes();
    $('#clear-route').hidden = !v.from && !v.to;
    if (!v.from && !v.to) {
      for (const [, pane] of panes) pane.showRoute();
      $('#route-result').innerHTML = '';
      return;
    }
    try {
      const graph = await this.loadGraph();
      if (mine !== this.request) return;
      const node = (p: LonLat | null) => p ? nearestNode(graph, p[0], p[1])?.node ?? null : null;
      const from = node(v.from), to = node(v.to);
      const tables: string[] = [];
      for (const [side, pane] of panes) {
        if (from === null || to === null) { pane.showRoute(null, null, v.from, v.to); continue; }
        const scenario = this.app.scenario(side);
        const flood = scenario.routing ? await this.loadFlood(scenario.routing, graph) : null;
        if (mine !== this.request) return;
        const shortest = shortestPath(graph, edgeCosts(graph, null, v.rw), from, to);
        const costs = flood && edgeCosts(graph, flood, v.rw);
        const aware = costs ? shortestPath(graph, costs, from, to) : shortest;
        pane.showRoute(aware && routeLine(graph, aware), shortest && routeLine(graph, shortest), v.from, v.to);
        const cutOff = costs ? ([[from, 'start'], [to, 'end']] as const).filter(([n]) => isolated(graph, costs, n)).map(([, name]) => name) : [];
        tables.push(routeTable(v.split ? label(scenario) : '', flood !== null,
          aware && summarize(graph, flood, aware), shortest && summarize(graph, flood, shortest), cutOff));
      }
      if (mine !== this.request) return;
      $('#route-result').innerHTML = tables.join('') || `<p class="hint">Now pick the ${v.from ? 'end' : 'start'}.</p>`;
    } catch (e) {
      if (mine === this.request) this.showError(e);
    }
  }

  /** Change the ends or weights, a history entry; main.ts routes again when they change. */
  private changed(values: Partial<View>) {
    settings.update(values, { history: 'push' });
  }

  private setPicking(end: End | null) {
    this.picks.cancel();
    this.picking = end;
    $('#pick-from').classList.toggle('on', end === 'from');
    $('#pick-to').classList.toggle('on', end === 'to');
    for (const [, pane] of this.app.panes()) pane.setCursor(end ? 'crosshair' : '');
    $('#route-hint').textContent = end
      ? `Click the map to set the ${end === 'from' ? 'start' : 'end'} (Esc to cancel). It moves to the nearest street.`
      : 'Pick a start and an end on the map. The green route avoids the streets this scenario floods; the grey one is ' +
        'the shortest route in dry weather. In the split view each side gets its own route.';
  }

  private showError(error: unknown) {
    console.error(error);
    const message = document.createElement('p');
    message.className = 'hint error';
    message.textContent = `Routing failed: ${errorText(error)}`;
    $('#route-result').replaceChildren(message);
  }

  private renderWeights() {
    for (const key of WEIGHTS) {
      $<HTMLInputElement>(`#route-${key}`).value = String(settings.value.rw[key]);
      $(`#route-${key}-value`).textContent = String(settings.value.rw[key]);
    }
    $<HTMLSelectElement>('#route-closed').value = String(settings.value.rw.closed);
  }

  /** The region's street graph, fetched once. */
  private loadGraph(): Promise<StreetGraph> {
    if (!this.graph) {
      const url = `/data/${page.region!.streets}`;
      this.graph = fetch(url).then(r => {
        if (!r.ok) throw new Error(`Missing street graph ${url}: run "npm run prepare-data"`);
        return r.json();
      }).then(parseGraph);
      this.graph.catch(() => { this.graph = null; });
    }
    return this.graph;
  }

  /** A scenario's flood on each street, fetched once per scenario. */
  private loadFlood(file: string, graph: StreetGraph): Promise<StreetFlood> {
    let load = this.floods.get(file);
    if (!load) {
      load = fetch(`/data/${file}`).then(r => {
        if (!r.ok) throw new Error(`Missing /data/${file}`);
        return r.arrayBuffer();
      }).then(b => parseFlood(b, graph.length.length));
      load.catch(() => this.floods.delete(file));
      this.floods.set(file, load);
    }
    return load;
  }
}

/** The table of one pane: length, water, depth and class along the flood-aware and the shortest route. */
function routeTable(title: string, hasFlood: boolean, aware: RouteSummary | null, shortest: RouteSummary | null, cutOff: string[]): string {
  const head = title ? `<h3>${title}</h3>` : '';
  if (!hasFlood) return `${head}<p class="hint">This scenario has no street data; only the shortest route is drawn.</p>`;
  const closed = aware ? '' : `<p class="hint">${cutOff.length
    ? `The ${cutOff.join(' and the ')} ${cutOff.length > 1 ? 'are' : 'is'} on streets the flood closes.`
    : 'Every way between these points is closed by the flood.'} Open more streets under <i>Closed to traffic</i>, or move an end.</p>`;
  const km = (m: number) => `${(m / 1000).toFixed(2)} km`;
  const row = (name: string, f: (s: RouteSummary) => string) =>
    `<tr><th>${name}</th>${[aware, shortest].map(s => `<td>${s ? f(s) : '–'}</td>`).join('')}</tr>`;
  return `${head}${closed}<table class="values route"><tr><th></th><th class="aware">Avoiding the flood</th><th>Shortest</th></tr>` +
    row('Length', s => km(s.lengthM)) +
    row('Through water', s => km(s.wetM)) +
    row('Deepest', s => s.wetM ? `${s.maxDepth.toFixed(2)} m` : 'dry') +
    row('Worst class', s => CLASS_NAMES[s.worstClass]) +
    '</table>';
}
