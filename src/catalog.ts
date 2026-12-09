// The scenario catalog (public/data/scenarios.json): regions, their scenarios, and the variables each scenario COG
// carries as bands. The app knows nothing about the model that produced a raster: a scenario is a COG with the
// three bands below, so outputs of HEC-RAS, PRIMo or any other solver are added by listing them here.

export type Variable = 'depth' | 'velocity' | 'vulnerability';
export type Driver = 'coastal' | 'pluvial' | 'compound';

/** The variables in drawing order (depth at the bottom, the vulnerability classes on top), and their COG bands. */
export const VARIABLES: Variable[] = ['depth', 'velocity', 'vulnerability'];
export const BAND: Record<Variable, number> = { depth: 0, velocity: 1, vulnerability: 2 };
export const VARIABLE_LABELS: Record<Variable, string> = { depth: 'Depth', velocity: 'Velocity', vulnerability: 'Vulnerability' };

export interface ScenarioStats {
  floodedKm2: number;
  p99Depth: number;
  p95Velocity: number;
  /** Area in each vulnerability class V1-V4, km². */
  classKm2: [number, number, number, number];
}

export interface Frames {
  file: string;
  count: number;
  /** Seconds between frames. */
  every: number;
  /** UTC time of the first frame, when the scenario follows a real event. */
  start: string | null;
}

export interface Scenario {
  id: string;
  driver: Driver;
  /** Sea-level condition: 'current' or a projection year. */
  slr: string;
  /** Whether the protective infrastructure is in place. */
  escr: boolean;
  /** COG with bands: maximum depth (m), maximum velocity (m/s), vulnerability class (1-4); NaN where dry. */
  file: string;
  stats?: ScenarioStats;
  /** Optional depth frames, one COG band per time step. */
  frames?: Frames;
  /** Optional flood along each street of the region's street graph, for routing (see src/routing.ts). */
  routing?: string;
  /** Optional worst flood at each building of the region's buildings file (see src/risk-card.ts). */
  exposure?: string;
}

export interface Location { label: string; center: [number, number]; zoom: number }

/** A view that recreates a figure of the GeoFlood Studio paper: a URL hash (see state.ts) and what to look for. */
export interface FigureView { label: string; note: string; hash: string }

export interface Region {
  id: string;
  label: string;
  view: { center: [number, number]; zoom: number; pitch: number; bearing: number };
  dem?: string;
  buildings?: string;
  /** Polygons of the protective infrastructure, drawn when a scenario has it. */
  protection?: string;
  /** The wall of the protective infrastructure, with its tie-ins to high ground, drawn as a red line. */
  wall?: string;
  /** Optional street graph for flood-aware routing (see src/routing.ts). */
  streets?: string;
  locations: Location[];
  figures?: FigureView[];
  scenarios: Scenario[];
}

export interface Catalog {
  about: string;
  /** The bands as the catalog describes them, for other readers of the COGs; the app uses BAND above. */
  variables: Record<Variable, { band: number; label: string; unit: string }>;
  regions: Region[];
}

export const DRIVER_LABELS: Record<Driver, string> = {
  coastal: 'Coastal: Sandy-like surge',
  pluvial: 'Pluvial: Ida-like rainfall',
  compound: 'Compound: Sandy surge with Ida rain',
};

export const slrLabel = (slr: string) => slr === 'current' ? 'Current sea level' : `${slr} sea level rise (NPCC4 high)`;

export async function loadCatalog(url = '/data/scenarios.json'): Promise<Catalog> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`No scenario catalog at ${url}: run "npm run prepare-data" first.`);
  return response.json();
}

/** What one side of the view asks for; findScenario turns it into a scenario of the region. */
export interface Choice { driver: Driver; slr: string; escr: boolean }

/** The scenario for a choice, or the closest one: same driver first, then same sea level, then any. */
export function findScenario(region: Region, choice: Choice): Scenario {
  const s = region.scenarios;
  return s.find(x => x.driver === choice.driver && x.slr === choice.slr && x.escr === choice.escr)
    ?? s.find(x => x.driver === choice.driver && x.slr === choice.slr)
    ?? s.find(x => x.driver === choice.driver && x.escr === choice.escr)
    ?? s.find(x => x.driver === choice.driver)
    ?? s[0];
}

/** The options a choice can take next, given the region's scenarios: drivers, and sea levels and ESCR for the driver. */
export function options(region: Region, driver: Driver) {
  const drivers = [...new Set(region.scenarios.map(s => s.driver))];
  const ofDriver = region.scenarios.filter(s => s.driver === driver);
  return {
    drivers,
    slrs: [...new Set(ofDriver.map(s => s.slr))],
    escr: new Set(ofDriver.map(s => s.escr)).size > 1,
  };
}

/** A scenario's short name, as in the pane labels: "Coastal, 2050 SLR, with ESCR". */
export const label = (s: Scenario) =>
  `${DRIVER_LABELS[s.driver].split(':')[0]}, ${s.slr === 'current' ? 'current sea level' : `${s.slr} SLR`}${s.escr ? ', with ESCR' : ''}`;

/**
 * What one map shows: its scenario's maxima in the chosen layers, or one depth frame of its animation. The frame is
 * resolved per scenario: a scenario without frames shows its maxima, and one with fewer frames stops at its last.
 */
export interface Display {
  scenario: Scenario;
  layers: readonly Variable[];
  /** The frame shown, or null for the maxima. */
  frame: number | null;
}

export function display(scenario: Scenario, layers: readonly Variable[], frame: number | null): Display {
  const frames = scenario.frames;
  return { scenario, layers, frame: frame !== null && frames ? Math.min(Math.max(frame, 0), frames.count - 1) : null };
}
