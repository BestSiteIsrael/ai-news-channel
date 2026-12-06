export type Brand = {
  background: string;
  surface: string;
  primary: string;
  accent: string;
  text: string;
  muted: string;
};

export type Caption = { text: string; startFrame: number; endFrame: number };

export type SceneData = {
  kind: 'intro' | 'story' | 'outro';
  audio: string; // file name inside the render's public dir
  durationInFrames: number;
  captions: Caption[];
  levels: number[];
  heading?: string;
  keyPoints?: string[];
  whyItMatters?: string;
  sourceLabel?: string;
  index?: number;
  total?: number;
  teasers?: string[];
};

export type EpisodeProps = {
  channelName: string;
  hostName: string;
  tagline: string;
  dateLabel: string;
  brand: Brand;
  scenes: SceneData[];
};

export type ShortProps = {
  channelName: string;
  hostName: string;
  brand: Brand;
  hook: string;
  keyPoints: string[];
  sourceLabel: string;
  audio: string;
  durationInFrames: number;
  captions: Caption[];
  levels: number[];
};

export type ThumbnailProps = {
  channelName: string;
  brand: Brand;
  text: string;
  dateLabel: string;
};

export const FPS = 30;
