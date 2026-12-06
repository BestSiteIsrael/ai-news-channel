import { bundle } from '@remotion/bundler';
import { ensureBrowser, renderMedia, renderStill, selectComposition } from '@remotion/renderer';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadChannel, ROOT } from '../lib/config.ts';
import { domainOf, log } from '../lib/util.ts';
import type { Narration } from '../tts/index.ts';
import type { Episode } from '../types.ts';
import { FPS, type Caption, type EpisodeProps, type SceneData, type ShortProps, type ThumbnailProps } from '../../remotion/types.ts';

/**
 * Sentence timings -> on-screen caption chunks. Long sentences are split into
 * shorter chunks (time shared by character count) so captions never overflow.
 */
export function toCaptions(n: Narration, maxChars = 110): Caption[] {
  const out: Caption[] = [];
  for (const s of n.sentences) {
    const words = s.text.split(' ');
    const chunks: string[] = [];
    let buf = '';
    for (const w of words) {
      if (buf && (buf + ' ' + w).length > maxChars) {
        chunks.push(buf);
        buf = w;
      } else buf = buf ? `${buf} ${w}` : w;
    }
    if (buf) chunks.push(buf);
    // Avoid a dangling one- or two-word last chunk.
    if (chunks.length > 1 && chunks[chunks.length - 1].split(' ').length <= 2) {
      const tail = chunks.pop()!;
      chunks[chunks.length - 1] += ` ${tail}`;
    }
    const total = chunks.reduce((a, c) => a + c.length, 0);
    let t = s.start;
    for (const c of chunks) {
      const d = ((s.end - s.start) * c.length) / total;
      out.push({ text: c, startFrame: Math.round(t * FPS), endFrame: Math.round((t + d) * FPS) });
      t += d;
    }
  }
  return out;
}

const frames = (n: Narration) => Math.ceil(n.duration * FPS);

const shortDate = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export function buildRenderProps(ep: Episode, narrations: Narration[]) {
  const ch = loadChannel();
  const byId = new Map(narrations.map((n) => [n.id, n]));
  const get = (id: string) => {
    const n = byId.get(id);
    if (!n) throw new Error(`missing narration ${id}`);
    return n;
  };
  const dateLabel = shortDate(`${ep.date}T12:00:00Z`);
  const segs = ep.script.segments;

  const scenes: SceneData[] = [
    { kind: 'intro', audio: 'intro.wav', durationInFrames: frames(get('intro')), captions: toCaptions(get('intro')), levels: get('intro').levels, teasers: segs.map((s) => s.heading) },
    ...segs.map((s, i): SceneData => {
      const story = ep.stories.find((x) => x.id === s.storyId)!;
      const n = get(`seg-${i}`);
      return {
        kind: 'story',
        audio: `seg-${i}.wav`,
        durationInFrames: frames(n),
        captions: toCaptions(n),
        levels: n.levels,
        heading: s.heading,
        keyPoints: s.keyPoints,
        whyItMatters: s.whyItMatters,
        sourceLabel: `${domainOf(story.url)} · ${shortDate(story.publishedAt)}`,
        index: i + 1,
        total: segs.length,
      };
    }),
    { kind: 'outro', audio: 'outro.wav', durationInFrames: frames(get('outro')), captions: toCaptions(get('outro')), levels: get('outro').levels },
  ];

  const episode: EpisodeProps = { channelName: ch.name, hostName: ch.hostName, tagline: ch.tagline, dateLabel, brand: ch.brand, scenes };

  const shorts: ShortProps[] = ep.script.shorts.map((sh, i) => {
    const story = ep.stories.find((x) => x.id === sh.storyId)!;
    const n = get(`short-${i}`);
    return {
      channelName: ch.name,
      hostName: ch.hostName,
      brand: ch.brand,
      hook: sh.hook,
      keyPoints: sh.keyPoints,
      sourceLabel: `Source: ${domainOf(story.url)}`,
      audio: `short-${i}.wav`,
      durationInFrames: frames(n),
      captions: toCaptions(n, 58),
      levels: n.levels,
    };
  });

  const thumbnail: ThumbnailProps = { channelName: ch.name, brand: ch.brand, text: ep.script.thumbnailText, dateLabel };
  return { episode, shorts, thumbnail };
}

export async function renderEpisode(ep: Episode, narrations: Narration[], workDir: string, outDir: string) {
  mkdirSync(outDir, { recursive: true });
  const props = buildRenderProps(ep, narrations);
  const browserExecutable = process.env.REMOTION_BROWSER || null;
  if (!browserExecutable) await ensureBrowser();

  log('render: bundling Remotion project');
  const serveUrl = await bundle({ entryPoint: path.join(ROOT, 'remotion/index.ts'), publicDir: workDir });
  const concurrency = Math.max(1, Math.min(os.cpus().length, 8));
  const common = { serveUrl, browserExecutable, chromiumOptions: { gl: 'swangle' as const } };

  const renderVideo = async (id: 'Episode' | 'Short', inputProps: Record<string, unknown>, outputLocation: string) => {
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

  const longVideo = path.join(outDir, `${ep.id}-episode.mp4`);
  await renderVideo('Episode', props.episode as unknown as Record<string, unknown>, longVideo);

  const shorts: string[] = [];
  for (let i = 0; i < props.shorts.length; i++) {
    const file = path.join(outDir, `${ep.id}-short-${i + 1}.mp4`);
    await renderVideo('Short', props.shorts[i] as unknown as Record<string, unknown>, file);
    shorts.push(file);
  }

  const thumbnail = path.join(outDir, `${ep.id}-thumbnail.jpg`);
  const thumbProps = props.thumbnail as unknown as Record<string, unknown>;
  const thumbComp = await selectComposition({ ...common, id: 'Thumbnail', inputProps: thumbProps });
  await renderStill({ ...common, composition: thumbComp, inputProps: thumbProps, output: thumbnail, imageFormat: 'jpeg', jpegQuality: 90 });
  log(`render: thumbnail -> ${thumbnail}`);

  return { longVideo, shorts, thumbnail };
}
