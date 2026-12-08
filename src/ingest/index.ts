import { loadChannel, loadSources } from '../lib/config.ts';
import { log, warn } from '../lib/util.ts';
import type { NewsItem } from '../types.ts';
import { fetchFeed } from './feeds.ts';
import { fetchChangelog } from './changelog.ts';
import { fetchGithubTrending } from './github.ts';
import { fetchHackerNews } from './hackernews.ts';

export function isAiRelated(item: Pick<NewsItem, 'title' | 'snippet'>, keywords: string[]): boolean {
  const re = new RegExp(`\\b(${keywords.join('|')})\\b`, 'i');
  return re.test(item.title) || re.test(item.snippet.slice(0, 300));
}

/** Collect candidate items from every source; one broken feed never stops the run. */
export async function ingest(): Promise<NewsItem[]> {
  const channel = loadChannel();
  const sources = loadSources();
  // Fresh news is preferred, but on quiet days a trending feature from the last weeks makes a better tutorial.
  const windowHours = Math.max(channel.lookbackHours, (channel.trendingDays ?? 21) * 24);
  const cutoff = Date.now() - windowHours * 3600 * 1000;

  const jobs: Promise<NewsItem[]>[] = sources.feeds.map((f) =>
    fetchFeed(f).then(
      (items) => {
        const kept = items.filter((i) => (f.aiOnly ? true : isAiRelated(i, sources.aiKeywords)));
        log(`feed ${f.name}: ${items.length} items, ${kept.length} AI-related`);
        return kept;
      },
      (e) => {
        warn(`feed ${f.name} failed: ${(e as Error).message}`);
        return [];
      },
    ),
  );
  if (sources.hackerNews.enabled) {
    jobs.push(
      fetchHackerNews(windowHours, sources.hackerNews.minPoints, sources.hackerNews.weight).then(
        (items) => {
          const kept = items.filter((i) => isAiRelated(i, sources.aiKeywords));
          log(`Hacker News: ${items.length} stories, ${kept.length} AI-related`);
          return kept;
        },
        (e) => {
          warn(`Hacker News failed: ${(e as Error).message}`);
          return [];
        },
      ),
    );
  }

  for (const c of sources.changelogs ?? []) {
    jobs.push(
      fetchChangelog(c).then(
        (items) => {
          log(`changelog ${c.name}: ${items.length} entries`);
          return items;
        },
        (e) => {
          warn(`changelog ${c.name} failed: ${(e as Error).message}`);
          return [];
        },
      ),
    );
  }
  if (sources.github) {
    jobs.push(
      fetchGithubTrending(sources.github).then(
        (items) => {
          log(`GitHub trending: ${items.length} repos`);
          return items;
        },
        (e) => {
          warn(`GitHub trending failed: ${(e as Error).message}`);
          return [];
        },
      ),
    );
  }
  const all = (await Promise.all(jobs)).flat();
  const fresh = all.filter((i) => {
    const t = new Date(i.publishedAt).getTime();
    return t >= cutoff && t <= Date.now() + 3600_000;
  });
  const newest = fresh.filter((i) => Date.now() - new Date(i.publishedAt).getTime() < channel.lookbackHours * 3600_000).length;
  log(`ingest: ${all.length} AI items total, ${fresh.length} within ${windowHours / 24} days (${newest} from the last ${channel.lookbackHours}h)`);
  return fresh;
}
