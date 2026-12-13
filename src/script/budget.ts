import type { Recording } from '../record/types.ts';
import type { Episode, Script } from '../types.ts';
import { buildEdit, clipFor, type FitNote } from '../render/walk.ts';
import { actionResponses, frozenSpans, LAYOUT, longestStill, sceneStills, type Frames } from '../render/activity.ts';
import { estimateNarration, textSentences } from '../render/fit.ts';
import { MAX_STILL_SECONDS } from '../lang/stills.ts';
import { FPS } from '../../remotion/types.ts';

/**
 * Narration budgets from the footage that moves (no model calls). Before anything is voiced, the
 * script is checked with estimated word timings through the same edit and still-screen prediction the
 * renderer and the export gate use, so a scene that cannot fit is shortened in text, not in audio.
 */

/** About how many words a scene showing only this step can carry before the screen holds still too long. */
export function stepBudgets(rec: Recording, frames: Frames): Map<string, { short: number; tutorial: number }> {
  const frozen = frozenSpans(frames);
  const responses = actionResponses(frames, rec.steps);
  const out = new Map<string, { short: number; tutorial: number }>();
  for (const st of rec.steps.filter((s) => s.ok && s.action !== 'manual')) {
    const label = st.target ?? 'it';
    const verb = st.action === 'type' ? `Type "${st.text ?? ''}".` : st.action === 'click' ? `Click ${label}.` : st.action === 'press' ? `Press ${st.target ?? 'Enter'}.` : `Here is ${label}.`;
    const fits = (limit: number, words: number) => {
      const filler = Array.from({ length: words }, (_, i) => (i % 9 === 8 ? 'word.' : 'word')).join(' ');
      const text = `${verb} ${filler}`.trim();
      const n = estimateNarration(st.id, text);
      const cues = ['click', 'type', 'press', 'look'].includes(st.action) ? { [st.id]: verb.replace(/[."]/g, '').split(' ').slice(0, 3).join(' ') } : {};
      const clip = clipFor({ steps: [st.id], cues }, rec, n.words, frozen, responses);
      if (!clip) return false;
      const scene = { durationInFrames: Math.ceil(n.duration * FPS), visual: { kind: 'rec' as const, clip } };
      const layouts = limit === MAX_STILL_SECONDS.short ? [LAYOUT.portrait] : [LAYOUT.landscape, LAYOUT.portrait];
      return Math.max(...layouts.map((l) => longestStill(sceneStills(scene, frames, l)))) <= limit - (limit >= 10 ? 1 : 0.5);
    };
    const most = (limit: number) => {
      let w = 0;
      for (let k = 2; k <= 90; k += 2) {
        if (fits(limit, k)) w = k;
        else if (w) break;
      }
      return w + verb.split(' ').length;
    };
    out.set(st.id, { short: most(MAX_STILL_SECONDS.short), tutorial: most(MAX_STILL_SECONDS.tutorial) });
  }
  return out;
}

/** Fit of a script before voicing: the edit built from estimated timings, with each group's verdict per scene. */
export function checkScriptFit(script: Script, rec: Recording, frames: Frames): FitNote[] {
  const narrations = script.scenes.map((s) => estimateNarration(s.id, s.narration));
  const edit = buildEdit({ id: 'fit-check', script } as Episode, narrations, rec, { frames });
  return edit.fit ?? [];
}

/** Scenes whose needed sentences cannot fit, with roughly how many words they may have. */
export function unfitScenes(script: Script, fit: FitNote[]): { id: string; n: number; maxWords: number; why: string }[] {
  const out = new Map<string, { id: string; n: number; maxWords: number; why: string }>();
  for (const f of fit.filter((x) => x.unfit)) {
    const sc = script.scenes.find((x) => x.id === f.scene);
    if (!sc) continue;
    // Words of the sentences it had to keep (the fitter already dropped the ones it could).
    const words = textSentences(sc.narration).slice(0, f.kept).join(' ').split(/\s+/).filter(Boolean).length;
    // Seconds of narration over the footage that moves, at ~2.6 words a second.
    const over = f.still - (f.limit - (f.limit >= 10 ? 1 : 0.5));
    const maxWords = Math.max(8, Math.floor(words - over * 2.6 - 2));
    const prev = out.get(sc.id);
    if (!prev || maxWords < prev.maxWords) out.set(sc.id, { id: sc.id, n: script.scenes.indexOf(sc) + 1, maxWords, why: `${f.group}: the screen would hold still ${f.still}s (limit ${f.limit}s)` });
  }
  return [...out.values()];
}

/** The agreed full-tutorial length. */
export const TUTORIAL_MIN_S = 180;
export const TUTORIAL_MAX_S = 360;
export const PRE_VOICE_MARGIN_S = 15;

/** Seconds of the landscape tutorial an edit of these narrations would run (scenes plus opening/closing). */
function tutorialSeconds(edit: ReturnType<typeof buildEdit>): number {
  const o = edit.outputs.find((x) => x.name === 'tutorial-landscape') ?? edit.outputs[0];
  const p = o.props as { scenes: { durationInFrames: number }[]; opening?: { durationInFrames: number }; closing?: { durationInFrames: number } };
  return (p.scenes.reduce((a, s) => a + s.durationInFrames, 0) + (p.opening?.durationInFrames ?? 0) + (p.closing?.durationInFrames ?? 0)) / FPS;
}

/**
 * What the moving footage of a recording can carry at most, before any model call: every step narrated
 * up to its tutorial budget at the measured speaking pace, cut to the footage that moves. A recording
 * whose best case is under the agreed length cannot make a full tutorial without padding.
 */
export function footageCapacity(rec: Recording, frames: Frames): { seconds: number; words: number } {
  const budgets = stepBudgets(rec, frames);
  const ok = rec.steps.filter((s) => s.ok && budgets.has(s.id));
  const scenes = ok.map((s, i) => {
    const words = budgets.get(s.id)!.tutorial;
    const text = Array.from({ length: words }, (_, k) => (k % 12 === 11 ? 'word.' : 'word')).join(' ') + '.';
    return { id: `c${i + 1}`, role: i === 0 ? 'intro' : 'step', title: s.id, narration: text, visual: { kind: 'rec' as const, steps: [s.id], cues: {} } };
  });
  const script = { topic: '', episodeTitle: '', description: '', tags: [], thumbnailText: '', scenes, shorts: [] } as unknown as Script;
  const narrations = scenes.map((s) => estimateNarration(s.id, s.narration));
  const edit = buildEdit({ id: 'capacity', script } as Episode, narrations, rec, { frames });
  return { seconds: Math.round(tutorialSeconds(edit)), words: [...budgets.values()].reduce((a, b) => a + b.tutorial, 0) };
}

/** The script cannot make the agreed tutorial before any voice is requested (no TTS was spent). */
export class PreVoiceShort extends Error {}

export type PreVoice = { ok: boolean; seconds: number; words: number; unsaid: string[]; problems: string[] };

/**
 * The last check before any voice is requested, on the final narration (after the fact check and every
 * rewrite): each click/type/press is said in its scene (its cue is in the words), and the tutorial,
 * timed at the measured speaking pace through the same edit the renderer makes, reaches the agreed length.
 */
export function preVoiceCheck(script: Script, rec: Recording, frames: Frames, cueSaid: (words: string, cue: string) => boolean): PreVoice {
  const narrations = script.scenes.map((s) => estimateNarration(s.id, s.narration));
  const edit = buildEdit({ id: 'pre-voice', script } as Episode, narrations, rec, { frames });
  const seconds = Math.round(tutorialSeconds(edit));
  const words = script.scenes.reduce((a, s) => a + s.narration.split(/\s+/).filter(Boolean).length, 0);
  const unsaid: string[] = [];
  for (const sc of script.scenes) {
    if (sc.visual.kind !== 'rec') continue;
    for (const id of sc.visual.steps) {
      const st = rec.steps.find((x) => x.id === id);
      if (!st || !['click', 'type', 'press'].includes(st.action)) continue;
      const cue = sc.visual.cues?.[id];
      if (!cue || !cueSaid(sc.narration, cue)) unsaid.push(`${sc.id}/${id} ${st.target ?? st.action}`);
    }
  }
  const problems: string[] = [];
  // A margin over the 180 s floor: the estimate was within about 5% of the real Gemini voice (runs 8, 9).
  if (seconds < TUTORIAL_MIN_S + PRE_VOICE_MARGIN_S) problems.push(`the tutorial would run about ${seconds}s (${words} words), under the ${TUTORIAL_MIN_S + PRE_VOICE_MARGIN_S}s needed for a safe ${TUTORIAL_MIN_S / 60}-minute tutorial`);
  if (seconds > TUTORIAL_MAX_S) problems.push(`the tutorial would run about ${seconds}s, over ${TUTORIAL_MAX_S}s`);
  if (unsaid.length) problems.push(`actions the narration does not say: ${unsaid.join(', ')}`);
  return { ok: !problems.length, seconds, words, unsaid, problems };
}
