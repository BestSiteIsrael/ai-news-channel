// Pre-narration tutorial checks (SIMULATED: hand-written plans and generated screenshots, no real site).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import ffmpegPath from 'ffmpeg-static';
import { planQuality, recordingQuality } from '../src/record/quality.ts';
import type { RecPlan, Recording } from '../src/record/types.ts';

const plan = (steps: Array<Partial<RecPlan['steps'][number]>>): RecPlan => ({ requiresLogin: [], steps: steps.map((s, i) => ({ id: `r${i + 1}`, note: 'n', action: 'click', ...s })) as RecPlan['steps'] });

test('SIMULATED: a README read aloud is rejected before narration', () => {
  const p = plan([{ action: 'goto', url: 'https://github.com/a/b' }, { action: 'scroll' }, { action: 'scroll', target: 'Install' }, { action: 'scroll', target: 'Usage' }, { action: 'scroll', target: 'Examples' }]);
  const why = planQuality(p);
  assert.ok(why.some((w) => /required actions/.test(w)), why.join('; '));
  assert.ok(why.some((w) => /scrolls in a row/.test(w)), why.join('; '));
});

test('SIMULATED: repeated pages and repeated steps are rejected', () => {
  const p = plan([{ action: 'goto', url: 'https://x.dev/' }, { target: 'Docs' }, { action: 'goto', url: 'https://x.dev' }, { target: 'Docs' }, { target: 'Run' }, { action: 'look', target: 'Result' }]);
  const why = planQuality(p);
  assert.ok(why.some((w) => /same page twice/.test(w)));
  assert.ok(why.some((w) => /repeats a step/.test(w)));
});

test('SIMULATED: a real walkthrough passes the plan check', () => {
  const p = plan([{ action: 'goto', url: 'https://x.dev/' }, { target: 'Playground' }, { action: 'type', target: 'Prompt', text: 'hi' }, { action: 'press', key: 'Enter' }, { action: 'scroll', target: 'Output' }, { action: 'look', target: 'Result' }]);
  assert.deepEqual(planQuality(p), []);
});

test('SIMULATED: a click that changes nothing and an error outcome reject the take', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'q-'));
  try {
    const shot = (name: string, color: string, text: string) =>
      execFileSync(ffmpegPath as unknown as string, ['-v', 'error', '-f', 'lavfi', '-i', `color=${color}:s=640x360`, '-vf', `drawbox=x=40:y=40:w=${80 + text.length * 20}:h=60:color=black:t=fill`, '-frames:v', '1', '-y', path.join(dir, name)]);
    shot('1.png', 'white', 'a');
    shot('2.png', 'white', 'a'); // the click changed nothing
    shot('3.png', 'blue', 'abc');
    shot('4.png', 'green', 'abcdef');
    const steps = [
      { id: 'r1', action: 'goto', shot: '1.png', pageText: 'Home' },
      { id: 'r2', action: 'click', target: 'Open', shot: '2.png', pageText: 'Home' },
      { id: 'r3', action: 'click', target: 'Run', shot: '3.png', pageText: 'Running' },
      { id: 'r4', action: 'look', target: 'Result', shot: '4.png', pageText: 'Permission denied. Please check your account permissions.' },
    ].map((s) => ({ note: 'n', ok: true, tStart: 0, tAction: 0, tEnd: 1, url: 'https://x.dev', title: 't', ...s })) as Recording['steps'];
    const rec = { steps } as unknown as Recording;
    const why = recordingQuality(rec, dir, plan(steps.map((s) => ({ action: s.action, target: s.target }))));
    assert.ok(why.some((w) => /r2 click Open did not change the screen/.test(w)), why.join('; '));
    assert.ok(why.some((w) => /error screen/.test(w)), why.join('; '));
    assert.ok(why.some((w) => /distinct screens/.test(w)), why.join('; '));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
