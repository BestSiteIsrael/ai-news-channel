import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { cameraAt, planClip } from '../../remotion/walk.ts';
import { FPS, type WalkScene } from '../../remotion/types.ts';
import { LAYOUT } from '../render/activity.ts';
import type { EditOutput } from '../render/walk.ts';

/**
 * Action sync measured on the final file (no model calls). A cue found in the script is not proof:
 * for every click and typed entry this finds, in the exported video itself,
 *  - when the scene's voice actually plays (its audio located in the file's sound track), and so when
 *    the cue word is heard, and
 *  - when the recorded page's response to the action (the pixels the action changed) appears on screen,
 * and checks that the response shows when the word is said.
 */

const FF = ffmpegPath as unknown as string;
/** Screen area of each layout in the exported frame (see remotion/Walkthrough.tsx and WalkVertical.tsx). */
const AREA = { landscape: { x: 134.4, y: 24, w: 1651.2, h: 928.8 }, portrait: { x: 30, y: 300, w: 1020, h: 1172 } };

export type ClickTiming = { scene: string; kind: string; label: string; cueAt?: number; shownAt?: number; delta?: number; ok: boolean; note?: string };
export type ClickSync = { checked: number; inSync: number; unverified: number; timings: ClickTiming[] };

function pcm(file: string, rate = 8000): Int16Array {
  const r = spawnSync(FF, ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'], { maxBuffer: 2 ** 30 });
  const b = r.stdout as Buffer;
  return new Int16Array(b.buffer, b.byteOffset, Math.floor(b.length / 2));
}
/** Loudness every 10 ms. */
function envelope(x: Int16Array, rate = 8000): Float32Array {
  const hop = rate / 100;
  const out = new Float32Array(Math.floor(x.length / hop));
  for (let i = 0; i < out.length; i++) {
    let s = 0;
    for (let k = 0; k < hop; k++) s += Math.abs(x[i * hop + k]);
    out[i] = s / hop;
  }
  return out;
}
/** Where (10 ms steps) the scene's audio best lines up with the file's, near the expected start. */
function locate(file: Float32Array, scene: Float32Array, expected: number, search = 100): { at: number; corr: number } {
  const n = Math.min(scene.length, 800);
  let best = { at: expected, corr: -1 };
  let ms = 0;
  for (let k = 0; k < n; k++) ms += scene[k];
  ms /= n;
  for (let lag = expected - search; lag <= expected + search; lag++) {
    if (lag < 0 || lag + n > file.length) continue;
    let mf = 0;
    for (let k = 0; k < n; k++) mf += file[lag + k];
    mf /= n;
    let num = 0;
    let da = 0;
    let db = 0;
    for (let k = 0; k < n; k++) {
      const a = scene[k] - ms;
      const b = file[lag + k] - mf;
      num += a * b;
      da += a * a;
      db += b * b;
    }
    const c = num / Math.sqrt(da * db + 1e-9);
    if (c > best.corr) best = { at: lag, corr: c };
  }
  return best;
}

function grayFrames(file: string, from: number, seconds: number, crop: string, w: number, h: number, fps: number): Uint8Array[] {
  const r = spawnSync(FF, ['-v', 'error', '-ss', from.toFixed(3), '-t', seconds.toFixed(3), '-i', file, '-an', '-vf', `${crop}fps=${fps},scale=${w}:${h}:flags=area,format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 2 ** 30 });
  const b = r.stdout as Buffer;
  const out: Uint8Array[] = [];
  for (let i = 0; i + w * h <= b.length; i += w * h) out.push(new Uint8Array(b.buffer, b.byteOffset + i, w * h));
  return out;
}
const srcFrame = (video: string, t: number) => grayFrames(video, Math.max(0, t), 0.04, '', 960, 540, 25)[0];

/** Check every click / typed entry of one exported output. */
export function verifyClicks(file: string, o: EditOutput, workDir: string): ClickSync {
  const portrait = o.height > o.width;
  const area = portrait ? AREA.portrait : AREA.landscape;
  const layout = portrait ? LAYOUT.portrait : LAYOUT.landscape;
  const video = path.join(workDir, 'recording.mp4');
  const props = o.props as { scenes: WalkScene[]; opening?: { durationInFrames: number } };
  const fileEnv = envelope(pcm(file));
  const timings: ClickTiming[] = [];
  let start = (props.opening?.durationInFrames ?? 0) / FPS;
  for (const sc of props.scenes) {
    const dur = sc.durationInFrames / FPS;
    const sceneStart = start;
    start += dur;
    if (sc.visual.kind !== 'rec') continue;
    const clip = sc.visual.clip;
    const acts = clip.events.filter((e) => (e.kind === 'click' || e.kind === 'type') && !e.auto);
    if (!acts.length) continue;
    // 1. When the scene's voice really plays in the file.
    const audioFile = path.join(workDir, sc.audio);
    const loc = existsSync(audioFile) ? locate(fileEnv, envelope(pcm(audioFile)), Math.round(sceneStart * 100)) : { at: Math.round(sceneStart * 100), corr: 0 };
    const voiceStart = loc.at / 100;
    const { pieces, events } = planClip(clip, dur);
    // Heard times of the scene's actions: each action is judged only between its neighbours, so the
    // next click's own change is never mistaken for this one's.
    const heard = acts.map((x) => (x.cue === undefined ? undefined : voiceStart + x.cue));
    for (const [j, e] of acts.entries()) {
      const t: ClickTiming = { scene: sc.title, kind: e.kind, label: (e.label ?? '').slice(0, 40), ok: false };
      timings.push(t);
      if (e.cue === undefined) {
        t.note = 'the narration never says it';
        continue;
      }
      if (loc.corr < 0.5) {
        t.note = `scene voice not found in the file's audio (correlation ${loc.corr.toFixed(2)})`;
        continue;
      }
      t.cueAt = round2(voiceStart + e.cue);
      // 2. What the action changed on the recorded page: before vs. its strongest effect within 2 s.
      const pre = srcFrame(video, e.src - 0.15);
      let post: Uint8Array | undefined;
      let most = 0;
      for (let d = 0.3; d <= 2.01; d += 0.3) {
        const f = srcFrame(video, e.src + d);
        if (!f || !pre) continue;
        let n = 0;
        for (let i = 0; i < f.length; i++) if (Math.abs(f[i] - pre[i]) > 30) n++;
        if (n > most) {
          most = n;
          post = f;
        }
      }
      if (!pre || !post || most < 150) {
        t.note = 'no visible change on the page to time (checked by cue only)';
        t.ok = true;
        continue;
      }
      const pts: { x: number; y: number; a: number; b: number }[] = [];
      const stride = Math.max(1, Math.floor(most / 1500));
      let seen = 0;
      for (let i = 0; i < post.length; i++) {
        if (Math.abs(post[i] - pre[i]) <= 30) continue;
        if (seen++ % stride) continue;
        pts.push({ x: ((i % 960) + 0.5) * 2, y: (Math.floor(i / 960) + 0.5) * 2, a: pre[i], b: post[i] });
      }
      // 3. When that change appears in the exported frames: inside this scene (after its fade-in), 30 fps.
      //    Each frame scores -1 (looks like before the action) .. +1 (looks like after); the effect is
      //    shown when the score crosses halfway from its level before to its level after.
      const prevHeard = heard.slice(0, j).filter((x): x is number => x !== undefined).pop();
      const nextHeard = heard.slice(j + 1).find((x): x is number => x !== undefined);
      const from = Math.max(sceneStart + 0.3, t.cueAt - 3, prevHeard !== undefined ? prevHeard + 0.6 : -Infinity);
      const to = Math.min(sceneStart + dur - 0.05, t.cueAt + 3.5, nextHeard ?? Infinity);
      const W = Math.round(area.w / 2);
      const H = Math.round(area.h / 2);
      const frames = to > from + 0.5 ? grayFrames(file, from, to - from, `crop=${Math.round(area.w)}:${Math.round(area.h)}:${Math.round(area.x)}:${Math.round(area.y)},`, W, H, 30) : [];
      const score: { t: number; r: number }[] = [];
      for (let k = 0; k < frames.length; k++) {
        const ft = from + k / 30;
        const cam = cameraAt(events, ft - sceneStart, layout.view, layout.zoomBoost, layout.restZoom);
        const S = (area.w / layout.view.w) * cam.scale;
        let dPre = 0;
        let dPost = 0;
        let vis = 0;
        for (const p of pts) {
          const ox = (S * (p.x - cam.cx) + area.w / 2) / 2;
          const oy = (S * (p.y - cam.cy) + area.h / 2) / 2;
          if (ox < 0 || oy < 0 || ox >= W || oy >= H) continue;
          const v = frames[k][Math.floor(oy) * W + Math.floor(ox)];
          dPre += Math.abs(v - p.a);
          dPost += Math.abs(v - p.b);
          vis++;
        }
        if (vis >= 20) score.push({ t: ft, r: (dPre - dPost) / (dPre + dPost + 1e-9) });
      }
      const med = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)] ?? 0;
      // Level before the action: the frames just before the word. When the scene opens on the action
      // there are none, and the effect must then look clearly like "after" on its own (>= 0.25).
      const cueAt = t.cueAt;
      const before = score.filter((x) => x.t < cueAt - 0.1 && x.t >= cueAt - 1.5).map((x) => x.r);
      const assumed = before.length < 4;
      const lo = assumed ? -1 : med(before);
      const from0 = score.findIndex((x) => x.t >= cueAt - 0.8);
      const run = (k: number) => med(score.slice(k, k + 5).map((x) => x.r));
      let hi = -Infinity;
      for (let k = Math.max(0, from0); from0 >= 0 && k + 5 <= score.length; k++) hi = Math.max(hi, med(score.slice(k, k + 10).map((x) => x.r)));
      if (score.length >= 8 && from0 >= 0 && hi - lo > 0.15 && (!assumed || hi >= 0.25)) {
        const mid = assumed ? Math.max(0.2, Math.min(hi - 0.1, 0.25)) : (lo + hi) / 2;
        // The first moment after the word (or just before it) that stays on the "after" side.
        for (let k = from0; k + 5 <= score.length; k++)
          if (run(k) >= mid) {
            t.shownAt = round2(score[k].t);
            break;
          }
      }
      void pieces;
      if (process.env.CLICKSYNC_DEBUG) console.error(`[clicksync] ${sc.title} ${e.label} src ${e.src.toFixed(2)} cue ${t.cueAt} pts ${pts.length} most ${most} window ${from.toFixed(2)}-${to.toFixed(2)} scores ${score.map((x) => `${x.t.toFixed(2)}:${x.r.toFixed(2)}`).filter((_, i) => i % 3 === 0).join(' ')}`);
      if (t.shownAt === undefined) {
        t.note = 'the action’s effect was not found on screen near the cue';
        continue;
      }
      t.delta = round2(t.shownAt - t.cueAt);
      // The click lands just before the word (0.35 s); the page answers a moment later. Typing takes longer.
      const late = e.kind === 'type' ? 3.0 : 1.6;
      t.ok = t.delta >= -0.8 && t.delta <= late;
      if (!t.ok) t.note = t.delta < 0 ? `shown ${(-t.delta).toFixed(2)}s before the word` : `shown ${t.delta.toFixed(2)}s after the word`;
    }
  }
  return { checked: timings.length, inSync: timings.filter((x) => x.ok && x.shownAt !== undefined).length, unverified: timings.filter((x) => x.ok && x.shownAt === undefined).length, timings };
}

const round2 = (x: number) => Math.round(x * 100) / 100;
