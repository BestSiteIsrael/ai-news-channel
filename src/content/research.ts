import { parseHTML } from 'linkedom';
import { z } from 'zod';
import { chatJson } from '../lib/llm.ts';
import { canonicalUrl, domainOf, fetchText, log, warn } from '../lib/util.ts';
import type { Cluster } from '../rank/select.ts';
import type { SourcePage, Story } from '../types.ts';
import { readableText } from './extract.ts';

const PAGE_CHARS = 3800;
const MAX_PAGES = 7;
const DOC_LINK = /(docs?|guide|getting-started|get-started|quickstart|quick-start|tutorial|usage|how-to|examples?|readme|setup|install|api-reference|cookbook|learn)/i;
const SKIP_HOSTS = /(twitter|x\.com|facebook|linkedin|instagram|tiktok|reddit|youtube|youtu\.be|news\.ycombinator|t\.co|bit\.ly|mailto:|apple\.com\/app-store|play\.google)/i;

type Fetched = { url: string; html: string; text: string; title: string };

/** A repo or model page is the project's own documentation; news sites are articles. */
export function kindOf(url: string, official: boolean): SourcePage['kind'] {
  const host = domainOf(url);
  if (/^(github\.com|gitlab\.com|huggingface\.co|pypi\.org|npmjs\.com)$/.test(host)) return 'repo';
  return official ? 'official' : 'article';
}

/** Enough first-hand material to teach from: two pages, or one rich README / official page. */
export function researchedEnough(s: Story | undefined): boolean {
  const pages = s?.pages ?? [];
  const site = (u: string) => domainOf(u).replace(/^www\./, '');
  const articleSite = s?.url ? site(s.url) : '';
  // A blog's own other pages (about, home) are not first-hand product material; a vendor's own
  // announcement post plus its docs on the same site still counts via the docs/repo kinds.
  const firstHand = pages.filter((p) => p.kind !== 'article' && (p.kind !== 'official' || site(p.url) !== articleSite));
  if (pages.length >= 2 && firstHand.length > 0) return true;
  return firstHand.some((p) => p.text.length >= 2500);
}

async function fetchPage(url: string): Promise<Fetched | undefined> {
  try {
    const html = await fetchText(url, 20000);
    const { document } = parseHTML(html);
    const title = (document.querySelector('title')?.textContent ?? '').trim().slice(0, 160);
    return { url, html, text: readableText(html, url), title };
  } catch (e) {
    warn(`research ${url}: ${(e as Error).message}`);
    return undefined;
  }
}

/** Outbound links of an article, with their anchor text, for the LLM to choose official pages from. */
export function outboundLinks(html: string, baseUrl: string): { url: string; text: string }[] {
  const { document } = parseHTML(html);
  const seen = new Set<string>();
  const out: { url: string; text: string }[] = [];
  for (const a of document.querySelectorAll('a[href]')) {
    let href = a.getAttribute('href') ?? '';
    try {
      href = new URL(href, baseUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:/i.test(href) || SKIP_HOSTS.test(href)) continue;
    const url = canonicalUrl(href);
    if (seen.has(url) || url === canonicalUrl(baseUrl)) continue;
    seen.add(url);
    const text = (a.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    out.push({ url, text });
  }
  return out.slice(0, 120);
}

const PickSchema = z.object({
  pages: z
    .array(z.object({ url: z.string(), kind: z.enum(['official', 'docs', 'repo', 'other']), why: z.string() }))
    .max(4),
});

/**
 * Builds the research pack for one topic: the article(s) plus up to three official pages
 * (product page, docs or how-to, GitHub repo). These pages ground the script and are the
 * screenshots the video shows.
 */
export async function researchTopic(c: Cluster): Promise<Story | undefined> {
  const candidates = [c.lead, ...c.items.filter((i) => i.url !== c.lead.url)].slice(0, 3);
  const articles: Fetched[] = [];
  for (const it of candidates) {
    const f = await fetchPage(it.url);
    if (f && f.text.length > 300) articles.push(f);
  }
  if (!articles.length) {
    warn(`research: no readable article for "${c.lead.title}"`);
    return undefined;
  }

  const links = articles.flatMap((a) => outboundLinks(a.html, a.url));
  const leadIsOfficial = c.lead.official;
  let picked: z.infer<typeof PickSchema>['pages'] = [];
  if (links.length) {
    try {
      const r = await chatJson(
        [
          {
            role: 'system',
            content:
              'You pick the official web pages a tutorial video should show and quote. From the link list, choose up to 3: ' +
              'the product or feature page, the documentation / getting-started / how-to page, and the GitHub repository if there is one. ' +
              'Only pages owned by the company or project that made the thing (not other news sites, not social media). ' +
              'Respond with JSON: {"pages":[{"url":"","kind":"official|docs|repo|other","why":""}]}',
          },
          {
            role: 'user',
            content: `Topic: ${c.lead.title}\nArticle: ${c.lead.url}\n\nLinks:\n${links.map((l) => `- ${l.url} — ${l.text}`).join('\n')}`,
          },
        ],
        PickSchema,
        1200,
      );
      const allowed = new Set(links.map((l) => l.url));
      picked = r.pages.filter((p) => allowed.has(canonicalUrl(p.url)));
    } catch (e) {
      warn(`research: could not pick official pages: ${(e as Error).message}`);
    }
  }

  const pages: SourcePage[] = [];
  const add = (f: Fetched, kind: SourcePage['kind']) => {
    if (pages.some((p) => p.url === f.url) || f.text.length < 200) return;
    pages.push({ id: `P${pages.length + 1}`, url: f.url, title: f.title, text: f.text.slice(0, kind === 'repo' ? 7000 : PAGE_CHARS), kind });
  };
  add(articles[0], kindOf(articles[0].url, leadIsOfficial));
  for (const p of picked) {
    const f = await fetchPage(p.url);
    if (f) add(f, p.kind);
  }
  // One level deeper: how-to pages linked from the official pages on the same site.
  const official = pages.filter((p) => p.kind !== 'article');
  for (const p of official) {
    if (pages.length >= MAX_PAGES) break;
    const f = await fetchPage(p.url);
    if (!f) continue;
    const host = domainOf(p.url);
    const deeper = outboundLinks(f.html, p.url)
      .filter((l) => domainOf(l.url) === host || (host === 'github.com' && l.url.startsWith(p.url)))
      .filter((l) => DOC_LINK.test(l.url) || DOC_LINK.test(l.text))
      .slice(0, 6);
    for (const l of deeper) {
      if (pages.length >= MAX_PAGES || pages.some((x) => x.url === l.url)) continue;
      const d = await fetchPage(l.url);
      if (d && d.text.length > 600) add(d, 'docs');
      if (pages.filter((x) => x.kind === 'docs').length >= 3) break;
    }
  }
  for (const a of articles.slice(1)) if (pages.length < MAX_PAGES) add(a, 'article');

  log(`research: "${c.lead.title.slice(0, 60)}" -> ${pages.map((p) => `${p.id} ${p.kind} ${domainOf(p.url)}`).join(', ')}`);
  return {
    id: c.lead.id,
    title: c.lead.title,
    url: c.lead.url,
    source: c.lead.source,
    publishedAt: c.lead.publishedAt,
    relatedUrls: c.items.filter((i) => i.url !== c.lead.url).map((i) => i.url).slice(0, 4),
    sourceText: pages.map((p) => p.text).join('\n\n').slice(0, 6000),
    lowConfidence: pages.length < 2,
    reason: (c as Cluster & { reason?: string }).reason,
    pages,
  };
}
