// Lab: run the English-only recording gate on a short plan, on the station or in cloud mode.
//   npx tsx lab/lang-gate.ts --plan <plan.json> --out <dir> [--where station|cloud]
import { readFileSync } from 'node:fs';
import { recordClean } from '../src/record/clean.ts';
import type { RecPlan } from '../src/record/types.ts';
import { loadStationEnv } from '../src/station/env.ts';

loadStationEnv();
const opt = (n: string) => (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : undefined);
const plan = JSON.parse(readFileSync(opt('plan')!, 'utf8')) as RecPlan;
const where = (opt('where') ?? 'station') as 'station' | 'cloud';
try {
  const rec = await recordClean(plan, { episodeId: 'lang-gate', outDir: opt('out')!, where, profileDir: process.env.STATION_PROFILE, channel: 'chrome' });
  console.log(JSON.stringify({ ok: true, duration: rec.duration, steps: rec.steps.map((s) => `${s.id}:${s.ok ? 'ok' : 'FAIL'}`), language: rec.language, blank: rec.blank }, null, 2));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: (e as Error).message }, null, 2));
}
