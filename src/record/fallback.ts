import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { researchedEnough, researchTopic } from '../content/research.ts';
import { ingest } from '../ingest/index.ts';
import { paths } from '../lib/config.ts';
import { setStage } from '../lib/usage.ts';
import { log, warn } from '../lib/util.ts';
import { LanguageGateError } from '../lang/switch.ts';
import { recordCovered } from '../rank/history.ts';
import { selectStories, type Cluster } from '../rank/select.ts';
import { localStore } from '../store/local.ts';
import type { Episode } from '../types.ts';
import { recordClean } from './clean.ts';
import { libraryStory, loadLibrary, replayEntry } from './library.ts';
import { OutcomeFailed } from './outcome.ts';
import { guardPlan, planRecording } from './plan.ts';
import { planQuality, QualityRejected } from './quality.ts';
import type { Recording } from './types.ts';
import { footageCapacity, TUTORIAL_MIN_S } from '../script/budget.ts';
import { loadFrames } from '../render/activity.ts';

/** The recording station (signed-in Chrome profile on the owner's PC) cannot be used right now. */
export class StationUnavailable extends Error {}

export function stationAvailable(): { ok: boolean; why?: string } {
  if (['1', 'true', 'yes'].includes((process.env.STATION_OFFLINE ?? '').toLowerCase())) return { ok: false, why: 'STATION_OFFLINE is set' };
  const p = process.env.STATION_PROFILE;
  if (!p) return { ok: false, why: 'no STATION_PROFILE on this machine' };
  if (!existsSync(p)) return { ok: false, why: 'the station profile folder is missing' };
  return { ok: true };
}

const STATION_LAUNCH = /user data directory is already in use|ProcessSingleton|Executable doesn't exist|chrome.*(not found|failed to launch)|Target page, context or browser has been closed/i;

/** Errors after which the topic is skipped and a public-screen episode is made instead. */
export function isFallbackReason(e: unknown): boolean {
  return e instanceof LanguageGateError || e instanceof StationUnavailable || e instanceof OutcomeFailed || e instanceof QualityRejected;
}

/** Record an episode as planned: station (signed in) or cloud mode (public pages, no profile). */
export async function recordPlanned(ep: Episode, recDir: string): Promise<Recording> {
  if (!ep.plan) throw new Error(`Episode ${ep.id} has no recording plan`);
  mkdirSync(recDir, { recursive: true });
  const g = guardPlan(ep.plan);
  if (g.dropped.length) {
    warn(`record: ${ep.id}: not performing sign-in / credential steps: ${g.dropped.join('; ')}`);
    ep.plan = g.plan;
    localStore.save(ep);
  }
  if (ep.recordWhere === 'station') {
    const st = stationAvailable();
    if (!st.ok) throw new StationUnavailable(`recording station unavailable: ${st.why}`);
    try {
      return await recordClean(ep.plan, { episodeId: ep.id, outDir: recDir, where: 'station', profileDir: process.env.STATION_PROFILE, channel: 'chrome' });
    } catch (e) {
      if (!isFallbackReason(e) && STATION_LAUNCH.test((e as Error).message)) throw new StationUnavailable(`recording station unavailable: ${(e as Error).message.split('\n')[0].slice(0, 200)}`);
      throw e;
    }
  }
  return recordClean(ep.plan, { episodeId: ep.id, outDir: recDir, where: 'cloud' });
}

/**
 * Record the episode; when its screens cannot be made English through a supported route (or the
 * station is unavailable), mark it skipped and make a public-screen episode from the next candidate
 * topic, recorded in cloud mode (no signed-in profile). Returns the episode that was recorded.
 */
export async function recordOrFallback(ep: Episode, maxFallbacks = 3, skipLibrary: string[] = []): Promise<{ ep: Episode; rec: Recording }> {
  const recDir = path.join(paths.work, ep.id, 'rec');
  const saved = path.join(recDir, 'recording.json');
  if (existsSync(saved)) return { ep, rec: JSON.parse(readFileSync(saved, 'utf8')) as Recording };
  // A topic already ruled out (an earlier run stopped after the skip) resumes at the fallback.
  // Safe restart: a fallback already recorded for this topic is resumed from its saved assets (its
  // recording, script and any voice), never recorded or written again.
  const prior = ep.skipped?.fallbackId ? localStore.get(ep.skipped.fallbackId) : undefined;
  const priorRec = prior && path.join(paths.work, prior.id, 'rec', 'recording.json');
  if (prior && priorRec && prior.status !== 'skipped' && !skipLibrary.includes(prior.library ?? '') && existsSync(priorRec)) {
    log(`fallback: resuming ${prior.id} (${prior.library ?? 'fallback'}) from its saved recording${prior.script.scenes.length ? ' and script' : ''}`);
    return { ep: prior, rec: JSON.parse(readFileSync(priorRec, 'utf8')) as Recording };
  }
  if (ep.status === 'skipped') log(`fallback: ${ep.id} was skipped earlier (${ep.skipped?.kind}); resuming with a fallback topic`);
  else try {
    setStage('record', ep.id);
    return { ep, rec: await recordPlanned(ep, recDir) };
  } catch (e) {
    if (!isFallbackReason(e)) throw e;
    const kind = e instanceof LanguageGateError ? `language-${e.kind}` : e instanceof OutcomeFailed ? 'outcome-error' : e instanceof QualityRejected ? 'not-a-tutorial' : 'station-unavailable';
    warn(`fallback: skipping ${ep.id} "${ep.script.episodeTitle}": ${(e as Error).message.slice(0, 300)}`);
    ep.status = 'skipped';
    ep.skipped = { at: new Date().toISOString(), kind, host: e instanceof LanguageGateError ? e.host : undefined, reason: (e as Error).message.slice(0, 500) };
    localStore.save(ep);
  }

  // Verified walkthroughs first: replay saved steps on public tools (no model invents browser steps).
  const lib = loadLibrary().filter((e) => e.verified && !skipLibrary.includes(e.id));
  if (lib.length) return replayLibrary(ep, lib);

  // Candidates: the ones ranked with this topic, else a fresh ranking (already-covered topics excluded).
  let pool: Cluster[] = [...(ep.backups ?? [])];
  const tried = new Set<string>([ep.stories[0]?.url]);
  // Plans rejected before recording are cheap (no narration, no voice), so more candidates are looked at
  // than are recorded.
  let recorded = 0;
  for (let attempt = 0; attempt < maxFallbacks * 3 && recorded < maxFallbacks; attempt++) {
    if (!pool.length) {
      setStage('select', ep.id);
      log('fallback: ranking fresh candidates');
      pool = (await selectStories(await ingest(), { picks: 8, publicOnly: true, exclude: tried })).filter((c) => !tried.has(c.lead.url));
      if (!pool.length) break;
    }
    const c = pool.shift()!;
    if (tried.has(c.lead.url)) continue;
    tried.add(c.lead.url);
    setStage('research', ep.id);
    const story = await researchTopic(c);
    if (!story || !researchedEnough(story)) continue;
    let planned: Awaited<ReturnType<typeof planRecording>>;
    const prev = process.env.RECORD_WHERE;
    process.env.RECORD_WHERE = 'cloud'; // public screens only: no account, no sign-in, no station
    try {
      setStage('plan', ep.id);
      planned = await planRecording(story);
    } catch (err) {
      warn(`fallback: plan failed for "${story.title.slice(0, 60)}": ${(err as Error).message.slice(0, 200)}`);
      continue;
    } finally {
      if (prev === undefined) delete process.env.RECORD_WHERE;
      else process.env.RECORD_WHERE = prev;
    }
    // Before any narration or voice is paid for: a real walkthrough, not one page read aloud.
    let weak = planQuality(planned.plan);
    if (weak.length) {
      // One more try with the reasons (one request, cheaper than researching another topic).
      warn(`fallback: plan for "${story.title.slice(0, 60)}" rejected (${weak.join('; ')}); asking once for a real walkthrough`);
      process.env.RECORD_WHERE = 'cloud';
      try {
        setStage('plan', ep.id);
        planned = await planRecording(story, weak);
        weak = planQuality(planned.plan);
      } catch (err) {
        weak = [`replan failed: ${(err as Error).message.slice(0, 120)}`];
      } finally {
        if (prev === undefined) delete process.env.RECORD_WHERE;
        else process.env.RECORD_WHERE = prev;
      }
    }
    if (weak.length) {
      warn(`fallback: plan for "${story.title.slice(0, 60)}" rejected: ${weak.join('; ')}; trying the next candidate`);
      continue;
    }
    const now = new Date().toISOString();
    const fb: Episode = {
      id: localStore.nextId(ep.date),
      date: ep.date,
      status: 'awaiting_recording',
      createdAt: now,
      updatedAt: now,
      stories: [story],
      format: 'walkthrough',
      plan: planned.plan,
      recordWhere: 'cloud',
      script: { topic: planned.topic, episodeTitle: planned.episodeTitle, description: planned.description, tags: planned.tags, thumbnailText: planned.thumbnailText, scenes: [], shorts: [] },
      factCheck: [],
      backups: pool,
      fallbackFor: ep.id,
    };
    localStore.save(fb);
    ep.skipped!.fallbackId = fb.id;
    localStore.save(ep);
    log(`fallback: ${fb.id} "${fb.script.episodeTitle}" replaces ${ep.id} (public screens, cloud mode)`);
    recorded++;
    try {
      setStage('record', fb.id);
      const rec = await recordPlanned(fb, path.join(paths.work, fb.id, 'rec'));
      recordCovered([{ url: story.url, title: story.title }], ep.date);
      return { ep: fb, rec };
    } catch (err) {
      if (!isFallbackReason(err)) throw err;
      warn(`fallback: ${fb.id} could not be recorded cleanly either: ${(err as Error).message.slice(0, 200)}`);
      fb.status = 'skipped';
      fb.skipped = { at: new Date().toISOString(), kind: err instanceof LanguageGateError ? `language-${err.kind}` : err instanceof OutcomeFailed ? 'outcome-error' : err instanceof QualityRejected ? 'not-a-tutorial' : 'station-unavailable', reason: (err as Error).message.slice(0, 500) };
      localStore.save(fb);
    }
  }
  throw new Error(`fallback: no public-screen topic could be recorded cleanly for ${ep.date}`);
}

/**
 * Replay the verified library walkthroughs, starting from a different entry each day, until one still
 * has its controls and its expected result. Each entry is checked before any narration or voice.
 */
async function replayLibrary(ep: Episode, lib: ReturnType<typeof loadLibrary>): Promise<{ ep: Episode; rec: Recording }> {
  const day = Math.floor(Date.parse(`${ep.date}T00:00:00Z`) / 86400000) || 0;
  const order = lib.map((_, i) => lib[(day + i) % lib.length]);
  const broke: string[] = [];
  for (const e of order) {
    const now = new Date().toISOString();
    const fb: Episode = {
      id: localStore.nextId(ep.date),
      date: ep.date,
      status: 'awaiting_recording',
      createdAt: now,
      updatedAt: now,
      stories: [libraryStory(e)],
      format: 'walkthrough',
      plan: e.plan,
      recordWhere: 'cloud',
      script: { topic: e.topic, episodeTitle: e.episodeTitle, description: e.description, tags: e.tags, thumbnailText: e.thumbnailText, scenes: [], shorts: [] },
      factCheck: [],
      fallbackFor: ep.id,
      library: e.id,
    };
    localStore.save(fb);
    ep.skipped!.fallbackId = fb.id;
    localStore.save(ep);
    log(`fallback: ${fb.id} replays verified library walkthrough "${e.id}" (${e.episodeTitle}) for ${ep.id}, public screens, cloud mode`);
    try {
      setStage('record', fb.id);
      const recDir = path.join(paths.work, fb.id, 'rec');
      const rec = await replayEntry(e, fb.id, recDir);
      // Before any model call: can this footage carry the agreed 3-6 minute tutorial at all? (Every step
      // narrated to its budget at the measured speaking pace, waits and repeats cut.) If not, a richer
      // walkthrough is used instead of padding a thin one.
      const cap = footageCapacity(rec, loadFrames(path.join(recDir, rec.video)));
      if (cap.seconds < TUTORIAL_MIN_S) throw new Error(`too thin for a full tutorial: its moving footage carries at most ~${cap.seconds}s (${cap.words} words), under ${TUTORIAL_MIN_S}s`);
      log(`fallback: "${e.id}" footage can carry up to ~${cap.seconds}s of tutorial (${cap.words} words)`);
      log(`fallback: library walkthrough "${e.id}" still works: controls ${e.controls.join(', ')} found by label; expected result on screen`);
      return { ep: fb, rec };
    } catch (err) {
      const why = (err as Error).message.split('\n')[0].slice(0, 300);
      warn(`fallback: library walkthrough "${e.id}" broke, trying the next entry: ${why}`);
      broke.push(`${e.id}: ${why}`);
      fb.status = 'skipped';
      fb.skipped = { at: new Date().toISOString(), kind: 'library-broken', reason: why };
      localStore.save(fb);
    }
  }
  throw new Error(`fallback: every verified library walkthrough broke (${broke.join(' | ')})`);
}
