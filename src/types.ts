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
};

export type Segment = {
  storyId: string;
  heading: string;
  narration: string;
  keyPoints: string[];
  whyItMatters: string;
};

export type ShortScript = {
  storyId: string;
  title: string;
  hook: string;
  narration: string;
  keyPoints: string[];
};

export type Script = {
  episodeTitle: string;
  description: string;
  tags: string[];
  thumbnailText: string;
  intro: string;
  segments: Segment[];
  outro: string;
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
