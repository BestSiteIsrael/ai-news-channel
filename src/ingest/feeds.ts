import { XMLParser } from 'fast-xml-parser';
import type { FeedConfig } from '../lib/config.ts';
import type { NewsItem } from '../types.ts';
import { canonicalUrl, fetchText, sha1, stripHtml } from '../lib/util.ts';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  textNodeName: '#text',
  cdataPropName: '#cdata',
});

type Node = Record<string, unknown> | string | undefined;

const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

function text(v: Node | Node[]): string {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return text(v[0]);
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  const o = v as Record<string, unknown>;
  return String(o['#cdata'] ?? o['#text'] ?? '');
}

function atomLink(links: unknown): string {
  const arr = asArray(links as Record<string, string> | Record<string, string>[]);
  const alt = arr.find((l) => typeof l === 'object' && (!l['@rel'] || l['@rel'] === 'alternate')) ?? arr[0];
  if (!alt) return '';
  return typeof alt === 'string' ? alt : (alt['@href'] ?? '');
}

/** Parse RSS 2.0 or Atom into NewsItems. Exported for tests. */
export function parseFeed(xml: string, feed: FeedConfig): NewsItem[] {
  const doc = parser.parse(xml) as Record<string, any>;
  const items: NewsItem[] = [];

  const rssItems = asArray(doc?.rss?.channel?.item ?? doc?.['rdf:RDF']?.item);
  for (const it of rssItems) {
    const link = text(it.link) || text(it.guid);
    if (!link) continue;
    const date = text(it.pubDate) || text(it['dc:date']) || '';
    items.push(toItem(feed, text(it.title), link, date, text(it.description) || text(it['content:encoded'])));
  }

  const entries = asArray(doc?.feed?.entry);
  for (const e of entries) {
    const link = atomLink(e.link);
    if (!link) continue;
    const date = text(e.published) || text(e.updated) || '';
    items.push(toItem(feed, text(e.title), link, date, text(e.summary) || text(e.content)));
  }
  return items;
}

function toItem(feed: FeedConfig, title: string, link: string, date: string, desc: string): NewsItem {
  const url = canonicalUrl(link.trim());
  const parsed = date ? new Date(date) : new Date(NaN);
  return {
    id: sha1(url),
    title: stripHtml(title).slice(0, 300),
    url,
    source: feed.name,
    official: feed.official,
    weight: feed.weight,
    publishedAt: Number.isNaN(parsed.getTime()) ? new Date(0).toISOString() : parsed.toISOString(),
    snippet: stripHtml(desc).slice(0, 600),
  };
}

export async function fetchFeed(feed: FeedConfig): Promise<NewsItem[]> {
  const xml = await fetchText(feed.url);
  return parseFeed(xml, feed);
}
