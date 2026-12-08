/**
 * Pure timing / camera / cursor math for walkthrough scenes (kept separate so it can be unit tested).
 * All times are in seconds. "src" = time in the screen recording, "out" = time in the scene.
 */
import type { Box } from './types';

export const SRC_W = 1920;
export const SRC_H = 1080;

/** A knot of the time map: at scene time `out` the recording shows time `src`. */
export type Knot = { out: number; src: number };

/** One stretch of the scene that plays the recording linearly (rate 0 = frozen frame). */
export type Piece = { outStart: number; outEnd: number; srcStart: number; rate: number };

/**
 * Build the piecewise-linear map from scene time to recording time.
 * Anchors pin a recording moment (a click) to a narration moment (the word that says it).
 * Between anchors the recording plays at a rate between `minRate` and `maxRate`; extra scene
 * time becomes a pause right after the previous action (the screen holds while the voice explains).
 */
export function timeMap(clipFrom: number, clipTo: number, duration: number, anchors: Knot[], maxRate = 2.5): Piece[] {
  const knots: Knot[] = [{ out: 0, src: clipFrom }];
  const sorted = anchors
    .filter((a) => a.src > clipFrom && a.src < clipTo && a.out > 0 && a.out < duration)
    .sort((a, b) => a.out - b.out);
  for (const a of sorted) {
    const prev = knots[knots.length - 1];
    if (a.src <= prev.src + 0.05 || a.out <= prev.out + 0.05) continue; // keep it monotonic
    knots.push(a);
  }
  knots.push({ out: duration, src: clipTo });

  const pieces: Piece[] = [];
  for (let i = 0; i + 1 < knots.length; i++) {
    const a = knots[i];
    const b = knots[i + 1];
    const outSpan = b.out - a.out;
    const srcSpan = Math.max(0, b.src - a.src);
    if (outSpan <= 0) continue;
    if (srcSpan / outSpan > maxRate) {
      // Too much recording for the time: play fast, then jump-cut the rest (keep the end of the span).
      const playSrc = outSpan * maxRate;
      pieces.push({ outStart: a.out, outEnd: b.out, srcStart: b.src - playSrc, rate: maxRate });
    } else if (srcSpan / outSpan >= 1) {
      pieces.push({ outStart: a.out, outEnd: b.out, srcStart: a.src, rate: srcSpan / outSpan });
    } else if (i + 2 === knots.length) {
      // Last stretch with time to spare: play it at 1x, then hold the final screen while the voice finishes.
      const playOut = srcSpan;
      if (playOut > 0.03) pieces.push({ outStart: a.out, outEnd: a.out + playOut, srcStart: a.src, rate: 1 });
      pieces.push({ outStart: a.out + playOut, outEnd: b.out, srcStart: b.src - 0.001, rate: 0 });
    } else {
      // Before an action with time to spare: hold the screen while the voice explains, then play
      // into the action at 1x so the click lands exactly on its words.
      const holdEnd = b.out - srcSpan;
      pieces.push({ outStart: a.out, outEnd: holdEnd, srcStart: a.src, rate: 0 });
      if (srcSpan > 0.03) pieces.push({ outStart: holdEnd, outEnd: b.out, srcStart: a.src, rate: 1 });
    }
  }
  return pieces;
}

/** Recording time shown at scene time t. */
export function srcAt(pieces: Piece[], t: number): number {
  const p = pieces.find((x) => t >= x.outStart && t < x.outEnd) ?? pieces[pieces.length - 1];
  if (!p) return 0;
  return p.srcStart + Math.max(0, Math.min(t, p.outEnd) - p.outStart) * p.rate;
}

/** Scene time when the recording reaches src (first time), or undefined. */
export function outAt(pieces: Piece[], src: number): number | undefined {
  for (const p of pieces) {
    if (p.rate === 0) continue;
    const end = p.srcStart + (p.outEnd - p.outStart) * p.rate;
    if (src >= p.srcStart - 0.02 && src <= end + 0.02) return p.outStart + (src - p.srcStart) / p.rate;
  }
  return undefined;
}

export type CamEvent = { t: number; box: Box; kind: 'click' | 'type' | 'hover' | 'scroll'; hold?: number };

const smooth = (x: number) => {
  const c = Math.max(0, Math.min(1, x));
  return c * c * (3 - 2 * c);
};

/** How strongly the camera is pulled to event e at time t (0..1). */
function pull(e: CamEvent, t: number): number {
  const rise = 0.8;
  const hold = e.hold ?? (e.kind === 'type' ? 2.6 : e.kind === 'scroll' ? 2.4 : 1.6);
  const fall = 0.8;
  const start = e.t - 1.0;
  if (t < start || t > e.t + hold + fall) return 0;
  if (t < start + rise) return smooth((t - start) / rise);
  if (t <= e.t + hold) return 1;
  return 1 - smooth((t - e.t - hold) / fall);
}

export function zoomFor(box: Box): number {
  const z = Math.min((SRC_W * 0.42) / Math.max(box.w, 40), (SRC_H * 0.42) / Math.max(box.h, 24));
  return Math.max(1.35, Math.min(2.0, z));
}

/**
 * Camera (scale + center in recording pixels) at scene time t: Screen Studio-style auto zoom.
 * `view` is the recording area visible at scale 1 (the whole 1920x1080 for the landscape video,
 * a 1080x1080 window for vertical shorts). Between actions the camera rests on the last thing used.
 */
export function cameraAt(events: CamEvent[], t: number, view = { w: SRC_W, h: SRC_H }, zoomBoost = 1, restZoom = 1.18): { scale: number; cx: number; cy: number } {
  let wsum = 0;
  let cx = 0;
  let cy = 0;
  let wmax = 0;
  let z = 1;
  for (const e of events) {
    const w = pull(e, t);
    if (w <= 0) continue;
    wsum += w;
    cx += w * (e.box.x + e.box.w / 2);
    cy += w * (e.box.y + e.box.h / 2);
    if (w > wmax) {
      wmax = w;
      z = Math.min(2.4, zoomFor(e.box) * zoomBoost);
    }
  }
  const prev = [...events].reverse().find((e) => e.t <= t) ?? events[0];
  const home = prev ? { x: prev.box.x + prev.box.w / 2, y: prev.box.y + prev.box.h / 2 } : { x: SRC_W / 2, y: SRC_H / 2 };
  // Between actions the camera rests slightly zoomed in on the last thing used, like a human editor would.
  const rest = events.length ? restZoom : 1;
  let scale = rest;
  if (wsum > 0) {
    cx /= wsum;
    cy /= wsum;
    const k = Math.min(1, wmax);
    scale = rest + (Math.max(z, rest) - rest) * k;
    cx = home.x + (cx - home.x) * k;
    cy = home.y + (cy - home.y) * k;
  } else {
    cx = home.x;
    cy = home.y;
  }
  const hw = view.w / 2 / scale;
  const hh = view.h / 2 / scale;
  cx = Math.max(hw, Math.min(SRC_W - hw, cx));
  cy = Math.max(hh, Math.min(SRC_H - hh, cy));
  return { scale, cx, cy };
}

/** Cursor position (recording pixels) at scene time t: it glides to each target and lands just before the click. */
export function cursorAt(events: CamEvent[], t: number, rest = { x: SRC_W * 0.72, y: SRC_H * 0.7 }): { x: number; y: number; clickAge: number } {
  const targets = events.filter((e) => e.kind !== 'scroll');
  let from = rest;
  let clickAge = Infinity;
  for (const e of targets) {
    const to = { x: e.box.x + e.box.w / 2, y: e.box.y + e.box.h / 2 };
    const travel = 0.75;
    const arrive = e.t - 0.12;
    if (t < arrive - travel) return { ...from, clickAge };
    if (t < arrive) {
      const k = smooth((t - (arrive - travel)) / travel);
      // A slight arc looks like a hand, not a robot.
      const arc = Math.sin(Math.PI * k) * Math.min(60, Math.hypot(to.x - from.x, to.y - from.y) * 0.12);
      return { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k - arc, clickAge };
    }
    if (e.kind === 'click') clickAge = t - e.t;
    from = to;
  }
  return { ...from, clickAge };
}
