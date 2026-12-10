// Re-apply the deterministic editorial rules to an episode's saved script (no model calls):
// the hook shows the outcome step, and on-screen instructions must match the scene's footage.
// Unchanged scenes keep their voice audio; only edited scenes are voiced again on the next produce.
//   npx tsx lab/apply-rules.ts --id <episode>
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { paths } from '../src/lib/config.ts';
import { loadStationEnv } from '../src/station/env.ts';
import { localStore } from '../src/store/local.ts';
import { groundActions, lintNarration, resultStepIds } from '../src/script/walk.ts';
import type { Recording } from '../src/record/types.ts';

loadStationEnv();
const id = process.argv[process.argv.indexOf('--id') + 1];
const ep = localStore.get(id)!;
const workDir = path.join(paths.work, id);
const rec = JSON.parse(readFileSync(path.join(workDir, 'rec', 'recording.json'), 'utf8')) as Recording;

// Older narration.json files do not record the voiced texts: they were voiced from script.json.
const nfile = path.join(workDir, 'narration.json');
if (existsSync(nfile)) {
  const n = JSON.parse(readFileSync(nfile, 'utf8'));
  if (!n.texts && existsSync(path.join(workDir, 'script.json'))) {
    const voiced = JSON.parse(readFileSync(path.join(workDir, 'script.json'), 'utf8'));
    n.texts = Object.fromEntries(voiced.scenes.map((s: { id: string; narration: string }) => [s.id, s.narration]));
    writeFileSync(nfile, JSON.stringify(n, null, 2));
  }
}

const result = resultStepIds(rec.steps);
for (const [i, sc] of ep.script.scenes.entries()) {
  if (sc.role === 'hook' && !(sc.visual.kind === 'rec' && sc.visual.steps.length === result.length && sc.visual.steps.every((s) => result.includes(s)))) {
    console.log(`${sc.id} hook: ${JSON.stringify(sc.visual)} -> result steps ${result.join(',')}`);
    sc.visual = { kind: 'rec', steps: result, cues: {} };
  }
  const removed: string[] = [];
  const l = lintNarration(sc.narration);
  sc.narration = l.text;
  removed.push(...l.removed.map((x) => `lint: ${x}`));
  if (sc.visual.kind === 'rec') {
    const ids = sc.visual.steps;
    const g = groundActions(sc.narration, rec.steps.filter((s) => ids.includes(s.id)));
    sc.narration = g.text;
    removed.push(...g.removed.map((x) => `not in footage: ${x}`));
  }
  if (removed.length) {
    console.log(`${sc.id} removed: ${removed.join(' | ')}`);
    (ep.factCheck ??= []).push({ segmentIndex: i, removedClaims: removed });
  }
}
localStore.save(ep);
console.log('saved', id);
