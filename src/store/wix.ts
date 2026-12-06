import { loadChannel } from '../lib/config.ts';
import { log, warn } from '../lib/util.ts';
import type { Episode } from '../types.ts';

/**
 * Wix Headless CMS as the control panel.
 * Every episode is mirrored into the "Episodes" collection. To approve, tick the
 * "Approved" checkbox in the Wix dashboard (works from the Wix app on your phone).
 * Requires WIX_API_KEY + WIX_SITE_ID; without them the pipeline runs on GitHub alone.
 */
export const COLLECTION_ID = 'Episodes';
const API = 'https://www.wixapis.com/data/v2';
export const PUBLIC_COLLECTION_ID = 'PublicEpisodes';

export const wixEnabled = () => {
  loadChannel(); // fills WIX_SITE_ID from config/channel.json when the variable is not set
  return Boolean(process.env.WIX_API_KEY && process.env.WIX_SITE_ID);
};

async function call<T>(pathName: string, body: unknown, method = 'POST'): Promise<T> {
  const res = await fetch(`${API}${pathName}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: process.env.WIX_API_KEY!,
      'wix-site-id': process.env.WIX_SITE_ID!,
    },
    body: method === 'GET' ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Wix ${method} ${pathName} -> ${res.status}: ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/** Human-readable script for reviewing on a phone. */
export function reviewText(ep: Episode): string {
  const s = ep.script;
  const story = ep.stories[0];
  const removed = ep.factCheck.filter((f) => f.removedClaims.length);
  const visual = (v: Episode['script']['scenes'][number]['visual']) =>
    v.kind === 'page' ? `[screen: page ${v.pageId}${v.focus ? ` → "${v.focus}"` : ''}]` : v.kind === 'code' ? `[screen: ${v.language} code]` : `[screen: card]`;
  return [
    `TOPIC: ${s.topic}\nSources: ${(story?.pages ?? []).map((p) => `${p.id} ${p.url}`).join(' | ')}`,
    ...s.scenes.map((sc) => `${(sc.label || sc.role).toUpperCase()}: ${sc.title}\n${visual(sc.visual)}\n${sc.narration}${sc.bullets?.length ? `\n• ${sc.bullets.join('\n• ')}` : ''}`),
    ...s.shorts.map((sh, i) => `SHORT ${i + 1}: ${sh.hook}\n${visual(sh.visual)}\n${sh.narration}`),
    removed.length
      ? `FACT-CHECK — claims removed before you saw this:\n${removed.map((r) => `- ${r.removedClaims.join('\n- ')}`).join('\n')}`
      : 'FACT-CHECK: no unsupported claims found.',
  ].join('\n\n');
}

function toItem(ep: Episode) {
  const yt = ep.youtube?.longVideoId ? `https://youtu.be/${ep.youtube.longVideoId}` : undefined;
  return {
    title: ep.script.episodeTitle,
    episodeId: ep.id,
    date: ep.date,
    status: ep.status,
    stories: ep.script.topic,
    script: reviewText(ep),
    youtubeUrl: yt,
    shortsUrls: (ep.youtube?.shortIds ?? []).map((id) => `https://youtube.com/shorts/${id}`).join('\n'),
    downloadsUrl: ep.outputs?.releaseUrl || undefined,
    error: ep.error ?? '',
  };
}

type DataItem = { id: string; data: Record<string, unknown> };

export const wixStore = {
  /** Upsert, but never overwrite the human-controlled approve/reject checkboxes. */
  async upsert(ep: Episode) {
    const existing = await this.get(ep.id);
    const data = {
      ...toItem(ep),
      approved: existing?.data.approved ?? ep.status === 'approved',
      rejected: existing?.data.rejected ?? false,
    };
    await call('/items/save', { dataCollectionId: COLLECTION_ID, dataItem: { id: ep.id, data } });
    log(`wix: saved episode ${ep.id} (${ep.status})`);
  },

  async get(id: string): Promise<DataItem | undefined> {
    try {
      const r = await call<{ dataItem: DataItem }>(`/items/${encodeURIComponent(id)}?dataCollectionId=${COLLECTION_ID}`, undefined, 'GET');
      return r.dataItem;
    } catch (e) {
      if (String((e as Error).message).includes('404')) return undefined;
      throw e;
    }
  },

  /** Episode ids whose checkbox was ticked in the dashboard and that still wait for production. */
  async approvedIds(): Promise<string[]> {
    const r = await call<{ dataItems: DataItem[] }>('/items/query', {
      dataCollectionId: COLLECTION_ID,
      query: { filter: { $and: [{ approved: { $eq: true } }, { status: { $eq: 'pending_approval' } }] }, paging: { limit: 20 } },
    });
    return r.dataItems.map((d) => d.id);
  },

  async rejectedIds(): Promise<string[]> {
    const r = await call<{ dataItems: DataItem[] }>('/items/query', {
      dataCollectionId: COLLECTION_ID,
      query: { filter: { $and: [{ rejected: { $eq: true } }, { status: { $eq: 'pending_approval' } }] }, paging: { limit: 20 } },
    });
    return r.dataItems.map((d) => d.id);
  },
};

/** Best-effort mirror: Wix being down must never break video production. */
export async function mirrorToWix(ep: Episode) {
  if (!wixEnabled()) return;
  try {
    await wixStore.upsert(ep);
    if (ep.status === 'published' && ep.youtube?.longVideoId) await publishToSite(ep);
  } catch (e) {
    warn(`wix mirror failed: ${(e as Error).message}`);
  }
}

/** Adds the episode to the public channel website (PublicEpisodes, readable by anyone). */
async function publishToSite(ep: Episode) {
  const data = {
    title: ep.script.episodeTitle,
    slug: ep.id,
    summary: ep.script.description,
    headlines: ep.script.scenes.filter((s) => s.role === 'step').map((s) => s.title),
    publishDate: { $date: new Date(`${ep.date}T06:00:00Z`).toISOString() },
    youtubeUrl: `https://youtu.be/${ep.youtube!.longVideoId}`,
    sources: (ep.stories[0]?.pages ?? []).map((p) => p.url),
  };
  await call('/items/save', { dataCollectionId: PUBLIC_COLLECTION_ID, dataItem: { id: ep.id, data } });
  log(`wix: episode ${ep.id} listed on the channel website`);
}
