export type Brand = {
  background: string;
  surface: string;
  primary: string;
  accent: string;
  text: string;
  muted: string;
};

export type Box = { x: number; y: number; w: number; h: number };

/** One spoken word with its timing in frames (relative to its scene). */
export type WordT = { w: string; s: number; e: number };

export type PageShot = { file: string; width: number; height: number; url: string; focus?: Box };

export type SceneVisual =
  | { kind: 'page'; shot: PageShot }
  | { kind: 'code'; language: string; code: string; title?: string }
  | { kind: 'card'; text: string };

export type TutorialScene = {
  role: 'hook' | 'what' | 'step' | 'usecase' | 'limits' | 'verdict' | 'outro';
  title: string;
  label?: string;
  bullets?: string[];
  audio: string;
  durationInFrames: number;
  words: WordT[];
  levels: number[];
  visual: SceneVisual;
};

export type TutorialProps = {
  channelName: string;
  brand: Brand;
  topic: string;
  scenes: TutorialScene[];
};

export type TipShortProps = {
  channelName: string;
  brand: Brand;
  hook: string;
  audio: string;
  durationInFrames: number;
  words: WordT[];
  levels: number[];
  visual: SceneVisual;
};

export type ThumbnailProps = {
  channelName: string;
  brand: Brand;
  text: string;
  topic: string;
  shot?: PageShot;
};

export const FPS = 30;

/** A stretch of the screen recording shown under one narration scene. */
export type RecClip = {
  video: string;
  /** Seconds in the recording. */
  from: number;
  to: number;
  /** Actions inside the clip (recording seconds), with the element box in recording pixels. */
  events: { src: number; kind: 'click' | 'type' | 'hover' | 'scroll' | 'look'; box?: Box; cue?: number; label?: string; auto?: boolean }[];
  /** Near-blank stretches of the recording (seconds) the time map steps over. */
  blank?: [number, number][];
  /** Stretches of the recording (seconds) where the screen does not change: cut out (repeated frames). */
  skip?: [number, number][];
};

export type WalkVisual =
  | { kind: 'rec'; clip: RecClip }
  | { kind: 'image'; file: string; width: number; height: number }
  | { kind: 'card'; text: string; sub?: string }
  | { kind: 'presenter'; video: string };

export type WalkScene = {
  role: 'hook' | 'intro' | 'step' | 'result' | 'tip' | 'outro';
  title: string;
  label?: string;
  audio: string;
  durationInFrames: number;
  words: WordT[];
  levels: number[];
  visual: WalkVisual;
};

/** A finished video clip placed before or after the walkthrough (e.g. a presenter intro/outro). */
export type Segment = {
  video: string;
  durationInFrames: number;
};

export type WalkthroughProps = {
  channelName: string;
  brand: Brand;
  topic: string;
  scenes: WalkScene[];
  /** Optional presenter clips. The walkthrough itself is unchanged: it only starts later. */
  opening?: Segment;
  closing?: Segment;
};

/** Vertical cut (1080x1920): the full tutorial, or a short made of a subset of its scenes. */
export type VerticalProps = WalkthroughProps & {
  /** Shorts: a headline shown above the screen for the whole clip. */
  headline?: string;
  /** Shorts: closing call to action shown over the last seconds. */
  endCard?: string;
};

export type WalkShortProps = {
  channelName: string;
  brand: Brand;
  hook: string;
  audio: string;
  durationInFrames: number;
  words: WordT[];
  levels: number[];
  clip: RecClip;
};
