import type { NewsItem } from '../types.ts';
import { fetchText, sha1 } from '../lib/util.ts';

export type GithubSource = { queries: string[]; days: number; minStars: number; weight: number };

type Repo = { full_name: string; html_url: string; description: string | null; stargazers_count: number; created_at: string; pushed_at: string; topics?: string[] };

/**
 * Trending GitHub projects people can plug into Claude / ChatGPT today: new skills, MCP servers,
 * plugins and agent tools, ranked by stars gained since they were created.
 */
export async function fetchGithubTrending(src: GithubSource): Promise<NewsItem[]> {
  const since = new Date(Date.now() - src.days * 86400_000).toISOString().slice(0, 10);
  const headers: Record<string, string> = { accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const seen = new Map<string, NewsItem>();
  for (const q of src.queries) {
    const query = `${q} created:>${since} stars:>=${src.minStars}`;
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=15`;
    const data = JSON.parse(await fetchText(url, 15000, headers)) as { items?: Repo[] };
    for (const r of data.items ?? []) {
      if (seen.has(r.html_url)) continue;
      seen.set(r.html_url, {
        id: sha1(r.html_url),
        title: `${r.full_name}: ${r.description ?? ''}`.slice(0, 160),
        url: r.html_url,
        source: 'GitHub trending',
        official: false,
        weight: src.weight,
        // The repo's creation date is when it became news; stars say how much people care.
        publishedAt: r.created_at,
        snippet: `${r.stargazers_count} stars. Topics: ${(r.topics ?? []).join(', ')}. ${r.description ?? ''}`,
        hnPoints: r.stargazers_count,
      });
    }
  }
  return [...seen.values()];
}
