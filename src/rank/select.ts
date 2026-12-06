import { z } from 'zod';
import { loadChannel } from '../lib/config.ts';
import { chatJson } from '../lib/llm.ts';
import { log } from '../lib/util.ts';
import type { NewsItem } from '../types.ts';
import { loadHistory } from './history.ts';

const STOP = new Set('a an the and or of for to in on with by from at is are was be as its it this that new how why what'.split(' '));

export const tokens = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9.+ ]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 1 && !STOP.has(w)),
  );

export function similarity(a: string, b: string): number {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / Math.min(A.size, B.size);
}

/** Two headlines describe the same event: enough shared distinctive words, not just "OpenAI launches". */
export function sameStory(a: string, b: string): boolean {
  const A = tokens(a);
  const B = tokens(b);
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter >= 3 && inter / Math.min(A.size, B.size) >= 0.6;
}

export type Cluster = { lead: NewsItem; items: NewsItem[] };

/** Group the same story reported by several outlets (exact URL or very similar title). */
export function cluster(items: NewsItem[]): Cluster[] {
  const clusters: Cluster[] = [];
  const byUrl = new Map<string, Cluster>();
  for (const it of items) {
    const existing = byUrl.get(it.url) ?? clusters.find((c) => c.items.some((x) => sameStory(x.title, it.title)));
    if (existing) {
      // Merge HN signal into the publisher's item when it is the same URL.
      if (existing.lead.url === it.url && it.hnPoints && !existing.lead.hnPoints) {
        existing.lead.hnPoints = it.hnPoints;
        existing.lead.hnUrl = it.hnUrl;
      }
      if (!existing.items.some((x) => x.url === it.url)) existing.items.push(it);
      byUrl.set(it.url, existing);
      continue;
    }
    const c = { lead: it, items: [it] };
    clusters.push(c);
    byUrl.set(it.url, c);
  }
  // Prefer an official / higher-weight source as the cluster lead.
  for (const c of clusters) {
    c.lead = [...c.items].sort((a, b) => Number(b.official) - Number(a.official) || b.weight - a.weight)[0];
    const hn = Math.max(0, ...c.items.map((i) => i.hnPoints ?? 0));
    if (hn) c.lead = { ...c.lead, hnPoints: hn };
  }
  return clusters;
}

/** Deterministic score used to shortlist before the LLM and as a fallback. */
export function heuristicScore(c: Cluster): number {
  const ageH = (Date.now() - new Date(c.lead.publishedAt).getTime()) / 3600_000;
  const recency = Math.max(0, 1 - ageH / 48);
  const coverage = Math.min(c.items.length, 5) * 0.8;
  const hn = c.lead.hnPoints ? Math.min(Math.log10(c.lead.hnPoints), 3.2) : 0;
  return c.lead.weight + (c.lead.official ? 1 : 0) + coverage + hn + recency * 1.5;
}

export function removeAlreadyCovered(clusters: Cluster[]): Cluster[] {
  const h = loadHistory();
  const urls = new Set(h.covered.map((c) => c.url));
  return clusters.filter(
    (c) => !c.items.some((i) => urls.has(i.url)) && !h.covered.some((p) => sameStory(p.title, c.lead.title)),
  );
}

const SelectionSchema = z.object({
  picks: z
    .array(
      z.object({
        index: z.number().int(),
        sameStoryAs: z.array(z.number().int()).default([]),
        reason: z.string(),
      }),
    )
    .min(1),
});

/** Let the LLM act as the news editor: merge duplicates, drop fluff, pick the top N. */
export async function selectStories(items: NewsItem[]): Promise<Cluster[]> {
  const channel = loadChannel();
  const clusters = removeAlreadyCovered(cluster(items))
    .sort((a, b) => heuristicScore(b) - heuristicScore(a))
    .slice(0, channel.maxCandidates);
  log(`rank: ${clusters.length} candidate stories after dedupe/history`);
  if (clusters.length === 0) return [];

  const list = clusters
    .map(
      (c, i) =>
        `[${i}] ${c.lead.title} — ${c.lead.source}${c.lead.official ? ' (official)' : ''}` +
        `${c.items.length > 1 ? `, covered by ${c.items.length} outlets` : ''}` +
        `${c.lead.hnPoints ? `, ${c.lead.hnPoints} HN points` : ''}` +
        `${c.lead.snippet ? ` :: ${c.lead.snippet.slice(0, 160)}` : ''}`,
    )
    .join('\n');

  const n = channel.storiesPerEpisode;
  const result = await chatJson(
    [
      {
        role: 'system',
        content:
          `You are the news editor of "${channel.name}", a daily AI news show for ${channel.audience}. ` +
          `Pick the ${n} most important, genuinely newsworthy AI stories from the candidate list. ` +
          `Prefer: major model/product launches, research breakthroughs, policy/regulation, big industry moves, developer tooling that changes how people build. ` +
          `Every pick must be about AI itself: AI models and products, AI research, AI policy and safety, AI infrastructure (chips, data centers) or how AI is used. ` +
          `Avoid: listicles, opinion pieces, how-to tutorials, sponsored posts, minor updates, general corporate finance, and personal scandals or gossip — unless AI is the core of the story. ` +
          `Different outlets reporting the same event are ONE story: list the duplicates in sameStoryAs. ` +
          `Order picks by importance. Respond with JSON: {"picks":[{"index":number,"sameStoryAs":number[],"reason":string}]}`,
      },
      { role: 'user', content: `Candidates:\n${list}` },
    ],
    SelectionSchema,
    1500,
  );

  const chosen: Cluster[] = [];
  const used = new Set<number>();
  for (const p of result.picks) {
    const c = clusters[p.index];
    if (!c || used.has(p.index)) continue;
    used.add(p.index);
    for (const d of p.sameStoryAs) {
      const dup = clusters[d];
      if (dup && !used.has(d)) {
        used.add(d);
        c.items.push(...dup.items.filter((x) => !c.items.some((y) => y.url === x.url)));
      }
    }
    (c as Cluster & { reason?: string }).reason = p.reason;
    chosen.push(c);
    if (chosen.length >= n) break;
  }
  // Top up deterministically if the model returned too few valid picks.
  for (let i = 0; chosen.length < n && i < clusters.length; i++) if (!used.has(i)) chosen.push(clusters[i]);
  log(`rank: selected -> ${chosen.map((c) => c.lead.title).join(' | ')}`);
  return chosen;
}
