// The point information card: a click on a map reads the flood at that point in every pane, and the card lists the
// values and draws them against an adult and a child, or shows the point on a flat map of the whole region.
import { label } from './catalog';
import type { Scenario } from './catalog';
import { humanDepthSvg } from './human';
import { DepthChart } from './depth-chart';
import { Overview } from './pane';
import { Latest } from '@urban-toolkit/autk-ui';
import { segmented } from '@urban-toolkit/autk-ui/dom';
import { $ } from './page';
import type { App } from './page';
import { inspect, page, settings } from './state';
import type { LonLat, Side } from './state';
import { CLASSES } from './styles';


const fmt = (v: number | null | undefined, unit: string) =>
  v === null || v === undefined || !Number.isFinite(v) ? 'dry' : `${v.toFixed(2)} ${unit}`;

export class PointCard {
  private readonly overview = new Overview($<HTMLCanvasElement>('#overview'));
  private readonly depth: DepthChart;
  /** A newer inspection, or clearing the point, makes a reading still in progress obsolete. */
  private readonly reading = new Latest();

  constructor(private readonly app: App) {
    this.depth = new DepthChart($('#depth-chart'), frame => app.goToFrame(frame));
    const modes = segmented(inspect, 'mode', { label: 'Overlay', className: 'seg', text: m => m === 'human' ? 'Human depth' : '2D map' });
    $('#inspect-mode').replaceWith(Object.assign(modes.element, { id: 'inspect-mode' }));
    inspect.onChange(() => void this.refresh());
  }

  /** Inspect a point: remember it (a history entry, so Back returns to the previous point) and read its values. */
  inspect(point: LonLat) {
    settings.set('point', point, { history: 'push' });   // main.ts redraws the card when the point changes
  }

  /** Read and list the values at the inspected point again, after the scenario, layer or frame changed. */
  async refresh() {
    const { point, split, frame, layer } = settings.value;
    if (!point) return;
    const current = this.reading.start();
    // What is on screen now: the reading below is shown against it, even if the view changes while it runs.
    const panes = this.app.panes().map(([side, pane]) =>
      ({ side, pane, scenario: this.app.scenario(side), frame: this.app.display(side).frame }));
    const animated = this.app.scenario('left').frames ? panes.map(p => [p.side, p.scenario] as [Side, Scenario]) : null;
    // null: no reading (outside the rasters, or the read failed), which is not the same as a dry cell.
    const values = await Promise.all(panes.map(p => p.pane.valuesAt(point).catch(() => null)));
    if (!current()) return;
    for (const { pane } of panes) pane.markPoint(point);

    // Each side says what its number is: a split view can show a frame on the left and the maxima on the right.
    const rows = (v: (number | null)[] | null, frame: number | null) => {
      if (!v) return '<tr><td colspan="2">No flood data here</td></tr>';
      if (frame !== null) return `<tr><td>Depth at this time</td><td>${fmt(v[0], 'm')}</td></tr>`;
      const cls = v[2] === null ? null : CLASSES[Math.round(v[2]) - 1];
      return `<tr><td>Maximum depth</td><td>${fmt(v[0], 'm')}</td></tr>
        <tr><td>Maximum velocity</td><td>${fmt(v[1], 'm/s')}</td></tr>
        <tr><td>Vulnerability</td><td>${cls ? `<span class="badge" style="background:${cls.color}">${cls.label}</span>` : 'dry'}</td></tr>
        ${cls ? `<tr><td colspan="2" class="hint">${cls.text}</td></tr>` : ''}`;
    };
    const heading = (side: Side, scenario: Scenario) =>
      split ? `<tr><th colspan="2">${side === 'left' ? 'Left' : 'Right'}: ${label(scenario)}</th></tr>` : '';
    $('#inspect-values').innerHTML = `<tr><td>Location</td><td>${point[1].toFixed(5)}, ${point[0].toFixed(5)}</td></tr>` +
      panes.map((p, i) => heading(p.side, p.scenario) + rows(values[i], p.frame)).join('');
    $('#inspect-hint').hidden = true;
    $('#inspect-body').hidden = false;
    // Depth over time, when the left scenario is animated (the animation follows the left side).
    if (animated) void this.depth.show(point, animated, frame);
    else this.depth.hide();

    // The figure and the overview show the left side (the overview its top layer only: stacked colors would not
    // read at that size). With no reading there is no figure: drawing one would say "dry".
    const mode = inspect.value.mode;
    $('#human').hidden = mode !== 'human';
    $('#human').innerHTML = values[0] ? humanDepthSvg(values[0][0]) : '<p class="hint">No flood data here.</p>';
    $('#overview').hidden = mode !== 'map';
    if (mode === 'map') await this.overview.show(page.region!, panes[0].scenario, layer[layer.length - 1], point);
  }

  /** Forget the inspected point (a view without one was opened). */
  clear() {
    this.reading.cancel();
    for (const [, pane] of this.app.panes()) pane.markPoint(null);
    $('#inspect-hint').hidden = false;
    $('#inspect-body').hidden = true;
    this.depth.hide();
  }
}
