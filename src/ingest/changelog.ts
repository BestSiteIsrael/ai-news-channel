import { parseHTML } from 'linkedom';
import type { NewsItem } from '../types.ts';
import { fetchText, sha1, warn } from '../lib/util.ts';

export type ChangelogSource = { name: string; url: string; weight: number; product: string };

const MONTHS = 'Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|January|February|March|April|June|July|August|September|October|November|December';
const DATE_RE = new RegExp(`\\b(${MONTHS})\\.? (\\d{1,2}),? (20\\d\\d)\\b|\\b(20\\d\\d)-(\\d\\d)-(\\d\\d)\\b`, 'g');

/**
 * Official product changelogs / release notes (Claude, Gemini, …) are the best source of
 * "you can do this from today" features. They have no feed, so the page text is split at its
 * dates: each dated block becomes one item whose title is the block's first line.
 */
export async function fetchChangelog(src: ChangelogSource): Promise<NewsItem[]> {
  const html = await fetchText(src.url, 20000);
  const { document } = parseHTML(html);
  for (const el of Array.from(document.querySelectorAll('script, style, nav, header, footer, noscript'))) el.remove();
  // Keep line structure: block elements become newlines.
  const blocks = Array.from(document.querySelectorAll('h1, h2, h3, h4, p, li, time, div > span'))
    .map((e) => (e.textContent ?? '').replace(/\s+/g, ' ').trim())
    .filter((t) => t.length > 0);
  const lines: string[] = [];
  for (const b of blocks) if (lines[lines.length - 1] !== b) lines.push(b);
  const text = lines.join('\n');

  const marks: { at: number; date: Date }[] = [];
  for (const m of text.matchAll(DATE_RE)) {
    const d = m[1] ? new Date(`${m[1]} ${m[2]}, ${m[3]} 12:00 UTC`) : new Date(`${m[4]}-${m[5]}-${m[6]}T12:00:00Z`);
    if (!Number.isNaN(d.getTime())) marks.push({ at: (m.index ?? 0) + m[0].length, date: d });
  }
  const items: NewsItem[] = [];
  for (let i = 0; i < marks.length; i++) {
    const body = text.slice(marks[i].at, i + 1 < marks.length ? marks[i + 1].at - 20 : marks[i].at + 1500).trim();
    const firstLines = body.split('\n').map((l) => l.trim()).filter((l) => l.length > 3);
    const title = (firstLines[0] ?? '').slice(0, 140);
    if (title.length < 8) continue;
    items.push({
      id: sha1(`${src.url}#${marks[i].date.toISOString().slice(0, 10)}#${title}`),
      title: `${src.product}: ${title}`,
      url: src.url,
      source: src.name,
      official: true,
      weight: src.weight,
      publishedAt: marks[i].date.toISOString(),
      snippet: firstLines.slice(1).join(' ').slice(0, 600),
    });
  }
  if (!items.length) warn(`changelog ${src.name}: no dated entries found`);
  return items.slice(0, 40);
}
