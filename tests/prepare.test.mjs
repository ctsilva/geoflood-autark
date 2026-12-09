import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

// The data preparation is Python (scripts/prepare.py, with GDAL): its checks are in tests/osm_rings.py, run with uv.
const hasUv = spawnSync('uv', ['--version']).status === 0;

test('OSM conversion keeps courtyards as holes, in the GeoJSON and the model grid', { skip: !hasUv && 'uv not installed' }, () => {
  const run = spawnSync('uv', ['run', '--quiet', 'python', 'tests/osm_rings.py'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.match(run.stdout, /ok/);
});

test('data preparation without NYC data: fresh checkout, solver and run upgrades', { skip: !hasUv && 'uv not installed' }, () => {
  const run = spawnSync('uv', ['run', '--quiet', 'python', 'tests/prepare_units.py'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.match(run.stdout, /ok/);
});
