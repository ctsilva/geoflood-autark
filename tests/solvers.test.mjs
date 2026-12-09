import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

// Both flood solvers on a three-cell row: open water held low, a land cell that starts with 1 m of water, and a dry
// land cell. The wet cell drains from the first step, so its maximum is its initial depth, at time zero, and the first
// animation frame (labelled +0 min in the viewer) must show that depth too.
const C_SOURCE = 'scripts/flood-sim.c';
const JULIA = 'scripts/flood-sim.jl';
const dir = mkdtempSync(join(tmpdir(), 'flood-sim-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const C_BINARY = join(dir, 'flood-sim');   // not scripts/flood-sim, which prepare.py builds with its own flags

function config() {
  const f32 = values => Buffer.from(new Float32Array(values).buffer);
  writeFileSync(join(dir, 'dem'), f32([-5, 0, 0]));
  writeFileSync(join(dir, 'init'), f32([0, 1, 0]));
  writeFileSync(join(dir, 'sea'), Buffer.from([1, 0, 0]));
  writeFileSync(join(dir, 'level'), '0 -5\n10 -5\n');
  const cfg = ['nx 3', 'ny 1', 'dx 5', `dem ${dir}/dem`, `sea ${dir}/sea`, `init ${dir}/init`, `level ${dir}/level`,
    't0 0', 't1 10', 'frame_every 5', `out ${dir}/out`];
  writeFileSync(join(dir, 'cfg'), cfg.join('\n') + '\n');
  return join(dir, 'cfg');
}

function check(run) {
  run(config());
  const grid = ext => { const b = readFileSync(join(dir, `out.${ext}`)); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };
  const [hmax, tmax, frames] = [grid('hmax'), grid('tmax'), grid('frames')];
  assert.equal(hmax[1], 1, 'peak depth of the draining cell');
  assert.equal(tmax[1], 0, 'time of that peak');
  assert.equal(frames.length, 3 * 3, 'frames at 0, 5 and 10 s');
  assert.equal(frames[1], 1, 'the first frame is the initial depth');
  assert.ok(frames[3 + 1] < 1, 'the cell has drained by the second frame');
  assert.ok(hmax[2] > 0 && tmax[2] > 0, 'the dry neighbour gets wet later');
}

test('C solver: a draining cell peaks at time zero, in the first frame', () => {
  execFileSync('cc', ['-O3', '-o', C_BINARY, C_SOURCE, '-lm']);
  check(cfg => execFileSync(C_BINARY, [cfg], { stdio: 'pipe' }));
});

const hasJulia = spawnSync('julia', ['--version']).status === 0;
test('Julia solver: a draining cell peaks at time zero, in the first frame', { skip: !hasJulia && 'julia not installed' }, () => {
  assert.ok(existsSync(JULIA));
  check(cfg => execFileSync('julia', ['--threads=1', JULIA, cfg], { stdio: 'pipe' }));
});
