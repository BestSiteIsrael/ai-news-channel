import { chromium, type Browser, type Page } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { log, warn } from '../lib/util.ts';
import type { SourcePage } from '../types.ts';

export type Box = { x: number; y: number; w: number; h: number };

export type Capture = {
  pageId: string;
  url: string;
  /** File name inside the render's public dir. */
  file: string;
  width: number;
  height: number;
  /** Focus phrase -> its box on the screenshot (CSS px, same scale as the image). */
  focus: Record<string, Box>;
  ok: boolean;
};

const VIEW_W = 1440;
const MAX_H = 9000;

const REJECT = /^(reject( all)?|decline( all)?|deny|only (necessary|essential)|necessary only|use necessary cookies only|refuse)/i;
const CLOSE = /^(close|dismiss|no thanks|not now|got it|ok|okay|continue without accepting)$/i;

async function dismissOverlays(page: Page) {
  // Prefer the privacy-friendly choice on cookie banners.
  for (const re of [REJECT, CLOSE]) {
    const buttons = page.locator('button, [role="button"], a');
    const n = Math.min(await buttons.count().catch(() => 0), 200);
    for (let i = 0; i < n; i++) {
      const b = buttons.nth(i);
      const t = ((await b.innerText({ timeout: 200 }).catch(() => '')) || '').trim();
      if (t && t.length < 50 && re.test(t) && (await b.isVisible().catch(() => false))) {
        await b.click({ timeout: 1500 }).catch(() => {});
        await page.waitForTimeout(400);
        break;
      }
    }
  }
  // Hide anything still floating over the content (banners, chat bubbles, sticky headers).
  await page.addStyleTag({
    content: `[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[class*="onetrust" i],[id*="onetrust" i],[class*="intercom" i],iframe[title*="chat" i]{display:none!important}`,
  });
  await page.evaluate(() => {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
      const cs = getComputedStyle(el);
      if (cs.position === 'fixed' || cs.position === 'sticky') el.style.setProperty('display', 'none', 'important');
    }
    document.documentElement.style.overflow = 'visible';
    document.body.style.overflow = 'visible';
  });
}

async function scrollThrough(page: Page) {
  // Trigger lazy-loaded images, then go back up.
  await page.evaluate(async () => {
    const h = Math.min(document.documentElement.scrollHeight, 9000);
    for (let y = 0; y < h; y += 700) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 120));
    }
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(500);
}

/** Finds the smallest visible element whose text contains the phrase (falls back to its first words). */
async function locate(page: Page, phrase: string): Promise<Box | undefined> {
  return page.evaluate((phrase) => {
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const words = norm(phrase).split(' ');
    const tries = [words, words.slice(0, 8), words.slice(0, 5)].map((w) => w.join(' ')).filter((s) => s.length >= 8);
    const els = Array.from(document.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6,p,li,pre,code,td,th,button,a,label,summary,dt,dd,blockquote,figcaption,span,div'));
    for (const t of tries) {
      let best: { el: HTMLElement; area: number } | undefined;
      for (const el of els) {
        const txt = norm(el.innerText || '');
        if (!txt.includes(t) || txt.length > t.length * 6 + 200) continue;
        const r = el.getBoundingClientRect();
        const area = r.width * r.height;
        if (r.width < 20 || r.height < 8 || area <= 0) continue;
        if (!best || area < best.area) best = { el, area };
      }
      if (best) {
        const r = best.el.getBoundingClientRect();
        return { x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height };
      }
    }
    return undefined;
  }, phrase);
}

const BLOCKED = /(just a moment|access denied|attention required|are you a robot|verify you are human|enable javascript|403 forbidden|captcha)/i;

export async function capturePages(pages: SourcePage[], focusByPage: Record<string, string[]>, outDir: string): Promise<Capture[]> {
  mkdirSync(outDir, { recursive: true });
  let browser: Browser | undefined;
  const results: Capture[] = [];
  try {
    browser = await chromium.launch({ executablePath: process.env.CAPTURE_BROWSER || undefined, args: ['--disable-blink-features=AutomationControlled'] });
    const context = await browser.newContext({
      viewport: { width: VIEW_W, height: 900 },
      deviceScaleFactor: 1,
      locale: 'en-US',
      colorScheme: 'light',
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    });
    // tsx/esbuild wraps named functions with a __name() helper; make it exist inside the page too.
    await context.addInitScript('globalThis.__name = globalThis.__name || ((fn) => fn);');
    for (const p of pages) {
      const file = `page-${p.id}.jpg`;
      const empty: Capture = { pageId: p.id, url: p.url, file, width: VIEW_W, height: 0, focus: {}, ok: false };
      const page = await context.newPage();
      try {
        await page.goto(p.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
        const title = await page.title();
        const bodyText = (await page.evaluate(() => document.body?.innerText ?? '').catch(() => '')).slice(0, 3000);
        if (BLOCKED.test(title) || (BLOCKED.test(bodyText) && bodyText.length < 1500)) {
          warn(`capture ${p.id}: blocked page (${title})`);
          results.push(empty);
          continue;
        }
        await dismissOverlays(page);
        await scrollThrough(page);
        const docH = await page.evaluate(() => document.documentElement.scrollHeight);
        const height = Math.min(docH, MAX_H);
        const focus: Record<string, Box> = {};
        for (const phrase of focusByPage[p.id] ?? []) {
          const box = await locate(page, phrase);
          if (box && box.y + box.h <= height) focus[phrase] = box;
        }
        await page.screenshot({ path: path.join(outDir, file), fullPage: true, clip: { x: 0, y: 0, width: VIEW_W, height }, type: 'jpeg', quality: 86 });
        results.push({ pageId: p.id, url: p.url, file, width: VIEW_W, height, focus, ok: true });
        log(`capture ${p.id} ${p.url} -> ${VIEW_W}x${height}, focus found ${Object.keys(focus).length}/${(focusByPage[p.id] ?? []).length}`);
      } catch (e) {
        warn(`capture ${p.id} ${p.url}: ${(e as Error).message.split('\n')[0]}`);
        results.push(empty);
      } finally {
        await page.close().catch(() => {});
      }
    }
  } finally {
    await browser?.close().catch(() => {});
  }
  return results;
}
