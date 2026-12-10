import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function readJson<T>(rel: string): T {
  return JSON.parse(readFileSync(path.join(ROOT, rel), 'utf8')) as T;
}

export type ChannelConfig = {
  name: string;
  hostName: string;
  tagline: string;
  audience: string;
  timezone: string;
  storiesPerEpisode: number;
  shortsPerEpisode: number;
  lookbackHours: number;
  /** owner/name of the GitHub repo (recordings are exchanged through its releases). */
  repo?: string;
  /** How far back trending topics may come from when there is no strong fresh one. */
  trendingDays?: number;
  maxCandidates: number;
  voice: {
    engines: ('gemini' | 'chatterbox' | 'kokoro')[];
    geminiVoice: string;
    geminiModels: string[];
    geminiStyle: string;
    chatterboxExaggeration: number;
    kokoroVoice: string;
  };
  llm: { providers: LlmProvider[] };
  approval: { required: boolean };
  youtube: {
    autoUpload: boolean;
    /** Uploads from an API project that has not passed YouTube's compliance audit are locked to private. */
    apiProjectAudited: boolean;
    privacyStatus: 'public' | 'unlisted' | 'private';
    categoryId: string;
    defaultLanguage: string;
    uploadShorts: boolean;
  };
  wix?: { siteId?: string };
  brand: Record<'background' | 'surface' | 'primary' | 'accent' | 'text' | 'muted', string>;
};

export type LlmProvider = {
  name: string;
  baseUrl: string;
  /** Environment variable that holds this provider's API key. */
  keyEnv: string;
  models: string[];
  /** Regexes used to pick a model from the provider's /models list when the configured ids are gone. */
  prefer?: string[];
  avoid?: string;
  /** Tried only after every other model failed (e.g. a free lite model with its own daily quota). */
  lastResort?: string[];
  /** Extra request fields, e.g. { reasoning_effort: 'low' } (dropped automatically if rejected). */
  extraBody?: Record<string, unknown>;
  /** Set false for endpoints that reject response_format. */
  jsonMode?: boolean;
  /** Accepts image inputs (used to find UI elements on screenshots). */
  vision?: boolean;
};

export type FeedConfig = { name: string; url: string; weight: number; official: boolean; aiOnly: boolean };
export type SourcesConfig = {
  aiKeywords: string[];
  feeds: FeedConfig[];
  hackerNews: { enabled: boolean; minPoints: number; weight: number };
  /** Official release-notes pages without feeds (split by date). */
  changelogs?: { name: string; url: string; weight: number; product: string }[];
  /** Trending GitHub repos (skills, MCP servers, plugins). */
  github?: { queries: string[]; days: number; minStars: number; weight: number };
};

const envBool = (v: string | undefined): boolean | undefined =>
  v === undefined || v === '' ? undefined : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());

export function loadChannel(): ChannelConfig {
  const c = readJson<ChannelConfig>('config/channel.json');
  // Environment overrides (handy for GitHub Actions variables).
  const approval = envBool(process.env.APPROVAL_REQUIRED);
  if (approval !== undefined) c.approval.required = approval;
  // Any other OpenAI-compatible provider goes first when configured.
  if (process.env.LLM_BASE_URL && process.env.LLM_API_KEY) {
    c.llm.providers.unshift({
      name: 'custom',
      baseUrl: process.env.LLM_BASE_URL,
      keyEnv: 'LLM_API_KEY',
      models: (process.env.LLM_MODELS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      prefer: [],
    });
  }
  if (process.env.YOUTUBE_PRIVACY) c.youtube.privacyStatus = process.env.YOUTUBE_PRIVACY as ChannelConfig['youtube']['privacyStatus'];
  const audited = envBool(process.env.YOUTUBE_API_AUDITED);
  if (audited !== undefined) c.youtube.apiProjectAudited = audited;
  if (process.env.VOICE_ID) c.voice.geminiVoice = process.env.VOICE_ID;
  if (process.env.STORIES_PER_EPISODE) c.storiesPerEpisode = Number(process.env.STORIES_PER_EPISODE);
  if (!process.env.WIX_SITE_ID && c.wix?.siteId) process.env.WIX_SITE_ID = c.wix.siteId;
  return c;
}

export function loadSources(): SourcesConfig {
  return readJson<SourcesConfig>('config/sources.json');
}

export const paths = {
  episodes: path.join(ROOT, 'episodes'),
  state: path.join(ROOT, 'state'),
  work: path.join(ROOT, 'work'),
  out: path.join(ROOT, 'out'),
  models: process.env.KOKORO_MODEL_DIR ?? path.join(ROOT, 'models'),
};
