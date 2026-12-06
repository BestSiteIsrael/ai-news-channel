import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

test('python narration helpers', () => {
  const r = spawnSync(process.env.PYTHON ?? 'python3', ['test/narrate_test.py'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /narrate ok/);
  assert.match(r.stdout, /voice consistency ok/);
});
