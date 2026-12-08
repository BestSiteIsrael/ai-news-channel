import { copyFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bundle } from '@remotion/bundler';
import { ensureBrowser, renderMedia, renderStill, selectComposition } from '@remotion/renderer';
import { loadChannel, ROOT } from '../lib/config.ts';
import { log } from '../lib/util.ts';
import type { Narration } from '../tts/index.ts';
import type { Episode, Scene, ShortScript } from '../types.ts';
import type { Recording } from '../record/types.ts';
import { FPS, type RecClip, type ThumbnailProps, type WalkScene, type WalkShortProps, type WalkthroughProps, type WordT } from '../../remotion/types.ts';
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

export function clipFor(visual: { steps: string[]; cues?: Record<string, string> }, rec: Recording, words: { w: string; start: number }[]): RecClip | undefined {
  const steps = visual.steps.map((id) => rec.steps.find((s) => s.id === id)).filter((s): s is NonNullable<typeof s> => !!s && s.ok);
  if (!steps.length) return undefined;
  // Start on the loaded page, not on the blank screen while it loads.
  const first = steps[0];
  const from = first.action === 'goto' ? Math.max(first.tStart, first.tEnd - 0.4) : first.tStart;
  return {
    video: 'recording.mp4',
    from: Math.max(0, from),
    to: Math.min(rec.duration, steps[steps.length - 1].tEnd),
    events: steps
      .filter((s) => s.action !== 'goto' && s.action !== 'wait')
      .map((s) => ({
        src: s.tAction,
        kind: (s.action === 'press' ? 'type' : s.action) as 'click' | 'type' | 'hover' | 'scroll',
        box: s.box,
        cue: visual.cues?.[s.id] ? cueTime(words, visual.cues[s.id]) : undefined,
      })),
  };
}

const toWords = (n: Narration): WordT[] => n.words.map((w) => ({ w: w.w, s: Math.round(w.start * FPS), e: Math.round(w.end * FPS) }));

export function buildWalkProps(ep: Episode, narrations: Narration[], rec: Recording) {
  const ch = loadChannel();
  const get = (id: string) => {
    const n = narrations.find((x) => x.id === id);
    if (!n) throw new Error(`missing narration ${id}`);
    return n;
  };
  const s = ep.script;
  const sceneVisual = (sc: Scene | ShortScript, n: Narration): WalkScene['visual'] => {
    if (sc.visual.kind === 'rec') {
      const clip = clipFor(sc.visual, rec, n.words);
      if (clip) return { kind: 'rec', clip };
    }
    return { kind: 'card', text: sc.visual.kind === 'card' ? sc.visual.text : 'title' in sc ? sc.title : '' };
  };
  const scenes: WalkScene[] = s.scenes.map((sc) => {
    const n = get(sc.id);
    return {
      role: (['hook', 'intro', 'step', 'result', 'tip', 'outro'].includes(sc.role) ? sc.role : 'step') as WalkScene['role'],
      title: sc.title,
      label: sc.label,
      audio: path.basename(n.out),
      durationInFrames: Math.ceil(n.duration * FPS),
      words: toWords(n),
      levels: n.levels,
      visual: sceneVisual(sc, n),
    };
  });
  const tutorial: WalkthroughProps = { channelName: ch.name, brand: ch.brand, topic: s.topic, scenes };
  const shorts: WalkShortProps[] = s.shorts.flatMap((sh) => {
    const n = get(sh.id);
    const v = sh.visual.kind === 'rec' ? clipFor(sh.visual, rec, n.words) : undefined;
    if (!v) return [];
    return [{ channelName: ch.name, brand: ch.brand, hook: sh.hook, audio: path.basename(n.out), durationInFrames: Math.ceil(n.duration * FPS), words: toWords(n), levels: n.levels, clip: v }];
  });
  // Thumbnail: the screen of the result (the last successful step), with the big text.
  const last = [...rec.steps].reverse().find((x) => x.ok);
  const thumbnail: ThumbnailProps = {
    channelName: ch.name,
    brand: ch.brand,
    text: s.thumbnailText,
    topic: s.topic,
    shot: last ? { file: last.shot, width: rec.width, height: rec.height, url: last.url, focus: last.box } : undefined,
  };
  return { tutorial, shorts, thumbnail, chapters: chapterList(scenes) };
}

export async function renderWalkEpisode(ep: Episode, narrations: Narration[], rec: Recording, recDir: string, workDir: string, outDir: string) {
  mkdirSync(outDir, { recursive: true });
  // The renderer serves files from workDir: bring the recording and its stills next to the audio.
  copyFileSync(path.join(recDir, rec.video), path.join(workDir, 'recording.mp4'));
  for (const st of rec.steps) {
    try {
      copyFileSync(path.join(recDir, st.shot), path.join(workDir, st.shot));
    } catch {
      /* missing still is fine */
    }
  }
  const props = buildWalkProps(ep, narrations, rec);
  const browserExecutable = process.env.REMOTION_BROWSER || null;
  if (!browserExecutable) await ensureBrowser();
  log('render: bundling Remotion project');
  const serveUrl = await bundle({ entryPoint: path.join(ROOT, 'remotion/index.ts'), publicDir: workDir });
  const concurrency = Math.max(1, Math.min(os.cpus().length, 8));
  const common = { serveUrl, browserExecutable, chromiumOptions: { gl: 'swangle' as const } };
  const renderVideo = async (id: 'Walkthrough' | 'WalkShort', inputProps: Record<string, unknown>, outputLocation: string) => {
    const composition = await selectComposition({ ...common, id, inputProps });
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
          log(`render ${path.basename(outputLocation)}: ${pct}%`);
        }
      },
    });
    log(`render ${path.basename(outputLocation)} done in ${Math.round((Date.now() - started) / 1000)}s (${(composition.durationInFrames / FPS).toFixed(1)}s video)`);
  };
  const longVideo = path.join(outDir, `${ep.id}-tutorial.mp4`);
  await renderVideo('Walkthrough', props.tutorial as unknown as Record<string, unknown>, longVideo);
  const shorts: string[] = [];
  for (let i = 0; i < props.shorts.length; i++) {
    const file = path.join(outDir, `${ep.id}-short-${i + 1}.mp4`);
    await renderVideo('WalkShort', props.shorts[i] as unknown as Record<string, unknown>, file);
    shorts.push(file);
  }
  const thumbnail = path.join(outDir, `${ep.id}-thumbnail.jpg`);
  const thumbProps = props.thumbnail as unknown as Record<string, unknown>;
  const thumbComp = await selectComposition({ ...common, id: 'Thumbnail', inputProps: thumbProps });
  await renderStill({ ...common, composition: thumbComp, inputProps: thumbProps, output: thumbnail, imageFormat: 'jpeg', jpegQuality: 90 });
  return { longVideo, shorts, thumbnail, chapters: props.chapters };
}
