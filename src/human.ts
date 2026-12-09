// The "human depth" overlay: the flood depth at a point drawn against an adult (1.8 m) and a child (1.1 m), as in
// GeoFlood Studio's information card. Plain SVG; heights are to scale.

const ADULT = 1.8;
const CHILD = 1.1;

/** A standing figure of a given height, feet at y = ground, in metres (scaled by the caller). */
function figure(x: number, height: number, ground: number, s: number, color: string): string {
  const h = height * s;
  const head = h * 0.13, neck = ground - h + head * 2;
  const shoulder = neck + h * 0.04, hip = ground - h * 0.47, w = h * 0.13;
  return `<g fill="${color}">
    <circle cx="${x}" cy="${ground - h + head}" r="${head}"/>
    <rect x="${x - w}" y="${shoulder}" width="${2 * w}" height="${hip - shoulder}" rx="${w * 0.6}"/>
    <rect x="${x - w - h * 0.07}" y="${shoulder + 2}" width="${h * 0.06}" height="${h * 0.34}" rx="${h * 0.03}"/>
    <rect x="${x + w + h * 0.01}" y="${shoulder + 2}" width="${h * 0.06}" height="${h * 0.34}" rx="${h * 0.03}"/>
    <rect x="${x - w + 1}" y="${hip - 2}" width="${w * 0.85}" height="${ground - hip + 2}" rx="${w * 0.35}"/>
    <rect x="${x + w * 0.15 - 1}" y="${hip - 2}" width="${w * 0.85}" height="${ground - hip + 2}" rx="${w * 0.35}"/>
  </g>`;
}

/** The figure for a depth in metres (null or 0 for dry); the scale grows to fit deep water. */
export function humanDepthSvg(depth: number | null): string {
  const W = 300, H = 200, ground = H - 32;
  const top = Math.max(2.4, (depth ?? 0) + 0.3);
  const s = (ground - 12) / top;
  const d = depth ?? 0;
  const water = ground - d * s;
  const ticks = [];
  for (let m = 0; m <= top; m += top > 4 ? 1 : 0.5) {
    const y = ground - m * s;
    ticks.push(`<line x1="30" x2="36" y1="${y}" y2="${y}" stroke="#8a97a6"/><text x="26" y="${y + 4}" text-anchor="end">${m}</text>`);
  }
  const over = (h: number) => d >= h ? 'over the head' : d >= h * 0.5 ? 'above the waist' : d >= h * 0.27 ? 'above the knees' : d > 0 ? 'below the knees' : 'dry';
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Flood depth ${d.toFixed(2)} m against an adult and a child">
    <style>text{font:10px system-ui,sans-serif;fill:#5d6b7a}</style>
    <line x1="36" x2="36" y1="12" y2="${ground}" stroke="#8a97a6"/>${ticks.join('')}
    <text x="6" y="10">m</text>
    ${figure(120, ADULT, ground, s, '#455a64')}
    ${figure(210, CHILD, ground, s, '#78909c')}
    ${d > 0 ? `<rect x="40" y="${water}" width="${W - 44}" height="${ground - water}" fill="#2f7fd6" fill-opacity=".45"/>
    <line x1="40" x2="${W - 4}" y1="${water}" y2="${water}" stroke="#1b4fa0" stroke-width="1.5"/>
    <text x="${W - 6}" y="${water - 4}" text-anchor="end" style="fill:#1b4fa0;font-weight:600">${d.toFixed(2)} m</text>` : ''}
    <line x1="36" x2="${W - 4}" y1="${ground}" y2="${ground}" stroke="#6d4c41" stroke-width="2"/>
    <text x="120" y="${H - 18}" text-anchor="middle">Adult, 1.8 m</text>
    <text x="120" y="${H - 5}" text-anchor="middle">${over(ADULT)}</text>
    <text x="210" y="${H - 18}" text-anchor="middle">Child, 1.1 m</text>
    <text x="210" y="${H - 5}" text-anchor="middle">${over(CHILD)}</text>
  </svg>`;
}
