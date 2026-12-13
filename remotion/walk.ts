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
/** Slowest playback used instead of freezing the screen (scrolls and page loads still read naturally). */
export const MIN_RATE = 0.45;
/** Recording seconds after an action that play at real speed, so its response shows as it happened. */
export const REACT_S = 1.2;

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
    let a = knots[i];
    const b = knots[i + 1];
    let outSpan = b.out - a.out;
    let srcSpan = Math.max(0, b.src - a.src);
    if (outSpan <= 0) continue;
    // Right after an action with time to spare, its response plays at real speed; the spare time
    // (slow motion or a hold) comes after that, never between the click and what it does.
    const react = i > 0 && srcSpan < outSpan ? Math.min(REACT_S, srcSpan) : 0;
    if (react > 0.03) {
      pieces.push({ outStart: a.out, outEnd: a.out + react, srcStart: a.src, rate: 1 });
      a = { out: a.out + react, src: a.src + react };
      outSpan -= react;
      srcSpan -= react;
      if (srcSpan <= 0.001) {
        if (outSpan > 0.001) pieces.push({ outStart: a.out, outEnd: b.out, srcStart: Math.max(a.src, b.src) - 0.001, rate: 0 });
        continue;
      }
    }
    if (srcSpan / outSpan > maxRate) {
      // Too much recording for the time: play fast, then jump-cut the rest (keep the end of the span).
      const playSrc = outSpan * maxRate;
      pieces.push({ outStart: a.out, outEnd: b.out, srcStart: b.src - playSrc, rate: maxRate });
    } else if (srcSpan / outSpan >= 1) {
      pieces.push({ outStart: a.out, outEnd: b.out, srcStart: a.src, rate: srcSpan / outSpan });
    } else if (i + 2 === knots.length) {
      // Last stretch with time to spare: play it slowed down (never below MIN_RATE) so the screen keeps
      // moving while the voice finishes; hold the final screen only for what is left after that.
      const rate = Math.max(MIN_RATE, srcSpan / outSpan);
      const playOut = srcSpan / rate;
      if (playOut > 0.03) pieces.push({ outStart: a.out, outEnd: a.out + playOut, srcStart: a.src, rate });
      if (b.out - (a.out + playOut) > 0.001) pieces.push({ outStart: a.out + playOut, outEnd: b.out, srcStart: b.src - 0.001, rate: 0 });
    } else {
      // Before an action with time to spare: play into the action slowed down (never below MIN_RATE)
      // so the click lands exactly on its words; hold the screen first only for what is left.
      const rate = Math.max(MIN_RATE, srcSpan / outSpan);
      const holdEnd = b.out - srcSpan / rate;
      if (holdEnd - a.out > 0.001) pieces.push({ outStart: a.out, outEnd: holdEnd, srcStart: a.src, rate: 0 });
      if (srcSpan > 0.03) pieces.push({ outStart: holdEnd, outEnd: b.out, srcStart: a.src, rate });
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

export type CamEvent = { t: number; box: Box; kind: 'click' | 'type' | 'hover' | 'scroll' | 'look'; hold?: number; auto?: boolean };

const smooth = (x: number) => {
  const c = Math.max(0, Math.min(1, x));
  return c * c * (3 - 2 * c);
};

/** How strongly the camera is pulled to event e at time t (0..1). */
function pull(e: CamEvent, t: number, holdUntil?: number): number {
  // The editor's own framing of an action's effect pans quickly, right as the page changes, so the
  // click itself stays in view until it happens.
  const rise = e.auto ? 0.45 : 0.8;
  // 'look' frames a result (e.g. an AI answer) and stays on it until the next action takes over.
  let hold = e.hold ?? (e.kind === 'look' ? 30 : e.kind === 'type' ? 2.6 : e.kind === 'scroll' ? 2.4 : 1.6);
  if (holdUntil !== undefined) hold = Math.max(0.15, Math.min(hold, holdUntil - e.t));
  const fall = holdUntil !== undefined ? 0.45 : 0.8;
  const start = e.t - (e.auto ? 0.3 : 1.0);
  if (t < start || t > e.t + hold + fall) return 0;
  if (t < start + rise) return smooth((t - start) / rise);
  if (t <= e.t + hold) return 1;
  return 1 - smooth((t - e.t - hold) / fall);
}

/** Zoom that makes the element a comfortable size inside the visible view (the full frame or a vertical crop). */
export function zoomFor(box: Box, view = { w: SRC_W, h: SRC_H }, kind?: CamEvent['kind']): number {
  if (kind === 'look') {
    // Fit the whole area (an answer, a result) with a margin rather than zooming into a corner of it.
    const z = Math.min((view.w * 0.92) / Math.max(box.w, 40), (view.h * 0.8) / Math.max(box.h, 24));
    // A narrow (vertical) view needs more zoom for text to stay readable on a phone.
    // On a phone a result is read up close: a small readout may be framed tighter in a narrow view.
    return Math.max(view.w < SRC_W * 0.75 ? 1.3 : 1.0, Math.min(view.w < SRC_W * 0.75 ? 2.2 : 1.8, z));
  }
  const z = Math.min((view.w * 0.42) / Math.max(box.w, 40), (view.h * 0.42) / Math.max(box.h, 24));
  // A narrow (vertical) view needs more zoom for labels and headings to be readable on a phone.
  return Math.max(view.w < SRC_W * 0.75 ? 1.6 : 1.35, Math.min(2.0, z));
}

/**
 * Where the camera looks for an event. Results ('look') are read left to right, so when the text is
 * narrower than the visible width it is framed from its left edge (with a margin) instead of centered,
 * which would cut off the start of a heading or answer in a narrow vertical crop.
 */
function focus(e: CamEvent, view: { w: number; h: number }, zoomBoost: number): { x: number; y: number } {
  const cy = e.box.y + e.box.h / 2;
  if (e.kind !== 'look') return { x: e.box.x + e.box.w / 2, y: cy };
  const visibleW = view.w / Math.min(view.w < SRC_W * 0.75 && e.kind === 'look' ? 2.6 : 2.4, zoomFor(e.box, view, e.kind) * zoomBoost);
  if (e.box.w >= visibleW - 60) return { x: e.box.x + e.box.w / 2, y: cy };
  return { x: Math.max(0, e.box.x - 30) + visibleW / 2, y: cy };
}

/**
 * Camera (scale + center in recording pixels) at scene time t: Screen Studio-style auto zoom.
 * `view` is the recording area visible at scale 1 (the whole 1920x1080 for the landscape video,
 * a 1080x1080 window for vertical shorts). Between actions the camera rests on the last thing used.
 */
export function cameraAt(events: CamEvent[], t: number, view = { w: SRC_W, h: SRC_H }, zoomBoost = 1, restZoom = 1.3): { scale: number; cx: number; cy: number } {
  let wsum = 0;
  let cx = 0;
  let cy = 0;
  let wmax = 0;
  let z = 1;
  // An action followed by the framing of its own effect hands the camera over as that pan begins,
  // instead of both pulling and leaving the camera halfway between them.
  const handOver = (e: CamEvent, i: number) => {
    const next = events[i + 1];
    return next?.auto && !e.auto && next.t - e.t < 3 ? next.t - 0.3 - 0.45 : undefined;
  };
  for (const [i, e] of events.entries()) {
    const w = pull(e, t, handOver(e, i));
    if (w <= 0) continue;
    wsum += w;
    const f = focus(e, view, zoomBoost);
    cx += w * f.x;
    cy += w * f.y;
    if (w > wmax) {
      wmax = w;
      z = Math.min(view.w < SRC_W * 0.75 && e.kind === 'look' ? 2.6 : 2.4, zoomFor(e.box, view, e.kind) * zoomBoost);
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
    scale = rest + (z - rest) * k; // clicks zoom in past the rest zoom; a large 'look' area may zoom out to fit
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
  const targets = events.filter((e) => e.kind !== 'scroll' && e.kind !== 'look');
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

/**
 * The time map and camera events of a recording clip shown for `duration` seconds: each action is
 * pinned to the moment its cue word is spoken (0.35 s before, so the click lands on the word).
 * Shared by the renderer and by the verification tools.
 */
export function planClip(
  clip: { from: number; to: number; events: { src: number; kind: CamEvent['kind']; box?: Box; cue?: number; auto?: boolean }[]; blank?: [number, number][]; skip?: [number, number][] },
  duration: number,
): { pieces: Piece[]; events: CamEvent[] } {
  const anchors = clip.events.filter((e) => e.cue !== undefined).map((e) => ({ out: Math.max(0.3, (e.cue as number) - 0.35), src: e.src }));
  // Repeated frames (the screen did not change) are cut out of the recording first, so the time map
  // spends the scene on what moves: the action, its effect and the result, not on waiting.
  const c = condense(clip.skip ?? []);
  const condensed = timeMap(c.fwd(clip.from), c.fwd(clip.to), duration, anchors.map((a) => ({ out: a.out, src: c.fwd(a.src) })));
  const pieces = stepOverBlank(expand(condensed, c), clip.blank ?? [], clip.from, clip.to);
  const events: CamEvent[] = clip.events
    .filter((e) => e.box)
    .map((e) => ({ t: outAt(pieces, e.src) ?? -10, box: e.box!, kind: e.kind, ...(e.auto ? { auto: true } : {}) }))
    .filter((e) => e.t >= 0);
  return { pieces, events };
}

/**
 * Loading / white screens teach nothing: wherever the time map would hold on, or play through, a
 * near-blank stretch of the recording, show the first real frame after it instead (or the last one
 * before it at the end of the clip). Timing of every action is unchanged.
 */
export function stepOverBlank(pieces: Piece[], blank: [number, number][], from: number, to: number): Piece[] {
  if (!blank.length) return pieces;
  const pad = 0.05;
  const inBlank = (t: number) => blank.find(([a, b]) => t >= a && t < b);
  const solid = (t: number): number => {
    const bl = inBlank(t);
    if (!bl) return t;
    if (bl[1] + pad <= to) return bl[1] + pad;
    return Math.max(from, bl[0] - pad);
  };
  const out: Piece[] = [];
  for (const p of pieces) {
    if (p.rate === 0) {
      out.push({ ...p, srcStart: solid(p.srcStart) });
      continue;
    }
    // Walk the piece in recording time, cutting out the blank parts as holds on the next solid frame.
    let o = p.outStart;
    let s = p.srcStart;
    const sEnd = p.srcStart + (p.outEnd - p.outStart) * p.rate;
    while (o < p.outEnd - 1e-6) {
      const bl = inBlank(s);
      if (bl) {
        const until = Math.min(bl[1], sEnd);
        const oNext = Math.min(p.outEnd, o + (until - s) / p.rate);
        out.push({ outStart: o, outEnd: oNext, srcStart: solid(s), rate: 0 });
        o = oNext;
        s = until;
        continue;
      }
      const next = blank.filter(([a]) => a > s && a < sEnd).sort((x, y) => x[0] - y[0])[0];
      const until = next ? next[0] : sEnd;
      const oNext = Math.min(p.outEnd, o + (until - s) / p.rate);
      if (oNext > o) out.push({ outStart: o, outEnd: oNext, srcStart: s, rate: p.rate });
      o = oNext;
      s = until;
      if (!next) break;
    }
  }
  return out;
}

/** Source time with the skipped stretches removed (fwd) and back (back: a cut point maps to the frame after the cut). */
export function condense(skip: [number, number][]) {
  const sk = skip.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const fwd = (s: number) => s - sk.reduce((acc, [a, b]) => acc + Math.max(0, Math.min(s, b) - a), 0);
  const back = (c: number) => {
    let s = c;
    for (const [a, b] of sk) {
      if (s >= a - 1e-9) s += b - a;
      else break;
    }
    return s;
  };
  // Cut points in condensed time.
  const cuts = sk.map(([a]) => fwd(a));
  return { fwd, back, cuts };
}

/** Pieces of a time map made on condensed time, turned back into recording time (split at every cut). */
export function expand(pieces: Piece[], c: ReturnType<typeof condense>): Piece[] {
  if (!c.cuts.length) return pieces;
  const out: Piece[] = [];
  for (const p of pieces) {
    if (p.rate === 0) {
      out.push({ ...p, srcStart: c.back(p.srcStart) });
      continue;
    }
    const cEnd = p.srcStart + (p.outEnd - p.outStart) * p.rate;
    const inside = c.cuts.filter((x) => x > p.srcStart + 1e-6 && x < cEnd - 1e-6);
    const bounds = [p.srcStart, ...inside, cEnd];
    for (let i = 0; i + 1 < bounds.length; i++) {
      const o0 = p.outStart + (bounds[i] - p.srcStart) / p.rate;
      const o1 = p.outStart + (bounds[i + 1] - p.srcStart) / p.rate;
      if (o1 - o0 > 1e-6) out.push({ outStart: o0, outEnd: o1, srcStart: c.back(bounds[i]), rate: p.rate });
    }
  }
  return out;
}
