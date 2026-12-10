import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { createWorker, type Worker } from 'tesseract.js';
import { paths, ROOT } from '../lib/config.ts';
import { EMAIL, foreignWords, type ForeignWord } from './text.ts';

/**
 * Local OCR (tesseract.js, English + Hebrew models from npm, no network) for footage, pop-ups and
 * finished videos: everything the browser's own text cannot vouch for. Frames never leave the PC.
 */

const FF = ffmpegPath as unknown as string;
/** Hebrew needs both: an English-only model turns Hebrew into Latin gibberish and misses it. */
const LANGS = ['eng', 'heb'];
/** OCR noise (icons, blurred areas) produces stray low-confidence tokens. */
const MIN_CONF = 60;

export type OcrWord = { text: string; conf: number; x: number; y: number; w: number; h: number };
export type FrameFinding = { t: number; foreign: ForeignWord[]; emails: number };

function tessdataDir(): string {
  const dir = path.join(paths.models, 'tessdata');
  mkdirSync(dir, { recursive: true });
  for (const l of LANGS) {
    const dest = path.join(dir, `${l}.traineddata.gz`);
    if (existsSync(dest)) continue;
    const src = path.join(ROOT, 'node_modules', '@tesseract.js-data', l, '4.0.0_best_int', `${l}.traineddata.gz`);
    if (!existsSync(src)) throw new Error(`OCR model ${l} missing: run npm ci (package @tesseract.js-data/${l})`);
    copyFileSync(src, dest);
  }
  return dir;
}

let worker: Promise<Worker> | undefined;
function getWorker(): Promise<Worker> {
  worker ??= createWorker(LANGS, 1, { langPath: tessdataDir(), cacheMethod: 'none', gzip: true });
  return worker;
}

/** English-only reader: the second opinion on a word the bilingual reader called foreign. */
let engWorker: Promise<Worker> | undefined;
function getEngWorker(): Promise<Worker> {
  engWorker ??= createWorker('eng', 1, { langPath: tessdataDir(), cacheMethod: 'none', gzip: true });
  return engWorker;
}

export async function closeOcr() {
  for (const p of [worker, engWorker]) if (p) await (await p).terminate();
  worker = undefined;
  engWorker = undefined;
}

/** Words on an image, with confidence and box (image pixels). */
export async function ocrWords(image: string, english = false): Promise<OcrWord[]> {
  const w = await (english ? getEngWorker() : getWorker());
  const { data } = await w.recognize(image, {}, { blocks: true, text: false });
  const out: OcrWord[] = [];
  for (const b of data.blocks ?? [])
    for (const p of b.paragraphs)
      for (const l of p.lines)
        for (const wd of l.words) out.push({ text: wd.text, conf: wd.confidence, x: wd.bbox.x0, y: wd.bbox.y0, w: wd.bbox.x1 - wd.bbox.x0, h: wd.bbox.y1 - wd.bbox.y0 });
  return out;
}

const BIDI = /[‎‏‪-‮⁦-⁩]/g;

/**
 * Which OCR words are real non-Latin text. Calibrated on station footage (Hebrew consent screens,
 * English Claude / AI Studio / Calendar screens): icons and blurred areas yield isolated tokens of
 * 1-3 letters, real text yields words of 3+ letters, several per screen.
 */
export function foreignOnFrame(words: OcrWord[]): ForeignWord[] {
  return foreignCandidates(words).map((x) => x.f);
}

function foreignCandidates(words: OcrWord[], keep: (w: OcrWord) => boolean = () => true): { w: OcrWord; f: ForeignWord }[] {
  const cand = words
    .map((w) => ({ w, f: foreignWords(w.text.replace(BIDI, ''))[0] }))
    .filter((x) => x.f && x.w.conf >= MIN_CONF)
    .map((x) => ({ ...x, letters: [...x.f!.word].filter((c) => /\p{L}/u.test(c)).length }))
    .filter((x) => x.letters >= 3)
    // Shape: real letters are at least ~8 px tall and ~0.35x as wide as tall each; slivers and dots
    // that OCR spells as a word are not text.
    .filter((x) => x.w.h >= 8 && x.w.w >= x.letters * 0.35 * x.w.h)
    .filter((x) => keep(x.w));
  const strong = cand.some((x) => x.letters >= 4 && x.w.conf >= 85);
  return cand.length >= 2 || strong ? cand.map((x) => ({ w: x.w, f: x.f! })) : [];
}

/**
 * Second look at each flagged word: its line, cropped and enlarged 3x, read again. Real text reads
 * as the same script again; an icon, a cursor or pixel art that looked like a short word at video
 * scale reads as something else. The frame counts only when at least one word is confirmed.
 */
/** Confidence a flagged word must reach again on its own enlarged crop. */
const CONFIRM_CONF = 80;
/** Confidence at which the English-only reader overrules a foreign reading of the same crop. */
const ENGLISH_CONF = 70;

/** Mean grey level of a strip of the image (0-255), or undefined when it falls outside. */
function stripMean(image: string, x: number, y: number, w: number, h: number): number | undefined {
  if (y < 0 || w < 2 || h < 1) return undefined;
  try {
    const raw = execFileSync(FF, ['-v', 'error', '-i', image, '-vf', `crop=${Math.round(w)}:${Math.round(h)}:${Math.round(x)}:${Math.round(y)},format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 1 << 20 });
    if (!raw.length) return undefined;
    let sum = 0;
    for (const v of raw) sum += v;
    return sum / raw.length;
  } catch {
    return undefined;
  }
}

/**
 * A line cut off by a sticky header (or the screen edge) while scrolling: its letters sit right on the
 * boundary between two differently coloured regions, so the thin strip just above the word does not
 * match the strip just below it. Real text has the same background above and below.
 */
export function cutOffLine(image: string, w: OcrWord): boolean {
  const band = 3;
  const above = stripMean(image, w.x, w.y - band - 1, w.w, band);
  const below = stripMean(image, w.x, w.y + w.h + 1, w.w, band);
  if (above === undefined || below === undefined) return true; // touches the frame edge: cut off
  return Math.abs(above - below) > CUT_DIFF;
}
/** Grey-level difference (0-255) between the strips above and below a word that marks a cut-off line. */
const CUT_DIFF = 10;

async function confirmForeign(image: string, cands: { w: OcrWord; f: ForeignWord }[]): Promise<boolean> {
  const dir = path.join(path.dirname(image), '.confirm');
  mkdirSync(dir, { recursive: true });
  try {
    for (const [i, { w }] of cands.entries()) {
      // Tight crop of the word itself: neighbouring text must not lend it confidence.
      const pad = Math.max(4, Math.round(w.h * 0.5));
      const x0 = Math.max(0, Math.round(w.x - pad));
      const y0 = Math.max(0, Math.round(w.y - pad));
      const cw = Math.round(w.w + 2 * pad);
      const ch = Math.round(w.h + 2 * pad);
      const out = path.join(dir, `c${i}.png`);
      execFileSync(FF, ['-y', '-v', 'error', '-i', image, '-vf', `crop='min(${cw},iw-${x0})':'min(${ch},ih-${y0})':${x0}:${y0},scale=iw*3:ih*3:flags=lanczos`, '-frames:v', '1', out]);
      if (!existsSync(out)) return true; // cannot check: keep the finding
      // English text the bilingual reader misread (cut by an overlay, a dropdown or the screen edge)
      // reads as a confident Latin word with the English-only reader; real Hebrew does not.
      const eng = (await ocrWords(out, true)).filter((x) => x.conf >= ENGLISH_CONF && (x.text.match(/[A-Za-z]/g) ?? []).length >= 3);
      if (eng.length) continue;
      const again = (await ocrWords(out)).filter((x) => x.conf >= CONFIRM_CONF);
      if (again.some((x) => [...(foreignWords(x.text.replace(BIDI, ''))[0]?.word ?? '')].filter((c) => /\p{L}/u.test(c)).length >= 2)) return true;
    }
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Confident non-Latin words and e-mail addresses on one image. */
export async function scanImage(image: string): Promise<{ foreign: ForeignWord[]; emails: number; words: OcrWord[] }> {
  const words = await ocrWords(image);
  const cands = foreignCandidates(words, (w) => !cutOffLine(image, w));
  const foreign = cands.length && (await confirmForeign(image, cands)) ? cands.map((x) => x.f) : [];
  const emails = (words.map((w) => w.text).join(' ').match(EMAIL) ?? []).length;
  return { foreign, emails, words };
}

/** Frames of a video at the given times (seconds) into a fresh folder. */
export function extractFrames(video: string, times: number[], dir: string, width = 1920): { t: number; file: string }[] {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const out: { t: number; file: string }[] = [];
  times.forEach((t, i) => {
    const file = path.join(dir, `f${String(i).padStart(5, '0')}.png`);
    execFileSync(FF, ['-y', '-v', 'error', '-ss', Math.max(0, t).toFixed(3), '-i', video, '-frames:v', '1', '-vf', `scale=${width}:-2`, file]);
    if (existsSync(file)) out.push({ t, file });
  });
  return out;
}

/** Sample times: every `step` seconds plus a few frames around each transition (scene or step boundary). */
export function sampleTimes(duration: number, step: number, transitions: number[] = []): number[] {
  const ts = new Set<number>();
  for (let t = 0.2; t < duration; t += step) ts.add(Math.round(t * 100) / 100);
  for (const x of transitions) for (const d of [-0.35, 0.15, 0.6]) if (x + d > 0 && x + d < duration) ts.add(Math.round((x + d) * 100) / 100);
  return [...ts].sort((a, b) => a - b);
}

/** OCR a whole video at the sample times. Returns only frames with findings. */
export async function scanVideo(video: string, times: number[], workDir: string, width = 1920): Promise<{ frames: number; findings: FrameFinding[] }> {
  const frames = extractFrames(video, times, workDir, width);
  const findings: FrameFinding[] = [];
  for (const f of frames) {
    const r = await scanImage(f.file);
    if (r.foreign.length || r.emails) findings.push({ t: f.t, foreign: r.foreign, emails: r.emails });
  }
  // Frames are kept only when something was found (for the operator to look at), never sent anywhere.
  for (const f of frames) if (!findings.some((x) => x.t === f.t)) rmSync(f.file, { force: true });
  if (!readdirSync(workDir).length) rmSync(workDir, { recursive: true, force: true });
  return { frames: frames.length, findings };
}
