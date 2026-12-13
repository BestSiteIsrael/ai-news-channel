import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import ffmpegPath from 'ffmpeg-static';
import path from 'node:path';
import { FPS, type VerticalProps, type WalkthroughProps } from '../../remotion/types.ts';
import { outAt, planClip } from '../../remotion/walk.ts';
import type { EditData, EditOutput } from '../render/walk.ts';
import { closeOcr, extractFrames, ocrWords, sampleTimes, scanVideo } from './ocr.ts';
import { describeForeign, EMAIL, foreignWords } from './text.ts';
import { MAX_STILL_SECONDS, stillStretches } from './stills.ts';
import { verifyClicks, type ClickSync } from './clicksync.ts';

/**
 * The last gate before an export is marked ready (no model calls):
 *  - every text the edit puts on screen (captions, titles, chips, headline, cards) is English;
 *  - the finished video, read back with local OCR every second and around every scene change and
 *    action, shows no foreign text and no e-mail address (account or demo content included);
 *  - portrait outputs: at each action the control / result text is readable at phone size;
 *  - the recorded screen never stands still for long (shorts <= 5 s, tutorials <= 12 s).
 * Any foreign word in a final export is a failure.
 */

/** Smallest acceptable OCR word height (px) on a 1080-wide portrait frame: ~9 pt on a 6.1" phone. */
export const PHONE_MIN_TEXT_PX = 24;

type Props = WalkthroughProps | VerticalProps;
const props = (o: EditOutput) => o.props as Props;
const opening = (o: EditOutput) => (props(o).opening?.durationInFrames ?? 0) / FPS;

export type OutputCheck = {
  name: string;
  file: string;
  /** The file's own duration and, for a full tutorial, the agreed 3-6 minute range. */
  length?: { seconds: number; min?: number; max?: number; ok: boolean };
  framesRead: number;
  foreignFrames: { t: number; words: string }[];
  emailFrames: number[];
  /** Longest stretches where the recorded screen did not change (seconds). */
  stills?: { longest: number; limit: number; at: string[] };
  /** Clicks and typing shown when the narration says them (their cue found in the scene's words). */
  sync?: { actions: number; cued: number; missing: string[] };
  /** The same actions measured on the final file: when the page's response appears vs. when the cue word is heard. */
  clicks?: ClickSync;
  textIssues: string[];
  phone?: { moments: number; readable: number; unreadable: { t: number; label: string; textPx: number; found: boolean }[] };
  ok: boolean;
};

/** Everything the edit writes on screen for one output. */
export function overlayTexts(o: EditOutput): { where: string; text: string }[] {
  const p = props(o);
  const out: { where: string; text: string }[] = [{ where: 'channel', text: p.channelName }, { where: 'topic', text: p.topic }];
  const vp = p as VerticalProps;
  if (vp.headline) out.push({ where: 'headline', text: vp.headline });
  if (vp.endCard) out.push({ where: 'endCard', text: vp.endCard });
  p.scenes.forEach((sc, i) => {
    out.push({ where: `scene ${i + 1} title`, text: sc.title });
    if (sc.label) out.push({ where: `scene ${i + 1} label`, text: sc.label });
    out.push({ where: `scene ${i + 1} captions`, text: sc.words.map((w) => w.w).join(' ') });
    if (sc.visual.kind === 'card') out.push({ where: `scene ${i + 1} card`, text: `${sc.visual.text} ${sc.visual.sub ?? ''}` });
  });
  return out;
}

export function textIssues(o: EditOutput): string[] {
  const issues: string[] = [];
  for (const x of overlayTexts(o)) {
    const f = foreignWords(x.text);
    if (f.length) issues.push(`${x.where}: ${describeForeign(f)}`);
    if (/â€|Ã.|Â./.test(x.text)) issues.push(`${x.where}: garbled characters (encoding)`);
    if (EMAIL.test(x.text)) issues.push(`${x.where}: contains an e-mail address`);
    EMAIL.lastIndex = 0;
  }
  return issues;
}

/** Scene starts and action moments (seconds into the file): where transitions can hide a foreign screen. */
export function transitionsOf(o: EditOutput): { scenes: number[]; actions: { t: number; label?: string; kind: string; auto?: boolean }[] } {
  const scenes: number[] = [];
  const actions: { t: number; label?: string; kind: string; auto?: boolean }[] = [];
  let t0 = opening(o);
  for (const sc of props(o).scenes) {
    scenes.push(t0);
    const dur = sc.durationInFrames / FPS;
    if (sc.visual.kind === 'rec') {
      // Each event keeps its own label: the time is computed per event, as planClip places it.
      const { pieces } = planClip(sc.visual.clip, dur);
      const evs = [...sc.visual.clip.events].sort((a, b) => a.src - b.src);
      for (const [i, e] of evs.entries()) {
        // A scroll is judged where it lands (the page settles ~2.5 s of source time after it starts).
        const next = evs[i + 1]?.src ?? sc.visual.clip.to;
        const src = e.kind === 'scroll' ? Math.min(e.src + 2.8, next - 0.2, sc.visual.clip.to - 0.2) : e.src;
        const t = e.box ? outAt(pieces, src) : undefined;
        if (t === undefined || t < 0) continue;
        actions.push({ t: t0 + t + (e.kind === 'look' ? 1.5 : e.kind === 'scroll' ? 0 : 0.35), label: e.label, kind: e.kind, ...(e.auto ? { auto: true } : {}) });
      }
    }
    t0 += dur;
  }
  return { scenes, actions };
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Portrait: at each action, is the control/result text there and big enough for a phone? */
async function phoneCheck(file: string, o: EditOutput, dir: string): Promise<NonNullable<OutputCheck['phone']>> {
  const { actions } = transitionsOf(o);
  // Clicks/types are the moments that matter; a walkthrough made only of scrolls is judged at the
  // heading each scroll lands on, so the check is never vacuous.
  const acts = actions.filter((a) => a.kind !== 'scroll');
  const moments = acts.length >= 3 ? acts : actions;
  const frames = extractFrames(file, moments.map((m) => m.t), dir, 1080);
  const unreadable: { t: number; label: string; textPx: number; found: boolean }[] = [];
  for (const f of frames) {
    const m = moments.find((x) => x.t === f.t)!;
    // Only the screen area (between the title and the captions) counts.
    const all = (await ocrWords(f.file)).filter((w) => w.y > 290 && w.y < 1480 && /[a-z0-9]/i.test(w.text));
    const words = all.filter((w) => w.conf >= 60);
    // Little confident text but lots of low-confidence text = text too small to read, not "no text".
    // The effect of an action framed by the editor (a chart, the dots of a plot) is a picture: it is judged
    // on its text only when it has real text on it. Clicks, typing and named results always are.
    // (OCR reads the dots of a plot as stray single characters: only words of 2+ letters/digits count as text.)
    const noText = m.auto ? words.filter((w) => (w.text.match(/[a-z0-9]/gi) ?? []).length >= 2).length < 8 : words.length < 3 && all.length < 8;
    const heights = words.map((w) => w.h).sort((a, b) => a - b);
    const textPx = heights.length ? heights[Math.floor(heights.length / 2)] : 0;
    const want = norm(m.label ?? '').split(' ').filter((x) => x.length > 2).slice(0, 4);
    const seen = new Set(words.map((w) => norm(w.text)));
    const found = !want.length || want.filter((x) => seen.has(x)).length >= Math.ceil(want.length / 2);
    const labelPx = want.length ? Math.max(0, ...words.filter((w) => want.includes(norm(w.text))).map((w) => w.h)) : textPx;
    // Readable = the screen's text is phone-sized (or the control itself was read at phone size).
    // A label OCR cannot read (underlined links, icons) is not by itself a failure.
    const ok = (found && want.length > 0 && labelPx >= PHONE_MIN_TEXT_PX) || (words.length >= 3 && textPx >= PHONE_MIN_TEXT_PX) || noText;
    if (!ok) unreadable.push({ t: Math.round(m.t * 10) / 10, label: m.label ?? m.kind, textPx: Math.max(labelPx, textPx), found });
  }
  return { moments: moments.length, readable: moments.length - unreadable.length, unreadable };
}

export async function checkOutput(o: EditOutput, file: string, workDir: string, duration: number): Promise<OutputCheck> {
  const { scenes, actions } = transitionsOf(o);
  const times = sampleTimes(duration, 1.0, [...scenes, ...actions.map((a) => a.t)]);
  const width = o.width > o.height ? 1920 : 1080;
  const scan = await scanVideo(file, times, path.join(workDir, 'export-check', o.name), width);
  const issues = textIssues(o);
  const phone = o.height > o.width ? await phoneCheck(file, o, path.join(workDir, 'export-check', `${o.name}-phone`)) : undefined;
  const foreignFrames = scan.findings.filter((f) => f.foreign.length).map((f) => ({ t: f.t, words: describeForeign(f.foreign) }));
  const emailFrames = scan.findings.filter((f) => f.emails).map((f) => f.t);
  // Readability: a few borderline frames are tolerated, a pattern is not.
  const phoneOk = !phone || phone.readable >= Math.ceil(phone.moments * 0.8);
  const st = stillStretches(file, o.height > o.width);
  const limit = o.name.startsWith('short') ? MAX_STILL_SECONDS.short : MAX_STILL_SECONDS.tutorial;
  const stills = { longest: Math.round((st[0]?.seconds ?? 0) * 10) / 10, limit, at: st.filter((x) => x.seconds > limit).map((x) => `${x.start.toFixed(1)}-${x.end.toFixed(1)}s`) };
  const sync = syncCheck(o);
  const clicks = verifyClicks(file, o, workDir);
  const clicksOk = clicks.timings.every((x) => x.ok);
  const length = fileLength(file, o.name.startsWith('tutorial'));
  return { name: o.name, file, framesRead: scan.frames, foreignFrames, emailFrames, textIssues: issues, phone, stills, sync, length, ok: !foreignFrames.length && !emailFrames.length && !issues.length && phoneOk && stills.longest <= limit && !sync.missing.length && clicksOk && length.ok, clicks };
}

/** Duration read from the exported file itself; a full tutorial must run 180-360 s. */
export function fileLength(file: string, tutorial: boolean): NonNullable<OutputCheck['length']> {
  let txt = '';
  try {
    execFileSync(ffmpegPath as unknown as string, ['-hide_banner', '-i', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    txt = String((e as { stderr?: string }).stderr ?? '');
  }
  const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(txt);
  const seconds = m ? Math.round((+m[1] * 3600 + +m[2] * 60 + +m[3]) * 100) / 100 : 0;
  return tutorial ? { seconds, min: 180, max: 360, ok: seconds >= 180 && seconds <= 360 } : { seconds, ok: seconds > 0 };
}

/** Every click and typed entry must play when the voice says it: its cue was found in the scene's narration. */
export function syncCheck(o: EditOutput): NonNullable<OutputCheck['sync']> {
  const missing: string[] = [];
  let actions = 0;
  for (const sc of (o.props as { scenes: { title: string; visual: { kind: string; clip?: { events: { kind: string; cue?: number; label?: string }[] } } }[] }).scenes) {
    if (sc.visual.kind !== 'rec' || !sc.visual.clip) continue;
    for (const ev of sc.visual.clip.events) {
      if (ev.kind !== 'click' && ev.kind !== 'type') continue;
      actions++;
      if (ev.cue === undefined) missing.push(`${sc.title}: ${ev.kind} ${(ev.label ?? '').slice(0, 40)}`);
    }
  }
  return { actions, cued: actions - missing.length, missing };
}

export type ExportGate = { checkedAt: string; ready: boolean; outputs: OutputCheck[] };

/** Check every rendered output of an edit; writes out/<id>/export-check.json. */
export async function exportGate(edit: EditData, outDir: string, workDir: string, durations: Record<string, number>, only?: string[]): Promise<ExportGate> {
  const outputs: OutputCheck[] = [];
  for (const o of edit.outputs) {
    if (only?.length && !only.includes(o.name)) continue;
    const file = path.join(outDir, o.file);
    if (!existsSync(file)) {
      outputs.push({ name: o.name, file, framesRead: 0, foreignFrames: [], emailFrames: [], textIssues: ['missing file'], ok: false });
      continue;
    }
    outputs.push(await checkOutput(o, file, workDir, durations[o.name] ?? o.seconds));
  }
  await closeOcr();
  const gate: ExportGate = { checkedAt: new Date().toISOString(), ready: outputs.length > 0 && outputs.every((x) => x.ok), outputs };
  const f = path.join(outDir, 'export-check.json');
  // A partial re-check keeps the other outputs' last results.
  if (only?.length && existsSync(f)) {
    const prev = JSON.parse(readFileSync(f, 'utf8')) as ExportGate;
    gate.outputs = [...prev.outputs.filter((x) => !only.includes(x.name)), ...outputs];
    gate.ready = gate.outputs.every((x) => x.ok);
  }
  writeFileSync(f, JSON.stringify(gate, null, 2));
  return gate;
}
