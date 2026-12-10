import type { BrowserContext, Page } from 'playwright';
import { log } from '../lib/util.ts';
import { describeForeign, foreignWords, isEnglishLang, isLanguageName, scrubText, type ForeignWord } from './text.ts';

/**
 * Keeping every recorded screen in English, through the services' own supported controls only.
 *
 * Order of routes (first that works wins):
 *  1. Page / session language: a documented URL parameter for that service (Google: hl=en), or the
 *     page's own language selector. Scoped to this browser session; nothing is saved to an account.
 *  2. Account language preference: only through a handler written for that service and only for
 *     accounts approved in station.env (LANG_ACCOUNT_SWITCH). None is implemented yet: when a screen
 *     needs it, the topic is skipped (see LanguageGateError) instead of changing a shared account.
 * Labels are never translated on top of a foreign screen. A screen that stays non-English after the
 * routes is reported as unswitchable and the episode falls back to a public-screen topic.
 */

export type ParamRoute = { name: string; host: RegExp; param: string; value: string };

/** Documented, session-scoped language parameters. */
export const PARAM_ROUTES: ParamRoute[] = [
  // https://support.google.com/… "hl" sets the interface language of Google pages for that request/session.
  { name: 'google-hl', host: /(^|\.)google\.com$/i, param: 'hl', value: 'en' },
  { name: 'youtube-hl', host: /(^|\.)youtube\.com$/i, param: 'hl', value: 'en' },
];

export type LangCheck = { url: string; host: string; lang: string; foreign: ForeignWord[]; ok: boolean; /** Scrubbed visible text (no e-mails / private names), for grounding the narration. */ textSample?: string };

export class LanguageGateError extends Error {
  constructor(
    public kind: 'unswitchable' | 'unverifiable',
    public host: string,
    public detail: string,
  ) {
    super(`language gate (${kind}) on ${host}: ${detail}`);
  }
}

export const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

/** Add the route's language parameter to a URL (unchanged if it is already there). */
export function withParam(url: string, r: ParamRoute): string {
  try {
    const u = new URL(url);
    if (!r.host.test(u.hostname)) return url;
    if (u.searchParams.get(r.param) === r.value) return url;
    u.searchParams.set(r.param, r.value);
    return u.toString();
  } catch {
    return url;
  }
}

export const routeFor = (url: string) => PARAM_ROUTES.find((r) => r.host.test(hostOf(url).replace(/:\d+$/, '')));

/**
 * What a viewer would read on this page: visible text of the page and every frame (pop-ups and
 * consent iframes included), plus accessible names (aria-label, title, placeholder, alt).
 */
export async function pageLanguage(page: Page): Promise<LangCheck> {
  const url = page.url();
  const lang = (await page.evaluate(() => document.documentElement.lang).catch(() => '')) ?? '';
  const texts: { all: string; shown: string }[] = [];
  for (const f of page.frames()) {
    const t = await f
      .evaluate(() => {
        const all = (document.body?.innerText ?? '').slice(0, 60000);
        // What is actually rendered on screen: inside the viewport and the topmost element at that
        // point (closed menus, clipped, covered or hidden text does not count).
        const vw = innerWidth;
        const vh = innerHeight;
        const onScreen = (el: Element, b: DOMRect) => {
          if (b.width < 1 || b.height < 1 || b.bottom <= 0 || b.right <= 0 || b.top >= vh || b.left >= vw) return false;
          const x = Math.min(vw - 1, Math.max(0, b.left + b.width / 2));
          const y = Math.min(vh - 1, Math.max(0, b.top + b.height / 2));
          const hit = document.elementFromPoint(x, y);
          return !!hit && (hit === el || el.contains(hit) || hit.contains(el));
        };
        const shown: string[] = [];
        const walker = document.body ? document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT) : null;
        let n = 0;
        for (let node = walker?.nextNode(); node && n < 6000; node = walker!.nextNode(), n++) {
          const t = node.nodeValue?.trim();
          const el = node.parentElement;
          if (!t || !el) continue;
          const r = document.createRange();
          r.selectNodeContents(node);
          if ([...r.getClientRects()].some((b) => onScreen(el, b))) shown.push(t);
        }
        for (const e of [...document.querySelectorAll('[aria-label],[title],[placeholder],img[alt]')].slice(0, 1500)) {
          if (!onScreen(e, e.getBoundingClientRect())) continue;
          shown.push([e.getAttribute('aria-label'), e.getAttribute('title'), e.getAttribute('placeholder'), e.getAttribute('alt')].filter(Boolean).join(' '));
        }
        return { all, shown: shown.join('\n') };
      })
      .catch(() => ({ all: '', shown: '' }));
    texts.push(t);
  }
  const shown = scrubText(texts.map((t) => t.shown).join('\n'));
  const foreign = foreignWords(shown).filter((w) => !isLanguageName(w.word));
  return { url, host: hostOf(url), lang, foreign, ok: isEnglishLang(lang) && foreign.length === 0, textSample: (texts[0] ? scrubText(texts[0].all) : '').replace(/\s+/g, ' ').slice(0, 4000) };
}

/** The page's own language selector, if it has a native one with an English option. */
async function chooseEnglishInSelector(page: Page): Promise<boolean> {
  const sel = page.locator('select');
  const n = Math.min(await sel.count().catch(() => 0), 10);
  for (let i = 0; i < n; i++) {
    const s = sel.nth(i);
    const opts: { value: string; text: string }[] = await s
      .evaluate((el) => [...(el as HTMLSelectElement).options].map((o) => ({ value: o.value, text: o.textContent?.trim() ?? '' })))
      .catch(() => []);
    const en = opts.find((o) => /^english \(united states\)$/i.test(o.text)) ?? opts.find((o) => /^(english|en-us|en)$/i.test(o.text) || /^en([-_]us)?$/i.test(o.value));
    if (!en || opts.length < 3) continue;
    await s.selectOption(en.value).catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(2500);
    return true;
  }
  return false;
}

export type SwitchResult = { ok: boolean; route?: string; before: LangCheck; after: LangCheck };

/**
 * Bring the current screen to English through a supported route, then reload/re-read and verify the
 * actual result. Returns what was tried and the verified state afterwards.
 */
export async function switchToEnglish(page: Page): Promise<SwitchResult> {
  const before = await pageLanguage(page);
  if (before.ok) return { ok: true, before, after: before };
  const r = routeFor(before.url);
  if (r) {
    const target = withParam(before.url, r);
    if (target !== before.url) {
      await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(2000);
    }
    const after = await pageLanguage(page);
    log(`lang: ${before.host} via ${r.name}: ${after.ok ? 'now English (verified)' : `still ${describeForeign(after.foreign)} lang=${after.lang}`}`);
    if (after.ok) return { ok: true, route: r.name, before, after };
    // The interface switched (declared English) but foreign text remains: account data, not UI.
    if (isEnglishLang(after.lang)) return { ok: false, route: r.name, before, after };
  }
  if (await chooseEnglishInSelector(page)) {
    const after = await pageLanguage(page);
    log(`lang: ${before.host} via page language selector: ${after.ok ? 'now English (verified)' : 'still not English'}`);
    return { ok: after.ok, route: 'page-selector', before, after };
  }
  const after = await pageLanguage(page);
  return { ok: after.ok, before, after };
}

/**
 * Apply the learned session routes to every document request of the context, so a retake never
 * shows the foreign screen at all (the service receives hl=en from the first request).
 */
const ACTIVE = new WeakMap<BrowserContext, ParamRoute[]>();

export async function applyRoutes(ctx: BrowserContext, routes: string[]) {
  const active = PARAM_ROUTES.filter((r) => routes.includes(r.name));
  if (!active.length) return;
  ACTIVE.set(ctx, active);
  await ctx.route('**/*', async (route) => {
    const req = route.request();
    if (req.resourceType() !== 'document') return route.fallback();
    const r = active.find((x) => x.host.test(hostOf(req.url()).replace(/:\d+$/, '')));
    const url = r ? withParam(req.url(), r) : req.url();
    return url === req.url() ? route.fallback() : route.continue({ url });
  });
}

/**
 * The URL to navigate to so a learned route reaches the final screen. A request handler does not see
 * server redirect hops (ai.dev/ultra -> one.google.com), so the chain is followed here first, with
 * the session's own cookies and no page rendered, and the routed final URL is opened directly.
 */
export async function routedUrl(ctx: BrowserContext, url: string): Promise<string> {
  const active = ACTIVE.get(ctx);
  if (!active?.length) return url;
  const direct = active.find((r) => r.host.test(hostOf(url).replace(/:\d+$/, '')));
  if (direct) return withParam(url, direct);
  let u = url;
  for (let hop = 0; hop < 6; hop++) {
    const res = await ctx.request.fetch(u, { method: 'GET', maxRedirects: 0, timeout: 15000 }).catch(() => null);
    const loc = res && res.status() >= 300 && res.status() < 400 ? res.headers()['location'] : undefined;
    await res?.dispose().catch(() => {});
    if (!loc) break;
    u = new URL(loc, u).toString();
    const r = active.find((x) => x.host.test(hostOf(u).replace(/:\d+$/, '')));
    if (r) return withParam(u, r);
  }
  return url;
}
