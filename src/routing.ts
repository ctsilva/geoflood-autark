// Flood-aware routing on the street graph that scripts/prepare.py writes (public/data/routing/): Dijkstra over street
// segments whose cost grows with the flood the scenario puts on them, and that are closed above a vulnerability
// class. GeoFlood Studio's site has a routing page that weights depth, velocity and vulnerability on a grid; this
// routes on OSM's drivable streets instead, so a route follows the streets a vehicle could take.

export interface StreetGraph {
  lon: Float64Array;
  lat: Float64Array;
  /** Edge ends and lengths (m); every edge can be driven both ways. */
  u: Uint32Array;
  v: Uint32Array;
  length: Float32Array;
  /** For vertex i, the edges at it are adjEdge[adjStart[i] .. adjStart[i + 1]]. */
  adjStart: Uint32Array;
  adjEdge: Uint32Array;
}

/** The flood along each edge in one scenario: maximum depth (m), speed (m/s) and class (0 dry, 1-4). */
export interface StreetFlood { depth: Float32Array; speed: Float32Array; cls: Uint8Array }

export interface Weights {
  /** Extra cost per metre of street, per metre of depth, per m/s of speed, and per class above dry. */
  depth: number;
  velocity: number;
  vulnerability: number;
  /** Streets in this class or above are closed; 5 closes none. */
  closed: number;
}

/** The defaults: closed where cars are no longer stable (V2 and above), and water costs more the deeper it is. */
export const DEFAULT_WEIGHTS: Weights = { depth: 2, velocity: 1, vulnerability: 1, closed: 2 };

export interface Route {
  edges: number[];
  /** Vertices from start to end. */
  nodes: number[];
  cost: number;
}

export interface RouteSummary {
  lengthM: number;
  /** Length of the route on streets that are wet in the scenario. */
  wetM: number;
  maxDepth: number;
  maxSpeed: number;
  worstClass: number;
}

/** Build the graph from its JSON: flat [lon, lat, ...] vertices, [u, v, ...] edges and edge lengths. */
export function parseGraph(data: { nodes: number[]; edges: number[]; length: number[] }): StreetGraph {
  const n = data.nodes.length / 2, m = data.length.length;
  const lon = new Float64Array(n), lat = new Float64Array(n);
  for (let i = 0; i < n; i++) { lon[i] = data.nodes[2 * i]; lat[i] = data.nodes[2 * i + 1]; }
  const u = new Uint32Array(m), v = new Uint32Array(m), length = Float32Array.from(data.length);
  const degree = new Uint32Array(n + 1);
  for (let e = 0; e < m; e++) {
    u[e] = data.edges[2 * e];
    v[e] = data.edges[2 * e + 1];
    degree[u[e] + 1]++;
    degree[v[e] + 1]++;
  }
  const adjStart = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) adjStart[i + 1] = adjStart[i] + degree[i + 1];
  const fill = adjStart.slice(0, n), adjEdge = new Uint32Array(2 * m);
  for (let e = 0; e < m; e++) { adjEdge[fill[u[e]]++] = e; adjEdge[fill[v[e]]++] = e; }
  return { lon, lat, u, v, length, adjStart, adjEdge };
}

/** Decode a scenario's routing file: depth and speed in 2 cm and 2 cm/s steps, then the class, one byte per edge. */
export function parseFlood(buffer: ArrayBuffer, edges: number): StreetFlood {
  const bytes = new Uint8Array(buffer);
  if (bytes.length !== 3 * edges) throw new Error(`Routing file has ${bytes.length} bytes for ${edges} streets`);
  const depth = new Float32Array(edges), speed = new Float32Array(edges);
  for (let e = 0; e < edges; e++) { depth[e] = bytes[e] * 0.02; speed[e] = bytes[edges + e] * 0.02; }
  return { depth, speed, cls: bytes.slice(2 * edges) };
}

/** The cost of each edge under `weights`, Infinity where closed; without a flood, the length. */
export function edgeCosts(graph: StreetGraph, flood: StreetFlood | null, weights: Weights): Float64Array {
  const costs = new Float64Array(graph.length.length);
  for (let e = 0; e < costs.length; e++) {
    if (!flood) { costs[e] = graph.length[e]; continue; }
    const cls = flood.cls[e];
    costs[e] = cls >= weights.closed ? Infinity : graph.length[e] *
      (1 + weights.depth * flood.depth[e] + weights.velocity * flood.speed[e] + weights.vulnerability * cls);
  }
  return costs;
}

/** The nearest vertex to a lon/lat point, and how far it is (m); null if the graph is empty. */
export function nearestNode(graph: StreetGraph, lon: number, lat: number): { node: number; distanceM: number } | null {
  const kx = 111320 * Math.cos(lat * Math.PI / 180), ky = 110540;
  let best = -1, bestD = Infinity;
  for (let i = 0; i < graph.lon.length; i++) {
    const dx = (graph.lon[i] - lon) * kx, dy = (graph.lat[i] - lat) * ky, d = dx * dx + dy * dy;
    if (d < bestD) { bestD = d; best = i; }
  }
  return best < 0 ? null : { node: best, distanceM: Math.sqrt(bestD) };
}

/** The cheapest route from `from` to `to`, or null when every way is closed. */
export function shortestPath(graph: StreetGraph, costs: Float64Array, from: number, to: number): Route | null {
  const n = graph.lon.length;
  /** The cheapest known cost from `from` to each vertex, and the edge that last improved it. */
  const bestCost = new Float64Array(n).fill(Infinity);
  const viaEdge = new Int32Array(n).fill(-1);
  const heap = new MinHeap();
  bestCost[from] = 0;
  heap.push(0, from);
  while (heap.size) {
    const [currentCost, vertex] = heap.pop();
    if (currentCost > bestCost[vertex]) continue;   // a stale entry: the vertex was reached more cheaply since
    if (vertex === to) break;
    for (let k = graph.adjStart[vertex]; k < graph.adjStart[vertex + 1]; k++) {
      const edge = graph.adjEdge[k];
      const edgeCost = costs[edge];
      if (edgeCost === Infinity) continue;   // a closed street
      const neighbor = graph.u[edge] === vertex ? graph.v[edge] : graph.u[edge];
      const candidateCost = currentCost + edgeCost;
      if (candidateCost < bestCost[neighbor]) {
        bestCost[neighbor] = candidateCost;
        viaEdge[neighbor] = edge;
        heap.push(candidateCost, neighbor);
      }
    }
  }
  if (bestCost[to] === Infinity) return null;
  const edges: number[] = [], nodes = [to];
  for (let i = to; i !== from;) {
    const e = viaEdge[i];
    edges.push(e);
    i = graph.u[e] === i ? graph.v[e] : graph.u[e];
    nodes.push(i);
  }
  return { edges: edges.reverse(), nodes: nodes.reverse(), cost: bestCost[to] };
}

/** What a route meets in a scenario: its length, how much of it is wet, and the worst water along it. */
export function summarize(graph: StreetGraph, flood: StreetFlood | null, route: Route): RouteSummary {
  const s: RouteSummary = { lengthM: 0, wetM: 0, maxDepth: 0, maxSpeed: 0, worstClass: 0 };
  for (const e of route.edges) {
    s.lengthM += graph.length[e];
    if (!flood || flood.cls[e] === 0) continue;
    s.wetM += graph.length[e];
    s.maxDepth = Math.max(s.maxDepth, flood.depth[e]);
    s.maxSpeed = Math.max(s.maxSpeed, flood.speed[e]);
    s.worstClass = Math.max(s.worstClass, flood.cls[e]);
  }
  return s;
}

/** Whether every street at a vertex is closed: a route can neither start nor end there. */
export function isolated(graph: StreetGraph, costs: Float64Array, node: number): boolean {
  for (let k = graph.adjStart[node]; k < graph.adjStart[node + 1]; k++) if (costs[graph.adjEdge[k]] !== Infinity) return false;
  return true;
}

/** A route as a GeoJSON line in EPSG:4326. */
export function routeLine(graph: StreetGraph, route: Route) {
  return {
    type: 'FeatureCollection' as const,
    features: [{ type: 'Feature' as const, properties: {},
      geometry: { type: 'LineString' as const, coordinates: route.nodes.map(i => [graph.lon[i], graph.lat[i]]) } }],
  };
}

/** A binary min-heap of (key, value) pairs. */
class MinHeap {
  private keys: number[] = [];
  private values: number[] = [];
  get size() { return this.keys.length; }
  push(key: number, value: number) {
    const k = this.keys, v = this.values;
    let i = k.length;
    k.push(key); v.push(value);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = value;
  }
  pop(): [number, number] {
    const k = this.keys, v = this.values, top: [number, number] = [k[0], v[0]];
    const lastK = k.pop()!, lastV = v.pop()!;
    if (k.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= k.length) break;
        if (c + 1 < k.length && k[c + 1] < k[c]) c++;
        if (k[c] >= lastK) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lastK; v[i] = lastV;
    }
    return top;
  }
}
