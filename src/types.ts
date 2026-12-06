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
  | { kind: 'code'; language: string; code: string; title?: string }
  | { kind: 'card'; text: string };

export type SceneRole = 'hook' | 'what' | 'step' | 'usecase' | 'limits' | 'verdict' | 'outro';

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
  | 'pending_approval'
  | 'approved'
  | 'rendering'
  | 'published'
  | 'rejected'
  | 'failed';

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
