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
import type { Frames } from '../render/activity.ts';
import { textSentences } from '../render/fit.ts';
import { checkScriptFit, stepBudgets, unfitScenes } from './budget.ts';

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
const WShort = z.object({ title: z.string(), hook: z.string().max(90), purpose: z.string(), scenes: z.array(z.number().int().min(1)).min(1) });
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

/** What the recording actually shows, step by step: actions, the exact control labels and the screen text after each step. */
export function stepList(rec: Recording, withText = true): string {
  return rec.steps
    .map((s) => {
      const what =
        s.action === 'goto'
          ? `open ${s.url}`
          : s.action === 'type'
            ? `type "${s.text ?? ''}"${s.target ? ` into "${s.target}"` : ''}`
            : s.action === 'manual'
              ? 'done by hand on camera (not the bot)'
              : s.action === 'look'
                ? `the result appears on screen${s.target ? ` ("${s.target}")` : ''}`
                : `${s.action}${s.target ? ` "${s.target}"` : ''}`;
      const status = s.ok ? 'OK' : `FAILED (${s.error ?? 'unknown'}) — do not show or mention`;
      const text = withText && s.ok && s.pageText ? `\n    screen text after: ${s.pageText.slice(0, 600)}` : '';
      return `${s.id}: ${what} — ${s.note} [${status}] (screen after: "${s.title}" ${s.url}; ${(s.tEnd - s.tStart).toFixed(1)}s of video)${text}`;
    })
    .join('\n');
}

/** Novelty / time-sensitive claims and blanket promises the narration must not make (no evidence on screen). */
export const RISKY_PHRASES: RegExp[] = [
  /\bfrom today\b/i,
  /\b(as of )?today\b/i,
  /\bjust (launched|released|announced|rolled out|dropped)\b/i,
  /\b(brand[- ]new|all[- ]new)\b/i,
  /\bnow (available|live|lets|supports|has|can)\b/i,
  /\b(newly|recently) (added|launched|released)\b/i,
  /\bthe latest\b/i,
  /\bfor the first time\b/i,
  /\bguarantee(d|s)?\b/i,
  /\b(always|never) (works?|fails?|miss(es)?|forgets?|makes? mistakes?)\b/i,
  /\bevery (response|answer|time|single)\b/i,
  /\b(instantly|immediately|in seconds)\b/i,
  /\b(100%|completely|perfectly|fully) (secure|safe|private|accurate|automatic)\b/i,
  /\bgame[- ]changer\b/i,
  /\bthe best\b/i,
];

/**
 * Drop sentences that make a risky claim (deterministic, no model call). If a scene would become
 * too short, only the phrase is removed. Returns what was removed for the fact-check report.
 */
export { resultStepIds } from '../record/outcome.ts';
import { resultStepIds } from '../record/outcome.ts';

const STOP = new Set(['the', 'and', 'your', 'you', 'button', 'icon', 'tab', 'menu', 'link', 'option', 'field', 'box', 'top', 'right', 'left', 'corner', 'then', 'this', 'that', 'for', 'with', 'from']);
const keyWords = (t: string) => t.toLowerCase().replace(/[^a-z0-9+ ]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w));

/**
 * Grounding check for on-screen instructions: a sentence that tells the viewer to click / select /
 * press / choose something must match an action captured in that scene (its target or note). An
 * instruction the footage does not show ("click Get code" over a settings panel) is removed.
 */
export function groundActions(text: string, steps: { action: string; target?: string; note?: string; text?: string }[]): { text: string; removed: string[] } {
  const ground = new Set(steps.flatMap((s) => keyWords(`${s.target ?? ''} ${s.note ?? ''} ${s.text ?? ''} ${s.action}`)));
  const sentences = text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) ?? [text];
  const keep: string[] = [];
  const removed: string[] = [];
  for (const sn of sentences) {
    const m = sn.match(/\b(?:click|tap|select|press|choose|hit)\s+(?:on\s+)?(?:the\s+)?(.{2,60}?)(?=\s+(?:in|at|on|to|from|and|so|which|under|inside)\b|[,.;:!?]|$)/i);
    const want = m ? keyWords(m[1]) : [];
    const ok = !want.length || want.filter((w) => ground.has(w)).length >= Math.ceil(want.length / 2);
    (ok ? keep : removed).push(sn);
  }
  if (!removed.length || wordCount(keep.join(' ')) < 6) return { text, removed: [] };
  return { text: keep.join('').replace(/\s+/g, ' ').trim(), removed: removed.map((x) => x.trim()) };
}

export function lintNarration(text: string): { text: string; removed: string[] } {
  const sentences = text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) ?? [text];
  const keep: string[] = [];
  const removed: string[] = [];
  for (const sn of sentences) (RISKY_PHRASES.some((r) => r.test(sn)) ? removed : keep).push(sn);
  if (!removed.length) return { text, removed };
  if (wordCount(keep.join(' ')) >= 8) return { text: keep.join('').replace(/\s+/g, ' ').trim(), removed: removed.map((x) => x.trim()) };
  let t = text;
  for (const r of RISKY_PHRASES) t = t.replace(new RegExp(r.source, 'gi'), '');
  return { text: t.replace(/\s+([,.!?])/g, '$1').replace(/\s+/g, ' ').replace(/^[,\s]+/, '').trim(), removed: removed.map((x) => x.trim()) };
}

/** Words of narration per second of recorded video a scene can carry before the picture freezes (2.5 words/s at 0.45x). */
export const WORDS_PER_VIDEO_S = 5.5;

/** Total narration for this much footage: a 3-5 minute tutorial when the recording allows it, shorter rather than frozen. */
export function wordTarget(footageSeconds: number): { lo: number; hi: number } {
  const hi = Math.max(260, Math.min(720, Math.round(footageSeconds * 5)));
  const lo = Math.max(220, Math.min(540, Math.round(footageSeconds * 4)));
  return { lo: Math.min(lo, hi - 40), hi };
}

export async function writeWalkScript(story: Story, rec: Recording, recDir: string, meta: { topic: string; episodeTitle: string; description: string; tags: string[]; thumbnailText: string }, frames?: Frames): Promise<Script> {
  const ch = loadChannel();
  const okSteps = rec.steps.filter((s) => s.ok);
  if (okSteps.length < 2) throw new Error(`recording has only ${okSteps.length} successful steps`);
  const research = (story.pages ?? []).map((p) => `### ${p.title} (${p.url})\n${p.text.slice(0, 2500)}`).join('\n\n').slice(0, 14000);
  // Pacing: the voice can only stretch the footage so far (slow motion down to 0.45x) before the
  // screen freezes, so the narration is sized to the video that was actually recorded.
  const footage = okSteps.reduce((a, x) => a + Math.max(0, x.tEnd - x.tStart), 0);
  const { lo, hi } = wordTarget(footage);
  // Budgets from the footage that actually moves (measured from the recording's pixels): waiting and
  // repeated frames carry no narration, so a step that changes the screen for two seconds gets few words.
  const budgets = frames ? stepBudgets(rec, frames) : undefined;
  const budgetText = budgets ? [...budgets].map(([id, b]) => `${id}: at most ${b.tutorial} words in the scene, of which the OPENING (the action and what it shows) at most ${b.short} words`).join('\n') : '';
  const total = budgets ? [...budgets.values()].reduce((a, b) => a + b.tutorial, 0) : hi;

  const system = [
    `You write the voice-over for "${ch.name}", a YouTube channel of practical AI how-to videos for ${ch.audience}. Everything is in English.`,
    `The video is a real screen recording of the steps below. You narrate it like a friendly expert sitting next to the viewer: natural, warm, second person, contractions, short sentences, no hype words, no "in this video".`,
    `Say what to click as it happens, using the control's label EXACTLY as it appears in the step list / screen text ("Click Run."). Never name a page, menu or button that is not in the step list or screen text. Say WHY it matters. Never mention failed steps or anything not on screen.`,
    `Grounding: every claim comes from the screen text or the research below. No time-sensitive novelty claims ("today", "now available", "new", "just launched", "latest"), no blanket promises ("always", "never", "instantly", "every response", "guaranteed", "completely secure"). If you are not sure a detail is on screen or in the research, leave it out.`,
    ``,
    `Scenes, in order:`,
    `1. hook (20-35 words): open on the viewer's outcome, the thing they will have at the end, as shown in the result step, in this episode's own words (pattern: "<what the viewer gets> — here's how."; never reuse another tool's example). visual: the recording steps that show the result (usually the last steps).`,
    `2. intro (20-40 words): who it's for and what you need before you start (account, plan) — then straight into the first action. visual: the first recording steps (opening the page). The first click must come right after this scene.`,
    `3. step scenes: cover the remaining successful recording steps IN ORDER, 1-2 steps per scene (a scene per click is best), each step used once. title = the action (max 5 words), label = "Step 1", "Step 2"… Narration 40-80 words each: the clicks plus a useful detail from the research (what an option means, what permission you are granting and why, a good choice to make). A step done by a person (manual) is narrated like any other ("choose your account and click Allow").`,
    `4. result (40-80 words): show it working — read the prompt that was typed, then describe what came back, quoting the exact words shown on screen, and why it's useful. visual: those steps.`,
    `5. tips (1-2 scenes, 35-70 words each): another thing to try, a limitation, privacy/permissions, how to undo it — only facts from the research. visual: the recording steps the tip is about (usually the result or the setting it refers to). Never a card.`,
    `6. outro (12-20 words): one-line recap and "follow for a new AI how-to every day". visual: card {"kind":"card","text":"<4-word recap>"}.`,
    `Recording visuals: {"kind":"rec","steps":["r3","r4"],"cues":{"r3":"your profile picture","r4":"open Settings"}} — cues are 2-6 words copied EXACTLY from that scene's narration, said at the moment that step's click/typing happens. Give a cue for every click/type/press step in the scene.`,
    ``,
    ...(budgets
      ? [
          `Pacing (most important): the narration must fit the footage that MOVES. Waiting and unchanged screens are cut from the video, so each step carries only so much voice. WORD BUDGETS per recording step (add up the budgets of a scene's steps; a scene over its budget freezes the picture and is rejected):\n${budgetText}`,
          `How a scene is built: its OPENING is one or two short sentences, the action first ("Click Run/Pause.") and then what the screen shows as a result, within the opening budget. Then, in the full tutorial, further sentences teach: what the control or number means, why the result looks the way it does, what to notice on screen, all from the screen text or the research. The shorts keep only the opening (cut at a sentence end), so the opening must make sense alone. These budgets win over the role word counts above.`,
          `Length: this recording supports about ${total} words in total; use roughly ${Math.round(total * 0.85)}-${total} words of real instruction. Never pad: no repeating what was already said, no filler, no hype.`,
        ]
      : [
          `Length: total narration ${lo}-${hi} words (there are ${footage.toFixed(0)} seconds of recorded video). Never pad; add genuinely useful, grounded detail instead.`,
          `Pacing: a scene's narration may have at most ${WORDS_PER_VIDEO_S} words per second of video of its visual steps (the seconds are in the step list; add up the scene's steps). More words than that freezes the picture while the voice keeps talking. The hook and the result share the result steps' video, so keep both short; a tip uses the steps it is about.`,
        ]),
    ``,
    `Also define exactly 2 shorts. A short is NOT new narration: it is a list of your scene numbers (1 = first scene) played back to back, so each scene's narration must make sense when heard on its own. Each short must stand alone and be at most 80 seconds (about 190 words of the chosen scenes' narration):`,
    `- short 1 DEMONSTRATES THE OUTCOME: the hook and the result scene (optionally the outro). No setup steps.`,
    `- short 2 TEACHES ONE CONCRETE ACTION: a run of consecutive step scenes with the clicks of the single most important action. It must not reuse any scene of short 1.`,
    `For each short: title (max 60 chars), hook (headline on screen, max 8 words), purpose (one sentence), scenes ([numbers]).`,
    `Respond with JSON: {"topic","episodeTitle","description","tags":[],"thumbnailText","scenes":[{"role","title","label"?,"narration","visual"}],"shorts":[{"title","hook","purpose","scenes":[1,7]}]}`,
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
  // Too short for a 3-6 minute tutorial: one more round asking for a fuller version (logged as a retry).
  // With measured budgets the target is what the moving footage can carry, scene by scene.
  const words = wordCount(out.scenes.map((x) => x.narration).join(' '));
  for (let round = 0; budgets && round < 2 && wordCount(out.scenes.map((x) => x.narration).join(' ')) < total * 0.8; round++) {
    const words = wordCount(out.scenes.map((x) => x.narration).join(' '));
    const stepsOf = (v: unknown): string[] => (v && typeof v === 'object' && Array.isArray((v as { steps?: unknown }).steps) ? ((v as { steps: string[] }).steps) : []);
    const room = out.scenes
      .map((sc, i) => ({ n: i + 1, role: sc.role, have: wordCount(sc.narration), steps: stepsOf(sc.visual) }))
      .filter((x) => x.steps.length && x.role !== 'hook' && x.role !== 'outro')
      .map((x) => ({ ...x, max: x.steps.reduce((a, id) => a + (budgets.get(id)?.tutorial ?? 0), 0) }))
      .filter((x) => x.have < x.max * 0.7);
    if (!room.length) break;
    {
      log(`walk script: only ${words} of about ${total} words the footage carries; asking for the teaching detail (round ${round + 1})`);
      try {
        const fuller = await chatJson(
          [...ask(false), { role: 'assistant', content: JSON.stringify(out) }, { role: 'user', content: `That narration is ${words} words, but the recording carries about ${total}: the full tutorial (3-6 minutes) needs the teaching, not just the clicks. These scenes have room:\n${room.map((x) => `- scene ${x.n} (${x.steps.join(', ')}): now ${x.have} words; write ${Math.round(x.max * 0.85)}-${x.max}`).join('\n')}\nKeep each scene's OPENING as it is (the action and what it shows: the shorts use only that). After it, add sentences that teach, grounded in the screen text and the research: what the control or number means, why the result looks the way it does, what to notice, what it tells you about how neural networks (or the tool) work. A scene with three steps may be split into two scenes (at most two steps each, in order, each step once; give each click its cue). No repetition, no filler, no hype. Same JSON format and the same rules; keep the shorts pointing at the same content.` }],
          WScript,
          12000,
        );
        const fw = wordCount(fuller.scenes.map((x) => x.narration).join(' '));
        log(`walk script: fuller version ${fw} words`);
        if (fw <= words) break;
        out = fuller;
      } catch (e) {
        warn(`fuller rewrite failed: ${(e as Error).message.slice(0, 160)}`);
        break;
      }
    }
  }
  if (!budgets && words < lo) {
    log(`walk script: only ${words} words, asking for a fuller version`);
    try {
      const fuller = await chatJson(
        [...ask(false), { role: 'assistant', content: JSON.stringify(out) }, { role: 'user', content: `That narration is ${words} words; it must be ${lo}-${hi} words, and each scene at most ${WORDS_PER_VIDEO_S} words per second of its steps' video. Rewrite it with more genuinely useful, grounded detail per step scene (what each option means, what you are granting, what else to try, limits) — keep the hook and intro short. Same JSON format and the same rules.` }],
        WScript,
        12000,
      );
      if (wordCount(fuller.scenes.map((x) => x.narration).join(' ')) > words) out = fuller;
    } catch (e) {
      warn(`fuller rewrite failed: ${(e as Error).message.slice(0, 160)}`);
    }
  }
  let script = normalize(out, rec, meta);
  if (!frames) return script;
  // Before any voice is made: does every scene fit the footage that moves, keeping the sentences that
  // say its action and outcome? Scenes that do not are shortened in text (one more request), never by
  // cutting meaning out of the audio later.
  let unfit = unfitScenes(script, checkScriptFit(script, rec, frames));
  if (!unfit.length) {
    log('walk script: every scene fits its footage (checked before voicing)');
    return script;
  }
  log(`walk script: ${unfit.length} scene(s) too long for their footage: ${unfit.map((u) => `scene ${u.n} (max ~${u.maxWords} words; ${u.why})`).join('; ')}; asking for a shorter version`);
  try {
    const shorter = await chatJson(
      [
        ...ask(false),
        { role: 'assistant', content: JSON.stringify(out) },
        {
          role: 'user',
          content: `These scenes are too long for the footage that moves under them; the picture would freeze while the voice keeps talking:\n${unfit.map((u) => `- scene ${u.n}: at most ${u.maxWords} words in total (${u.why})`).join('\n')}\nRewrite ONLY those scenes' narration within those limits. A limit for a short applies to the scene's OPENING (the sentences up to the action and what it shows: shorts cut the rest at a sentence end), so shorten the opening and keep the teaching sentences after it when the tutorial limit allows; a limit for the tutorial applies to the whole scene. Keep the action (the control's exact label) in the first sentence. Keep every other scene, the visuals, the cues' words and the shorts exactly as they are. Same JSON format and the same rules.`,
        },
      ],
      WScript,
      12000,
    );
    const next = normalize(shorter, rec, meta);
    const after = unfitScenes(next, checkScriptFit(next, rec, frames));
    if (after.length < unfit.length || (after.length === unfit.length && wordCount(next.scenes.map((x) => x.narration).join(' ')) < wordCount(script.scenes.map((x) => x.narration).join(' ')))) {
      script = next;
      unfit = after;
    }
  } catch (e) {
    warn(`shorter rewrite failed: ${(e as Error).message.slice(0, 160)}`);
  }
  if (unfit.length) warn(`walk script: still too long for the footage after the rewrite: ${unfit.map((u) => `scene ${u.n} (${u.why})`).join('; ')}`);
  else log('walk script: every scene fits its footage after the shorter rewrite');
  return script;
}


/** Keep only steps that exist and succeeded, in order; scenes without usable steps become cards. */
export function normalize(out: z.infer<typeof WScript>, rec: Recording, meta: { topic: string }): Script {
  const ok = new Set(rec.steps.filter((s) => s.ok).map((s) => s.id));
  const order = new Map(rec.steps.map((s, i) => [s.id, i]));
  const fixRec = (v: z.infer<typeof RecVisual>, narration: string) => {
    const steps = [...new Set(v.steps.filter((id) => ok.has(id)))].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    return { steps, cues: syncCues(steps, v.cues ?? {}, narration, rec) };
  };
  let stepNo = 0;
  // The result on screen: what the hook opens on and what tips show instead of a static card.
  const okSteps = rec.steps.filter((s) => s.ok && s.action !== 'goto');
  const resultSteps = resultStepIds(okSteps);
  const scenes: Scene[] = out.scenes.map((sc, i) => {
    let visual: Scene['visual'];
    if (sc.visual.kind === 'rec') {
      const r = fixRec(sc.visual, sc.narration);
      visual = r.steps.length ? { kind: 'rec', steps: r.steps, cues: r.cues } : { kind: 'card', text: sc.title };
    } else visual = { kind: 'card', text: sc.visual.text || sc.title };
    // Editorial rules: open on the outcome; only the outro may be a static card.
    // The hook shows exactly the outcome (not a step the action short will also show).
    const isResult = visual.kind === 'rec' && visual.steps.length === resultSteps.length && visual.steps.every((id) => resultSteps.includes(id));
    if (resultSteps.length && ((sc.role === 'hook' && !isResult) || (sc.role !== 'outro' && visual.kind === 'card'))) visual = { kind: 'rec', steps: resultSteps, cues: syncCues(resultSteps, {}, sc.narration, rec) };
    const label = sc.role === 'step' ? `Step ${++stepNo}` : undefined;
    return { id: `s${i + 1}`, role: sc.role, title: sc.title, label, narration: sc.narration, visual };
  });
  // Shorts are cuts of the tutorial with two different jobs:
  //   t1 demonstrates the outcome (hook + result), t2 teaches one concrete action (step scenes), no shared scenes.
  const raw = out.shorts.slice(0, 2).map((sh) => [...new Set(sh.scenes.filter((n) => n >= 1 && n <= scenes.length))].sort((a, b) => a - b).map((n) => scenes[n - 1].id));
  const role = (id: string) => scenes.find((x) => x.id === id)?.role;
  const outcome = new Set(raw[0] ?? []);
  for (const sc of scenes) if (sc.role === 'hook' || sc.role === 'result') outcome.add(sc.id);
  for (const id of [...outcome]) if (role(id) === 'step' || role(id) === 'intro' || role(id) === 'tip') outcome.delete(id);
  let action = (raw[1] ?? []).filter((id) => role(id) === 'step' && !outcome.has(id));
  if (!action.length) {
    const steps = scenes.filter((x) => x.role === 'step' && x.visual.kind === 'rec');
    action = steps.slice(0, Math.min(3, steps.length)).map((x) => x.id);
  }
  const shortIds = [[...outcome].sort((a, b) => scenes.findIndex((x) => x.id === a) - scenes.findIndex((x) => x.id === b)), action];
  const shorts: ShortScript[] = out.shorts.slice(0, 2).flatMap((sh, i) => {
    const ids = shortIds[i];
    if (!ids?.length) return [];
    const purpose = i === 0 ? `Demonstrates the outcome: ${sh.purpose}` : `Teaches one concrete action: ${sh.purpose}`;
    return [{ id: `t${i + 1}`, title: sh.title, hook: sh.hook, purpose, narration: '', visual: { kind: 'card', text: sh.hook }, tips: [], sceneIds: ids }];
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

const normW = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const ACTION_VERB = /^(click|clicking|clicked|press|pressing|type|typing|typed|pick|picking|choose|choosing|select|selecting|open|opening|switch|switching|hit|tap|enter|search|searching|turn|turning|paste|drop|run|start|jump)$/;

/** Is the cue (fuzzily, like the editor's cue timing) in the narration's words? */
function cueSaid(spoken: string[], cue: string): boolean {
  const c = normW(cue).split(' ').filter(Boolean);
  if (!c.length) return false;
  // Token by token, as the editor matches it ("Run/Pause" is the two tokens run, pause).
  const words = spoken.flatMap((w) => w.split(' ').filter(Boolean));
  for (let i = 0; i < words.length; i++) {
    let score = 0;
    for (let k = 0; k < c.length && i + k < words.length; k++) if (words[i + k] === c[k] || (c[k].length > 3 && words[i + k].startsWith(c[k].slice(0, 4)))) score++;
    if (score >= Math.max(1, Math.ceil(c.length * 0.6))) return true;
  }
  return false;
}

/**
 * Cues the editor can find: each click/typing step must play when the voice says it. A cue that is not
 * in the scene's narration (models often copy the step note) is replaced, without a model call, by the
 * words where the narration names the control (or the typed text), else the first action verb. Steps
 * the narration never mentions keep no cue (the export gate reports them).
 */
export function syncCues(steps: string[], given: Record<string, string>, narration: string, rec: Recording): Record<string, string> {
  const raw = narration.split(/\s+/).filter(Boolean);
  const words = raw.map(normW);
  const used = new Set<number>();
  const at = (i: number) => {
    used.add(i);
    return raw.slice(i, i + 3).join(' ');
  };
  const cues: Record<string, string> = {};
  for (const id of steps) {
    const st = rec.steps.find((x) => x.id === id);
    const label = normW(st?.action === 'type' ? `${st.target ?? ''} ${st.text ?? ''}` : st?.target ?? '').split(' ').filter((w) => w.length > 2);
    const names = (w: string, j: number) => !used.has(j) && w.split(' ').some((t) => label.includes(t));
    if (st?.action === 'look') {
      // A result is framed when the voice names it ("the Test loss readout"), if it does.
      if (given[id] && cueSaid(words, given[id])) cues[id] = given[id];
      else {
        const i = label.length ? words.findIndex(names) : -1;
        if (i >= 0) cues[id] = at(i);
      }
      continue;
    }
    if (!st || !['click', 'type', 'press'].includes(st.action)) {
      if (given[id]) cues[id] = given[id];
      continue;
    }
    if (given[id] && cueSaid(words, given[id])) {
      cues[id] = given[id];
      continue;
    }
    let i = words.findIndex(names);
    if (i < 0) i = words.findIndex((w, j) => !used.has(j) && ACTION_VERB.test(w));
    if (i >= 0) cues[id] = at(i);
  }
  return cues;
}

/** Is this cue said in the narration (the same token match the editor uses to time it)? */
export function cueInNarration(narration: string, cue: string): boolean {
  return cueSaid(narration.split(/\s+/).filter(Boolean).map(normW), cue);
}

const Additions = z.object({ additions: z.array(z.object({ id: z.string(), text: z.string() })) });

/**
 * The one substantive rewrite before voicing: each step scene keeps its narration (its opening, which
 * the shorts use, and its cues) and gets teaching sentences appended, up to what its moving footage can
 * carry, grounded in the screen text and the research. Sentences that would freeze the picture are
 * dropped again from the end, without another request.
 */
export async function extendTeaching(script: Script, story: Story, rec: Recording, frames: Frames): Promise<{ script: Script; added: number }> {
  const budgets = stepBudgets(rec, frames);
  const room = script.scenes
    .filter((sc) => sc.visual.kind === 'rec' && sc.role !== 'hook' && sc.role !== 'outro' && sc.role !== 'intro')
    .map((sc) => {
      const steps = (sc.visual as { steps: string[] }).steps;
      const max = steps.reduce((a, id) => a + (budgets.get(id)?.tutorial ?? 0), 0);
      return { id: sc.id, role: sc.role, steps, narration: sc.narration, add: max - wordCount(sc.narration) };
    })
    .filter((x) => x.add >= 12);
  if (!room.length) return { script, added: 0 };
  const research = (story.pages ?? []).map((p) => `### ${p.title}\n${p.text.slice(0, 3000)}`).join('\n\n').slice(0, 14000);
  const r = await chatJson(
    [
      {
        role: 'system',
        content: [
          `You add teaching to the voice-over of a screen-recorded tutorial for "${loadChannel().name}". English, friendly expert, second person, short sentences.`,
          `For each scene listed, write sentences that are spoken AFTER its existing narration, while its footage keeps playing. Teach: what the control or number on screen means, why the result looks the way it does, what to notice, what it shows about how the tool or the idea works, a mistake to avoid. Each scene adds something new: never repeat or paraphrase what any scene already says, no filler, no hype, no "as we saw", no questions to the viewer.`,
          `Grounding: every fact comes from the screen text of that scene's steps or the research. Name only controls that are in the step list. No novelty or time claims, no blanket promises, no numbers that are not on screen or in the research.`,
          `Length: about the given number of words per scene (never more).`,
          `Respond with JSON: {"additions":[{"id":"s3","text":"…"}]}`,
        ].join('\n'),
      },
      { role: 'user', content: `RECORDING STEPS (with screen text):\n${stepList(rec)}\n\nRESEARCH:\n${research}\n\nWHOLE NARRATION SO FAR:\n${script.scenes.map((s) => `${s.id} (${s.role}): ${s.narration}`).join('\n')}\n\nSCENES TO EXTEND:\n${room.map((x) => `- ${x.id} (steps ${x.steps.join(', ')}): add about ${Math.round(x.add * 0.9)} words`).join('\n')}` },
    ],
    Additions,
    8000,
  );
  const next: Script = JSON.parse(JSON.stringify(script));
  const appended = new Map<string, string[]>();
  for (const a of r.additions) {
    const sc = next.scenes.find((s) => s.id === a.id);
    const want = room.find((x) => x.id === a.id);
    if (!sc || !want || !a.text.trim()) continue;
    // Never more than the footage carries: whole sentences, up to the scene's room.
    const keep: string[] = [];
    for (const s of textSentences(a.text.trim())) {
      if (wordCount([...keep, s].join(' ')) > want.add) break;
      keep.push(s);
    }
    if (!keep.length) continue;
    sc.narration = `${sc.narration.trim()} ${keep.join(' ')}`;
    appended.set(sc.id, keep);
  }
  // Fit before voicing: drop appended sentences, last first, from any scene that would freeze.
  for (let i = 0; i < 40; i++) {
    const unfit = unfitScenes(next, checkScriptFit(next, rec, frames)).filter((u) => appended.get(u.id)?.length);
    if (!unfit.length) break;
    for (const u of unfit) {
      const sc = next.scenes.find((s) => s.id === u.id)!;
      const extra = appended.get(u.id)!;
      const last = extra.pop()!;
      sc.narration = sc.narration.slice(0, sc.narration.lastIndexOf(last)).trim();
    }
  }
  const added = wordCount(next.scenes.map((s) => s.narration).join(' ')) - wordCount(script.scenes.map((s) => s.narration).join(' '));
  return { script: next, added };
}
