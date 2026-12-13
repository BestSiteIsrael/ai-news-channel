import { execFileSync } from 'node:child_process';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import type { Narration, Word } from '../tts/index.ts';
import type { Recording, RecStepResult as RecordedStep } from '../record/types.ts';
import { FPS } from '../../remotion/types.ts';

/**
 * Fitting narration to the footage that moves, without a model call: a scene's voice track may be
 * shortened only at a complete sentence boundary, and only while the sentences that remain still say
 * the action (its cue) and what it did (its outcome). Audio, captions (word timings), cue timing and
 * the scene length all come from the same cut, so they cannot drift apart.
 */

const SENTENCE_END = /[.!?]["')\]”’]*$/;
const STOP = new Set(['the', 'and', 'your', 'you', 'this', 'that', 'then', 'with', 'from', 'into', 'onto', 'for', 'now', 'its', 'are', 'was', 'has', 'have', 'will', 'can', 'like', 'just', 'here', 'there', 'their', 'them', 'they', 'what', 'when', 'where', 'which', 'while', 'button', 'click', 'press', 'choose', 'select', 'turn', 'open', 'type', 'start', 'starts', 'show', 'shows']);
const kw = (t: string) => t.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w));

/** Word index ranges [start, end) of each sentence of the spoken words. */
export function sentences(words: Pick<Word, 'w'>[]): [number, number][] {
  const out: [number, number][] = [];
  let s = 0;
  words.forEach((w, i) => {
    if (SENTENCE_END.test(w.w) || i === words.length - 1) {
      out.push([s, i + 1]);
      s = i + 1;
    }
  });
  return out;
}

/** Same sentence split for plain text (before it is voiced). */
export function textSentences(text: string): string[] {
  return (text.match(/[^.!?]+[.!?]+["')\]”’]*\s*|[^.!?]+$/g) ?? [text]).map((x) => x.trim()).filter(Boolean);
}

/**
 * How many leading sentences must stay so the scene still explains itself:
 *  - every sentence up to the one that says each click / typing / named result (its cue);
 *  - after the last action, the first sentence that states what it did (a word of the step's own
 *    description that is not the control's name), when the narration has one;
 *  - a scene without actions keeps at least its first sentence.
 */
export function requiredSentences(sents: string[], steps: Pick<RecordedStep, 'action' | 'target' | 'text' | 'note'>[], cueSentence: (number | undefined)[]): number {
  let need = 1;
  for (const i of cueSentence) if (i !== undefined) need = Math.max(need, i + 1);
  const acts = steps.filter((s) => ['click', 'type', 'press'].includes(s.action));
  if (acts.length) {
    const names = new Set(acts.flatMap((s) => kw(`${s.target ?? ''} ${s.text ?? ''}`)));
    const outcome = new Set(steps.flatMap((s) => kw(s.note ?? '')).filter((w) => !names.has(w)));
    const lastAct = Math.max(0, ...cueSentence.filter((x): x is number => x !== undefined));
    const hit = sents.findIndex((s, i) => i >= lastAct && kw(s).some((w) => outcome.has(w)));
    if (hit >= 0) need = Math.max(need, hit + 1);
  }
  return Math.min(need, sents.length);
}

/** Index of the sentence that contains the word starting at time t. */
export function sentenceAt(words: Word[], t: number | undefined): number | undefined {
  if (t === undefined) return undefined;
  const i = words.findIndex((w) => Math.abs(w.start - t) < 1e-6);
  if (i < 0) return undefined;
  return sentences(words).findIndex(([a, b]) => i >= a && i < b);
}

/** The first `keep` sentences of a voiced scene: words, length and loudness, cut in the pause after the sentence. */
export function cutNarration(n: Narration, keep: number): { narration: Narration; cut: number } | undefined {
  const sents = sentences(n.words);
  if (keep >= sents.length) return undefined;
  const last = n.words[sents[keep - 1][1] - 1];
  const next = n.words[sents[keep - 1][1]];
  // In the pause between the sentences, never into the next word.
  const cut = Math.min(last.end + 0.35, next ? (last.end + next.start) / 2 + 0.05 : last.end + 0.35, next ? next.start - 0.02 : Infinity);
  const duration = cut + 0.3;
  const words = n.words.slice(0, sents[keep - 1][1]);
  const frames = Math.ceil(duration * FPS);
  const levels = n.levels.slice(0, frames).map((v, i) => (i / FPS > cut ? 0 : v));
  return { narration: { ...n, words, duration, levels }, cut };
}

/**
 * The voice starts later in its scene: a scene that opens on a click shows the screen before it (what
 * is about to be clicked) instead of clicking during the cross-fade. Pure; the audio is written by writeLead.
 */
export function leadNarration(n: Narration, lead: number, workDir?: string): Narration {
  const out = workDir ? path.join(workDir, `${n.id}-lead${Math.round(lead * 100)}.wav`) : n.out;
  const pad = Math.round(lead * FPS);
  return { ...n, out, duration: n.duration + lead, words: n.words.map((w) => ({ ...w, start: w.start + lead, end: w.end + lead })), levels: [...new Array(pad).fill(0), ...n.levels] };
}

/** Write a lead-in narration's audio: silence, then the original voice. */
export function writeLead(src: string, out: string, lead: number) {
  const ms = Math.round(lead * 1000);
  execFileSync(ffmpegPath as unknown as string, ['-v', 'error', '-y', '-i', src, '-af', `adelay=${ms}:all=1`, out]);
}

/** Write the cut audio (a short fade at the cut, then silence to the scene's end). */
export function writeCut(src: string, out: string, cut: number, duration: number) {
  execFileSync(ffmpegPath as unknown as string, ['-v', 'error', '-y', '-i', src, '-af', `atrim=0:${cut.toFixed(3)},afade=t=out:st=${Math.max(0, cut - 0.06).toFixed(3)}:d=0.06,apad=whole_dur=${duration.toFixed(3)}`, out]);
}

/** Estimated narration of a text before it is voiced (the voice speaks ~2.6 words a second, pausing at sentence ends). */
export function estimateNarration(id: string, text: string, wordsPerSecond = 3.1): Narration {
  const raw = text.split(/\s+/).filter(Boolean);
  let t = 0.1;
  const words: Word[] = raw.map((w) => {
    const d = Math.max(0.18, (1 / wordsPerSecond) * Math.min(2, 0.55 + w.replace(/[^a-z0-9]/gi, '').length / 9));
    const word = { w, start: t, end: t + d * 0.9 };
    t += d + (SENTENCE_END.test(w) ? 0.4 : /[,;:]$/.test(w) ? 0.15 : 0);
    return word;
  });
  const duration = t + 0.3;
  return { id, out: `${id}.wav`, duration, engine: 'estimate', words, levels: new Array(Math.ceil(duration * FPS)).fill(0.5) };
}

export const cutFile = (workDir: string, id: string, keep: number) => path.join(workDir, `${id}-fit${keep}.wav`);

export type StepLookup = (id: string) => Recording['steps'][number] | undefined;
