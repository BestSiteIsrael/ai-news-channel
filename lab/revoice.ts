// Re-voice selected scenes of a saved script (e.g. after a TTS input fix), then rebuild the edit.
// Gemini calls: one TTS request per scene named. Rendering is left to `cli render` (zero calls).
//   npx tsx lab/revoice.ts --id <episode> --scenes s8[,s9]
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { paths } from '../src/lib/config.ts';
import { setStage } from '../src/lib/usage.ts';
import { buildEdit, saveEdit } from '../src/render/walk.ts';
import type { Recording } from '../src/record/types.ts';
import { loadStationEnv } from '../src/station/env.ts';
import { localStore } from '../src/store/local.ts';
import { narrate, type Narration } from '../src/tts/index.ts';

loadStationEnv();
const opt = (n: string) => process.argv[process.argv.indexOf(`--${n}`) + 1];
const id = opt('id');
const ids = opt('scenes').split(',');
const workDir = path.join(paths.work, id);
const ep = localStore.get(id)!;
const file = path.join(workDir, 'narration.json');
const saved = JSON.parse(readFileSync(file, 'utf8')) as { items: Narration[] };
copyFileSync(file, file.replace(/\.json$/, `.before-revoice-${Date.now()}.json`));
setStage('voice', id);
const fresh = await narrate(ep.script.scenes.filter((s) => ids.includes(s.id)).map((s) => ({ id: s.id, text: s.narration })), workDir);
saved.items = saved.items.map((n) => fresh.find((f) => f.id === n.id) ?? n);
writeFileSync(file, JSON.stringify(saved, null, 2));
const rec = JSON.parse(readFileSync(path.join(workDir, 'rec', 'recording.json'), 'utf8')) as Recording;
const edit = buildEdit(ep, saved.items, rec);
saveEdit(workDir, edit);
for (const f of fresh) console.log(`${f.id}: ${f.engine} ${f.duration.toFixed(1)}s, words ${f.words.map((w) => w.w).filter((w) => /[^\x00-\x7f]/.test(w)).join(' ') || '(ascii only)'}`);
console.log(`edit rebuilt: ${edit.outputs.map((o) => `${o.name} ${o.seconds.toFixed(1)}s`).join(', ')}`);
