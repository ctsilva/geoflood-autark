import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const server = await createServer({ server: { middlewareMode: true, watch: null, ws: false }, appType: 'custom', logLevel: 'error' });
after(() => server.close());
const { Latest, Opening } = await server.ssrLoadModule('/src/latest.ts');

/** A promise and the function that resolves it, to finish work in a chosen order. */
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('Latest: a reading that finishes after a newer one is obsolete', async () => {
  const reading = new Latest();
  const shown = [];
  const read = async (point, done) => {
    const current = reading.start();
    const value = await done.promise;
    if (current()) shown.push([point, value]);
  };
  const a = deferred(), b = deferred();
  const first = read('A', a), second = read('B', b);
  b.resolve(0.2);   // B, selected last, reads first
  a.resolve(1.5);
  await Promise.all([first, second]);
  assert.deepEqual(shown, [['B', 0.2]]);
});

test('Latest: cancel makes a pending reading obsolete', async () => {
  const reading = new Latest();
  const current = reading.start();
  reading.cancel();
  assert.equal(current(), false);
});

test('Opening: on, off, on, then a change while the second start runs leaves exactly one map', async () => {
  const live = new Set();
  const opening = new Opening(map => live.delete(map));
  const starts = [];
  const start = () => {
    const d = deferred();
    starts.push(d);
    return d.promise.then(() => { const map = { n: starts.length }; live.add(map); return map; });
  };
  const ready = [];
  const first = opening.open(start, m => ready.push(m));   // split view on
  opening.close();                                         // off
  const second = opening.open(start, m => ready.push(m));  // on again
  starts[0].resolve();                                     // the first map finishes starting
  assert.equal(await first, null);
  const third = opening.open(start, m => ready.push(m));   // a scenario change while the second start runs
  assert.equal(starts.length, 2, 'the change waits for the second start, it does not begin a third');
  starts[1].resolve();
  const [b, c] = await Promise.all([second, third]);
  assert.equal(b, c);
  assert.equal(live.size, 1);
  assert.deepEqual(ready, [b]);
});

test('Opening: a failed start rejects, frees the slot, and can be tried again', async () => {
  const opening = new Opening(() => {});
  await assert.rejects(opening.open(() => Promise.reject(new Error('no GPU')), () => {}), /no GPU/);
  assert.deepEqual(await opening.open(() => Promise.resolve('map'), () => {}), 'map');
});
