export type NewsItem = {
  id: string;
  title: string;
  url: string;
  source: string;
  official: boolean;
  weight: number;
  publishedAt: string; // ISO
  snippet: string;
  hnPoints?: number;
  hnComments?: number;
  hnUrl?: string;
};

/** A web page used as research material and filmed as a screenshot in the video. */
export type SourcePage = {
  id: string; // P1, P2, …
  url: string;
  title: string;
  /** Readable text (truncated) used to ground the script. */
  text: string;
  kind: 'article' | 'official' | 'docs' | 'repo' | 'other';
};

export type Story = {
  id: string;
  title: string;
  url: string;
  source: string;
  publishedAt: string;
  relatedUrls: string[];
  /** Readable article text used to ground the script (truncated). */
  sourceText: string;
  /** True when the article page could not be fetched and only the feed snippet is available. */
  lowConfidence: boolean;
  reason?: string;
  /** Article + official product/docs/repo pages, in the order the script may reference them. */
  pages?: SourcePage[];
};

/** What the viewer sees while a scene is narrated. */
export type Visual =
  | { kind: 'page'; pageId: string; focus?: string }
  /** A stretch of the screen recording: the listed recording steps, with the words that say each action. */
  | { kind: 'rec'; steps: string[]; cues?: Record<string, string> }
  | { kind: 'presenter' }
  | { kind: 'code'; language: string; code: string; title?: string }
  | { kind: 'card'; text: string };

export type SceneRole = 'hook' | 'what' | 'step' | 'usecase' | 'limits' | 'verdict' | 'outro' | 'intro' | 'result' | 'tip';

export type Scene = {
  id: string;
  role: SceneRole;
  /** Short on-screen title (max ~6 words). */
  title: string;
  /** Optional chip such as "Step 2". */
  label?: string;
  narration: string;
  visual: Visual;
  /** On-screen bullets for use cases / limits / verdict. */
  bullets?: string[];
};

export type ShortScript = {
  id: string;
  title: string;
  hook: string;
  narration: string;
  visual: Visual;
  tips: string[];
  /** Walkthrough shorts: the tutorial scenes it is cut from (no narration of its own). */
  sceneIds?: string[];
  /** What the short is for on its own (e.g. "shows the result", "teaches the connect step"). */
  purpose?: string;
};

export type Script = {
  /** The tool or feature the episode teaches. */
  topic: string;
  episodeTitle: string;
  description: string;
  tags: string[];
  thumbnailText: string;
  scenes: Scene[];
  shorts: ShortScript[];
};

export type EpisodeStatus =
  | 'awaiting_recording'
  | 'pending_approval'
  | 'approved'
  | 'rendering'
  | 'published'
  | 'rejected'
  | 'failed'
  /** The topic could not be recorded cleanly in English (or the station was unavailable); a fallback episode replaced it. */
  | 'skipped';

export type Episode = {
  id: string;
  date: string;
  status: EpisodeStatus;
  createdAt: string;
  updatedAt: string;
  /** The story the episode is about (array kept for compatibility; index 0 is the topic). */
  stories: Story[];
  script: Script;
  factCheck: { segmentIndex: number; removedClaims: string[] }[];
  /** 'walkthrough' = screen-recorded how-to (current format); absent = the older page-screenshot tutorial. */
  format?: 'walkthrough';
  /** The clicks to record, written from the docs. */
  plan?: import('./record/types.ts').RecPlan;
  /** Where the recording happens: the owner's PC (signed-in accounts) or the cloud (public pages only). */
  recordWhere?: 'station' | 'cloud';
  /** Set once the recording exists. */
  recordedAt?: string;
  /** The next-ranked candidate topics, kept so a public-screen fallback needs no new ranking. */
  backups?: import('./rank/select.ts').Cluster[];
  /** Why this topic was skipped and which episode replaced it. */
  skipped?: { at: string; kind: string; host?: string; reason: string; fallbackId?: string };
  /** This episode is the automatic public-screen fallback for another one. */
  fallbackFor?: string;
  /** Fallback made from this verified library walkthrough (library/tutorials.json). */
  library?: string;
  outputs?: {
    longVideo?: string;
    shorts?: string[];
    thumbnail?: string;
    releaseUrl?: string;
  };
  youtube?: {
    longVideoId?: string;
    shortIds?: string[];
  };
  error?: string;
};
