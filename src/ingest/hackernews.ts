import type { NewsItem } from '../types.ts';
import { canonicalUrl, fetchText, sha1 } from '../lib/util.ts';

type Hit = {
  objectID: string;
  title: string;
  url: string | null;
  points: number;
  num_comments: number;
  created_at_i: number;
};

/**
 * Hacker News via the public Algolia API (no key). Pulls well-voted stories from the
 * lookback window; AI relevance is filtered later together with the other sources.
 */
export async function fetchHackerNews(lookbackHours: number, minPoints: number, weight: number): Promise<NewsItem[]> {
  const since = Math.floor(Date.now() / 1000) - lookbackHours * 3600;
  const url =
    `https://hn.algolia.com/api/v1/search?tags=story&hitsPerPage=200` +
    `&numericFilters=${encodeURIComponent(`created_at_i>${since},points>${minPoints}`)}`;
  const data = JSON.parse(await fetchText(url)) as { hits: Hit[] };
  return data.hits
    .filter((h) => h.url && h.title)
    .map((h) => {
      const u = canonicalUrl(h.url!);
      return {
        id: sha1(u),
        title: h.title,
        url: u,
        source: 'Hacker News',
        official: false,
        weight,
        publishedAt: new Date(h.created_at_i * 1000).toISOString(),
        snippet: '',
        hnPoints: h.points,
        hnComments: h.num_comments,
        hnUrl: `https://news.ycombinator.com/item?id=${h.objectID}`,
      } satisfies NewsItem;
    });
}
