import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { fetchText, log, stripHtml, warn } from '../lib/util.ts';
import type { Story } from '../types.ts';
import type { Cluster } from '../rank/select.ts';

const MAX_CHARS = 2800; // keeps each request inside free-tier token limits

export function readableText(html: string, url: string): string {
  try {
    const { document } = parseHTML(html);
    // Readability needs a documentURI to resolve relative links.
    Object.defineProperty(document, 'documentURI', { value: url });
    const article = new Readability(document as unknown as Document).parse();
    const txt = (article?.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (txt.length > 200) return txt;
  } catch {
    /* fall through */
  }
  return stripHtml(html);
}

/** Fetch the article behind each chosen story so the script is grounded in the real text. */
export async function buildStories(clusters: Cluster[]): Promise<Story[]> {
  const stories: Story[] = [];
  for (const c of clusters) {
    // Try the lead first, then other outlets (some sites block bots).
    const candidates = [c.lead, ...c.items.filter((i) => i.url !== c.lead.url)].slice(0, 3);
    let sourceText = '';
    for (const it of candidates) {
      try {
        const html = await fetchText(it.url, 20000);
        const t = readableText(html, it.url);
        if (t.length > sourceText.length) sourceText = t;
        if (sourceText.length > 1500) break;
      } catch (e) {
        warn(`extract ${it.url}: ${(e as Error).message}`);
      }
    }
    const snippets = c.items.map((i) => i.snippet).filter(Boolean).join(' ');
    const lowConfidence = sourceText.length < 400;
    if (lowConfidence) sourceText = `${sourceText} ${snippets}`.trim();
    stories.push({
      id: c.lead.id,
      title: c.lead.title,
      url: c.lead.url,
      source: c.lead.source,
      publishedAt: c.lead.publishedAt,
      relatedUrls: c.items.filter((i) => i.url !== c.lead.url).map((i) => i.url).slice(0, 4),
      sourceText: sourceText.slice(0, MAX_CHARS),
      lowConfidence,
      reason: (c as Cluster & { reason?: string }).reason,
    });
    log(`extract: ${c.lead.title.slice(0, 70)} -> ${sourceText.length} chars${lowConfidence ? ' (low confidence)' : ''}`);
  }
  return stories;
}
