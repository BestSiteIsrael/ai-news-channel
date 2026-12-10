import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { paths } from '../lib/config.ts';

/** Remembers what was already covered so the channel never repeats a story. */
type History = { covered: { url: string; title: string; date: string }[] };

const repoFile = () => path.join(paths.state, 'history.json');
/** Private runs (PIPELINE_LOCAL) keep their own history next to the private episode state, never in the public repo. */
const privateFile = () => (['1', 'true', 'yes'].includes((process.env.PIPELINE_LOCAL ?? '').toLowerCase()) && process.env.EPISODE_STATE_DIR ? path.join(process.env.EPISODE_STATE_DIR, 'history.json') : undefined);
const file = () => privateFile() ?? repoFile();
const read = (f: string): History => (existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as History) : { covered: [] });

export function loadHistory(): History {
  const priv = privateFile();
  if (!priv) return read(repoFile());
  return { covered: [...read(repoFile()).covered, ...read(priv).covered] };
}

export function recordCovered(entries: { url: string; title: string }[], date: string, keepDays = 21) {
  const h = read(file());
  const cutoff = new Date(Date.now() - keepDays * 86400_000).toISOString().slice(0, 10);
  h.covered = [...h.covered.filter((c) => c.date >= cutoff), ...entries.map((e) => ({ ...e, date }))];
  mkdirSync(path.dirname(file()), { recursive: true });
  writeFileSync(file(), JSON.stringify(h, null, 2) + '\n');
}
