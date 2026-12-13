import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { outcomeError } from './outcome.ts';
import type { RecPlan, Recording } from './types.ts';

/**
 * Is this a tutorial worth narrating? Checked before any narration or voice is paid for:
 *  - planQuality: the plan itself (free): enough steps, real actions, no repeated screens;
 *  - recordingQuality: the recorded take (free, local): every required step worked, the outcome is
 *    a result and not an error, and each action visibly changed the screen.
 * A candidate that fails either is dropped and the next candidate is tried.
 */

export class QualityRejected extends Error {}

const INTERACTIONS = new Set(['click', 'type', 'press']);
export const MIN_STEPS = 5;
const SITE_NAV = /^(<>\s*)?(code|readme(\.md)?|issues|pull requests|actions|wiki|security|insights|star|fork|watch|releases|tags|branches)$/i;
export const MIN_INTERACTIONS = 2;
/** Distinct screens a short tutorial needs so nothing is shown twice. */
export const MIN_DISTINCT_SCREENS = 4;
/** Seconds of footage a tutorial needs (less is a thin topic: the voice would talk over frozen screens). */
export const MIN_FOOTAGE_S = 45;

export function planQuality(plan: RecPlan): string[] {
  const steps = plan.steps;
  const problems: string[] = [];
  const required = steps.filter((s) => !s.optional);
  if (steps.length < MIN_STEPS) problems.push(`only ${steps.length} steps (need ${MIN_STEPS})`);
  // Moving around a code host (its Code tab, the README, Issues, Star) is navigation, not the tutorial's action.
  const acts = required.filter((s) => INTERACTIONS.has(s.action) && !(s.action === 'click' && SITE_NAV.test((s.target ?? '').trim())));
  if (acts.length < MIN_INTERACTIONS) problems.push(`only ${acts.length} required actions that change the screen (click/type/press; need ${MIN_INTERACTIONS}) — a page read aloud is not a tutorial`);
  const urls = steps.filter((s) => s.action === 'goto').map((s) => normUrl(s.url ?? ''));
  const dupUrl = urls.filter((u, i) => urls.indexOf(u) !== i);
  if (dupUrl.length) problems.push(`opens the same page twice (${[...new Set(dupUrl)].join(', ')})`);
  // The same control again is padding, unless that step's own result is checked by a page probe (a
  // verified recipe running a new dataset shows a different, verified outcome).
  const keys = steps.filter((s) => s.action !== 'goto' && s.target && !s.until && !s.probe).map((s) => `${s.action}:${s.target!.toLowerCase().trim()}`);
  const dupKey = keys.filter((k, i) => keys.indexOf(k) !== i);
  if (dupKey.length) problems.push(`repeats a step (${[...new Set(dupKey)].join(', ')})`);
  let run = 0;
  let longest = 0;
  for (const s of steps) {
    run = s.action === 'scroll' ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  if (longest > 3) problems.push(`${longest} scrolls in a row (reading, not doing)`);
  const lastAct = steps.map((s) => INTERACTIONS.has(s.action)).lastIndexOf(true);
  if (lastAct >= 0 && lastAct < steps.length / 2) problems.push('the last action comes early; the rest only reads the page');
  if (lastAct >= 0 && !steps.slice(lastAct + 1).some((s) => s.action === 'look' || s.action === 'scroll')) problems.push('ends on an action without showing its result (add a look/scroll at the end)');
  return problems;
}

const normUrl = (u: string) => {
  try {
    const x = new URL(u);
    return `${x.host}${x.pathname.replace(/\/$/, '')}`;
  } catch {
    return u;
  }
};

/** Similarity of two screenshots (PSNR in dB on small greyscale copies; higher = more alike, 99 = identical). */
export function screenSimilarity(a: string, b: string): number {
  const out = spawnSync(ffmpegPath as unknown as string, ['-v', 'info', '-i', a, '-i', b, '-filter_complex', '[0]scale=480:270,format=gray[x];[1]scale=480:270,format=gray[y];[x][y]psnr', '-f', 'null', '-'], {
    encoding: 'utf8',
  }).stderr;
  const m = out.match(/average:([0-9.]+|inf)/);
  return !m ? 0 : m[1] === 'inf' ? 99 : Number(m[1]);
}

/** Above this the two screens are the same screen (a cursor blink or a clock tick at most). */
export const SAME_SCREEN_DB = 40;

export function recordingQuality(rec: Recording, recDir: string, plan: RecPlan): string[] {
  const problems: string[] = [];
  const optional = new Set(plan.steps.filter((s) => s.optional).map((s) => s.id));
  const failed = rec.steps.filter((s) => !s.ok && !optional.has(s.id));
  if (failed.length) problems.push(`required step(s) failed: ${failed.map((s) => `${s.id} ${s.error ?? ''}`.trim()).join('; ')}`);
  const footage = rec.steps.filter((s) => s.ok).reduce((a, s) => a + Math.max(0, s.tEnd - s.tStart), 0);
  // A live tool (screen 'app') is filmed without waiting around: its footage is short on purpose and
  // the narration is sized to what moves. Pages read by scrolling still need enough footage.
  if (plan.screen !== 'app' && footage < MIN_FOOTAGE_S) problems.push(`only ${footage.toFixed(0)} s of footage (need ${MIN_FOOTAGE_S})`);
  const err = outcomeError(rec);
  if (err) problems.push(`outcome is an error screen (${err})`);
  const ok = rec.steps.filter((s) => s.ok && s.shot && existsSync(path.join(recDir, s.shot)));
  const shots = ok.map((s) => path.join(recDir, s.shot));
  const act = (s: (typeof ok)[number]) => (s.actShot && existsSync(path.join(recDir, s.actShot)) ? path.join(recDir, s.actShot) : path.join(recDir, s.shot));
  // Each action must change the screen (typing may change little, so it is not judged here): the
  // screen right after it against the screen just before it (the previous step's end).
  for (let i = 1; i < ok.length; i++) {
    const s = ok[i];
    if (!['click', 'press', 'goto', 'scroll'].includes(s.action)) continue;
    // Focusing a field or selecting its text just before typing barely changes the screen; the typing does.
    if ((s.action === 'click' || s.action === 'press') && (ok[i + 1]?.action === 'type' || (ok[i + 1]?.action === 'press' && ok[i + 2]?.action === 'type'))) continue;
    const db = screenSimilarity(shots[i - 1], act(s));
    if (db >= SAME_SCREEN_DB) problems.push(`${s.id} ${s.action} ${s.target ?? ''} did not change the screen (${db.toFixed(0)} dB)`.replace(/\s+/g, ' '));
  }
  // Distinct screens: a screen counts once however often it comes back.
  const distinct: string[] = [];
  for (const f of shots) if (!distinct.some((d) => screenSimilarity(d, f) >= SAME_SCREEN_DB)) distinct.push(f);
  if (distinct.length < MIN_DISTINCT_SCREENS) problems.push(`only ${distinct.length} distinct screens (need ${MIN_DISTINCT_SCREENS})`);
  return problems;
}
