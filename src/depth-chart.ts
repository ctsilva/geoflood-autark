// Depth over time at the inspected point: an autk-plot line chart of the depth in every animation frame, read from the
// frames COG at that point (see depthSeries in pane.ts). In the split view each side with frames gets its line.
// Clicking the chart shows that frame on the maps, and a vertical line follows the frame on screen.
//
// Each feature of the chart is one frame of one side, so a click, which reports features, says which frame it hit.
import { AutkPlot, PlotEvent } from '@urban-toolkit/autk-plot';
import type { FeatureCollection, Point } from 'geojson';
import type { Scenario } from './catalog';
import { Latest } from '@urban-toolkit/autk-ui';
import { $ } from './page';
import { depthSeries } from './pane';
import type { LonLat, Side } from './state';

/** One side's line: its scenario and the depth in each of its frames. */
interface Line { side: Side; scenario: Scenario; depth: number[] }

export class DepthChart {
  private plot: AutkPlot | null = null;
  /** The point and scenarios drawn, so a new frame only moves the marker. */
  private drawnKey = '';
  /** Per feature of the chart, the frame it is. */
  private frameOf: number[] = [];
  /** A newer point, or hiding the chart, makes a read still in progress obsolete. */
  private readonly reading = new Latest();

  /** `goToFrame` shows a frame on the maps (the animation's slider does the same). */
  constructor(private readonly host: HTMLElement, private readonly goToFrame: (frame: number) => void) {}

  /**
   * Draw the chart for a point and the scenarios on screen, or hide it when none of them has frames; then mark
   * `frame` (null when the maps show the maxima).
   */
  async show(point: LonLat, sides: [Side, Scenario][], frame: number | null) {
    const animated = sides.filter(([, s]) => s.frames);
    const key = JSON.stringify([point, animated.map(([side, s]) => [side, s.id])]);
    if (key !== this.drawnKey) {
      const current = this.reading.start();
      const depths = await Promise.all(animated.map(([, s]) => depthSeries(s, point).catch(() => null)));
      if (!current()) return;
      const lines = animated.flatMap(([side, scenario], i) => depths[i] ? [{ side, scenario, depth: depths[i]! }] : []);
      this.draw(lines);
      this.drawnKey = key;
    }
    this.mark(frame);
  }

  /** Move the marker to `frame`, or remove it. */
  mark(frame: number | null) {
    this.plot?.setAnnotations(frame === null ? [] : [{ id: 'frame', type: 'line', x: String(frame), color: '#374151' }]);
  }

  hide() {
    this.reading.cancel();
    this.plot?.destroy();
    this.plot = null;
    this.drawnKey = '';
    this.host.hidden = true;
  }

  private draw(lines: Line[]) {
    this.plot?.destroy();
    this.plot = null;
    this.host.hidden = !lines.length;
    if (!lines.length) return;
    // Every frame of every line is a feature whose series has a value at its frame's index only: the chart buckets
    // by index, so the line runs frame to frame, and a click on a point reports that one feature.
    this.frameOf = [];
    const features = lines.flatMap(line => line.depth.map((depth, frame) => {
      this.frameOf.push(frame);
      const series: (number | null)[] = new Array(frame).fill(null);
      series.push(depth);
      return { type: 'Feature' as const, geometry: { type: 'Point' as const, coordinates: [0, 0] },
        // In the split view the lines are named by side, as the values above them are.
        properties: { series, side: line.side === 'left' ? 'Left' : 'Right' } };
    }));
    const collection: FeatureCollection<Point> = { type: 'FeatureCollection', features };
    const frames = lines[0].scenario.frames!;
    const box = document.createElement('div');
    this.host.replaceChildren(box);
    this.plot = new AutkPlot(box, {
      type: 'linechart',
      collection,
      attributes: { axis: ['series'], ...(lines.length > 1 ? { series: 'side' } : {}) },
      transform: { preset: 'reduce-series', options: { reducer: 'max' } },
      labels: { title: 'Depth over time here', axis: [`Frame (every ${Math.round(frames.every / 60)} min)`, 'Depth (m)'] },
      width: 'auto',
      // Two lines have a legend above the plot, below the title.
      height: lines.length > 1 ? 190 : 170,
      margins: { top: lines.length > 1 ? 44 : 26, right: 10, bottom: 34, left: 44 },
      style: { radius: 3 },
      events: [PlotEvent.CLICK],
    });
    this.plot.events.on(PlotEvent.CLICK, ({ selection }) => {
      const frame = this.frameOf[selection[0]];
      if (frame !== undefined) this.goToFrame(frame);
    });
  }
}
