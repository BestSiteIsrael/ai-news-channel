import { spawnSync } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { cameraAt, planClip, srcAt, SRC_H, SRC_W } from '../../remotion/walk.ts';
import { FPS, type WalkScene } from '../../remotion/types.ts';

/**
 * What the screen recording actually shows over time, measured from its pixels (no model calls).
 * Used to cut repeated frames out of the edit and to predict, before rendering, how long each scene
 * would hold a still screen, so the narration can be fitted to the footage that moves.
 */
export type Frames = { fps: number; w: number; h: number; data: Uint8Array[]; duration: number };

/** Grayscale frames of a video, small enough to keep in memory (320x180 at 10 fps by default). */
export function loadFrames(video: string, fps = 10, w = 320, h = 180): Frames {
  const r = spawnSync(ffmpegPath as unknown as string, ['-v', 'error', '-i', video, '-an', '-vf', `fps=${fps},scale=${w}:${h}:flags=area,format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 2 ** 31 });
  if (r.status !== 0) throw new Error(`could not read frames of ${video}: ${r.stderr?.toString().slice(0, 300)}`);
  const buf = r.stdout as Buffer;
  const size = w * h;
  const data: Uint8Array[] = [];
  for (let i = 0; i + size <= buf.length; i += size) data.push(new Uint8Array(buf.buffer, buf.byteOffset + i, size));
  return { fps, w, h, data, duration: data.length / fps };
}

/** The frame the renderer shows for recording time src: it seeks to frame round(src*30), i.e. the latest small frame at or before that time. */
const frameAt = (fr: Frames, src: number) => fr.data[Math.max(0, Math.min(fr.data.length - 1, Math.floor((Math.round(src * 30) / 30) * fr.fps + 1e-6)))];

/** Share of pixels (whole frame) that differ by more than 16 levels. */
function changedShare(a: Uint8Array, b: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 16) n++;
  return n / a.length;
}

/**
 * Stretches (seconds) where the recording does not visibly change: every frame stays within a small
 * share of pixels of the frame that started the stretch. A ticking counter or a blinking caret stays
 * "frozen" (the same few pixels keep changing); typing, a page response or a chart redrawing does not.
 */
export function frozenSpans(fr: Frames, minSeconds = 1.2, share = 0.0008): [number, number][] {
  const raw: [number, number][] = [];
  let ref = 0;
  for (let i = 1; i <= fr.data.length; i++) {
    const moved = i === fr.data.length || changedShare(fr.data[ref], fr.data[i]) > share;
    if (!moved) continue;
    raw.push([ref, i]);
    ref = i;
  }
  // Slow drift (a counter plus a chart line creeping along) restarts the stretch now and then without
  // anything appearing: back-to-back stretches whose boundary step is that small are one stretch.
  const merged: [number, number][] = [];
  for (const [a, b] of raw) {
    const last = merged[merged.length - 1];
    if (last && last[1] === a && changedShare(fr.data[a - 1], fr.data[Math.min(a, fr.data.length - 1)]) < 0.003 && (last[1] - last[0]) / fr.fps >= 0.5 && (b - a) / fr.fps >= 0.5) last[1] = b;
    else merged.push([a, b]);
  }
  return merged.filter(([a, b]) => (b - a) / fr.fps >= minSeconds).map(([a, b]) => [a / fr.fps, b / fr.fps]);
}

/**
 * The parts of each frozen stretch the edit can drop: a frozen stretch keeps its first `keepHead`
 * seconds (the settled screen after a change, enough to see it) and its last `keepTail` (the moment
 * before the next change); around every action the recording is kept whole.
 */
export function skippable(frozen: [number, number][], protect: [number, number][], keepHead = 0.8, keepTail = 0.4, minCut = 0.4): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of frozen) {
    let parts: [number, number][] = [[a + keepHead, b - keepTail]];
    for (const [p, q] of protect) parts = parts.flatMap(([x, y]) => (q <= x || p >= y ? [[x, y] as [number, number]] : ([[x, p], [q, y]] as [number, number][]).filter(([u, v]) => v > u)));
    out.push(...parts.filter(([x, y]) => y - x >= minCut));
  }
  return out;
}

/** The screen area of an output (pixels of the exported frame) and the recording window it shows at zoom 1. */
export type Layout = { view: { w: number; h: number }; zoomBoost: number; restZoom: number };
export const LAYOUT: Record<'landscape' | 'portrait', Layout> = {
  landscape: { view: { w: SRC_W, h: SRC_H }, zoomBoost: 1, restZoom: 1.3 },
  portrait: { view: { w: 940, h: 1080 }, zoomBoost: 1.2, restZoom: 1.55 },
};

/** The recorded screen as the viewer sees it at one moment: a 160x90 sample of the camera's window. */
function viewSample(fr: Frames, src: number, cam: { scale: number; cx: number; cy: number }, view: Layout['view'], out: Float32Array) {
  const f = frameAt(fr, src);
  const vw = view.w / cam.scale;
  const vh = view.h / cam.scale;
  const x0 = cam.cx - vw / 2;
  const y0 = cam.cy - vh / 2;
  const kx = fr.w / SRC_W;
  const ky = fr.h / SRC_H;
  const GW = 160;
  const GH = 90;
  for (let j = 0; j < GH; j++) {
    const y = Math.min(fr.h - 1, Math.max(0, Math.round((y0 + ((j + 0.5) / GH) * vh) * ky)));
    for (let i = 0; i < GW; i++) {
      const x = Math.min(fr.w - 1, Math.max(0, Math.round((x0 + ((i + 0.5) / GW) * vw) * kx)));
      out[j * GW + i] = f[y * fr.w + x];
    }
  }
}

/** Same threshold as the export gate's freezedetect (n=0.003 of full scale). */
const STILL_DIFF = 0.003 * 255;

/**
 * Predicted still stretches of one scene (seconds into the scene), the way the export gate measures
 * them on the final file: the visible part of the recording, under the planned camera, compared with
 * the frame that started the stretch. A card is still once it has faded in. Scenes fade in, so a still
 * never runs across a scene boundary.
 */
export function sceneStills(scene: Pick<WalkScene, 'durationInFrames' | 'visual'>, fr: Frames | undefined, layout: Layout, dt = 0.1): [number, number][] {
  const dur = scene.durationInFrames / FPS;
  const v = scene.visual;
  if (v.kind !== 'rec') return dur > 0.6 ? [[0.6, dur]] : [];
  if (!fr) return [];
  const { pieces, events } = planClip(v.clip, dur);
  const N = 160 * 90;
  const ref = new Float32Array(N);
  const cur = new Float32Array(N);
  const out: [number, number][] = [];
  let refT = 0.25; // after the scene's fade-in
  const at = (t: number, buf: Float32Array) => viewSample(fr, srcAt(pieces, t), cameraAt(events, t, layout.view, layout.zoomBoost, layout.restZoom), layout.view, buf);
  at(refT, ref);
  for (let t = refT + dt; t <= dur + 1e-6; t += dt) {
    at(t, cur);
    let s = 0;
    for (let i = 0; i < N; i++) s += Math.abs(cur[i] - ref[i]);
    if (s / N > STILL_DIFF) {
      if (t - refT >= 1) out.push([refT, t]);
      refT = t;
      ref.set(cur);
    }
  }
  if (dur - refT >= 1) out.push([refT, dur]);
  return out;
}

export const longestStill = (spans: [number, number][]) => spans.reduce((m, [a, b]) => Math.max(m, b - a), 0);

/**
 * The visible effect of each click / key press: the area of the screen that changed in the moments after
 * it, away from the control itself, and when it first showed. Only effects large enough to matter (and
 * not just the pressed button redrawing) are returned; the editor frames them after the action.
 */
export function actionResponses(fr: Frames, steps: { id: string; ok: boolean; action: string; tAction: number; tEnd: number; box?: { x: number; y: number; w: number; h: number } }[], opt: { level?: number; share?: number } = {}): Map<string, { src: number; box: { x: number; y: number; w: number; h: number } }> {
  const out = new Map<string, { src: number; box: { x: number; y: number; w: number; h: number } }>();
  const kx = SRC_W / fr.w;
  const ky = SRC_H / fr.h;
  for (const s of steps) {
    if (!s.ok || !['click', 'press'].includes(s.action)) continue;
    const pre = frameAt(fr, Math.max(0, s.tAction - 0.15));
    const end = Math.min(s.tEnd, s.tAction + 3);
    // Away from the control: its own redraw (pressed state, icon swap) is not the effect.
    const near = (x: number, y: number) => !!s.box && x * kx > s.box.x - 60 && x * kx < s.box.x + s.box.w + 60 && y * ky > s.box.y - 60 && y * ky < s.box.y + s.box.h + 60;
    let first: number | undefined;
    let bb: { x0: number; y0: number; x1: number; y1: number; n: number; mask: Uint8Array } | undefined;
    for (let t = s.tAction + 0.1; t <= end + 1e-6; t += 0.1) {
      const f = frameAt(fr, t);
      let n = 0;
      let x0 = fr.w;
      let y0 = fr.h;
      let x1 = 0;
      let y1 = 0;
      const mask = new Uint8Array(fr.w * fr.h);
      for (let y = 0; y < fr.h; y++)
        for (let x = 0; x < fr.w; x++) {
          const i = y * fr.w + x;
          if (Math.abs(f[i] - pre[i]) <= (opt.level ?? 12) || near(x, y)) continue;
          n++;
          mask[i] = 1;
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      if (n / (fr.w * fr.h) < (opt.share ?? 0.0015)) continue;
      first ??= t;
      if (!bb || n > bb.n) bb = { x0, y0, x1, y1, n, mask };
    }
    if (first === undefined || !bb) continue;
    // Frame where most of the change is, at most about 360x300 recording pixels: close enough that the
    // screen's text stays readable on a phone (the same zoom a click gets), not the whole changed area.
    const WW = Math.round(360 / kx);
    const WH = Math.round(300 / ky);
    let win = { x: bb.x0, y: bb.y0, n: -1 };
    if (bb.x1 - bb.x0 + 1 > WW || bb.y1 - bb.y0 + 1 > WH) {
      const I = new Int32Array((fr.w + 1) * (fr.h + 1));
      for (let y = 0; y < fr.h; y++) for (let x = 0; x < fr.w; x++) I[(y + 1) * (fr.w + 1) + x + 1] = bb.mask[y * fr.w + x] + I[y * (fr.w + 1) + x + 1] + I[(y + 1) * (fr.w + 1) + x] - I[y * (fr.w + 1) + x];
      const sum = (x: number, y: number) => I[(y + WH) * (fr.w + 1) + x + WW] - I[y * (fr.w + 1) + x + WW] - I[(y + WH) * (fr.w + 1) + x] + I[y * (fr.w + 1) + x];
      for (let y = Math.max(0, bb.y0); y + WH <= fr.h && y <= bb.y1; y += 2) for (let x = Math.max(0, bb.x0); x + WW <= fr.w && x <= bb.x1; x += 2) if (sum(x, y) > win.n) win = { x, y, n: sum(x, y) };
    }
    const box =
      win.n >= 0
        ? { x: win.x * kx, y: win.y * ky, w: WW * kx, h: WH * ky }
        : { x: bb.x0 * kx, y: bb.y0 * ky, w: (bb.x1 - bb.x0 + 1) * kx, h: (bb.y1 - bb.y0 + 1) * ky };
    // Already in view around the control (a small change next to it): the camera does not need to move.
    if (s.box && Math.hypot(box.x + box.w / 2 - (s.box.x + s.box.w / 2), box.y + box.h / 2 - (s.box.y + s.box.h / 2)) < 250 && box.w < 500) continue;
    out.set(s.id, { src: Math.round((first + 0.15) * 100) / 100, box: { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h) } });
  }
  return out;
}
