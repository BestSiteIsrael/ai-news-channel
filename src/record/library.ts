import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ROOT } from '../lib/config.ts';
import type { Story } from '../types.ts';
import { recordClean } from './clean.ts';
import { planQuality, QualityRejected } from './quality.ts';
import { RecPlanSchema, type Recording } from './types.ts';

/**
 * Verified fallback tutorials: public AI tools that work in a fresh browser with no login, payment or
 * personal data. Each entry's steps were replayed in a clean headless browser and its controls and
 * result checked before it was added. A fallback run replays these steps instead of asking a model to
 * invent browser steps, and checks the same controls and result again.
 */
export const LIBRARY_FILE = path.join(ROOT, 'library', 'tutorials.json');

const EntrySchema = z.object({
  id: z.string(),
  /** The tool's own page (also the story URL, so it is never covered twice in a row). */
  url: z.string().url(),
  topic: z.string(),
  episodeTitle: z.string(),
  description: z.string(),
  tags: z.array(z.string()),
  thumbnailText: z.string(),
  /** What the viewer learns to do, and the result they will see (grounds the narration). */
  task: z.string(),
  result: z.string(),
  /** Facts about the tool, written from its own pages (grounds the narration and the fact check). */
  facts: z.string(),
  plan: RecPlanSchema,
  /** Steps whose control must be found on the page by its real label (never guessed). */
  controls: z.array(z.string()),
  /** Step id -> text that must be on screen after that step (the expected result). */
  expect: z.record(z.string(), z.string()),
  /** Step id -> page probe (src/record/probes.ts) whose verdict must pass after that step (e.g. regions separated, loss below a threshold). */
  probes: z.record(z.string(), z.string()).optional(),
  verified: z.object({ at: z.string(), how: z.string(), footage: z.number() }).optional(),
});
export type LibraryEntry = z.infer<typeof EntrySchema>;

export function loadLibrary(file = LIBRARY_FILE): LibraryEntry[] {
  if (!existsSync(file)) return [];
  return z.array(EntrySchema).parse(JSON.parse(readFileSync(file, 'utf8')));
}

export function libraryStory(e: LibraryEntry): Story {
  const text = `${e.task}\n\nWhat the viewer sees at the end: ${e.result}\n\n${e.facts}`;
  return {
    id: `library-${e.id}`,
    title: e.episodeTitle,
    url: e.url,
    source: 'verified fallback library',
    publishedAt: e.verified?.at ?? new Date().toISOString(),
    relatedUrls: [],
    sourceText: text,
    lowConfidence: false,
    reason: 'verified hands-on tutorial (fallback library)',
    pages: [{ id: 'P1', kind: 'official', title: e.topic, url: e.url, text }],
  } as Story;
}

/** What is wrong with a replay: a control not found by its label, or the expected result missing. */
export function replayProblems(e: LibraryEntry, rec: Pick<Recording, 'steps'>): string[] {
  const problems: string[] = [];
  for (const id of e.controls) {
    const s = rec.steps.find((x) => x.id === id);
    if (!s?.ok) problems.push(`control for ${id} not found (${s?.error ?? 'step missing'})`);
    else if (s.via === 'vision') problems.push(`control for ${id} was only guessed from the screenshot`);
  }
  for (const [id, want] of Object.entries(e.expect)) {
    const s = rec.steps.find((x) => x.id === id);
    if (!s?.ok || !new RegExp(want, 'i').test(s.pageText ?? '')) problems.push(`expected result missing after ${id}: /${want}/`);
  }
  for (const [id, name] of Object.entries(e.probes ?? {})) {
    const s = rec.steps.find((x) => x.id === id);
    if (!s?.ok || s.probe?.name !== name) problems.push(`result check ${name} missing after ${id}`);
    else if (s.probe.problem) problems.push(`result check ${name} after ${id}: ${s.probe.problem}`);
  }
  return problems;
}

/** Replay one entry in a fresh browser (cloud mode, no profile) and check its controls and result. */
export async function replayEntry(e: LibraryEntry, episodeId: string, outDir: string): Promise<Recording> {
  const weak = planQuality(e.plan);
  if (weak.length) throw new QualityRejected(`library entry ${e.id} is not a tutorial: ${weak.join('; ')}`);
  const prev = process.env.RECORD_NO_VISION;
  process.env.RECORD_NO_VISION = '1';
  try {
    const rec = await recordClean(e.plan, { episodeId, outDir, where: 'cloud', maxTakes: 2 });
    const problems = replayProblems(e, rec);
    if (problems.length) throw new QualityRejected(`library entry ${e.id} broke: ${problems.join('; ')}`);
    return rec;
  } finally {
    if (prev === undefined) delete process.env.RECORD_NO_VISION;
    else process.env.RECORD_NO_VISION = prev;
  }
}
