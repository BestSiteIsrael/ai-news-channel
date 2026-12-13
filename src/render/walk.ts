import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { bundle } from '@remotion/bundler';
import { ensureBrowser, renderMedia, renderStill, selectComposition } from '@remotion/renderer';
import { loadChannel, ROOT } from '../lib/config.ts';
import { log } from '../lib/util.ts';
import type { Narration } from '../tts/index.ts';
import type { Episode, Scene } from '../types.ts';
import type { Box, Recording } from '../record/types.ts';
import { FPS, type RecClip, type Segment, type ThumbnailProps, type VerticalProps, type WalkScene, type WalkthroughProps, type WordT } from '../../remotion/types.ts';
import { chapterList } from './index.ts';
import { captionChunks } from '../../remotion/components.tsx';
import { actionResponses, frozenSpans, LAYOUT, longestStill, sceneStills, skippable, type Frames, type Layout } from './activity.ts';
import { cutFile, cutNarration, leadNarration, requiredSentences, sentenceAt, sentences, writeCut, writeLead } from './fit.ts';
import { MAX_STILL_SECONDS } from '../lang/stills.ts';

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * When (seconds into the narration) is the cue said? Finds the cue's words in the spoken words,
 * allowing small differences (the voice may say "dot" for ".", TTS may split words).
 * Returns the start of the first matched word, or undefined.
 */
export function cueTime(words: { w: string; start: number }[], cue: string): number | undefined {
  const c = norm(cue).split(' ').filter(Boolean);
  if (!c.length) return undefined;
  const toks = cueTokens(words);
  let best = { score: 0, i: -1 };
  for (let i = 0; i < toks.length; i++) {
    let score = 0;
    for (let k = 0; k < c.length && i + k < toks.length; k++) if (toks[i + k].t === c[k] || (c[k].length > 3 && toks[i + k].t.startsWith(c[k].slice(0, 4)))) score++;
    if (score > best.score) best = { score, i };
  }
  return best.i >= 0 && best.score >= Math.max(1, Math.ceil(c.length * 0.6)) ? toks[best.i].start : undefined;
}

/**
 * Spoken words as matching tokens: one word can hold several ("Run/Pause" -> run, pause;
 * "gpt-3.5-turbo" -> gpt, 3, 5, turbo), each token carrying the start of the word it came from.
 */
export function cueTokens(words: { w: string; start: number }[]): { t: string; start: number }[] {
  return words.flatMap((w) => norm(w.w).split(' ').filter(Boolean).map((t) => ({ t, start: w.start })));
}

/** The quoted control name in a step note ("Click \"Run\"" -> Run), when the step has no target. */
const labelFromNote = (note: string) => note.match(/["“]([^"”]{2,40})["”]/)?.[1];

const EVENT_KIND: Record<string, RecClip['events'][number]['kind'] | undefined> = { click: 'click', type: 'type', press: 'type', hover: 'hover', scroll: 'scroll', look: 'look' };

export function clipFor(visual: { steps: string[]; cues?: Record<string, string> }, rec: Recording, words: { w: string; start: number }[], frozen?: [number, number][], responses?: Map<string, Response>): RecClip | undefined {
  const steps = visual.steps.map((id) => rec.steps.find((s) => s.id === id)).filter((s): s is NonNullable<typeof s> => !!s && s.ok);
  if (!steps.length) return undefined;
  // Start on the loaded page, not on the blank screen while it loads.
  const first = steps[0];
  // (a page shown with a dwell scroll starts where the loaded page begins to scroll).
  const loaded = first.tDwell ?? first.tEnd;
  const from = first.action === 'goto' ? Math.max(first.tStart, loaded - 0.4) : first.tStart;
  const to = Math.min(rec.duration, steps[steps.length - 1].tEnd);
  // Where the screen changed because of an action (e.g. the network training after Run): the camera
  // moves there to show the effect, as an editor would, instead of staying on the button.
  const effects = steps.flatMap((s) => {
    const r = responses?.get(s.id);
    return r && r.src > from && r.src < to - 0.3 ? [r] : [];
  });
  // Repeated frames (waiting, a counter ticking on an unchanged screen) are cut; every action keeps
  // the moment before it, the action itself and its effect, and typing is kept whole.
  const protect: [number, number][] = steps.flatMap((s): [number, number][] =>
    s.action === 'type' || s.action === 'press' ? [[s.tAction - 0.8, s.tEnd]] : s.action === 'look' ? [[s.tAction - 0.3, s.tAction + 0.8]] : EVENT_KIND[s.action] ? [[s.tAction - 0.8, s.tAction + 0.6]] : [],
  ).concat(effects.map((r): [number, number] => [r.src - 0.3, r.src + 0.8]));
  const skip = frozen ? skippable(frozen.map(([a, b]): [number, number] => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b > a), protect) : [];
  return {
    video: 'recording.mp4',
    from: Math.max(0, from),
    to,
    events: steps
      .filter((s) => EVENT_KIND[s.action])
      .map((s) => ({
        src: s.tAction,
        kind: EVENT_KIND[s.action]!,
        box: s.box,
        cue: visual.cues?.[s.id] ? cueTime(words, visual.cues[s.id]) : undefined,
        // What the viewer must be able to read at that moment (checked on the phone-size outputs).
        label: s.action === 'type' ? s.text : s.action === 'look' ? s.target ?? s.note : s.target ?? labelFromNote(s.note),
      }))
      .concat(effects.map((r) => ({ src: r.src, kind: 'look' as const, box: r.box, cue: undefined, label: undefined, auto: true })))
      .sort((a, b) => a.src - b.src),
    blank: rec.blank?.filter(([a, b]) => b > Math.max(0, from) && a < steps[steps.length - 1].tEnd),
    ...(skip.length ? { skip: skip.map(([a, b]): [number, number] => [Math.round(a * 1000) / 1000, Math.round(b * 1000) / 1000]) } : {}),
  };
}

/** The visible effect of an action: when it shows and the area of the screen that changed (recording pixels). */
export type Response = { src: number; box: Box };

const toWords = (n: Narration): WordT[] => n.words.map((w) => ({ w: w.w, s: Math.round(w.start * FPS), e: Math.round(w.end * FPS) }));

/** The four review outputs, all cut from the same scenes, audio and time maps. */
export type OutputName = 'tutorial-landscape' | 'tutorial-portrait' | 'short-1' | 'short-2';
export type EditOutput = {
  name: OutputName;
  composition: 'Walkthrough' | 'WalkVertical';
  width: number;
  height: number;
  file: string;
  /** Scene ids (from the script) used, in order. */
  scenes: string[];
  /** Length of the walkthrough part (without presenter clips). */
  seconds: number;
  title?: string;
  purpose?: string;
  props: WalkthroughProps | VerticalProps;
};
export type EditData = {
  episodeId: string;
  createdAt: string;
  fps: number;
  outputs: EditOutput[];
  thumbnail: ThumbnailProps;
  chapters: string[];
  warnings: string[];
  /** How each scene's narration was fitted to its footage, per output group (predicted longest still). */
  fit?: FitNote[];
};

export type FitNote = { group: string; scene: string; kept: number; of: number; still: number; limit: number; unfit?: boolean };
const round1 = (x: number) => Math.round(x * 10) / 10;

export const SHORT_MAX_SECONDS = 89;
/** Seconds of screen before the first action a scene opens on. */
const LEAD_S = 0.9;

/** Keep a short within the limit: drop scenes from the middle first (the hook and the payoff matter most). */
export function fitShort(ids: string[], seconds: (id: string) => number, max = SHORT_MAX_SECONDS): string[] {
  const out = [...ids];
  const total = () => out.reduce((a, id) => a + seconds(id), 0);
  while (out.length > 1 && total() > max) out.splice(out.length > 2 ? Math.floor(out.length / 2) : 1, 1);
  return out;
}

export type Presenter = { landscape?: { opening?: Segment; closing?: Segment }; portrait?: { opening?: Segment; closing?: Segment } };

/**
 * Build the edit for every output from the approved script, the saved narration and the recording.
 * Pure and deterministic: no model calls, so any output can be rebuilt and re-rendered at no cost.
 * Presenter clips (optional) go around the two full tutorials only, never inside the shorts.
 */
export function buildEdit(ep: Episode, narrations: Narration[], rec: Recording, opts: { presenter?: Presenter; suffix?: string; frames?: Frames; workDir?: string } = {}): EditData {
  const ch = loadChannel();
  const warnings: string[] = [];
  const s = ep.script;
  // A scene whose first click/type is said within LEAD_S of its start gets that much screen before it,
  // so the viewer sees what is about to be clicked (and the click is never lost in the cross-fade).
  const led = new Map<string, Narration>();
  for (const sc of s.scenes) {
    const n = narrations.find((x) => x.id === sc.id);
    const v = sc.visual;
    if (!n || v.kind !== 'rec') continue;
    const acts = v.steps.filter((id) => ['click', 'type', 'press'].includes(rec.steps.find((x) => x.id === id)?.action ?? ''));
    const first = Math.min(...acts.map((id) => (v.cues?.[id] ? cueTime(n.words, v.cues[id]) ?? Infinity : Infinity)));
    if (!(first < LEAD_S)) continue;
    const lead = Math.round((LEAD_S - first) * 20) / 20;
    if (lead <= 0) continue;
    const ln = leadNarration(n, lead, opts.workDir);
    if (opts.workDir) writeLead(n.out, ln.out, lead);
    led.set(sc.id, ln);
  }
  const get = (id: string) => {
    const n = led.get(id) ?? narrations.find((x) => x.id === id);
    if (!n) throw new Error(`missing narration ${id}`);
    return n;
  };
  // What actually changes on screen (measured from the recording's pixels): repeated frames are cut.
  const frozen = opts.frames ? frozenSpans(opts.frames) : undefined;
  const responses = opts.frames ? actionResponses(opts.frames, rec.steps) : undefined;
  const sceneVisual = (sc: Scene, n: Narration): WalkScene['visual'] => {
    if (sc.visual.kind === 'rec') {
      const clip = clipFor(sc.visual, rec, n.words, frozen, responses);
      if (clip) return { kind: 'rec', clip };
    }
    return { kind: 'card', text: sc.visual.kind === 'card' ? sc.visual.text : sc.title };
  };
  const makeScene = (sc: Scene, n: Narration, audio = path.basename(n.out)): WalkScene => ({
    role: (['hook', 'intro', 'step', 'result', 'tip', 'outro'].includes(sc.role) ? sc.role : 'step') as WalkScene['role'],
    title: sc.title,
    label: sc.label,
    audio,
    durationInFrames: Math.ceil(n.duration * FPS),
    words: toWords(n),
    levels: n.levels,
    visual: sceneVisual(sc, n),
  });
  const sceneOf = new Map(s.scenes.map((x) => [x.id, x]));
  const full = new Map<string, WalkScene>(s.scenes.map((sc) => [sc.id, makeScene(sc, get(sc.id))]));
  const fits: FitNote[] = [];
  /**
   * The scenes of one group of outputs (the two tutorials share one voice track; each short has its
   * own) fitted to the footage: a scene whose narration would hold a still screen longer than the
   * limit is cut at a sentence boundary, keeping the sentences that say the action and its outcome.
   */
  const fitted = (ids: string[], layouts: Layout[], limit: number, group: string): Map<string, WalkScene> => {
    const out = new Map<string, WalkScene>();
    for (const id of ids) {
      const sc = sceneOf.get(id)!;
      const n = get(id);
      const whole = full.get(id)!;
      const worst = (w: WalkScene) => Math.max(...layouts.map((l) => longestStill(sceneStills(w, opts.frames, l))));
      // Margin for what the prediction cannot see exactly (encoding, a change landing on a cut).
      const target = limit - (limit >= 10 ? 1 : 0.5);
      const w0 = opts.frames ? worst(whole) : 0;
      if (!opts.frames || w0 <= target) {
        out.set(id, whole);
        if (opts.frames) fits.push({ group, scene: id, kept: sentences(n.words).length, of: sentences(n.words).length, still: round1(w0), limit });
        continue;
      }
      const sents = sentences(n.words);
      const texts = sents.map(([a, b]) => n.words.slice(a, b).map((w) => w.w).join(' '));
      const clip = whole.visual.kind === 'rec' ? whole.visual.clip : undefined;
      const steps = sc.visual.kind === 'rec' ? sc.visual.steps.map((x) => rec.steps.find((r) => r.id === x)).filter((x): x is NonNullable<typeof x> => !!x) : [];
      const need = requiredSentences(texts, steps, (clip?.events ?? []).map((e) => sentenceAt(n.words, e.cue)));
      let best: { scene: WalkScene; keep: number; still: number } = { scene: whole, keep: sents.length, still: w0 };
      for (let keep = sents.length - 1; keep >= need; keep--) {
        const c = cutNarration(n, keep)!;
        const cand = makeScene(sc, c.narration, path.basename(cutFile(opts.workDir ?? '.', id, keep)));
        const st = worst(cand);
        if (st < best.still) best = { scene: cand, keep, still: st };
        if (st <= target) break;
      }
      if (best.keep < sents.length && opts.workDir) {
        const c = cutNarration(n, best.keep)!;
        writeCut(n.out, cutFile(opts.workDir, id, best.keep), c.cut, c.narration.duration);
      }
      if (best.still > target) warnings.push(`${group}: scene ${id} "${sc.title}" still holds the screen ${best.still.toFixed(1)}s (limit ${limit}s) with ${best.keep}/${sents.length} sentences; the sentences it needs (${need}) do not fit the footage — shorten the script before voicing`);
      fits.push({ group, scene: id, kept: best.keep, of: sents.length, still: round1(best.still), limit, unfit: best.still > target || undefined });
      out.set(id, best.scene);
    }
    return out;
  };

  const allIds = s.scenes.map((x) => x.id);
  const tut = fitted(allIds, [LAYOUT.landscape, LAYOUT.portrait], MAX_STILL_SECONDS.tutorial, 'tutorial');
  const scenes = allIds.map((id) => tut.get(id)!);
  const secsOf = (m: Map<string, WalkScene>) => (id: string) => m.get(id)!.durationInFrames / FPS;
  const base = { channelName: ch.name, brand: ch.brand, topic: s.topic };
  const sfx = opts.suffix ?? '';
  const tutorialSeconds = allIds.reduce((a, id) => a + secsOf(tut)(id), 0);
  if (tutorialSeconds < 180 || tutorialSeconds > 360) warnings.push(`tutorial is ${tutorialSeconds.toFixed(1)}s (target 180–360s)`);
  const pl = opts.presenter?.landscape ?? {};
  const pp = opts.presenter?.portrait ?? {};

  const outputs: EditOutput[] = [
    { name: 'tutorial-landscape', composition: 'Walkthrough', width: 1920, height: 1080, file: `${ep.id}-tutorial-landscape${sfx}.mp4`, scenes: allIds, seconds: tutorialSeconds, props: { ...base, scenes, ...pl } },
    { name: 'tutorial-portrait', composition: 'WalkVertical', width: 1080, height: 1920, file: `${ep.id}-tutorial-portrait${sfx}.mp4`, scenes: allIds, seconds: tutorialSeconds, props: { ...base, scenes, ...pp } },
  ];

  // Shorts reuse scenes of the tutorial (same footage, same voice): no extra narration is generated;
  // a short may use a shorter cut of a scene's voice track (whole sentences) to keep its screen moving.
  s.shorts.slice(0, 2).forEach((sh, i) => {
    const wanted = (sh.sceneIds ?? []).filter((id) => full.has(id));
    if (!wanted.length) {
      warnings.push(`short ${i + 1} "${sh.title}" has no usable scenes`);
      return;
    }
    const mine = fitted(wanted, [LAYOUT.portrait], MAX_STILL_SECONDS.short, `short-${i + 1}`);
    const secs = secsOf(mine);
    const ids = fitShort(wanted, secs);
    if (ids.length < wanted.length) warnings.push(`short ${i + 1}: dropped ${wanted.filter((x) => !ids.includes(x)).join(', ')} to stay under ${SHORT_MAX_SECONDS}s`);
    const seconds = ids.reduce((a, id) => a + secs(id), 0);
    if (seconds > SHORT_MAX_SECONDS) warnings.push(`short ${i + 1} is ${seconds.toFixed(1)}s even with one scene`);
    outputs.push({
      name: `short-${i + 1}` as OutputName,
      composition: 'WalkVertical',
      width: 1080,
      height: 1920,
      file: `${ep.id}-short-${i + 1}${sfx}.mp4`,
      scenes: ids,
      seconds,
      title: sh.title,
      purpose: sh.purpose,
      props: { ...base, scenes: ids.map((id) => mine.get(id)!), headline: sh.hook, endCard: 'Full tutorial on the channel' },
    });
  });

  // Thumbnail: the screen of the result (the last successful step), with the big text.
  const last = [...rec.steps].reverse().find((x) => x.ok && x.action !== 'manual');
  const thumbnail: ThumbnailProps = {
    ...base,
    text: s.thumbnailText,
    shot: last ? { file: last.shot, width: rec.width, height: rec.height, url: last.url, focus: last.box } : undefined,
  };
  return { episodeId: ep.id, createdAt: new Date().toISOString(), fps: FPS, outputs, thumbnail, chapters: chapterList(scenes), warnings, ...(fits.length ? { fit: fits } : {}) };
}

/** Put the recording and its stills where the renderer serves files from (the audio is written there already). */
/** Copy src over dest unless dest is already the same file (size and modification time). */
function stage(src: string, dest: string) {
  if (!existsSync(src)) return;
  if (existsSync(dest)) {
    const a = statSync(src);
    const b = statSync(dest);
    if (a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) < 1000) return;
  }
  copyFileSync(src, dest);
  utimesSync(dest, statSync(src).atime, statSync(src).mtime);
}

/** Put the recording and step shots where the renderer reads them, replacing older copies (a re-record must reach the render). */
export function stageAssets(rec: Recording, recDir: string, workDir: string) {
  stage(path.join(recDir, rec.video), path.join(workDir, 'recording.mp4'));
  for (const st of rec.steps) stage(path.join(recDir, st.shot), path.join(workDir, st.shot));
}

/**
 * Subtitles (SRT) of one output, from the same word timings as its burned-in captions and its audio
 * (a scene cut to fewer sentences has fewer words here too).
 */
export function subtitlesFor(o: EditOutput): string {
  const p = o.props as WalkthroughProps;
  const ts = (x: number) => {
    const ms = Math.max(0, Math.round(x * 1000));
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const sec = Math.floor((ms % 60000) / 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
  };
  const cues: string[] = [];
  let t0 = (p.opening?.durationInFrames ?? 0) / FPS;
  for (const sc of p.scenes) {
    const end = t0 + sc.durationInFrames / FPS;
    const chunks = captionChunks(sc.words, o.width > o.height ? 42 : 28);
    for (const [k, ch] of chunks.entries()) {
      const a = t0 + ch[0].s / FPS;
      // Ends a moment after its last word, never past the next caption's start.
      const next = chunks[k + 1] ? t0 + chunks[k + 1][0].s / FPS : end;
      const b = Math.min(next, t0 + ch[ch.length - 1].e / FPS + 0.2);
      cues.push(`${cues.length + 1}\n${ts(a)} --> ${ts(b)}\n${ch.map((w) => w.w).join(' ')}\n`);
    }
    t0 = end;
  }
  return cues.join('\n');
}

export function saveEdit(workDir: string, edit: EditData, name = 'edit.json') {
  writeFileSync(path.join(workDir, name), JSON.stringify(edit, null, 2));
}
export function loadEdit(workDir: string, name = 'edit.json'): EditData {
  return JSON.parse(readFileSync(path.join(workDir, name), 'utf8')) as EditData;
}

/**
 * Render outputs of an edit. Reads only files in workDir (recording, audio, stills): it makes no
 * model calls, so retrying one output costs nothing but CPU.
 */
export async function renderEdit(edit: EditData, workDir: string, outDir: string, opts: { only?: string[]; force?: boolean; thumbnail?: boolean } = {}) {
  mkdirSync(outDir, { recursive: true });
  const browserExecutable = process.env.REMOTION_BROWSER || null;
  if (!browserExecutable) await ensureBrowser();
  log('render: bundling Remotion project');
  const serveUrl = await bundle({ entryPoint: path.join(ROOT, 'remotion/index.ts'), publicDir: workDir });
  const concurrency = Number(process.env.RENDER_CONCURRENCY) || Math.max(1, Math.min(os.cpus().length - 2, 8));
  const common = { serveUrl, browserExecutable, chromiumOptions: { gl: (process.env.REMOTION_GL ?? 'swangle') as 'swangle' } };
  const done: { name: string; file: string; seconds: number; renderSeconds: number; skipped?: boolean }[] = [];
  for (const o of edit.outputs) {
    if (opts.only?.length && !opts.only.includes(o.name)) continue;
    const outputLocation = path.join(outDir, o.file);
    // Reuse a finished output only if it was rendered from this exact edit (a stopped render or an
    // older script leaves a file behind that must not pass as current).
    const stamp = `${outputLocation}.edit`;
    const staged = path.join(workDir, 'recording.mp4');
    const media = existsSync(staged) ? `${statSync(staged).size}:${Math.round(statSync(staged).mtimeMs)}` : '';
    const fingerprint = createHash('sha256').update(JSON.stringify(o) + media).digest('hex').slice(0, 16);
    if (!opts.force && existsSync(outputLocation) && existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === fingerprint) {
      done.push({ name: o.name, file: outputLocation, seconds: o.seconds, renderSeconds: 0, skipped: true });
      continue;
    }
    const inputProps = o.props as unknown as Record<string, unknown>;
    const composition = await selectComposition({ ...common, id: o.composition, inputProps });
    const started = Date.now();
    let lastPct = -1;
    await renderMedia({
      ...common,
      composition,
      inputProps,
      codec: 'h264',
      crf: 20,
      x264Preset: 'veryfast',
      audioCodec: 'aac',
      audioBitrate: '192k',
      outputLocation,
      concurrency,
      onProgress: ({ progress }) => {
        const pct = Math.floor(progress * 10) * 10;
        if (pct !== lastPct) {
          lastPct = pct;
          log(`render ${o.name}: ${pct}%`);
        }
      },
    });
    writeFileSync(stamp, fingerprint);
    writeFileSync(outputLocation.replace(/\.mp4$/, '.srt'), subtitlesFor(o));
    const renderSeconds = Math.round((Date.now() - started) / 1000);
    log(`render ${o.name} done in ${renderSeconds}s (${(composition.durationInFrames / FPS).toFixed(1)}s video, ${composition.width}x${composition.height})`);
    done.push({ name: o.name, file: outputLocation, seconds: composition.durationInFrames / FPS, renderSeconds });
  }
  let thumbnail: string | undefined;
  if (opts.thumbnail !== false && !opts.only?.length) {
    thumbnail = path.join(outDir, `${edit.episodeId}-thumbnail.jpg`);
    const thumbProps = edit.thumbnail as unknown as Record<string, unknown>;
    const thumbComp = await selectComposition({ ...common, id: 'Thumbnail', inputProps: thumbProps });
    await renderStill({ ...common, composition: thumbComp, inputProps: thumbProps, output: thumbnail, imageFormat: 'jpeg', jpegQuality: 90 });
  }
  return { outputs: done, thumbnail };
}
