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
