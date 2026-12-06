import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { paths } from '../lib/config.ts';

/** Remembers what was already covered so the channel never repeats a story. */
type History = { covered: { url: string; title: string; date: string }[] };

const file = () => path.join(paths.state, 'history.json');

export function loadHistory(): History {
  if (!existsSync(file())) return { covered: [] };
  return JSON.parse(readFileSync(file(), 'utf8')) as History;
}

export function recordCovered(entries: { url: string; title: string }[], date: string, keepDays = 21) {
  const h = loadHistory();
  const cutoff = new Date(Date.now() - keepDays * 86400_000).toISOString().slice(0, 10);
  h.covered = [...h.covered.filter((c) => c.date >= cutoff), ...entries.map((e) => ({ ...e, date }))];
  mkdirSync(paths.state, { recursive: true });
  writeFileSync(file(), JSON.stringify(h, null, 2) + '\n');
}
