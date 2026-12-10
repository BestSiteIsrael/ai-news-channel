import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { ROOT } from './lib/config.ts';
import type { EditData, EditOutput } from './render/walk.ts';
import { planClip } from '../remotion/walk.ts';
import { FPS, type VerticalProps, type WalkthroughProps } from '../remotion/types.ts';

/** Checks on rendered files: format, length, audio, caption timing, frames at the clicks. No model calls. */

const FF = ffmpegPath as unknown as string;
const ff = (args: string[]) => spawnSync(FF, ['-hide_banner', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

export type Probe = { width: number; height: number; duration: number; fps: number; videoCodec: string; audio: boolean; audioCodec?: string; sampleRate?: number; meanDb?: number; maxDb?: number; silentSeconds: number };

export function probe(file: string): Probe {
  const info = ff(['-i', file]).stderr;
  const dur = info.match(/Duration: (\d+):(\d+):([\d.]+)/);
  const v = info.match(/Video: (\w+)[^\n]*?, (\d{3,5})x(\d{3,5})[^\n]*?, ([\d.]+) fps/);
  const a = info.match(/Audio: (\w+)[^\n]*?, (\d+) Hz/);
  const vol = ff(['-i', file, '-vn', '-af', 'volumedetect,silencedetect=n=-45dB:d=1.5', '-f', 'null', '-']).stderr;
  const silent = [...vol.matchAll(/silence_duration: ([\d.]+)/g)].reduce((x, m) => x + Number(m[1]), 0);
  return {
    width: Number(v?.[2] ?? 0),
    height: Number(v?.[3] ?? 0),
    duration: dur ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : 0,
    fps: Number(v?.[4] ?? 0),
    videoCodec: v?.[1] ?? '',
    audio: Boolean(a),
    audioCodec: a?.[1],
    sampleRate: a ? Number(a[2]) : undefined,
    meanDb: Number(vol.match(/mean_volume: (-?[\d.]+)/)?.[1] ?? NaN),
    maxDb: Number(vol.match(/max_volume: (-?[\d.]+)/)?.[1] ?? NaN),
    silentSeconds: Math.round(silent * 10) / 10,
  };
}

const props = (o: EditOutput) => o.props as WalkthroughProps | VerticalProps;
const openingSeconds = (o: EditOutput) => (props(o).opening?.durationInFrames ?? 0) / FPS;

/** When each caption word appears in the output (seconds from the start of the file). */
export function expectedWords(o: EditOutput): { w: string; t: number }[] {
  const out: { w: string; t: number }[] = [];
  let t0 = openingSeconds(o);
  for (const sc of props(o).scenes) {
    for (const w of sc.words) out.push({ w: w.w, t: t0 + w.s / FPS });
    t0 += sc.durationInFrames / FPS;
  }
  return out;
}

/** Re-transcribe the rendered audio and measure how far each caption word is from when it is heard. */
export function captionTiming(file: string, o: EditOutput, workDir: string) {
  mkdirSync(workDir, { recursive: true });
  const wav = path.join(workDir, `${o.name}.check.wav`);
  execFileSync(FF, ['-y', '-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000', wav]);
  const exp = path.join(workDir, `${o.name}.expected.json`);
  writeFileSync(exp, JSON.stringify({ words: expectedWords(o) }));
  const py = process.env.PYTHON ?? 'python3';
  const r = spawnSync(py, [path.join(ROOT, 'tools/caption_check.py'), wav, exp], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`caption check failed: ${r.stderr.slice(-400)}`);
  return JSON.parse(r.stdout.trim().split('\n').pop()!) as { matched: number; expected: number; matchedRatio: number; meanSigned: number; median: number; p95: number; max: number; within150ms: number; within300ms: number };
}

/** Moments worth looking at: each click/type/look, just after it lands (seconds from the start of the file). */
export function actionMoments(o: EditOutput): { t: number; scene: string; kind: string; label: string }[] {
  const res: { t: number; scene: string; kind: string; label: string }[] = [];
  let t0 = openingSeconds(o);
  props(o).scenes.forEach((sc, i) => {
    const dur = sc.durationInFrames / FPS;
    if (sc.visual.kind === 'rec') {
      for (const e of planClip(sc.visual.clip, dur).events) res.push({ t: t0 + e.t + (e.kind === 'look' ? 1.5 : 0.25), scene: `${o.scenes[i] ?? i}`, kind: e.kind, label: sc.title });
    }
    t0 += dur;
  });
  return res;
}

export function grabFrame(file: string, t: number, out: string, width?: number) {
  execFileSync(FF, ['-y', '-v', 'error', '-ss', t.toFixed(3), '-i', file, '-frames:v', '1', ...(width ? ['-vf', `scale=${width}:-2`] : []), out]);
}

/** Mean absolute difference (0-255) between two frames, compared as small grayscale images. */
export function frameDiff(a: string, ta: number, b: string, tb: number): number {
  const grab = (f: string, t: number) =>
    execFileSync(FF, ['-v', 'error', '-ss', t.toFixed(3), '-i', f, '-frames:v', '1', '-vf', 'scale=320:-2,format=gray', '-f', 'rawvideo', 'pipe:1'], { maxBuffer: 8 * 1024 * 1024 });
  const x = grab(a, ta);
  const y = grab(b, tb);
  const n = Math.min(x.length, y.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(x[i] - y[i]);
  return n ? sum / n : 255;
}

/** Cross-correlation lag (seconds) that best aligns b's audio to a's, searched within ±maxLag around `expect`. */
export function audioLag(a: string, b: string, expect: number, maxLag = 1.0): number {
  const pcm = (f: string, ss: number, d: number) => {
    const buf = execFileSync(FF, ['-v', 'error', '-ss', ss.toFixed(3), '-t', d.toFixed(3), '-i', f, '-ac', '1', '-ar', '4000', '-f', 's16le', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 });
    return new Int16Array(buf.buffer, buf.byteOffset, buf.length >> 1);
  };
  const sr = 4000;
  const x = pcm(a, 5, 40);
  const y = pcm(b, 5 + expect - maxLag, 40 + 2 * maxLag);
  let best = { lag: 0, score: -Infinity };
  for (let k = 0; k <= 2 * maxLag * sr; k += 2) {
    let s = 0;
    for (let i = 0; i < x.length; i += 4) s += x[i] * (y[i + k] ?? 0);
    if (s > best.score) best = { lag: k, score: s };
  }
  return expect - maxLag + best.lag / sr;
}

export function loadEditFile(file: string): EditData {
  return JSON.parse(readFileSync(file, 'utf8')) as EditData;
}
