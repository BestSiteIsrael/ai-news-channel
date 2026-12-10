import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { paths } from '../lib/config.ts';
import type { Episode, EpisodeStatus } from '../types.ts';

/**
 * Episodes live as JSON files in the repo, so git history is the audit log.
 * EPISODE_STATE_DIR (set on the recording station) keeps local changes out of the checkout: episodes
 * are read from there first, then from the repo, and saved only there. The station can then produce
 * privately without touching tracked files, and `git pull` keeps working.
 */
const overlay = () => process.env.EPISODE_STATE_DIR || '';

export const localStore = {
  file: (id: string) => path.join(overlay() || paths.episodes, `${id}.json`),

  save(ep: Episode) {
    const dir = overlay() || paths.episodes;
    mkdirSync(dir, { recursive: true });
    ep.updatedAt = new Date().toISOString();
    writeFileSync(path.join(dir, `${ep.id}.json`), JSON.stringify(ep, null, 2) + '\n');
  },

  get(id: string): Episode | undefined {
    for (const dir of [overlay(), paths.episodes].filter(Boolean)) {
      const f = path.join(dir, `${id}.json`);
      if (existsSync(f)) return JSON.parse(readFileSync(f, 'utf8')) as Episode;
    }
    return undefined;
  },

  list(): Episode[] {
    const byId = new Map<string, Episode>();
    for (const dir of [paths.episodes, overlay()].filter(Boolean)) {
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
        const ep = JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as Episode;
        byId.set(ep.id, ep); // the station's local copy wins
      }
    }
    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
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
