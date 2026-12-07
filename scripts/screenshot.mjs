// Open the running dev server in headless Chrome (WebGPU on), optionally run a script in the page, and save a screenshot.
// Prints the page's console errors. Usage:
//   node scripts/screenshot.mjs <url> <out.png> [wait seconds] [js to run after the wait] [seconds after the js]
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [url, out, wait = '12', script = '', after = '6'] = process.argv.slice(2);
if (!url || !out) throw new Error('usage: node scripts/screenshot.mjs <url> <out.png> [wait] [js] [after]');
const chrome = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const profile = await mkdtemp(join(tmpdir(), 'geoflood-shot-'));
const browser = spawn(chrome, ['--headless=new', '--enable-unsafe-webgpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1500,950', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const sleep = s => new Promise(r => setTimeout(r, s * 1000));
try {
  const endpoint = await new Promise((resolve, reject) => {
    let logs = '';
    setTimeout(() => reject(new Error('Chrome did not start')), 30000);
    browser.stderr.on('data', d => { logs += d; const m = logs.match(/DevTools listening on (ws:\/\/\S+)/); if (m) resolve(m[1]); });
  });
  const socket = new WebSocket(endpoint);
  await new Promise(r => socket.addEventListener('open', r, { once: true }));
  let id = 0;
  const pending = new Map();
  const errors = [];
  socket.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); }
    if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) errors.push(`${m.params.type}: ${m.params.args.map(a => a.value ?? a.description).join(' ')}`);
    if (m.method === 'Runtime.exceptionThrown') errors.push(`exception: ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const i = ++id; pending.set(i, { resolve, reject }); socket.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Runtime.enable', {}, sessionId);
  await send('Page.enable', {}, sessionId);
  await send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false }, sessionId);
  await send('Page.navigate', { url }, sessionId);
  await sleep(Number(wait));
  if (script) {
    const r = await send('Runtime.evaluate', { expression: script, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.result?.value !== undefined) console.log('script:', JSON.stringify(r.result.value));
    if (r.exceptionDetails) console.log('script error:', r.exceptionDetails.exception?.description);
    await sleep(Number(after));
  }
  const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
  await writeFile(out, Buffer.from(shot.data, 'base64'));
  console.log(errors.length ? errors.join('\n') : 'no console errors');
  socket.close();
} finally {
  browser.kill();
  await sleep(0.5);
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
