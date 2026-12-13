import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createServer } from 'vite';

// Boot the real page with controllable map initialization and street data. Only the map and browser surfaces are fakes.
class Element extends EventTarget {
  children = [];
  classList = { toggle() {} };
  querySelector(key) { return document.querySelector(this.id + ' ' + key); }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  replaceWith(node) { elements.set('#' + node.id, node); }
  toggleAttribute(key, on) { this[key] = on; }
  setAttribute(key, value) { this[key] = value; }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
}
const elements = new Map();
const region = {
  id: 'r', label: 'Test', locations: [], streets: 'streets.json',
  scenarios: [
    { driver: 'coastal', slr: 'current', escr: false, frames: { count: 3, every: 60 } },
    { driver: 'coastal', slr: 'current', escr: true },
  ],
};

test('viewer interactions with pending data', async t => {
  const rightInit = Promise.withResolvers();
  const graph = Promise.withResolvers();
  const panes = [];
  class Pane {
    constructor() { panes.push(this); }
    async init() { if (this === panes[1]) await rightInit.promise; }
    getView() { return null; }
    onUserView() {}
    onError() {}
    onClick(handler) { this.clickMap = handler; }
    lonLatAt(x, y) { return [x, y]; }
    setCursor() {}
    routeDraws = 0;
    showRoute() { this.routeDraws++; }
    async show() {}
    destroy() { this.destroyed = true; }
  }
  const browser = Object.assign(new EventTarget(), {
    location: new URL('https://example.test/'), clearTimeout,
    history: { pushState, replaceState: pushState },
  });
  function pushState(_state, _title, url) { browser.location = new URL(url); }
  Object.assign(globalThis, {
    window: browser, Option: Element, HTMLInputElement: Element, HTMLSelectElement: Element,
    document: {
      querySelector(key) {
        if (!elements.has(key)) elements.set(key, Object.assign(new Element(), { id:key.slice(1) }));
        return elements.get(key);
      },
      createElement: () => new Element(),
    },
    fetch: async url => {
      if (url === '/data/scenarios.json') return Response.json({ about:'test', regions:[region] });
      if (url === '/data/streets.json') return graph.promise;
      throw Error('Unexpected fetch ' + url);
    },
    TestPane: Pane,
  });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
  const server = await createServer({
    server: { middlewareMode:true, watch:null, ws:false }, appType:'custom', logLevel:'error',
    plugins: [{
      name: 'controlled-map', enforce: 'pre',
      load(id) {
        if (id.endsWith('/src/pane.ts')) return 'export const Pane = globalThis.TestPane; export class Overview {}';
      },
    }],
  });
  t.after(() => server.close());
  await server.ssrLoadModule('/main.ts');
  await nextTurn();
  const { settings } = browser.geoflood;
  const el = key => document.querySelector('#' + key);

  await t.test('an obsolete split opening cannot restore its controls or status', async () => {
    settings.set('split', true);
    await nextTurn();
    assert.equal(panes.length, 2);
    settings.update({ split:false, left:{ driver:'coastal', slr:'current', escr:true } });
    await nextTurn();
    const status = el('status').textContent;
    const routeDraws = panes[0].routeDraws;
    assert.match(status, /with ESCR/);
    assert.equal(el('animate').disabled, true);
    rightInit.resolve();
    await nextTurn();
    assert.equal(panes[1].destroyed, true);
    assert.equal(browser.geoflood.panes()[1], null);
    assert.equal(el('animate').disabled, true);
    assert.equal(el('status').textContent, status);
    assert.equal(panes[0].routeDraws, routeDraws, 'the obsolete redraw also leaves the current cards alone');
  });

  await t.test('Escape and switching endpoints invalidate clicks made before the street graph loads', async () => {
    el('pick-from').click();
    panes[0].clickMap(0, 0);
    browser.dispatchEvent(Object.assign(new Event('keydown'), { key:'Escape' }));
    el('pick-from').click();
    panes[0].clickMap(1, 1);
    el('pick-to').click();
    graph.resolve(Response.json({ nodes:[0,0,1,1], edges:[0,1], length:[10] }));
    await nextTurn();
    assert.equal(settings.value.from, null);
    assert.equal(settings.value.to, null);
    panes[0].clickMap(1, 1);
    await nextTurn();
    assert.deepEqual(settings.value.to, [1,1]);
    assert.equal(settings.value.from, null);
  });
});
