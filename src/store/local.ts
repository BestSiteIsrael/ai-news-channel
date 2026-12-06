import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { paths } from '../lib/config.ts';
import type { Episode, EpisodeStatus } from '../types.ts';

/** Episodes live as JSON files in the repo, so git history is the audit log. */
export const localStore = {
  file: (id: string) => path.join(paths.episodes, `${id}.json`),

  save(ep: Episode) {
    mkdirSync(paths.episodes, { recursive: true });
    ep.updatedAt = new Date().toISOString();
    writeFileSync(this.file(ep.id), JSON.stringify(ep, null, 2) + '\n');
  },

  get(id: string): Episode | undefined {
    const f = this.file(id);
    return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as Episode) : undefined;
  },

  list(): Episode[] {
    if (!existsSync(paths.episodes)) return [];
    return readdirSync(paths.episodes)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(path.join(paths.episodes, f), 'utf8')) as Episode)
      .sort((a, b) => a.id.localeCompare(b.id));
  },

  byStatus(status: EpisodeStatus): Episode[] {
    return this.list().filter((e) => e.status === status);
  },

  /** Unique id per day: 2026-12-06, then 2026-12-06-2 for a second run. */
  nextId(date: string): string {
    let id = date;
    for (let n = 2; this.get(id); n++) id = `${date}-${n}`;
    return id;
  },
};
