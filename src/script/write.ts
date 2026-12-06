import { z } from 'zod';
import { loadChannel } from '../lib/config.ts';
import { chatJson } from '../lib/llm.ts';
import { domainOf, log, wordCount } from '../lib/util.ts';
import type { Script, Segment, Story } from '../types.ts';

const SegmentSchema = z.object({
  storyId: z.string(),
  heading: z.string().max(80),
  narration: z.string().min(80),
  keyPoints: z.array(z.string()).min(2).max(4),
  whyItMatters: z.string(),
});

const ShortSchema = z.object({
  storyId: z.string(),
  title: z.string(),
  hook: z.string(),
  narration: z.string().min(60),
  keyPoints: z.array(z.string()).min(2).max(3),
});

export const ScriptSchema = z.object({
  episodeTitle: z.string().max(100),
  description: z.string(),
  tags: z.array(z.string()).max(15),
  thumbnailText: z.string().max(40),
  intro: z.string(),
  segments: z.array(SegmentSchema).min(1),
  outro: z.string(),
  shorts: z.array(ShortSchema),
});

function storyBlock(s: Story) {
  return [
    `<story id="${s.id}">`,
    `Headline: ${s.title}`,
    `Source: ${s.source} (${domainOf(s.url)}), published ${s.publishedAt.slice(0, 10)}`,
    s.lowConfidence ? 'NOTE: only a short summary was available. Stay very close to it and say less rather than guess.' : '',
    `Source text:\n${s.sourceText}`,
    `</story>`,
  ]
    .filter(Boolean)
    .join('\n');
}

export async function writeScript(stories: Story[], date: string): Promise<Script> {
  const ch = loadChannel();
  const prettyDate = new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  const system = `You write scripts for "${ch.name}" — "${ch.tagline}" — a daily AI news video for ${ch.audience}.
The host is ${ch.hostName}, an AI news anchor. ${ch.hostName} is openly an AI and may say so naturally, but never pretends to be human or to have personal experiences.

HARD RULES
- Use ONLY facts found in the provided source text. Never invent numbers, quotes, dates, benchmarks, prices or availability.
- Attribute claims ("OpenAI says…", "according to The Verge…"). If something is a company claim, say it is a claim.
- If a detail is unclear in the source, leave it out.
- Stay on the AI and technology angle. Do not dwell on people's private lives; mention an unproven allegation only if essential, briefly, and attributed ("according to the filing…").
- No hype words ("game-changer", "revolutionary", "mind-blowing"). Clear, confident, slightly witty, conversational spoken English.
- Write for the ear: short sentences, no URLs, no markdown, no emojis, spell out symbols ("percent").
- Each segment ends with why it matters for builders or everyday users (your own analysis, clearly framed as such).

FORMAT
- intro: 35-55 words. Open with a short natural greeting (not "Hello world"), say it's ${prettyDate}, tease the top stories in one breath.
- segments: one per story, in the given order. narration 110-160 words. heading: max 6 words. keyPoints: 3 items, max 8 words each, written as on-screen bullets. whyItMatters: one sentence.
- outro: 25-40 words. Thank viewers, invite them to subscribe for tomorrow's briefing, mention sources are in the description.
- shorts: exactly ${ch.shortsPerEpisode} vertical-video scripts about the most share-worthy stories. hook: max 9 words, a punchy first line. narration: 90-120 words, starts with the hook, self-contained, ends with "Follow for daily AI news." title: under 70 characters. keyPoints: 2-3 items, max 6 words each.
- episodeTitle: specific and clickable, max 70 characters, no clickbait lies, no ALL CAPS.
- description: 2-3 sentence summary for YouTube (sources are appended automatically).
- tags: 8-12 lowercase tags.
- thumbnailText: 2-4 punchy words that are strictly accurate (no exaggeration: "found flaws" is not "breaks").

Respond with JSON exactly in this shape:
{"episodeTitle":"","description":"","tags":[],"thumbnailText":"","intro":"","segments":[{"storyId":"","heading":"","narration":"","keyPoints":[],"whyItMatters":""}],"outro":"","shorts":[{"storyId":"","title":"","hook":"","narration":"","keyPoints":[]}]}`;

  const user = `Today's stories, most important first:\n\n${stories.map(storyBlock).join('\n\n')}`;
  const script = await chatJson([{ role: 'system', content: system }, { role: 'user', content: user }], ScriptSchema, 4000);

  // Keep segments aligned with our stories even if the model shuffled or dropped ids.
  const ids = new Set(stories.map((s) => s.id));
  script.segments = script.segments.filter((s) => ids.has(s.storyId));
  script.shorts = script.shorts.filter((s) => ids.has(s.storyId)).slice(0, ch.shortsPerEpisode);
  const words = wordCount([script.intro, ...script.segments.map((s: Segment) => s.narration), script.outro].join(' '));
  log(`script: "${script.episodeTitle}" — ${script.segments.length} segments, ~${words} words (~${Math.round(words / 155)} min)`);
  return script;
}

export function youtubeDescription(script: Script, stories: Story[], channelName: string): string {
  const sources = stories
    .map((s) => {
      const seg = script.segments.find((x) => x.storyId === s.id);
      return `• ${seg?.heading ?? s.title}: ${s.url}`;
    })
    .join('\n');
  return `${script.description}

Sources:
${sources}

${channelName} is produced with AI: stories are selected, written and narrated by an AI pipeline and checked against the original sources.`;
}
