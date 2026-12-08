import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { chromium, type BrowserContext, type CDPSession, type Locator, type Page } from 'playwright';
import { z } from 'zod';
import { chatJson } from '../lib/llm.ts';
import { log, sleep, warn } from '../lib/util.ts';
import type { Box, RecPlan, RecStep, RecStepResult, Recording } from './types.ts';

/**
 * The recorder: executes a recording plan in a real browser and films it.
 *
 * - On the recording station (the owner's PC) it drives the installed Chrome with a dedicated
 *   profile that is signed in to the bot's own accounts.
 * - In the cloud it uses headless Chromium and only public pages.
 *
 * The screen is captured with the DevTools screencast (sharp JPEG frames with timestamps) and
 * assembled into recording.mp4. For every step we log when it started, when the click/keypress
 * happened and where the element was, so the editor can add a cursor, clicks and zooms later.
 * Clicks are never sent to payment, upgrade or deletion controls, and password fields are never typed into.
 */

export const CSS_W = 1600;
export const CSS_H = 900;
export const DPR = 1.2; // 1600x900 CSS -> 1920x1080 video
const FPS = 30;

const FORBIDDEN = /\b(pay|payment|purchase|buy|checkout|subscribe|upgrade|billing|delete|remove account|deactivate|cancel (subscription|plan)|place order|add card)\b/i;
const COOKIE_REJECT = /^(reject( all)?|decline( all)?|deny|only (necessary|essential)|necessary only|use necessary cookies only|refuse( all)?)$/i;

export type RecordOptions = {
  episodeId: string;
  outDir: string;
  where: 'station' | 'cloud';
  /** Station only: Chrome user-data dir with the bot accounts signed in. */
  profileDir?: string;
  /** Station only: 'chrome' to use the installed Google Chrome. */
  channel?: string;
};

type Frame = { file: string; ts: number };

class Screencast {
  frames: Frame[] = [];
  /** Wall time (ms) of the last painted frame: used to wait until the screen stops changing. */
  lastFrameAt = Date.now();
  private cdp?: CDPSession;
  private n = 0;
  constructor(
    private ctx: BrowserContext,
    private dir: string,
  ) {}

  async attach(page: Page) {
    await this.detach();
    const cdp = await this.ctx.newCDPSession(page);
    this.cdp = cdp;
    cdp.on('Page.screencastFrame', (f: { data: string; sessionId: number; metadata: { timestamp?: number } }) => {
      const file = join(this.dir, `f${String(++this.n).padStart(6, '0')}.jpg`);
      writeFileSync(file, Buffer.from(f.data, 'base64'));
      this.frames.push({ file, ts: f.metadata.timestamp ?? Date.now() / 1000 });
      this.lastFrameAt = Date.now();
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: CSS_W * DPR, maxHeight: CSS_H * DPR, everyNthFrame: 1 });
  }

  async detach() {
    if (!this.cdp) return;
    await this.cdp.send('Page.stopScreencast').catch(() => {});
    await this.cdp.detach().catch(() => {});
    this.cdp = undefined;
  }
}

/** Find the element a person would click for this label. */
async function locate(page: Page, target: string): Promise<Locator | null> {
  // Prefer the page's main content over headers/breadcrumbs that often repeat the same word.
  const main = page.locator('main, [role="main"]').first();
  if (await main.count().catch(() => 0)) {
    const found = await locateIn(main, target);
    if (found) return found;
  }
  return locateIn(page, target);
}

async function locateIn(page: Page | Locator, target: string): Promise<Locator | null> {
  const roles = ['button', 'link', 'menuitem', 'tab', 'option', 'checkbox', 'switch', 'radio', 'combobox', 'textbox', 'searchbox'] as const;
  const exactFirst = [
    ...roles.map((r) => page.getByRole(r, { name: target, exact: true })),
    page.getByPlaceholder(target, { exact: true }),
    page.getByLabel(target, { exact: true }),
    page.getByText(target, { exact: true }),
    ...roles.map((r) => page.getByRole(r, { name: target })),
    page.getByPlaceholder(target),
    page.getByLabel(target),
    page.getByText(target),
  ];
  for (const loc of exactFirst) {
    const n = Math.min(await loc.count().catch(() => 0), 6);
    for (let i = 0; i < n; i++) {
      const l = loc.nth(i);
      if (await l.isVisible().catch(() => false)) return l;
    }
  }
  return null;
}

const VisionBox = z.object({ found: z.boolean(), box_2d: z.array(z.number()).length(4).optional() });

/** Fallback: ask a vision model where the element is on the screenshot. Returns a CSS-pixel box. */
async function locateByVision(page: Page, target: string): Promise<Box | null> {
  try {
    const shot = await page.screenshot({ type: 'jpeg', quality: 70 });
    const res = await chatJson(
      [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `This is a screenshot of a web app (${CSS_W}x${CSS_H}). Find the single UI element a person would click for: "${target}". Return JSON {"found": true|false, "box_2d": [ymin, xmin, ymax, xmax]} with coordinates normalized to 0-1000. found=false if it is not visible.`,
            },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${shot.toString('base64')}` } },
          ],
        },
      ],
      VisionBox,
      2000,
      true,
    );
    if (!res.found || !res.box_2d) return null;
    const [y0, x0, y1, x1] = res.box_2d;
    const box = { x: (x0 / 1000) * CSS_W, y: (y0 / 1000) * CSS_H, w: ((x1 - x0) / 1000) * CSS_W, h: ((y1 - y0) / 1000) * CSS_H };
    return box.w > 2 && box.h > 2 ? box : null;
  } catch (e) {
    warn(`vision locate failed: ${(e as Error).message.slice(0, 160)}`);
    return null;
  }
}

const toVideo = (b: Box): Box => ({ x: Math.round(b.x * DPR), y: Math.round(b.y * DPR), w: Math.round(b.w * DPR), h: Math.round(b.h * DPR) });

let screen: Screencast | undefined;

/** Wait until the page has loaded and the screen has stopped changing (SPA navigations finish late). */
async function settle(page: Page, extraMs = 0) {
  await page.waitForTimeout(250);
  await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
  const until = Date.now() + 8000;
  while (screen && Date.now() < until && Date.now() - screen.lastFrameAt < 700) await page.waitForTimeout(120);
  await page.waitForTimeout(400 + extraMs);
}

async function rejectCookies(page: Page) {
  const buttons = page.locator('button, [role="button"]');
  const n = Math.min(await buttons.count().catch(() => 0), 120);
  for (let i = 0; i < n; i++) {
    const b = buttons.nth(i);
    const t = ((await b.innerText({ timeout: 150 }).catch(() => '')) || '').trim();
    if (t && t.length < 50 && COOKIE_REJECT.test(t) && (await b.isVisible().catch(() => false))) {
      await b.click({ timeout: 1500 }).catch(() => {});
      await page.waitForTimeout(500);
      return;
    }
  }
}

export async function record(plan: RecPlan, opts: RecordOptions): Promise<Recording> {
  const framesDir = resolve(opts.outDir, 'frames');
  mkdirSync(framesDir, { recursive: true });

  let ctx: BrowserContext;
  let closeAll: () => Promise<void>;
  if (opts.where === 'station') {
    if (!opts.profileDir) throw new Error('Station recording needs the bot Chrome profile dir (STATION_PROFILE).');
    ctx = await chromium.launchPersistentContext(opts.profileDir, {
      channel: opts.channel ?? 'chrome',
      headless: false,
      viewport: { width: CSS_W, height: CSS_H },
      deviceScaleFactor: DPR,
      locale: 'en-US',
    });
    closeAll = () => ctx.close();
  } else {
    const browser = await chromium.launch();
    ctx = await browser.newContext({ viewport: { width: CSS_W, height: CSS_H }, deviceScaleFactor: DPR, locale: 'en-US', colorScheme: 'light' });
    closeAll = () => browser.close();
  }
  await ctx.addInitScript('globalThis.__name = globalThis.__name || ((fn) => fn);');

  const cast = new Screencast(ctx, framesDir);
  screen = cast;
  let page: Page = ctx.pages()[0] ?? (await ctx.newPage());
  const stack: Page[] = [];
  // Follow popups (sign-in / permission windows) and come back when they close.
  ctx.on('page', async (p) => {
    stack.push(page);
    page = p;
    await p.waitForLoadState('domcontentloaded').catch(() => {});
    await cast.attach(p).catch(() => {});
    p.on('close', async () => {
      const prev = stack.pop();
      if (prev && !prev.isClosed()) {
        page = prev;
        await cast.attach(prev).catch(() => {});
      }
    });
  });
  await cast.attach(page);

  const t0 = Date.now() / 1000;
  const now = () => Date.now() / 1000 - t0;
  const results: RecStepResult[] = [];
  let stopped = false;

  for (const [i, step] of plan.steps.entries()) {
    const shot = `step-${String(i + 1).padStart(2, '0')}.jpg`;
    const r: RecStepResult = { id: step.id, action: step.action, note: step.note, ok: false, tStart: now(), tAction: now(), tEnd: now(), url: '', title: '', shot, text: step.text };
    if (stopped) {
      r.error = 'skipped (an earlier required step failed)';
      results.push(r);
      continue;
    }
    try {
      await runStep(page, step, r, () => page, now);
      r.ok = true;
    } catch (e) {
      r.error = (e as Error).message.split('\n')[0].slice(0, 300);
      warn(`record ${step.id} (${step.action} ${step.target ?? step.url ?? ''}) failed: ${r.error}`);
      if (!step.optional) stopped = true;
    }
    await settle(page, (step.waitAfter ?? 0) * 1000).catch(() => {});
    r.tEnd = now();
    r.url = page.url();
    r.title = await page.title().catch(() => '');
    await page.screenshot({ path: join(opts.outDir, shot), type: 'jpeg', quality: 88 }).catch(() => {});
    results.push(r);
    log(`record ${step.id}: ${r.ok ? 'ok' : 'FAILED'} ${step.action} ${step.target ?? step.url ?? step.key ?? ''}${r.via ? ` via ${r.via}` : ''} (${r.tStart.toFixed(1)}–${r.tEnd.toFixed(1)}s)`);
  }
  await sleep(800);
  await cast.detach();
  const frames = cast.frames;
  await closeAll();

  const video = 'recording.mp4';
  const { duration, offset } = assemble(frames, t0, now(), join(opts.outDir, video), framesDir);
  // Step times were measured from t0; the video starts at the earlier of t0 and the first frame.
  for (const r of results) {
    r.tStart += offset;
    r.tAction += offset;
    r.tEnd += offset;
  }
  const rec: Recording = {
    episodeId: opts.episodeId,
    createdAt: new Date().toISOString(),
    where: opts.where,
    width: CSS_W * DPR,
    height: CSS_H * DPR,
    fps: FPS,
    video,
    duration,
    steps: results,
  };
  writeFileSync(join(opts.outDir, 'recording.json'), JSON.stringify(rec, null, 2));
  rmSync(framesDir, { recursive: true, force: true });
  return rec;
}

async function runStep(page: Page, step: RecStep, r: RecStepResult, current: () => Page, now: () => number) {
  const target = step.target?.trim();
  if (target && FORBIDDEN.test(target)) throw new Error(`refusing to touch "${target}" (payment/upgrade/deletion control)`);

  const find = async (): Promise<{ loc: Locator | null; box: Box | null }> => {
    if (!target) return { loc: null, box: null };
    const loc = await locate(current(), target);
    if (loc) {
      await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
      await current().waitForTimeout(250);
      const b = await loc.boundingBox();
      if (b) {
        r.via = 'locator';
        return { loc, box: { x: b.x, y: b.y, w: b.width, h: b.height } };
      }
    }
    const vb = await locateByVision(current(), target);
    if (vb) r.via = 'vision';
    return { loc: null, box: vb };
  };

  switch (step.action) {
    case 'goto': {
      if (!step.url) throw new Error('goto without url');
      r.tAction = now();
      await page.goto(step.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await settle(page);
      await rejectCookies(page);
      return;
    }
    case 'click':
    case 'hover': {
      const { loc, box } = await find();
      if (!box) throw new Error(`could not find "${target}"`);
      r.box = toVideo(box);
      await current().waitForTimeout(900); // room for the cursor to travel in the edit
      r.tAction = now();
      const cx = box.x + box.w / 2;
      const cy = box.y + box.h / 2;
      if (step.action === 'hover') {
        if (loc) await loc.hover({ timeout: 5000 });
        else await current().mouse.move(cx, cy);
      } else if (loc) await loc.click({ timeout: 8000 });
      else await current().mouse.click(cx, cy);
      return;
    }
    case 'type': {
      if (!step.text) throw new Error('type without text');
      const { loc, box } = await find();
      if (target && !box) throw new Error(`could not find field "${target}"`);
      if (loc && (await loc.getAttribute('type').catch(() => null)) === 'password') throw new Error('refusing to type into a password field');
      if (box) {
        r.box = toVideo(box);
        await current().waitForTimeout(700);
        if (loc) await loc.click({ timeout: 5000 });
        else await current().mouse.click(box.x + box.w / 2, box.y + box.h / 2);
      }
      r.tAction = now();
      await current().keyboard.type(step.text, { delay: 45 });
      return;
    }
    case 'press': {
      await current().waitForTimeout(500);
      r.tAction = now();
      await current().keyboard.press(step.key || 'Enter');
      return;
    }
    case 'scroll': {
      r.tAction = now();
      if (target) {
        const { loc, box } = await find();
        if (loc) await loc.evaluate((el) => el.scrollIntoView({ behavior: 'smooth', block: 'center' }));
        else if (box) await current().mouse.wheel(0, box.y - CSS_H / 3);
        else throw new Error(`could not find "${target}" to scroll to`);
        if (box) r.box = toVideo(box);
      } else {
        await current().evaluate(() => window.scrollBy({ top: window.innerHeight * 0.7, behavior: 'smooth' }));
      }
      await current().waitForTimeout(1400);
      return;
    }
    case 'wait': {
      r.tAction = now();
      await current().waitForTimeout((step.waitAfter ?? 2) * 1000);
      return;
    }
  }
}

/** Turn the timestamped screencast frames into a constant-rate H.264 video. Returns its duration. */
function assemble(frames: Frame[], t0: number, tEnd: number, outFile: string, dir: string): { duration: number; offset: number } {
  if (!frames.length) throw new Error('screencast produced no frames');
  // Screencast timestamps and our clock are both wall time; anchor them on the first frame.
  const base = Math.min(frames[0].ts, t0);
  const lines: string[] = [];
  let total = 0;
  for (let i = 0; i < frames.length; i++) {
    const start = Math.max(0, frames[i].ts - base);
    const next = i + 1 < frames.length ? frames[i + 1].ts - base : Math.max(start + 1 / FPS, tEnd + (t0 - base));
    const d = Math.max(next - start, 1 / FPS);
    total += d;
    lines.push(`file '${frames[i].file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`, `duration ${d.toFixed(4)}`);
  }
  // A leading gap (page still blank) is covered by holding the first frame.
  const lead = Math.max(0, frames[0].ts - base);
  if (lead > 0.01) {
    lines.unshift(`file '${frames[0].file.replace(/\\/g, '/')}'`, `duration ${lead.toFixed(4)}`);
    total += lead;
  }
  lines.push(`file '${frames[frames.length - 1].file.replace(/\\/g, '/')}'`);
  const list = join(dir, 'frames.txt');
  writeFileSync(list, lines.join('\n'));
  const W = CSS_W * DPR;
  const H = CSS_H * DPR;
  execFileSync(
    ffmpegPath as unknown as string,
    [
      '-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list,
      '-vf', `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=white,fps=${FPS},format=yuv420p`,
      '-c:v', 'libx264', '-crf', '16', '-preset', 'veryfast', '-movflags', '+faststart', outFile,
    ],
    { stdio: 'inherit' },
  );
  return { duration: total, offset: t0 - base };
}
