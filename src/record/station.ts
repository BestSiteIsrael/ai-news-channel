import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { chromium, type BrowserContext, type CDPSession, type Locator, type Page } from 'playwright';
import { z } from 'zod';
import { chatJson } from '../lib/llm.ts';
import { log, sleep, warn } from '../lib/util.ts';
import { resultStepIds } from './outcome.ts';
import type { Box, RecPlan, RecStep, RecStepResult, Recording } from './types.ts';
import { applyRoutes, routedUrl, LanguageGateError, pageLanguage, switchToEnglish, type LangCheck } from '../lang/switch.ts';
import { describeForeign, scrubText } from '../lang/text.ts';
import { installShield } from './shield.ts';
import { PROBES, type ProbeResult } from './probes.ts';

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
  /** Session language routes learned earlier (e.g. 'google-hl'), applied to every page from the start. */
  routes?: string[];
};

/** A take that showed a non-English screen: unusable, never passed on. */
export class TakeRejected extends Error {
  constructor(
    public stepId: string,
    public check: LangCheck,
    /** The supported route that verifiably turned that screen English (to apply from the start of the next take). */
    public route: string | undefined,
  ) {
    super(`take rejected at ${stepId}: ${check.host} showed ${describeForeign(check.foreign)} (lang=${check.lang || '-'})`);
  }
}

export type PreflightResult = { url: string; check: LangCheck; route?: string };

/** Values that live only in station.env (e.g. the demo account to pick in an account chooser). */
const fillVars = (s: string) => fill(s) ?? s;
const fill = (s: string | undefined) => s?.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, k: string) => process.env[k] ?? '');

type Frame = { file: string; ts: number };

class Screencast {
  frames: Frame[] = [];
  /** Wall time (ms) of the last painted frame: used to wait until the screen stops changing. */
  lastFrameAt = Date.now();
  lastData = '';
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
      // A frame identical to the last one (only the invisible heartbeat moved) is not a change: the last
      // frame simply lasts longer, and the screen still counts as quiet.
      if (f.data === this.lastData) {
        cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
        return;
      }
      this.lastData = f.data;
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

/**
 * The screencast sends a frame only when the page repaints, and drops a repaint while the previous
 * frame is still unacknowledged. A page that changes once and then sits still (a dataset reset while
 * paused) could then stay on the old picture for seconds. A 1-pixel, nearly transparent element moved
 * by a compositor animation keeps frames coming, so the video always shows the page's latest state.
 * It is invisible in the video (opacity 0.004, one pixel in the corner) and never touches the page's DOM
 * flow or events.
 */
const HEARTBEAT = `(() => {
  const add = () => {
    if (!document.body || document.getElementById('__rec_heartbeat')) return;
    const st = document.createElement('style');
    st.textContent = '@keyframes __rec_hb { from { transform: translateX(0) } to { transform: translateX(1px) } }';
    document.head.appendChild(st);
    const d = document.createElement('div');
    d.id = '__rec_heartbeat';
    d.setAttribute('aria-hidden', 'true');
    d.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;background:#808080;opacity:0.004;pointer-events:none;z-index:2147483647;animation:__rec_hb 0.2s linear infinite alternate;will-change:transform';
    document.body.appendChild(d);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add); else add();
})();`;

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
    page.getByTitle(target, { exact: true }),
    page.getByAltText(target, { exact: true }),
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
async function settle(page: Page, extraMs = 0, quietMs = 8000) {
  await page.waitForTimeout(250);
  await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
  // (A live tool keeps animating — training, a counter — so its screen is never quiet: wait less.)
  const until = Date.now() + quietMs;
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

/**
 * Close promotional pop-ups and banners (sale bars, newsletter modals, "try the app" prompts) with the
 * page's own close control, so they are not filmed. Only controls labelled as close/dismiss inside a
 * dialog or a fixed/sticky overlay are used; nothing else on the page is touched.
 */
export async function dismissPopups(page: Page): Promise<string[]> {
  const marked = await page
    .evaluate<string[]>(`(() => {
      const CLOSE = /^((close|dismiss|hide)( (this|the))?( (offer|banner|dialog|modal|popup|pop-up|announcement|notice|promo|promotion|message|ad|sale))?|no,? thanks|not now|maybe later|×|✕|x)$/i;
      const overlay = function (el) {
        for (var e = el; e && e !== document.body; e = e.parentElement) {
          const cs = getComputedStyle(e);
          if (e.getAttribute('role') === 'dialog' || e.getAttribute('aria-modal') === 'true' || e.tagName === 'DIALOG') return e;
          if ((cs.position === 'fixed' || cs.position === 'sticky') && e.getBoundingClientRect().height < innerHeight * 0.9) return e;
          if (/announcement|promo|banner|popup|modal|newsletter|sale/i.test(\`\${e.id} \${typeof e.className === 'string' ? e.className : ''}\`)) return e;
        }
        return null;
      };
      const out = [];
      let i = 0;
      for (const b of Array.from(document.querySelectorAll('button, [role="button"], a[aria-label]'))) {
        const label = (b.getAttribute('aria-label') || (b).innerText || b.getAttribute('title') || '').trim();
        if (!label || label.length > 40 || !CLOSE.test(label)) continue;
        const r = b.getBoundingClientRect();
        if (!r.width || !r.height || r.bottom < 0 || r.top > innerHeight) continue;
        const o = overlay(b);
        if (!o) continue;
        b.setAttribute('data-signal-dismiss', String(i++));
        out.push(\`\${label} (\${(o.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 50)})\`);
      }
      return out;
    })()`)
    .catch(() => [] as string[]);
  for (let i = 0; i < marked.length; i++) {
    await page.locator(`[data-signal-dismiss="${i}"]`).first().click({ timeout: 1500 }).catch(() => {});
    await page.waitForTimeout(300);
  }
  return marked;
}

/** Seconds of slow scrolling after a step (and over the final result). */
export const DWELL_STEP_S = 8;
export const DWELL_RESULT_S = 12;

/**
 * Dwell after this step? Just before the walkthrough leaves the page (next step opens another
 * page), after reading a section it scrolled to, or at the very end: then the scroll shows the rest of what the viewer is looking at and
 * nothing the next step needs is scrolled away or shown twice.
 */
export function dwellAfter(steps: RecStep[], i: number): boolean {
  const s = steps[i];
  const next = steps[i + 1];
  if (!['goto', 'look', 'scroll', 'click', 'press'].includes(s.action)) return false;
  if (!next || next.action === 'goto' || next.action === 'wait') return true;
  // A section scrolled to on the page, before a click on a page-level control (a tab, a link).
  return s.action === 'scroll' && next.action === 'click';
}

/** Scroll slowly down the page for up to `seconds`; stops at the bottom or when the page cannot scroll. Returns pixels moved. */
export async function dwell(page: Page, seconds: number): Promise<number> {
  const start = await page.evaluate('window.scrollY') as number;
  const until = Date.now() + seconds * 1000;
  let last = start;
  let stuck = 0;
  while (Date.now() < until && stuck < 6) {
    await page.evaluate('window.scrollBy(0, 28)');
    await page.waitForTimeout(110);
    const y = await page.evaluate('window.scrollY') as number;
    stuck = y > last ? 0 : stuck + 1;
    last = y;
  }
  return Math.round(last - start);
}

/** The recording browser: English (US) session, privacy shield, learned language routes. */
async function launch(opts: RecordOptions): Promise<{ ctx: BrowserContext; closeAll: () => Promise<void> }> {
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
      // English (US) for this browser session: UI, Accept-Language and navigator.languages.
      args: ['--lang=en-US', '--accept-lang=en-US,en'],
      extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
    });
    closeAll = () => ctx.close();
  } else {
    const browser = await chromium.launch();
    ctx = await browser.newContext({ viewport: { width: CSS_W, height: CSS_H }, deviceScaleFactor: DPR, locale: 'en-US', colorScheme: 'light', extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' } });
    closeAll = () => browser.close();
  }
  await ctx.addInitScript('globalThis.__name = globalThis.__name || ((fn) => fn);');
  if (process.env.RECORD_NO_HEARTBEAT !== '1') await ctx.addInitScript(HEARTBEAT);
  await installShield(ctx);
  await applyRoutes(ctx, opts.routes ?? []);
  return { ctx, closeAll };
}

/**
 * Before filming: open the first page, read its actual rendered language and fix it through a
 * supported route. Throws LanguageGateError when it cannot be made English. Nothing is filmed.
 */
export async function preflight(plan: RecPlan, opts: RecordOptions): Promise<PreflightResult> {
  const first = plan.steps.find((s) => s.action === 'goto');
  if (!first?.url) throw new Error('plan has no goto step');
  const { ctx, closeAll } = await launch(opts);
  try {
    const page0 = ctx.pages()[0] ?? (await ctx.newPage());
    await page0.goto(await routedUrl(ctx, fill(first.url)!), { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page0.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    await page0.waitForTimeout(2500);
    await rejectCookies(page0);
    const sw = await switchToEnglish(page0);
    if (!sw.ok) throw new LanguageGateError('unswitchable', sw.after.host, `${describeForeign(sw.after.foreign)} lang=${sw.after.lang || '-'}${sw.route ? ` (still after ${sw.route})` : ' (no supported route)'}`);
    return { url: sw.after.url, check: sw.after, route: sw.route };
  } finally {
    await closeAll();
  }
}

export async function record(plan: RecPlan, opts: RecordOptions): Promise<Recording> {
  const framesDir = resolve(opts.outDir, 'frames');
  mkdirSync(framesDir, { recursive: true });
  const { ctx, closeAll } = await launch(opts);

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

  const resultIds = new Set(resultStepIds(plan.steps));
  for (const [i, step] of plan.steps.entries()) {
    const shot = `step-${String(i + 1).padStart(2, '0')}.jpg`;
    const r: RecStepResult = { id: step.id, action: step.action, note: step.note, target: step.target ? scrubText(fillVars(step.target)) : undefined, ok: false, tStart: now(), tAction: now(), tEnd: now(), url: '', title: '', shot, text: step.text };
    if (stopped) {
      r.error = 'skipped (an earlier required step failed)';
      results.push(r);
      continue;
    }
    try {
      await runStep(page, step, r, () => page, now);
      if (step.until) await waitForProbe(page, step.until, r);
      r.ok = true;
    } catch (e) {
      r.error = (e as Error).message.split('\n')[0].slice(0, 300);
      warn(`record ${step.id} (${step.action} ${step.target ?? step.url ?? ''}) failed: ${r.error}`);
      if (!step.optional) stopped = true;
    }
    await settle(page, (step.waitAfter ?? 0) * 1000, plan.screen === 'app' ? 1500 : 8000).catch(() => {});
    if (step.probe && r.ok) await readProbe(page, step.probe, r).catch((e) => warn(`record ${step.id}: probe ${step.probe} failed: ${(e as Error).message.slice(0, 160)}`));
    // Language of what is on screen now (page, frames, accessible names). A foreign screen makes the
    // take unusable: confirm a supported route fixes it, then stop so a clean take can be filmed.
    const lc = await pageLanguage(page).catch(() => undefined);
    if (lc && !lc.ok) {
      warn(`record ${step.id}: non-English screen on ${lc.host} (${describeForeign(lc.foreign)}, lang=${lc.lang || '-'})`);
      const sw = await switchToEnglish(page).catch(() => undefined);
      await cast.detach();
      await closeAll();
      rmSync(framesDir, { recursive: true, force: true });
      if (!sw?.ok) throw new LanguageGateError('unswitchable', lc.host, `${describeForeign(sw?.after.foreign ?? lc.foreign)} lang=${sw?.after.lang ?? lc.lang}${sw?.route ? ` (still after ${sw.route})` : ' (no supported route)'}`);
      throw new TakeRejected(step.id, lc, sw.route);
    }
    if (lc) r.pageText = scrubText(lc.textSample ?? '').slice(0, 1500);
    // Show the page the viewer is looking at: a slow scroll through it gives the voice real footage
    // to talk over instead of a frozen screen (longer over the final result).
    if (r.ok && plan.screen !== 'app' && dwellAfter(plan.steps, i)) {
      // The screen the action produced (the quality check compares these), before the dwell scrolls on.
      r.actShot = shot.replace('.jpg', '-a.jpg');
      await page.screenshot({ path: join(opts.outDir, r.actShot), type: 'jpeg', quality: 88 }).catch(() => (r.actShot = undefined));
      r.tDwell = now();
      const moved = await dwell(page, resultIds.has(step.id) ? DWELL_RESULT_S : DWELL_STEP_S).catch(() => 0);
      if (moved) r.dwell = moved;
    }
    r.tEnd = now();
    r.url = page.url();
    r.title = scrubText(await page.title().catch(() => ''));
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

async function runStep(page: Page, rawStep: RecStep, r: RecStepResult, current: () => Page, now: () => number) {
  const step = { ...rawStep, url: fill(rawStep.url), target: fill(rawStep.target), text: fill(rawStep.text) };
  const target = step.target?.trim();
  if (target && FORBIDDEN.test(target)) throw new Error(`refusing to touch "${target}" (payment/upgrade/deletion control)`);

  const bySelector = async (): Promise<Locator | null> => {
    if (!step.selector) return null;
    const l = current().locator(step.selector).first();
    return (await l.isVisible().catch(() => false)) ? l : null;
  };
  const find = async (): Promise<{ loc: Locator | null; box: Box | null }> => {
    if (!target && !step.selector) return { loc: null, box: null };
    const loc = step.selector ? await bySelector() : await locate(current(), target!);
    if (step.selector && !loc) return { loc: null, box: null };
    if (loc) {
      await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
      await current().waitForTimeout(250);
      const b = await loc.boundingBox();
      if (b) {
        r.via = 'locator';
        return { loc, box: { x: b.x, y: b.y, w: b.width, h: b.height } };
      }
    }
    // A verified library walkthrough must find its real controls; no model guesses where they are.
    if (process.env.RECORD_NO_VISION === '1' || !target) return { loc: null, box: null };
    const vb = await locateByVision(current(), target);
    if (vb) r.via = 'vision';
    return { loc: null, box: vb };
  };

  switch (step.action) {
    case 'goto': {
      if (!step.url) throw new Error('goto without url');
      r.tAction = now();
      await page.goto(await routedUrl(page.context(), step.url), { waitUntil: 'domcontentloaded', timeout: 45000 });
      await settle(page);
      await rejectCookies(page);
      for (const d of await dismissPopups(page)) log(`record: ${step.id} closed a pop-up: ${d}`);
      return;
    }
    case 'click':
    case 'hover': {
      const { loc, box } = await find();
      if (!box) throw new Error(`could not find "${target}"`);
      r.box = toVideo(box);
      await current().waitForTimeout(900); // room for the cursor to travel in the edit
      // Wait until the control really takes the pointer (an overlay can delay a click by a second or more),
      // so the recorded action time is when the page receives it, not when the attempt started.
      if (loc) {
        if (step.action === 'hover') await loc.hover({ trial: true, timeout: 8000 }).catch(() => {});
        else await loc.click({ trial: true, timeout: 8000 }).catch(() => {});
      }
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
    case 'look': {
      // Wait for the text (e.g. an AI answer streaming in), then record where it is so the edit can frame it.
      if (!target) throw new Error('look without target');
      const until = Date.now() + (step.timeout ?? 60) * 1000;
      let loc: Locator | null = null;
      while (Date.now() < until && !(loc = step.selector ? await bySelector() : await locate(current(), target))) await current().waitForTimeout(700);
      if (!loc) throw new Error(`"${target}" did not appear within ${step.timeout ?? 60}s`);
      await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
      await current().waitForTimeout(400);
      const b = await loc.boundingBox();
      if (b) {
        r.box = toVideo({ x: b.x, y: b.y, w: b.width, h: b.height });
        r.via = 'locator';
      }
      r.tAction = now();
      return;
    }
    case 'manual': {
      // A person makes this step (e.g. the Google consent click) in the recorded window. Never automated.
      const started = now();
      r.tAction = started;
      log(`\n>>> OPERATOR STEP (${step.id}): ${step.note}\n>>> Waiting up to ${step.timeout ?? 600}s${target ? ` for "${target}" to appear` : ''}…\n`);
      const until = Date.now() + (step.timeout ?? 600) * 1000;
      let done = false;
      while (Date.now() < until) {
        await sleep(1000);
        const p = current();
        if (p.isClosed() || !target) continue;
        if (await locate(p, target)) {
          done = true;
          break;
        }
      }
      r.waited = now() - started;
      if (!done && target) throw new Error(`operator step not completed within ${step.timeout ?? 600}s ("${target}" never appeared)`);
      log(`>>> operator step ${step.id} done after ${r.waited.toFixed(1)}s`);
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
  // Each frame lasts until the next one: real durations, even when the page paints faster than the
  // video's frame rate (the fps filter then picks frames by time). Padding short frames to 1/FPS made
  // animated pages play slower than real time and the video drift seconds behind the step times.
  frames = frames.filter((f, i) => i === 0 || f.ts > frames[i - 1].ts + 0.0005);
  for (let i = 0; i < frames.length; i++) {
    const start = Math.max(0, frames[i].ts - base);
    const next = i + 1 < frames.length ? frames[i + 1].ts - base : Math.max(start + 1 / FPS, tEnd + (t0 - base));
    const d = Math.max(next - start, 0.001);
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

/** Read a page probe and keep its verdict with the step. */
async function readProbe(page: Page, name: string, r: RecStepResult) {
  const p = PROBES[name];
  if (!p) throw new Error(`unknown probe ${name}`);
  const result = (await page.evaluate(p.script)) as ProbeResult;
  r.probe = { ...(r.probe ?? {}), name, result, problem: p.problem(result), summary: p.summary(result) };
}

/** After the action, wait until the probe reports a settled result (bounded); not settled in time = the step fails. */
async function waitForProbe(page: Page, until: { probe: string; timeout: number }, r: RecStepResult) {
  const p = PROBES[until.probe];
  if (!p?.settled) throw new Error(`probe ${until.probe} cannot be waited for`);
  const started = Date.now();
  const history: { t: number; r: ProbeResult }[] = [];
  let last: ProbeResult = {};
  while (Date.now() - started < until.timeout * 1000) {
    last = (await page.evaluate(p.script).catch(() => ({ error: 'probe failed' }))) as ProbeResult;
    history.push({ t: (Date.now() - started) / 1000, r: last });
    if (p.settled(last, history)) {
      const waited = Math.round(((Date.now() - started) / 1000) * 10) / 10;
      r.probe = { name: until.probe, result: last, summary: p.summary(last), waited };
      log(`record ${r.id}: ${until.probe} settled after ${waited}s (${p.summary(last)})`);
      return;
    }
    await page.waitForTimeout(250);
  }
  throw new Error(`${until.probe} did not settle within ${until.timeout}s (${p.problem(last) ?? p.summary(last)})`);
}
