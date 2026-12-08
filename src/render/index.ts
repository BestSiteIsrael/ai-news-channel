import { bundle } from '@remotion/bundler';
import { ensureBrowser, renderMedia, renderStill, selectComposition } from '@remotion/renderer';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadChannel, ROOT } from '../lib/config.ts';
import { log } from '../lib/util.ts';
import type { Narration } from '../tts/index.ts';
import type { Episode, Visual } from '../types.ts';
import type { Capture } from '../visuals/capture.ts';
import { FPS, type SceneVisual, type ThumbnailProps, type TipShortProps, type TutorialProps, type TutorialScene, type WordT } from '../../remotion/types.ts';

const frames = (n: Narration) => Math.ceil(n.duration * FPS);
const toWords = (n: Narration): WordT[] => n.words.map((w) => ({ w: w.w, s: Math.round(w.start * FPS), e: Math.round(w.end * FPS) }));

/** Turns a script visual into what the template draws, using the captured screenshots. */
export function resolveVisual(v: Visual, captures: Capture[], fallbackText: string, phone = false): SceneVisual {
  if (v.kind === 'code') return v;
  if (v.kind === 'card') return { kind: 'card', text: v.text || fallbackText };
  if (v.kind !== 'page') return { kind: 'card', text: fallbackText };
  const cap = captures.find((c) => c.pageId === v.pageId && c.ok) ?? captures.find((c) => c.ok);
  if (!cap) return { kind: 'card', text: fallbackText };
  const same = cap.pageId === v.pageId;
  if (phone && cap.mobile && same) {
    const m = cap.mobile;
    return { kind: 'page', shot: { file: m.file, width: m.width, height: m.height, url: cap.url, focus: v.focus ? m.focus[v.focus] : undefined } };
  }
  const focus = same && v.focus ? cap.focus[v.focus] : undefined;
  return { kind: 'page', shot: { file: cap.file, width: cap.width, height: cap.height, url: cap.url, focus } };
}

/** YouTube chapters: first at 0:00, each at least 10 seconds long (short scenes merge into the previous chapter). */
export function chapterList(scenes: { title: string; label?: string; role: string; durationInFrames: number }[]): string[] {
  const chapters: { start: number; dur: number; label: string }[] = [];
  let t = 0;
  for (const sc of scenes) {
    const sec = t / FPS;
    const dur = sc.durationInFrames / FPS;
    const label = sc.role === 'hook' ? 'Intro' : sc.label ? `${sc.label}: ${sc.title}` : sc.title;
    const prev = chapters[chapters.length - 1];
    if (prev && (dur < 10 || prev.dur < 10)) prev.dur += dur;
    else chapters.push({ start: sec, dur, label });
    t += sc.durationInFrames;
  }
  const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  return chapters.length >= 3 ? chapters.map((c) => `${fmt(c.start)} ${c.label}`) : [];
}

export function buildRenderProps(ep: Episode, narrations: Narration[], captures: Capture[]) {
  const ch = loadChannel();
  const get = (id: string) => {
    const n = narrations.find((x) => x.id === id);
    if (!n) throw new Error(`missing narration ${id}`);
    return n;
  };
  const s = ep.script;
  const scenes: TutorialScene[] = s.scenes.map((sc) => {
    const n = get(sc.id);
    return {
      role: sc.role as TutorialScene["role"],
      title: sc.title,
      label: sc.label || undefined,
      bullets: sc.bullets,
      audio: `${sc.id}.wav`,
      durationInFrames: frames(n),
      words: toWords(n),
      levels: n.levels,
      visual: resolveVisual(sc.visual, captures, sc.title),
    };
  });
  const tutorial: TutorialProps = { channelName: ch.name, brand: ch.brand, topic: s.topic, scenes };

  const shorts: TipShortProps[] = s.shorts.map((sh) => {
    const n = get(sh.id);
    return {
      channelName: ch.name,
      brand: ch.brand,
      hook: sh.hook,
      audio: `${sh.id}.wav`,
      durationInFrames: frames(n),
      words: toWords(n),
      levels: n.levels,
      visual: resolveVisual(sh.visual, captures, sh.hook, true),
    };
  });

  // Thumbnail: a focused screenshot from a step, else any page.
  const best =
    scenes.find((x) => x.visual.kind === 'page' && x.visual.shot.focus && x.role === 'step') ??
    scenes.find((x) => x.visual.kind === 'page' && x.visual.shot.focus) ??
    scenes.find((x) => x.visual.kind === 'page');
  const thumbnail: ThumbnailProps = {
    channelName: ch.name,
    brand: ch.brand,
    text: s.thumbnailText,
    topic: s.topic,
    shot: best?.visual.kind === 'page' ? best.visual.shot : undefined,
  };
  return { tutorial, shorts, thumbnail, chapters: chapterList(scenes) };
}

export async function renderEpisode(ep: Episode, narrations: Narration[], captures: Capture[], workDir: string, outDir: string) {
  mkdirSync(outDir, { recursive: true });
  const props = buildRenderProps(ep, narrations, captures);
  const browserExecutable = process.env.REMOTION_BROWSER || null;
  if (!browserExecutable) await ensureBrowser();

  log('render: bundling Remotion project');
  const serveUrl = await bundle({ entryPoint: path.join(ROOT, 'remotion/index.ts'), publicDir: workDir });
  const concurrency = Math.max(1, Math.min(os.cpus().length, 8));
  const common = { serveUrl, browserExecutable, chromiumOptions: { gl: 'swangle' as const } };

  const renderVideo = async (id: 'Tutorial' | 'TipShort', inputProps: Record<string, unknown>, outputLocation: string) => {
    const composition = await selectComposition({ ...common, id, inputProps });
    const started = Date.now();
    let last = -1;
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
        if (pct !== last) {
          last = pct;
          log(`render ${path.basename(outputLocation)}: ${pct}%`);
        }
      },
    });
    log(`render ${path.basename(outputLocation)} done in ${Math.round((Date.now() - started) / 1000)}s (${(composition.durationInFrames / FPS).toFixed(1)}s video)`);
  };

  const longVideo = path.join(outDir, `${ep.id}-tutorial.mp4`);
  await renderVideo('Tutorial', props.tutorial as unknown as Record<string, unknown>, longVideo);
  const shorts: string[] = [];
  for (let i = 0; i < props.shorts.length; i++) {
    const file = path.join(outDir, `${ep.id}-short-${i + 1}.mp4`);
    await renderVideo('TipShort', props.shorts[i] as unknown as Record<string, unknown>, file);
    shorts.push(file);
  }
  const thumbnail = path.join(outDir, `${ep.id}-thumbnail.jpg`);
  const thumbProps = props.thumbnail as unknown as Record<string, unknown>;
  const thumbComp = await selectComposition({ ...common, id: 'Thumbnail', inputProps: thumbProps });
  await renderStill({ ...common, composition: thumbComp, inputProps: thumbProps, output: thumbnail, imageFormat: 'jpeg', jpegQuality: 90 });
  log(`render: thumbnail -> ${thumbnail}`);
  return { longVideo, shorts, thumbnail, chapters: props.chapters };
}
