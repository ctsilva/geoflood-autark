// The buildings-at-risk card: how many buildings each vulnerability class reaches, as a bar chart (autk-plot) linked
// to the 3D buildings of the maps (autk-map). Click a bar, or drag across bars, and those buildings light up on the
// maps; point at a building and its bar lights up, with its class and depth in a tooltip. The highlighted buildings
// stay highlighted when the scenario changes, so the same buildings can be followed from one scenario to the next.
//
// In the split view each side has its chart, over the same buildings: those flooded on either side. Its Dry bar counts
// the buildings that side keeps dry, and a selection in one chart shows, in the other, which classes the same
// buildings fall in there (select V4 without ESCR, and see where those buildings are with it).
//
// The chart's features are the buildings themselves, in the order of the buildings file the maps draw, so a selection
// in the chart is a list of building ids the map understands, and the other way round: no translation in between.
import { AutkPlot, PlotEvent } from '@urban-toolkit/autk-plot';
import type { AutkId } from '@urban-toolkit/autk-core';
import type { FeatureCollection, Point } from 'geojson';
import { label } from './catalog';
import { $ } from './page';
import type { App } from './page';
import type { Pane } from './pane';
import type { Side } from './state';
import { CLASSES } from './styles';

/** The worst flood at each building in one scenario: class (0 dry, 1-4) and depth (m) at its walls. */
interface Exposure { cls: Uint8Array; depth: Float32Array }

const KEYS = ['Dry', ...CLASSES.map(c => c.label)];
/** The class of a building no chart counts: dry in every scenario shown. */
const NOT_COUNTED = 255;

export class RiskCard {
  private plots: AutkPlot[] = [];
  /** Per chart, the buildings in each bar, by class (0 dry, 1-4), and each building's class there (or NOT_COUNTED). */
  private bins: { cls: Uint8Array; members: number[][] }[] = [];
  /** The highlighted buildings, kept across scenarios. */
  private selected: number[] = [];
  /** The exposure on each side, for the tooltips. */
  private exposure: Partial<Record<Side, Exposure>> = {};
  private files = new Map<string, Promise<Exposure>>();
  private hooked = new WeakSet<Pane>();
  /** Counts refresh() calls, so a slow one that was overtaken does not draw over a newer one. */
  private request = 0;

  constructor(private readonly app: App) {
    $('#clear-risk').addEventListener('click', () => this.select([]));
  }

  /** Draw the chart (or both) for the scenarios on screen. */
  async refresh() {
    const mine = ++this.request;
    const panes = this.app.panes();
    const scenarios = panes.map(([side]) => this.app.scenario(side));
    const card = $('#risk-card');
    card.hidden = scenarios.some(s => !s.exposure);
    if (card.hidden) return;
    const exposures = await Promise.all(scenarios.map(s => this.load(s.exposure!)));
    if (mine !== this.request) return;
    this.exposure = Object.fromEntries(panes.map(([side], i) => [side, exposures[i]]));
    for (const [side, pane] of panes) this.hook(side, pane);

    // The buildings counted: flooded in at least one of the scenarios shown. Each chart's bars hold the same
    // buildings, grouped by their class on that chart's side.
    const count = exposures[0].cls.length;
    const atRisk = (i: number) => exposures.some(e => e.cls[i] > 0);
    this.bins = exposures.map(e => {
      const members: number[][] = [[], [], [], [], []];
      const cls = new Uint8Array(count).fill(NOT_COUNTED);
      for (let i = 0; i < count; i++) {
        if (!atRisk(i)) continue;
        const classId = e.cls[i];
        cls[i] = classId;
        members[classId].push(i);
      }
      return { cls, members };
    });
    // A single scenario has no Dry bar: every building it counts is flooded in it.
    const split = exposures.length > 1;
    const keys = split ? KEYS : KEYS.slice(1);
    // One scale for both charts, so bars compare across them.
    const tallest = Math.max(1, ...this.bins.flatMap(bin => bin.members.map(m => m.length)));

    for (const plot of this.plots) plot.destroy();
    const host = $('#risk-plots');
    host.replaceChildren();
    this.plots = exposures.map((exposure, side) => {
      const box = host.appendChild(document.createElement('div'));
      const plot = new AutkPlot(box, {
        type: 'barchart',
        collection: buildings(exposure, atRisk),
        attributes: { axis: ['cls', '@transform'] },
        transform: { preset: 'binning-1d', options: { reducer: 'count' } },
        filter: { attribute: 'atRisk', op: '==', value: 'yes' },
        scales: { x: { domain: keys }, y: { domain: [0, tallest] } },
        ticks: { y: { count: 4, format: ',d' } },
        labels: { title: label(scenarios[side]), axis: ['', 'Buildings'] },
        width: 'auto',
        height: split ? 160 : 190,
        margins: { top: 26, right: 10, bottom: 28, left: 52 },
        events: [PlotEvent.CLICK, PlotEvent.BRUSH_X],
      });
      for (const event of [PlotEvent.CLICK, PlotEvent.BRUSH_X] as const) {
        plot.events.on(event, ({ selection }) => this.select(selection, plot));
      }
      return plot;
    });
    this.select(this.selected);
  }

  /** Highlight buildings on every chart (but the one the selection came from) and every map. */
  private select(ids: number[], from?: AutkPlot) {
    this.selected = ids;
    for (const plot of this.plots) if (plot !== from) plot.setSelection(ids as AutkId[]);
    for (const [, pane] of this.app.panes()) pane.selectBuildings(ids);
    $('#risk-selected').textContent = ids.length ? `${ids.length.toLocaleString('en-US')} highlighted on the map` : '';
    $('#clear-risk').hidden = !ids.length;
  }

  /** Once per pane: the building under the pointer lights up its bar and shows its class and depth. */
  private hook(side: Side, pane: Pane) {
    if (this.hooked.has(pane)) return;
    this.hooked.add(pane);
    pane.onBuildingHover(
      // One building is a hairline share of its bar, so light up its whole bar: every building in the same bin.
      id => this.plots.forEach((plot, i) => plot.setHover(id === null ? [] : (this.bins[i]?.members[this.bins[i].cls[id]] ?? []) as AutkId[])),
      id => describe(this.exposure[side], id));
    pane.selectBuildings(this.selected);
  }

  /** A scenario's exposure file: the classes, then the depths in 2 cm steps, one byte per building. */
  private load(file: string): Promise<Exposure> {
    let load = this.files.get(file);
    if (!load) {
      load = fetch(`/data/${file}`).then(r => {
        if (!r.ok) throw new Error(`Missing /data/${file}`);
        return r.arrayBuffer();
      }).then(buffer => {
        const bytes = new Uint8Array(buffer), n = bytes.length / 2;
        return { cls: bytes.slice(0, n), depth: Float32Array.from(bytes.subarray(n), b => b * 0.02) };
      });
      load.catch(() => this.files.delete(file));
      this.files.set(file, load);
    }
    return load;
  }
}

/** The chart's features: one per building, in the map's order, with its class and whether it is counted. */
function buildings(exposure: Exposure, atRisk: (i: number) => boolean): FeatureCollection<Point> {
  return {
    type: 'FeatureCollection',
    features: Array.from(exposure.cls, (cls, i) => ({
      type: 'Feature',
      autkId: i, // as on the maps
      geometry: { type: 'Point', coordinates: [0, 0] }, // the chart reads only the properties
      properties: { cls: KEYS[cls], atRisk: atRisk(i) ? 'yes' : 'no' },
    })),
  };
}

function describe(exposure: Exposure | undefined, id: number): string | null {
  const cls = exposure?.cls[id];
  if (cls === undefined) return null;
  if (cls === 0) return 'Dry in this scenario';
  const c = CLASSES[cls - 1];
  return `${c.label}: ${c.text}\n${exposure!.depth[id].toFixed(2)} m of water at its walls`;
}
