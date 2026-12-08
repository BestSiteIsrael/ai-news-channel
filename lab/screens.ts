// Lab: what visual material do help/docs pages offer? Lists images (src, alt, size, nearby text),
// videos, and takes a viewport screenshot of each page to see whether it renders (or is bot-blocked).
// Usage: npx tsx lab/screens.ts <url> [url...]
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

const urls = process.argv.slice(2);
const out = 'lab-out';
mkdirSync(out, { recursive: true });

const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
});
await ctx.addInitScript('globalThis.__name = globalThis.__name || ((fn) => fn);');
const report: unknown[] = [];
let n = 0;
for (const url of urls) {
  n++;
  const page = await ctx.newPage();
  try {
    const res = await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 }).catch(() => null);
    await page.waitForTimeout(1500);
    const info = await page.evaluate(() => {
      const near = (el: Element) => {
        let p: Element | null = el;
        for (let i = 0; i < 4 && p; i++) {
          const prev = p.previousElementSibling;
          if (prev && prev.textContent && prev.textContent.trim().length > 20) return prev.textContent.trim().slice(0, 200);
          p = p.parentElement;
        }
        return '';
      };
      const imgs = [...document.querySelectorAll('img')]
        .map((i) => ({ src: i.currentSrc || i.src, alt: i.alt, w: i.naturalWidth, h: i.naturalHeight, near: near(i) }))
        .filter((i) => i.w >= 300 && i.h >= 150);
      const videos = [...document.querySelectorAll('video, iframe')].map((v) => ({
        tag: v.tagName,
        src: (v as HTMLVideoElement).currentSrc || (v as HTMLIFrameElement).src || '',
      }));
      return { title: document.title, textLen: document.body.innerText.length, imgs, videos };
    });
    await page.screenshot({ path: `${out}/page-${n}.png` });
    report.push({ url, status: res?.status(), ...info });
    console.log(`${url} -> ${res?.status()} "${info.title}" text=${info.textLen} imgs=${info.imgs.length} videos=${info.videos.length}`);
    for (const i of info.imgs.slice(0, 12)) console.log(`   img ${i.w}x${i.h} alt="${i.alt}" ${i.src.slice(0, 140)}\n      near: ${i.near.slice(0, 140)}`);
    for (const v of info.videos.slice(0, 5)) console.log(`   ${v.tag} ${v.src.slice(0, 140)}`);
  } catch (e) {
    console.log(`${url} -> ERROR ${(e as Error).message}`);
  }
  await page.close();
}
writeFileSync(`${out}/screens.json`, JSON.stringify(report, null, 2));
await browser.close();
