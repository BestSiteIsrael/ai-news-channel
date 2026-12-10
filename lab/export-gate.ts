// Run the export gate on an episode's rendered outputs (no model calls).
//   npx tsx lab/export-gate.ts --id <episode> [--only short-1,short-2] [--out <dir>]
import path from 'node:path';
import { exportGate } from '../src/lang/export-gate.ts';
import { paths } from '../src/lib/config.ts';
import { loadEdit } from '../src/render/walk.ts';
import { probe } from '../src/verify.ts';

const opt = (n: string) => (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : undefined);
const id = opt('id')!;
const outDir = opt('out') ?? path.join(paths.out, id);
const workDir = path.join(paths.work, id);
const edit = loadEdit(workDir);
const durations = Object.fromEntries(edit.outputs.map((o) => [o.name, probe(path.join(outDir, o.file)).duration]));
const gate = await exportGate(edit, outDir, workDir, durations, opt('only')?.split(','));
for (const o of gate.outputs)
  console.log(`${o.ok ? 'PASS' : 'FAIL'} ${o.name}: ${o.framesRead} frames, foreign ${o.foreignFrames.length}${o.foreignFrames[0] ? ` (first ${o.foreignFrames[0].t}s: ${o.foreignFrames[0].words})` : ''}, e-mails ${o.emailFrames.length}, text issues ${o.textIssues.length}${o.textIssues[0] ? ` (${o.textIssues[0]})` : ''}${o.phone ? `, phone ${o.phone.readable}/${o.phone.moments} readable ${JSON.stringify(o.phone.unreadable.slice(0, 4))}` : ''}`);
console.log(`ready: ${gate.ready}`);
