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
import type { Recording } from '../record/types.ts';
import { FPS, type RecClip, type Segment, type ThumbnailProps, type VerticalProps, type WalkScene, type WalkthroughProps, type WordT } from '../../remotion/types.ts';
import { chapterList } from './index.ts';

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * When (seconds into the narration) is the cue said? Finds the cue's words in the spoken words,
 * allowing small differences (the voice may say "dot" for ".", TTS may split words).
 * Returns the start of the first matched word, or undefined.
 */
export function cueTime(words: { w: string; start: number }[], cue: string): number | undefined {
  const c = norm(cue).split(' ').filter(Boolean);
  if (!c.length) return undefined;
  const ws = words.map((w) => norm(w.w));
  let best = { score: 0, i: -1 };
  for (let i = 0; i < ws.length; i++) {
    let score = 0;
    for (let k = 0; k < c.length && i + k < ws.length; k++) if (ws[i + k] === c[k] || (c[k].length > 3 && ws[i + k].startsWith(c[k].slice(0, 4)))) score++;
    if (score > best.score) best = { score, i };
  }
  return best.i >= 0 && best.score >= Math.max(1, Math.ceil(c.length * 0.6)) ? words[best.i].start : undefined;
}

/** The quoted control name in a step note ("Click \"Run\"" -> Run), when the step has no target. */
const labelFromNote = (note: string) => note.match(/["“]([^"”]{2,40})["”]/)?.[1];

const EVENT_KIND: Record<string, RecClip['events'][number]['kind'] | undefined> = { click: 'click', type: 'type', press: 'type', hover: 'hover', scroll: 'scroll', look: 'look' };

export function clipFor(visual: { steps: string[]; cues?: Record<string, string> }, rec: Recording, words: { w: string; start: number }[]): RecClip | undefined {
  const steps = visual.steps.map((id) => rec.steps.find((s) => s.id === id)).filter((s): s is NonNullable<typeof s> => !!s && s.ok);
  if (!steps.length) return undefined;
  // Start on the loaded page, not on the blank screen while it loads.
  const first = steps[0];
  // (a page shown with a dwell scroll starts where the loaded page begins to scroll).
  const loaded = first.tDwell ?? first.tEnd;
  const from = first.action === 'goto' ? Math.max(first.tStart, loaded - 0.4) : first.tStart;
  return {
    video: 'recording.mp4',
    from: Math.max(0, from),
    to: Math.min(rec.duration, steps[steps.length - 1].tEnd),
    events: steps
      .filter((s) => EVENT_KIND[s.action])
      .map((s) => ({
        src: s.tAction,
        kind: EVENT_KIND[s.action]!,
        box: s.box,
        cue: visual.cues?.[s.id] ? cueTime(words, visual.cues[s.id]) : undefined,
        // What the viewer must be able to read at that moment (checked on the phone-size outputs).
        label: s.action === 'type' ? s.text : s.action === 'look' ? s.note : s.target ?? labelFromNote(s.note),
      })),
    blank: rec.blank?.filter(([a, b]) => b > Math.max(0, from) && a < steps[steps.length - 1].tEnd),
  };
}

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
};

export const SHORT_MAX_SECONDS = 89;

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
export function buildEdit(ep: Episode, narrations: Narration[], rec: Recording, opts: { presenter?: Presenter; suffix?: string } = {}): EditData {
  const ch = loadChannel();
  const warnings: string[] = [];
  const get = (id: string) => {
    const n = narrations.find((x) => x.id === id);
    if (!n) throw new Error(`missing narration ${id}`);
    return n;
  };
  const s = ep.script;
  const sceneVisual = (sc: Scene, n: Narration): WalkScene['visual'] => {
    if (sc.visual.kind === 'rec') {
      const clip = clipFor(sc.visual, rec, n.words);
      if (clip) return { kind: 'rec', clip };
    }
    return { kind: 'card', text: sc.visual.kind === 'card' ? sc.visual.text : sc.title };
  };
  const byId = new Map<string, WalkScene>();
  for (const sc of s.scenes) {
    const n = get(sc.id);
    byId.set(sc.id, {
      role: (['hook', 'intro', 'step', 'result', 'tip', 'outro'].includes(sc.role) ? sc.role : 'step') as WalkScene['role'],
      title: sc.title,
      label: sc.label,
      audio: path.basename(n.out),
      durationInFrames: Math.ceil(n.duration * FPS),
      words: toWords(n),
      levels: n.levels,
      visual: sceneVisual(sc, n),
    });
  }
  const allIds = s.scenes.map((x) => x.id);
  const scenes = allIds.map((id) => byId.get(id)!);
  const secs = (id: string) => byId.get(id)!.durationInFrames / FPS;
  const base = { channelName: ch.name, brand: ch.brand, topic: s.topic };
  const sfx = opts.suffix ?? '';
  const tutorialSeconds = allIds.reduce((a, id) => a + secs(id), 0);
  if (tutorialSeconds < 180 || tutorialSeconds > 360) warnings.push(`tutorial is ${tutorialSeconds.toFixed(1)}s (target 180–360s)`);
  const pl = opts.presenter?.landscape ?? {};
  const pp = opts.presenter?.portrait ?? {};

  const outputs: EditOutput[] = [
    { name: 'tutorial-landscape', composition: 'Walkthrough', width: 1920, height: 1080, file: `${ep.id}-tutorial-landscape${sfx}.mp4`, scenes: allIds, seconds: tutorialSeconds, props: { ...base, scenes, ...pl } },
    { name: 'tutorial-portrait', composition: 'WalkVertical', width: 1080, height: 1920, file: `${ep.id}-tutorial-portrait${sfx}.mp4`, scenes: allIds, seconds: tutorialSeconds, props: { ...base, scenes, ...pp } },
  ];

  // Shorts reuse scenes of the tutorial (same footage, same voice): no extra narration is generated.
  s.shorts.slice(0, 2).forEach((sh, i) => {
    const wanted = (sh.sceneIds ?? []).filter((id) => byId.has(id));
    if (!wanted.length) {
      warnings.push(`short ${i + 1} "${sh.title}" has no usable scenes`);
      return;
    }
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
      props: { ...base, scenes: ids.map((id) => byId.get(id)!), headline: sh.hook, endCard: 'Full tutorial on the channel' },
    });
  });

  // Thumbnail: the screen of the result (the last successful step), with the big text.
  const last = [...rec.steps].reverse().find((x) => x.ok && x.action !== 'manual');
  const thumbnail: ThumbnailProps = {
    ...base,
    text: s.thumbnailText,
    shot: last ? { file: last.shot, width: rec.width, height: rec.height, url: last.url, focus: last.box } : undefined,
  };
  return { episodeId: ep.id, createdAt: new Date().toISOString(), fps: FPS, outputs, thumbnail, chapters: chapterList(scenes), warnings };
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
