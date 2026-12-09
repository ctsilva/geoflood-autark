// The point information card: a click on a map reads the flood at that point in every pane, and the card lists the
// values and draws them against an adult and a child, or shows the point on a flat map of the whole region.
import { label } from './catalog';
import { humanDepthSvg } from './human';
import { DepthChart } from './depth-chart';
import { Overview } from './pane';
import { $, buttonGroup } from './page';
import type { App } from './page';
import { S } from './state';
import type { LonLat, Side } from './state';
import { CLASSES } from './styles';


const fmt = (v: number | null | undefined, unit: string) =>
  v === null || v === undefined || !Number.isFinite(v) ? 'dry' : `${v.toFixed(2)} ${unit}`;

export class PointCard {
  private readonly overview = new Overview($<HTMLCanvasElement>('#overview'));
  private readonly renderMode: () => void;
  private readonly depth: DepthChart;

  constructor(private readonly app: App) {
    this.depth = new DepthChart($('#depth-chart'), frame => app.goToFrame(frame));
    this.renderMode = buttonGroup($('#inspect-mode'), [['human', 'Human depth'], ['map', '2D map']], id => S.inspectMode === id, id => {
      S.inspectMode = id as typeof S.inspectMode;
      this.renderMode();
      void this.refresh();
    });
  }

  /** Inspect a point: remember it (a history entry, so Back returns to the previous point) and read its values. */
  async inspect(point: LonLat) {
    S.point = point;
    this.app.commit(true);
    await this.refresh();
  }

  /** Read and list the values at the inspected point again, after the scenario, layer or frame changed. */
  async refresh() {
    const point = S.point;
    if (!point) return;
    const panes = this.app.panes();
    const values = await Promise.all(panes.map(([, pane]) => pane.valuesAt(point).catch(() => null)));
    for (const [, pane] of panes) pane.markPoint(point);

    // Each side says what its number is: a split view can show a frame on the left and the maxima on the right.
    const rows = (v: (number | null)[] | null, side: Side) => {
      if (!v) return '<tr><td colspan="2">No flood data here</td></tr>';
      if (this.app.display(side).frame !== null) return `<tr><td>Depth at this time</td><td>${fmt(v[0], 'm')}</td></tr>`;
      const cls = v[2] === null ? null : CLASSES[Math.round(v[2]) - 1];
      return `<tr><td>Maximum depth</td><td>${fmt(v[0], 'm')}</td></tr>
        <tr><td>Maximum velocity</td><td>${fmt(v[1], 'm/s')}</td></tr>
        <tr><td>Vulnerability</td><td>${cls ? `<span class="badge" style="background:${cls.color}">${cls.label}</span>` : 'dry'}</td></tr>
        ${cls ? `<tr><td colspan="2" class="hint">${cls.text}</td></tr>` : ''}`;
    };
    const side = (i: number) => {
      const [name] = panes[i];
      return S.split ? `<tr><th colspan="2">${name === 'left' ? 'Left' : 'Right'}: ${label(this.app.scenario(name))}</th></tr>` : '';
    };
    $('#inspect-values').innerHTML = `<tr><td>Location</td><td>${point[1].toFixed(5)}, ${point[0].toFixed(5)}</td></tr>` +
      values.map((v, i) => side(i) + rows(v, panes[i][0])).join('');
    $('#inspect-hint').hidden = true;
    $('#inspect-body').hidden = false;
    // Depth over time, when the left scenario is animated (the animation follows the left side).
    if (this.app.scenario('left').frames) {
      void this.depth.show(point, panes.map(([side]) => [side, this.app.scenario(side)]), S.frame);
    } else this.depth.hide();

    // The figure and the overview show the left side (the overview its top layer only: stacked colors would not
    // read at that size).
    $('#human').hidden = S.inspectMode !== 'human';
    $('#human').innerHTML = humanDepthSvg(values[0]?.[0] ?? null);
    $('#overview').hidden = S.inspectMode !== 'map';
    if (S.inspectMode === 'map') await this.overview.show(S.region!, this.app.scenario('left'), S.layers[S.layers.length - 1], point);
  }

  /** Forget the inspected point (a view without one was opened). */
  clear() {
    for (const [, pane] of this.app.panes()) pane.markPoint(null);
    $('#inspect-hint').hidden = false;
    $('#inspect-body').hidden = true;
    this.depth.hide();
  }
}
