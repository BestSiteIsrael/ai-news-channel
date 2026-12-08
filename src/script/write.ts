import { z } from 'zod';
import { loadChannel } from '../lib/config.ts';
import { chatJson } from '../lib/llm.ts';
import { domainOf, log, wordCount } from '../lib/util.ts';
import type { Script, SourcePage, Story, Visual } from '../types.ts';

const VisualSchema = z.union([
  z.object({ kind: z.literal('page'), pageId: z.string(), focus: z.string().optional() }),
  z.object({ kind: z.literal('code'), language: z.string(), code: z.string(), title: z.string().optional() }),
  z.object({ kind: z.literal('card'), text: z.string() }),
]);

const SceneSchema = z.object({
  id: z.string(),
  role: z.enum(['hook', 'what', 'step', 'usecase', 'limits', 'verdict', 'outro']),
  title: z.string(),
  label: z.string().optional(),
  narration: z.string().min(20),
  visual: VisualSchema,
  bullets: z.array(z.string()).max(4).optional(),
});

const ShortSchema = z.object({
  id: z.string(),
  title: z.string(),
  hook: z.string(),
  narration: z.string().min(60),
  visual: VisualSchema,
  tips: z.array(z.string()).max(3).default([]),
});

export const ScriptSchema = z.object({
  topic: z.string(),
  episodeTitle: z.string().max(100),
  description: z.string(),
  tags: z.array(z.string()).max(15),
  thumbnailText: z.string().max(40),
  scenes: z.array(SceneSchema).min(5),
  shorts: z.array(ShortSchema),
});

function pageBlock(p: SourcePage) {
  return `<page id="${p.id}" kind="${p.kind}" url="${p.url}">\nTitle: ${p.title}\n${p.text}\n</page>`;
}

const MIN_WORDS = 600;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Finds the focus phrase on the page: exact, or the closest run of words when the model paraphrased
 * slightly. Returns the page's own words (normalised) so the screenshot step can locate them.
 */
export function matchOnPage(focus: string, pageText: string): string | undefined {
  const f = norm(focus);
  if (f.length < 8) return undefined;
  const text = norm(pageText);
  if (text.includes(f)) return focus;
  const ft = f.split(' ');
  const pt = text.split(' ');
  const n = ft.length;
  if (n < 3 || pt.length < n) return undefined;
  const want = new Set(ft);
  let best = { score: 0, i: -1 };
  for (let i = 0; i + n <= pt.length; i++) {
    let hit = 0;
    for (let k = 0; k < n; k++) if (want.has(pt[i + k])) hit++;
    const score = hit / n;
    if (score > best.score) best = { score, i };
  }
  return best.score >= 0.75 ? pt.slice(best.i, best.i + n).join(' ') : undefined;
}

/** Keep a focus phrase only if it really appears on that page; otherwise the scene scrolls the page instead. */
export function validateVisual(v: Visual, pages: SourcePage[]): Visual {
  if (v.kind !== 'page') return v;
  const page = pages.find((p) => p.id === v.pageId) ?? pages[0];
  if (!page) return { kind: 'card', text: '' };
  const out: Visual = { kind: 'page', pageId: page.id };
  const found = v.focus ? matchOnPage(v.focus, page.text) : undefined;
  if (found) out.focus = found;
  return out;
}

export async function writeScript(story: Story, date: string): Promise<Script> {
  const ch = loadChannel();
  const pages = story.pages ?? [];
  const prettyDate = new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
  const system = `You write scripts for "${ch.name}", a YouTube channel of practical AI tutorials for ${ch.audience}.
Every video takes ONE new AI tool or feature and shows viewers what they can do with it and exactly how. The viewer should finish the video able to use it.
The narrator has a warm, energetic, friendly voice — like a knowledgeable friend showing you something cool. It's ${prettyDate}.

TRUTH RULES
- Use ONLY facts from the provided pages. Never invent features, steps, menu names, commands, prices, limits, benchmarks or availability.
- How-to steps must come from the pages (docs, product page, README). If the pages don't say how to do something, don't make it up — say where to find it instead.
- Company claims are claims: "Google says it's faster", not "it's faster".
- Code and commands must be copied from the pages (you may shorten them). Never invent API names or flags.

STYLE
- Talk to the viewer: "you can…", "here's how…". Concrete outcomes, not hype. No "game-changer", "revolutionary", "in today's fast-paced world".
- Spoken English, short sentences, no URLs read aloud, no markdown, no emojis.
- The hook (first scene) says in 1–3 sentences what the viewer will be able to do by the end. No greeting before the hook.

STRUCTURE (5–7 minutes, 750–1000 words of narration in total)
- hook (25–45 words)
- what: what it is and who it's for (60–90 words)
- step × 3–6: the how-to, one concrete action each (50–110 words), label "Step 1", "Step 2"…
- usecase × 1–2: realistic ways to use it, with 2–3 bullets (max 7 words each)
- limits: honest catches — price, access, missing features (40–80 words, bullets)
- verdict: who should try it and when (40–70 words, 2–3 bullets)
- outro (20–35 words): invite to subscribe for a new practical AI tutorial every day.

VISUALS — every scene needs one; it is what the viewer SEES, so it must show exactly what is being said:
- {"kind":"page","pageId":"P2","focus":"..."} shows a real screenshot of that page and zooms to the focus text. focus MUST be copied word for word from that page's text (4–12 words): the exact sentence, heading, button or line the narration talks about. Prefer docs and official pages for steps.
- {"kind":"code","language":"bash|python|javascript|json","code":"...","title":"..."} for commands or code copied from the pages (max 14 lines).
- {"kind":"card","text":"..."} only when no page fits.
- Use different focus points across scenes so the video keeps moving.
- title: max 6 words, the on-screen heading.

SHORTS: exactly ${ch.shortsPerEpisode} vertical videos (35–50 seconds, 90–125 words each), each one practical tip or the single most useful thing the tool does. hook: max 9 words, a punchy first line that is also the first sentence of the narration. End with "Follow for a new AI tool every day." Each short has a page visual with focus and 2–3 tips (max 6 words each).

METADATA: episodeTitle — what the viewer will be able to do, specific, max 70 characters (e.g. "How to Turn Any PDF Into a Podcast With NotebookLM"). description — 2–3 sentences. tags — 8–12 lowercase. thumbnailText — 2–4 accurate words.

Respond with JSON:
{"topic":"","episodeTitle":"","description":"","tags":[],"thumbnailText":"","scenes":[{"id":"s1","role":"hook","title":"","label":"","narration":"","visual":{},"bullets":[]}],"shorts":[{"id":"t1","title":"","hook":"","narration":"","visual":{},"tips":[]}]}`;

  const user = `Today's topic: ${story.title}\nWhy it was chosen: ${story.reason ?? ''}\n\nResearch pages:\n\n${pages.map(pageBlock).join('\n\n')}`;
  let script = await chatJson([{ role: 'system', content: system }, { role: 'user', content: user }], ScriptSchema, 12000);

  // Models tend to write short; a tutorial needs room to actually teach. Ask for a fuller version once.
  const total = (x: z.infer<typeof ScriptSchema>) => wordCount(x.scenes.map((sc) => sc.narration).join(' '));
  const shortShorts = (x: z.infer<typeof ScriptSchema>) => x.shorts.some((sh) => wordCount(sh.narration) < 85);
  for (let round = 0; round < 2 && (total(script) < MIN_WORDS || shortShorts(script)); round++) {
    log(`script: ${total(script)} words, shorts ${script.shorts.map((sh) => wordCount(sh.narration)).join('/')} words — asking for a fuller version (round ${round + 1})`);
    try {
      const longer = await chatJson(
        [
          { role: 'system', content: system },
          { role: 'user', content: user },
          { role: 'assistant', content: JSON.stringify(script) },
          {
            role: 'user',
            content:
              `This script has only ${total(script)} words of narration; it must have 750–1000 so the video really teaches. ` +
              `Rewrite it in full with the same JSON shape: give each step the concrete details from the pages (what to click, type or install, what you get back, a tip), ` +
              `make the "what" scene explain who it is for and why it matters, and give use cases and limits real substance. ` +
              `Add steps if the pages support them. Each short needs 90–125 words (35–50 seconds). Never add facts that are not in the pages. Keep the visuals pointing at the exact text being discussed.`,
          },
        ],
        ScriptSchema,
        14000,
      );
      if (total(longer) > total(script) || (!shortShorts(longer) && shortShorts(script))) script = longer;
      else break;
    } catch (e) {
      log(`script: expansion failed (${(e as Error).message.slice(0, 120)}), keeping the shorter version`);
      break;
    }
  }

  script.scenes = script.scenes.map((s, i) => ({ ...s, id: `s${i + 1}`, visual: validateVisual(s.visual as Visual, pages) as typeof s.visual }));
  script.shorts = script.shorts
    .slice(0, ch.shortsPerEpisode)
    .map((s, i) => ({ ...s, id: `t${i + 1}`, visual: validateVisual(s.visual as Visual, pages) as typeof s.visual }));
  const words = wordCount(script.scenes.map((s) => s.narration).join(' '));
  const focused = script.scenes.filter((s) => s.visual.kind === 'page' && s.visual.focus).length;
  log(`script: "${script.episodeTitle}" — ${script.scenes.length} scenes, ~${words} words (~${(words / 150).toFixed(1)} min), ${focused} focused screenshots`);
  return script as Script;
}

export function youtubeDescription(script: Script, story: Story, channelName: string, chapters: string[] = []): string {
  const pages = story.pages ?? [];
  const links = (pages.length ? pages.map((p) => `• ${p.title || domainOf(p.url)}: ${p.url}`) : [`• ${story.url}`]).join('\n');
  return [
    script.description,
    chapters.length ? `\nChapters:\n${chapters.join('\n')}` : '',
    `\nLinks shown in this video:\n${links}`,
    `\n${channelName} is produced with AI: topics are selected, written and narrated by an AI pipeline and checked against the official sources shown on screen.`,
  ]
    .filter(Boolean)
    .join('\n');
}
