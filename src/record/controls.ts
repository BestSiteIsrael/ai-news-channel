import { chromium } from 'playwright';
import { log } from '../lib/util.ts';

/**
 * The controls a person can actually use on a public page (visible buttons, tabs, links, inputs), read
 * in a plain English browser with no account. The planner gets these labels so it only plans clicks
 * that exist (a plan written from docs alone invents buttons). No model calls.
 */
export async function pageControls(urls: string[], perPage = 60): Promise<{ url: string; controls: string[] }[]> {
  const out: { url: string; controls: string[] }[] = [];
  if (!urls.length) return out;
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ locale: 'en-US', viewport: { width: 1920, height: 1080 } });
    for (const url of urls) {
      const page = await ctx.newPage();
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(2500);
        const controls = await page.evaluate(`(() => {
          const seen = new Set(), out = [];
          const els = document.querySelectorAll('button, [role="button"], [role="tab"], a[href], input, textarea, select, summary');
          for (const el of els) {
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height) continue;
            const cs = getComputedStyle(el);
            if (cs.visibility === 'hidden' || cs.display === 'none') continue;
            const tag = el.tagName.toLowerCase();
            const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' || tag === 'textarea' ? 'field' : tag);
            const label = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.getAttribute('title') || el.value || '').trim().replace(/\\s+/g, ' ');
            if (!label || label.length > 60 || seen.has(role + label)) continue;
            if (/^(skip to|sign ?(in|up)|log ?in|create (an )?account|pricing|homepage|terms|privacy|cookie)/i.test(label)) continue;
            seen.add(role + label);
            out.push(role + ': ' + label);
          }
          return out;
        })()`) as string[];
        out.push({ url: page.url(), controls: controls.slice(0, perPage) });
        log(`controls: ${controls.length} on ${new URL(page.url()).host}${new URL(page.url()).pathname}`);
      } catch {
        // unreachable page: the planner just gets no list for it
      } finally {
        await page.close().catch(() => {});
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }
  return out;
}
