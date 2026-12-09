// How each variable is colored on the GPU: a band expression and color stops for autk-map's raster color style,
// and the matching legend. Change a color here.
import type { RasterColorStyle } from '@urban-toolkit/autk-map';
import type { ColorHEX } from '@urban-toolkit/autk-core';
import type { Variable } from './catalog';

type Stop = { value: number; color: ColorHEX; label?: string };

/** Physical vulnerability classes (Table 3 of the GeoFlood Studio paper), in the live site's colors. */
export const CLASSES: { id: number; label: string; color: ColorHEX; text: string }[] = [
  { id: 1, label: 'V1', color: '#ffffbf', text: 'People are safe and cars are stable' },
  { id: 2, label: 'V2', color: '#ffc990', text: "Safe for children's lives, not for people in cars" },
  { id: 3, label: 'V3', color: '#fe6666', text: "Children's lives are in danger" },
  { id: 4, label: 'V4', color: '#c7a0e1', text: "Adults' lives are in danger" },
];

const DEPTH: Stop[] = [
  { value: 0.05, color: '#c6e3f7' }, { value: 0.3, color: '#7cb8e8' }, { value: 1, color: '#3a7fd0' },
  { value: 2, color: '#1b4fa0' }, { value: 4, color: '#0b2560' },
];
const VELOCITY: Stop[] = [
  { value: 0, color: '#fff3b0' }, { value: 0.5, color: '#fdbb54' }, { value: 1, color: '#f46d43' },
  { value: 2, color: '#c2185b' }, { value: 3, color: '#4a0d4f' },
];

export const RAMPS: Record<Exclude<Variable, 'vulnerability'>, { stops: Stop[]; unit: string; title: string }> = {
  depth: { stops: DEPTH, unit: 'm', title: 'Maximum flood depth' },
  velocity: { stops: VELOCITY, unit: 'm/s', title: 'Maximum flow velocity' },
};

/** Opacity of the lowest layer, and of layers drawn over another (hex alpha), so the one below still shows. */
export const ALPHA = 'e6';
export const OVER_ALPHA = '99';

/** The color style for a variable read from band `band` of a scenario COG. */
export function colorStyle(variable: Variable, band: number, alpha = ALPHA): RasterColorStyle {
  const expression = ['band', band] as const;
  if (variable === 'vulnerability') {
    return {
      expression, sampling: 'nearest',
      colorMap: { interpolation: 'step', stops: CLASSES.map(c => ({ value: c.id - 0.5, color: `${c.color}${alpha}` as ColorHEX })) },
    };
  }
  return {
    expression, sampling: 'nearest',
    colorMap: { interpolation: 'linear', stops: RAMPS[variable].stops.map(s => ({ ...s, color: `${s.color}${alpha}` as ColorHEX })) },
  };
}

/** The legend of a variable: the vulnerability classes, or a color ramp with its ticks. */
export function legendHtml(variable: Variable, title?: string): string {
  if (variable === 'vulnerability') {
    return `<h3>${title ?? 'Physical vulnerability'}</h3>` + CLASSES.map(c =>
      `<div class="cls"><i style="background:${c.color}"></i><b>${c.label}</b>&nbsp;${c.text}</div>`).join('');
  }
  const ramp = RAMPS[variable];
  const lo = ramp.stops[0].value, hi = ramp.stops[ramp.stops.length - 1].value;
  const gradient = ramp.stops.map(s => `${s.color} ${((s.value - lo) / (hi - lo) * 100).toFixed(1)}%`).join(', ');
  const ticks = ramp.stops.map(s => `<span>${s.value}${s === ramp.stops[ramp.stops.length - 1] ? '+' : ''}</span>`).join('');
  return `<h3>${title ?? ramp.title} (${ramp.unit})</h3><div class="ramp" style="background:linear-gradient(to right, ${gradient})"></div>` +
    `<div class="ticks">${ticks}</div>`;
}
