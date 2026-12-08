import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { z } from 'zod';
import { loadChannel } from '../lib/config.ts';
import { chatJson, type ChatMessage, type ContentPart } from '../lib/llm.ts';
import { log, warn, wordCount } from '../lib/util.ts';
import type { Recording } from '../record/types.ts';
import type { Scene, Script, ShortScript, Story } from '../types.ts';

/**
 * Writes the narration AFTER the recording exists, from what was actually filmed:
 * the model sees every recorded step (and its screenshot when a vision model is available)
 * and narrates them like a person showing a friend — "click your profile picture, open Settings…".
 * Each scene names the recording steps it shows and the words that say each action, so the
 * editor can make the click happen exactly when the voice says it.
 */

const RecVisual = z.object({ kind: z.literal('rec'), steps: z.array(z.string()).min(1), cues: z.record(z.string(), z.string()).default({}) });
const CardVisual = z.object({ kind: z.literal('card'), text: z.string() });
const WVisual = z.union([RecVisual, CardVisual]);

const WScene = z.object({
  role: z.enum(['hook', 'intro', 'step', 'result', 'tip', 'outro']),
  title: z.string(),
  label: z.string().optional(),
  narration: z.string().min(8),
  visual: WVisual,
});
const WShort = z.object({ title: z.string(), hook: z.string(), narration: z.string().min(40), visual: RecVisual });
const WScript = z.object({
  topic: z.string(),
  episodeTitle: z.string().max(100),
  description: z.string(),
  tags: z.array(z.string()).max(15),
  thumbnailText: z.string().max(40),
  scenes: z.array(WScene).min(4),
  shorts: z.array(WShort).default([]),
});

function smallJpegBase64(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const out = execFileSync(ffmpegPath as unknown as string, ['-v', 'error', '-i', file, '-vf', 'scale=1024:-2', '-q:v', '6', '-f', 'mjpeg', 'pipe:1'], { maxBuffer: 20 * 1024 * 1024 });
    return out.toString('base64');
  } catch {
    return readFileSync(file).toString('base64');
  }
}

function stepList(rec: Recording): string {
  return rec.steps
    .map((s) => {
      const what = s.action === 'goto' ? `open ${s.url}` : s.action === 'type' ? `type "${s.text ?? ''}"` : `${s.action}${s.box ? '' : ''}`;
      const status = s.ok ? 'OK' : `FAILED (${s.error ?? 'unknown'}) — do not show or mention`;
      return `${s.id}: ${what} — ${s.note} [${status}] (screen after: "${s.title}" ${s.url}; ${(s.tEnd - s.tStart).toFixed(1)}s of video)`;
    })
    .join('\n');
}

export async function writeWalkScript(story: Story, rec: Recording, recDir: string, meta: { topic: string; episodeTitle: string; description: string; tags: string[]; thumbnailText: string }): Promise<Script> {
  const ch = loadChannel();
  const okSteps = rec.steps.filter((s) => s.ok);
  if (okSteps.length < 2) throw new Error(`recording has only ${okSteps.length} successful steps`);
  const research = (story.pages ?? []).map((p) => `### ${p.title} (${p.url})\n${p.text.slice(0, 2500)}`).join('\n\n').slice(0, 14000);

  const system = [
    `You write the voice-over for "${ch.name}", a YouTube channel of practical AI how-to videos for ${ch.audience}.`,
    `The video is a real screen recording of the steps below. You narrate it like a friendly expert sitting next to the viewer: natural, warm, second person, contractions, short sentences, no hype words, no "in this video".`,
    `Say what to click as it happens ("Click your profile picture, then Settings."), and say WHY it matters. Never mention failed steps or anything not on screen.`,
    ``,
    `Scenes, in order:`,
    `1. hook (25-40 words): the payoff first — "From today, Claude can …" / "This free GitHub skill lets ChatGPT …" — then "here's how to set it up in two minutes". visual: the recording steps that show the most impressive moment (usually the result at the end).`,
    `2. intro (optional, 30-60 words): what it is and who it's for. visual: the first recording steps (opening the page).`,
    `3. step scenes: cover the remaining successful recording steps IN ORDER, 1-3 steps per scene, each step used once. title = the action (max 5 words), label = "Step 1", "Step 2"… Narration 25-70 words each: the clicks plus a useful detail from the research (what an option means, a good choice to make).`,
    `4. result (40-80 words): show it working — read the prompt that was typed, describe what came back and why it's useful. visual: those steps.`,
    `5. tip (optional, 25-50 words): one pro tip or limitation from the research. visual: a card {"kind":"card","text":"short tip title"} or recording steps.`,
    `6. outro (15-25 words): one-line recap and "follow for a new AI how-to every day". visual: card {"kind":"card","text":"<4-word recap>"}.`,
    `Recording visuals: {"kind":"rec","steps":["r3","r4"],"cues":{"r3":"your profile picture","r4":"open Settings"}} — cues are 2-6 words copied EXACTLY from that scene's narration, said at the moment that step's click/typing happens. Give a cue for every click/type/press step in the scene.`,
    ``,
    `Also write ${ch.shortsPerEpisode} shorts (vertical, 70-110 words each, 30-45 seconds): hook line + the 2-4 key steps + the result, each with its own rec visual (any steps, in order) and cues. Different angle per short.`,
    `Keep total narration of the main video between 250 and 650 words, proportional to the number of steps.`,
    `Respond with JSON: {"topic","episodeTitle","description","tags":[],"thumbnailText","scenes":[{"role","title","label"?,"narration","visual"}],"shorts":[{"title","hook","narration","visual"}]}`,
  ].join('\n');

  const textPart = `Topic: ${meta.topic}\nWorking title: ${meta.episodeTitle}\nDescription: ${meta.description}\n\nRECORDING STEPS:\n${stepList(rec)}\n\nRESEARCH (facts you may use):\n${research}`;
  const images: ContentPart[] = [];
  for (const s of okSteps.slice(0, 14)) {
    const b64 = smallJpegBase64(join(recDir, s.shot));
    if (b64) images.push({ type: 'text', text: `Screen after ${s.id}:` }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } });
  }

  const ask = (vision: boolean): ChatMessage[] => [
    { role: 'system', content: system },
    { role: 'user', content: vision ? [{ type: 'text', text: textPart }, ...images] : textPart },
  ];
  let out: z.infer<typeof WScript>;
  try {
    out = await chatJson(ask(true), WScript, 12000, true);
    log('walk script: written with the screenshots');
  } catch (e) {
    warn(`walk script with screenshots failed (${(e as Error).message.slice(0, 160)}); writing from the step list only`);
    out = await chatJson(ask(false), WScript, 12000);
  }
  return normalize(out, rec, meta);
}

/** Keep only steps that exist and succeeded, in order; scenes without usable steps become cards. */
export function normalize(out: z.infer<typeof WScript>, rec: Recording, meta: { topic: string }): Script {
  const ok = new Set(rec.steps.filter((s) => s.ok).map((s) => s.id));
  const order = new Map(rec.steps.map((s, i) => [s.id, i]));
  const fixRec = (v: z.infer<typeof RecVisual>) => {
    const steps = [...new Set(v.steps.filter((id) => ok.has(id)))].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const cues: Record<string, string> = {};
    for (const id of steps) if (v.cues?.[id]) cues[id] = v.cues[id];
    return { steps, cues };
  };
  let stepNo = 0;
  const scenes: Scene[] = out.scenes.map((sc, i) => {
    let visual: Scene['visual'];
    if (sc.visual.kind === 'rec') {
      const r = fixRec(sc.visual);
      visual = r.steps.length ? { kind: 'rec', steps: r.steps, cues: r.cues } : { kind: 'card', text: sc.title };
    } else visual = { kind: 'card', text: sc.visual.text || sc.title };
    const label = sc.role === 'step' ? `Step ${++stepNo}` : undefined;
    return { id: `s${i + 1}`, role: sc.role, title: sc.title, label, narration: sc.narration, visual };
  });
  const shorts: ShortScript[] = out.shorts.slice(0, 3).flatMap((sh, i) => {
    const r = fixRec(sh.visual);
    if (!r.steps.length) return [];
    return [{ id: `t${i + 1}`, title: sh.title, hook: sh.hook, narration: sh.narration, visual: { kind: 'rec', steps: r.steps, cues: r.cues }, tips: [] }];
  });
  const words = wordCount(scenes.map((s) => s.narration).join(' '));
  log(`walk script: "${out.episodeTitle}" — ${scenes.length} scenes, ~${words} words (~${(words / 150).toFixed(1)} min), ${shorts.length} shorts`);
  return {
    topic: out.topic || meta.topic,
    episodeTitle: out.episodeTitle,
    description: out.description,
    tags: out.tags,
    thumbnailText: out.thumbnailText,
    scenes,
    shorts,
  };
}
