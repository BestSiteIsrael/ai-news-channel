import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { researchedEnough, researchTopic } from './content/research.ts';
import { ingest } from './ingest/index.ts';
import { loadChannel, paths } from './lib/config.ts';
import { log, setActionOutput, todayIn, warn, wordCount } from './lib/util.ts';
import { uploadVideo, youtubeEnabled } from './publish/youtube.ts';
import { recordCovered } from './rank/history.ts';
import { selectStories } from './rank/select.ts';
import { renderEpisode } from './render/index.ts';
import { factCheck } from './script/factcheck.ts';
import { writeScript, youtubeDescription } from './script/write.ts';
import { localStore } from './store/local.ts';
import { mirrorToWix, wixEnabled, wixStore } from './store/wix.ts';
import { narrate, oneVoice, type Narration } from './tts/index.ts';
import type { Episode, Story } from './types.ts';
import { capturePages } from './visuals/capture.ts';
import { planRecording } from './record/plan.ts';
import { recordClean } from './record/clean.ts';
import type { Recording } from './record/types.ts';
import { downloadReleaseAsset, githubEnabled, tarCreate, tarExtract, uploadReleaseAsset } from './lib/github.ts';
import { buildEdit, loadEdit, renderEdit, saveEdit, stageAssets, type EditData, type Presenter } from './render/walk.ts';
import { setStage } from './lib/usage.ts';
import { createHash } from 'node:crypto';
import { cueInNarration, extendTeaching, groundActions, lintNarration, stepList, syncCues, writeWalkScript } from './script/walk.ts';
import { preVoiceCheck, PreVoiceShort } from './script/budget.ts';
import { exportGate } from './lang/export-gate.ts';
import { loadFrames } from './render/activity.ts';
import { probe } from './verify.ts';

/** Stage 1 (every morning): pick today's tool, research it, write and fact-check the tutorial. */
export async function runDaily(): Promise<Episode | undefined> {
  const ch = loadChannel();
  const date = todayIn(ch.timezone);
  setStage('ingest');
  const items = await ingest();
  if (items.length === 0) throw new Error('No news items fetched — every source failed or nothing was published in the window.');

  setStage('select');
  const candidates = await selectStories(items);
  // Research topics in rank order and plan the screen recording of the first one with enough
  // first-hand material (official docs / repo). The narration is written later, from the recording.
  let story: Story | undefined;
  let planned: Awaited<ReturnType<typeof planRecording>> | undefined;
  let backups: typeof candidates = [];
  for (const [i, c] of candidates.entries()) {
    setStage('research');
    const s = await researchTopic(c);
    if (!s || !researchedEnough(s)) {
      log(`research: not enough first-hand material for "${c.lead.title.slice(0, 60)}", trying the next topic`);
      continue;
    }
    try {
      setStage('plan');
      planned = await planRecording(s);
      story = s;
      backups = candidates.slice(i + 1, i + 6);
      break;
    } catch (e) {
      warn(`plan failed for "${s.title.slice(0, 60)}": ${(e as Error).message.slice(0, 200)}`);
    }
  }
  if (!story || !planned) {
    warn('No topic could be researched and planned today; skipping.');
    return undefined;
  }

  const now = new Date().toISOString();
  const ep: Episode = {
    id: localStore.nextId(date),
    date,
    status: 'awaiting_recording',
    createdAt: now,
    updatedAt: now,
    stories: [story],
    format: 'walkthrough',
    plan: planned.plan,
    recordWhere: planned.where,
    // Title and description from the plan; scenes are written after the recording.
    script: { topic: planned.topic, episodeTitle: planned.episodeTitle, description: planned.description, tags: planned.tags, thumbnailText: planned.thumbnailText, scenes: [], shorts: [] },
    factCheck: [],
    backups,
  };
  localStore.save(ep);
  recordCovered([{ url: story.url, title: story.title }, ...story.relatedUrls.map((u) => ({ url: u, title: story!.title }))], date);
  await mirrorToWix(ep);
  setActionOutput('episode_id', ep.id);
  setActionOutput('status', ep.status);
  setActionOutput('record_where', planned.where);
  log(`daily: episode ${ep.id} "${planned.episodeTitle}" planned, to be recorded on the ${planned.where}`);
  return ep;
}

/** Re-writes the script of an existing episode from its stored research (same topic, fresh script). */
export async function rewriteEpisode(id: string): Promise<Episode> {
  const ep = localStore.get(id);
  if (!ep) throw new Error(`Episode ${id} not found`);
  const story = ep.stories[0];
  if (!story?.pages?.length) throw new Error(`Episode ${id} has no research pages to rewrite from`);
  ep.script = await writeScript(story, ep.date);
  ep.factCheck = await factCheck(ep.script, story);
  if (ep.status === 'rejected' || ep.status === 'failed') ep.status = loadChannel().approval.required ? 'pending_approval' : 'approved';
  localStore.save(ep);
  await mirrorToWix(ep);
  setActionOutput('episode_id', ep.id);
  setActionOutput('status', ep.status);
  log(`rewrite: episode ${ep.id} "${ep.script.episodeTitle}"`);
  return ep;
}

/** Which episodes are ready to be produced (approved in Wix, approved locally, or forced by id). */
export async function approvedEpisodes(forceId?: string): Promise<Episode[]> {
  if (forceId) {
    const ep = localStore.get(forceId);
    if (!ep) throw new Error(`Episode ${forceId} not found`);
    return [ep];
  }
  if (wixEnabled()) {
    try {
      for (const id of await wixStore.rejectedIds()) {
        const ep = localStore.get(id);
        if (ep && ep.status === 'pending_approval') {
          ep.status = 'rejected';
          localStore.save(ep);
          await mirrorToWix(ep);
          log(`episode ${id} rejected in Wix`);
        }
      }
      for (const id of await wixStore.approvedIds()) {
        const ep = localStore.get(id);
        if (ep && ep.status === 'pending_approval') {
          ep.status = 'approved';
          localStore.save(ep);
        }
      }
    } catch (e) {
      warn(`could not read approvals from Wix: ${(e as Error).message}`);
    }
  }
  return localStore.byStatus('approved');
}

/** Stage 2: film the pages, narrate, render, publish. */
export async function produce(ep: Episode, opts: { upload: boolean; preview?: boolean; only?: string[]; force?: boolean; presenter?: Presenter }) {
  const ch = loadChannel();
  const workDir = path.join(paths.work, ep.id);
  const outDir = path.join(paths.out, ep.id);
  const statusBefore = ep.status;
  if (!opts.preview) {
    ep.status = 'rendering';
    localStore.save(ep);
    await mirrorToWix(ep);
  }

  try {
    if (ep.format === 'walkthrough') {
      await produceWalkthrough(ep, workDir, outDir, opts);
      if (opts.preview || isPrivateMode()) ep.status = 'pending_approval';
      else ep.status = 'published';
      ep.error = undefined;
      return ep;
    }
    const s = ep.script;
    const story = ep.stories[0];

    // 1. Screenshots of every research page, with the position of each focus phrase.
    const focusByPage: Record<string, string[]> = {};
    for (const v of s.scenes.map((x) => x.visual)) if (v.kind === 'page' && v.focus) (focusByPage[v.pageId] ??= []).push(v.focus);
    // Shorts are watched on phones: film their pages on a mobile viewport too.
    const mobileFocus: Record<string, string[]> = {};
    for (const v of s.shorts.map((x) => x.visual)) if (v.kind === 'page') (mobileFocus[v.pageId] ??= []).push(...(v.focus ? [v.focus] : []));
    const captures = await capturePages(story.pages ?? [], focusByPage, workDir, mobileFocus);

    // 2. Voice.
    const narrations = await narrate(
      [...s.scenes.map((x) => ({ id: x.id, text: x.narration })), ...s.shorts.map((x) => ({ id: x.id, text: x.narration }))],
      workDir,
    );
    log(`voice engines used: ${[...new Set(narrations.map((n) => n.engine))].join(', ')}`);

    // 3. Video.
    const files = await renderEpisode(ep, narrations, captures, workDir, outDir);
    ep.outputs = { longVideo: files.longVideo, shorts: files.shorts, thumbnail: files.thumbnail };

    const description = youtubeDescription(s, story, ch.name, files.chapters);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      path.join(outDir, 'upload-info.txt'),
      [
        `TUTORIAL (YouTube, landscape)\nTitle: ${s.episodeTitle}\n\n${description}\n\nTags: ${s.tags.join(', ')}`,
        ...s.shorts.map(
          (sh, i) =>
            `SHORT ${i + 1} (YouTube Shorts / TikTok / Reels)\nTitle: ${sh.title} #Shorts\nCaption: ${sh.hook} ${sh.tips.length ? '— ' + sh.tips.join(' · ') : ''}\nFull tutorial on the channel. #ai #aitools #tech`,
        ),
      ].join('\n\n-----\n\n'),
    );

    const canUpload = !opts.preview && opts.upload && ch.youtube.autoUpload && youtubeEnabled();
    if (canUpload && !ch.youtube.apiProjectAudited) {
      warn('YouTube upload skipped: the API project is not audited yet, so YouTube would lock the videos as private. Upload manually, or set YOUTUBE_API_AUDITED=true after the audit.');
    } else if (canUpload) {
      const meta = { categoryId: ch.youtube.categoryId, privacyStatus: ch.youtube.privacyStatus, defaultLanguage: ch.youtube.defaultLanguage };
      const longId = await uploadVideo(files.longVideo, { ...meta, title: s.episodeTitle, description, tags: s.tags }, files.thumbnail);
      const shortIds: string[] = [];
      if (ch.youtube.uploadShorts) {
        for (let i = 0; i < files.shorts.length; i++) {
          const sh = s.shorts[i];
          shortIds.push(
            await uploadVideo(files.shorts[i], {
              ...meta,
              title: `${sh.title} #Shorts`.slice(0, 100),
              description: `${sh.hook}\n\nFull tutorial: https://youtu.be/${longId}\n\n#ai #aitools #Shorts`,
              tags: [...s.tags.slice(0, 8), 'shorts'],
            }),
          );
        }
      }
      ep.youtube = { longVideoId: longId, shortIds };
    } else if (!opts.preview) {
      log('YouTube upload not configured — videos are ready in the output folder / GitHub release.');
    }
    ep.status = opts.preview ? statusBefore : 'published';
    ep.error = undefined;
  } catch (e) {
    ep.status = opts.preview ? (statusBefore === 'awaiting_recording' && ep.recordedAt ? 'pending_approval' : statusBefore) : 'failed';
    ep.error = String((e as Error).stack ?? e).slice(0, 2000);
    throw e;
  } finally {
    localStore.save(ep);
    await mirrorToWix(ep);
    setActionOutput('produced_id', ep.id);
    setActionOutput('preview', opts.preview ? 'true' : 'false');
    setActionOutput('out_dir', outDir);
  }
  return ep;
}

/** The recording for a walkthrough episode: downloaded from the station, or filmed now in the cloud. */
export async function ensureRecording(ep: Episode, recDir: string): Promise<Recording> {
  const file = path.join(recDir, 'recording.json');
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as Recording;
  const tag = `rec-${ep.id}`;
  const archive = path.join(path.dirname(recDir), 'rec.tgz');
  // Private mode: recordings never go to (or come from) GitHub releases of the public repo.
  const privateMode = isPrivateMode();
  if (!privateMode && githubEnabled() && (await downloadReleaseAsset(tag, 'rec.tgz', archive))) {
    tarExtract(archive, recDir);
    log(`record: using the recording from release ${tag}`);
    return JSON.parse(readFileSync(file, 'utf8')) as Recording;
  }
  if (!ep.plan) throw new Error(`Episode ${ep.id} has no recording plan`);
  if (ep.recordWhere === 'station') throw new Error(`Episode ${ep.id} must be recorded on the recording station (signed-in accounts); no recording found yet.`);
  log(`record: filming ${ep.plan.steps.length} steps in the cloud`);
  const rec = await recordClean(ep.plan, { episodeId: ep.id, outDir: recDir, where: 'cloud' });
  // Keep it, so approval re-renders exactly what was previewed.
  if (!privateMode && githubEnabled()) {
    tarCreate(archive, recDir, ['.']);
    await uploadReleaseAsset(tag, archive, { title: `Recording ${ep.id}`, notes: 'Screen recording used to produce this episode.' }).catch((e) => warn(`could not store the recording: ${(e as Error).message}`));
  }
  return rec;
}

/** Station / POC mode: everything stays on this computer (no releases, no uploads, no publishing). */
export const isPrivateMode = () => ['1', 'true', 'yes'].includes((process.env.PIPELINE_LOCAL ?? '').toLowerCase());

const hashOf = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 16);

/** Saved per-scene audio whose narration text is unchanged (narration.json keeps the voiced texts). */
function unchangedNarration(workDir: string, scenes: { id: string; narration: string }[]): Map<string, Narration> {
  const file = path.join(workDir, 'narration.json');
  const out = new Map<string, Narration>();
  if (!existsSync(file)) return out;
  const saved = JSON.parse(readFileSync(file, 'utf8')) as { texts?: Record<string, string>; items: Narration[] };
  for (const sc of scenes) {
    const n = saved.items.find((x) => x.id === sc.id);
    const f = n && path.join(workDir, path.basename(n.out));
    if (n && f && saved.texts?.[sc.id] === sc.narration && existsSync(f)) out.set(sc.id, { ...n, out: f });
  }
  return out;
}

/** Deterministic last pass over the final text: no novelty or blanket claims, no instruction the footage
 * does not show, and cues resynced to the words the voice will actually say. */
function finalPass(ep: Episode, rec: Recording) {
  for (const sc of ep.script.scenes) {
    const l = lintNarration(sc.narration);
    const removed = l.removed.map((x) => `lint: ${x}`);
    sc.narration = l.text;
    // Instructions must match what this scene's footage actually shows.
    if (sc.visual.kind === 'rec') {
      const ids = sc.visual.steps;
      const g = groundActions(sc.narration, rec.steps.filter((s) => ids.includes(s.id)));
      if (g.removed.length) sc.narration = g.text;
      removed.push(...g.removed.map((x) => `not in footage: ${x}`));
    }
    if (removed.length) ep.factCheck.push({ segmentIndex: ep.script.scenes.indexOf(sc), removedClaims: removed });
    // The fact check and the lint may reword a sentence ("the play button" -> "Run/Pause"): the cues
    // must be the words the voice will actually say.
    if (sc.visual.kind === 'rec') sc.visual = { ...sc.visual, cues: syncCues(sc.visual.steps, sc.visual.cues ?? {}, sc.narration, rec) };
  }
}

/** Saved narration (voice audio + word timings) for the current script, or undefined when it must be generated. */
export function savedNarration(workDir: string, ep: Episode): Narration[] | undefined {
  const file = path.join(workDir, 'narration.json');
  if (!existsSync(file)) return undefined;
  const saved = JSON.parse(readFileSync(file, 'utf8')) as { scriptHash: string; items: Narration[] };
  if (saved.scriptHash !== hashOf(ep.script.scenes.map((s) => [s.id, s.narration]))) return undefined;
  if (!saved.items.every((n) => existsSync(path.join(workDir, path.basename(n.out))))) return undefined;
  return saved.items.map((n) => ({ ...n, out: path.join(workDir, path.basename(n.out)) }));
}

/**
 * Walkthrough production in saved stages. Each stage writes its result into workDir and is skipped
 * when that result already exists, so the recording, the approved narration text, the voice audio,
 * the word timings and the edit are made once and shared by all four outputs. Rendering (and any
 * retry of a single output) runs with model calls blocked.
 */
async function produceWalkthrough(ep: Episode, workDir: string, outDir: string, opts: { upload: boolean; preview?: boolean; only?: string[]; force?: boolean; presenter?: Presenter }) {
  const ch = loadChannel();
  const story = ep.stories[0];
  const recDir = path.join(workDir, 'rec');
  mkdirSync(recDir, { recursive: true });

  // 1. The screen recording.
  setStage('record', ep.id);
  const rec = await ensureRecording(ep, recDir);
  const ok = rec.steps.filter((x) => x.ok).length;
  log(`record: ${ok}/${rec.steps.length} steps recorded (${rec.duration.toFixed(1)}s, ${rec.where})`);
  if (ok < 3) throw new Error(`Only ${ok} recording steps succeeded — not enough for a tutorial. Failures: ${rec.steps.filter((x) => !x.ok).map((x) => `${x.id} ${x.error}`).join('; ')}`);
  ep.recordedAt ??= rec.createdAt;
  // What moves on screen, measured once from the recording's pixels: sizes the narration and the edit.
  const frames = loadFrames(path.join(recDir, rec.video));

  // 2. Narration written from what was actually recorded (once; approval re-renders the same script).
  if (!ep.script.scenes.length) {
    setStage('script', ep.id);
    const meta = ep.script;
    ep.script = await writeWalkScript(story, rec, recDir, meta, frames);
    setStage('factcheck', ep.id);
    ep.factCheck = await factCheck(ep.script, story, stepList(rec));
    finalPass(ep, rec);
    // Pre-voice check on the final text (after the fact check, the lint and every rewrite): every action
    // is said where it happens and the tutorial reaches the agreed length at the measured speaking pace.
    let pv = preVoiceCheck(ep.script, rec, frames, cueInNarration);
    log(`pre-voice: ${pv.ok ? 'PASS' : 'FAIL'} — about ${pv.seconds}s of tutorial from ${pv.words} words${pv.ok ? '' : `: ${pv.problems.join('; ')}`}`);
    if (!pv.ok && pv.seconds < 195) {
      // One substantive rewrite: teaching appended to the scenes whose footage has room, then checked again.
      setStage('script', ep.id);
      const ext = await extendTeaching(ep.script, story, rec, frames);
      log(`pre-voice: teaching extension added ${ext.added} words`);
      ep.script = ext.script;
      setStage('factcheck', ep.id);
      ep.factCheck.push(...(await factCheck(ep.script, story, stepList(rec))));
      finalPass(ep, rec);
      pv = preVoiceCheck(ep.script, rec, frames, cueInNarration);
      log(`pre-voice (after the extension): ${pv.ok ? 'PASS' : 'FAIL'} — about ${pv.seconds}s from ${pv.words} words${pv.ok ? '' : `: ${pv.problems.join('; ')}`}`);
    }
    localStore.save(ep);
    writeFileSync(path.join(workDir, 'script.json'), JSON.stringify(ep.script, null, 2));
  }
  const s = ep.script;
  // Nothing is voiced unless the final text passes (also when resuming from a saved script).
  if (!savedNarration(workDir, ep)) {
    const pv = preVoiceCheck(s, rec, frames, cueInNarration);
    if (!pv.ok) throw new PreVoiceShort(`pre-voice check failed before any voice was requested: ${pv.problems.join('; ')}`);
  }
  writeFileSync(path.join(workDir, 'script.json'), JSON.stringify(s, null, 2));

  // 3. Voice: once per approved script. Shorts are cut from these scenes, so they need no voice of their own.
  let narrations = savedNarration(workDir, ep);
  if (narrations) log(`voice: reusing saved narration (${narrations.length} scenes)`);
  else {
    setStage('voice', ep.id);
    // Scenes whose text did not change keep their audio; only changed scenes are voiced again, and
    // only when the new audio comes from the same voice engine (one voice per episode).
    const prev = unchangedNarration(workDir, s.scenes);
    const todo = s.scenes.filter((x) => !prev.has(x.id));
    let fresh = todo.length ? await narrate(todo.map((x) => ({ id: x.id, text: x.narration })), workDir) : [];
    const prevVoices = new Set([...prev.values()].map((n) => n.voice ?? n.engine));
    if (prev.size && (prevVoices.size > 1 || fresh.some((n) => !prevVoices.has(n.voice ?? n.engine)))) {
      warn('voice: the changed scenes came from a different voice; voicing the whole episode again');
      prev.clear();
      fresh = await narrate(s.scenes.map((x) => ({ id: x.id, text: x.narration })), workDir);
    } else if (prev.size) log(`voice: reused ${prev.size} unchanged scenes, voiced ${todo.length}`);
    narrations = s.scenes.map((x) => prev.get(x.id) ?? fresh.find((n) => n.id === x.id)!);
    const texts = Object.fromEntries(s.scenes.map((x) => [x.id, x.narration]));
    writeFileSync(path.join(workDir, 'narration.json'), JSON.stringify({ scriptHash: hashOf(s.scenes.map((x) => [x.id, x.narration])), createdAt: new Date().toISOString(), texts, items: narrations }, null, 2));
  }
  // One consistent voice for every scene, checked before any edit or render.
  log(`voice: ${oneVoice(narrations)} for all ${narrations.length} scenes`);

  // 4. Edit data for all outputs (deterministic, no model calls).
  const edit: EditData = buildEdit(ep, narrations, rec, { presenter: opts.presenter, frames, workDir });
  for (const f of edit.fit ?? []) if (f.kept < f.of || f.unfit) log(`fit ${f.group} ${f.scene}: ${f.kept}/${f.of} sentences, longest still ${f.still}s (max ${f.limit}s)${f.unfit ? ' — DOES NOT FIT' : ''}`);
  saveEdit(workDir, edit);
  for (const w of edit.warnings) warn(`edit: ${w}`);
  // With the real voice: the full tutorial must still run 3-6 minutes after fitting, or rendering stops here.
  const tut = edit.outputs.find((o) => o.name === 'tutorial-landscape');
  if (tut && (tut.seconds < 180 || tut.seconds > 360)) throw new Error(`voiced tutorial would run ${tut.seconds.toFixed(1)}s after fitting to the footage (agreed 180-360s); not rendered`);
  stageAssets(rec, recDir, workDir);

  // 5. Render: model calls are blocked from here on.
  const files = await renderFromSaved(ep.id, workDir, outDir, { only: opts.only, force: opts.force, edit });
  const description = youtubeDescription(s, story, ch.name, edit.chapters);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    path.join(outDir, 'upload-info.txt'),
    [
      `TUTORIAL (YouTube / Facebook landscape; Instagram / TikTok portrait)\nTitle: ${s.episodeTitle}\n\n${description}\n\nTags: ${s.tags.join(', ')}`,
      ...edit.outputs.filter((o) => o.name.startsWith('short')).map((o) => `${o.name.toUpperCase()} (YouTube Shorts / Reels) — ${o.purpose ?? ''}\nTitle: ${o.title} #Shorts\nCaption: ${(o.props as { headline?: string }).headline ?? ''}\nFull tutorial on the channel. #ai #aitools #howto`),
    ].join('\n\n-----\n\n'),
  );
  ep.outputs = {
    longVideo: files.outputs.find((o) => o.name === 'tutorial-landscape')?.file,
    shorts: files.outputs.filter((o) => o.name !== 'tutorial-landscape').map((o) => o.file),
    thumbnail: files.thumbnail,
  };
  if (files.gate && !files.gate.ready) {
    ep.status = 'failed';
    throw new Error(`export gate: ${ep.id} is not ready (${files.gate.outputs.filter((o) => !o.ok).map((o) => o.name).join(', ')}); see out/${ep.id}/export-check.json`);
  }
  if (!isPrivateMode() && !opts.preview && opts.upload && ch.youtube.autoUpload && youtubeEnabled() && ch.youtube.apiProjectAudited && ep.outputs.longVideo) {
    const meta = { categoryId: ch.youtube.categoryId, privacyStatus: ch.youtube.privacyStatus, defaultLanguage: ch.youtube.defaultLanguage };
    const longId = await uploadVideo(ep.outputs.longVideo, { ...meta, title: s.episodeTitle, description, tags: s.tags }, files.thumbnail);
    ep.youtube = { longVideoId: longId, shortIds: [] };
  }
}

/** Render outputs from the saved edit only. Any model call in here throws (and none is expected). */
export async function renderFromSaved(id: string, workDir: string, outDir: string, opts: { only?: string[]; force?: boolean; edit?: EditData; editName?: string; gate?: boolean } = {}) {
  const prev = process.env.GEMINI_FORBIDDEN;
  process.env.GEMINI_FORBIDDEN = '1';
  setStage('render', id);
  try {
    const nf = path.join(workDir, 'narration.json');
    if (existsSync(nf)) oneVoice((JSON.parse(readFileSync(nf, 'utf8')) as { items: Narration[] }).items);
    const edit = opts.edit ?? loadEdit(workDir, opts.editName);
    const r = await renderEdit(edit, workDir, outDir, { only: opts.only, force: opts.force });
    if (opts.gate === false) return { ...r, gate: undefined };
    // Export gate (local OCR, no model calls): language, e-mails, on-screen text, phone readability.
    setStage('export-gate', id);
    const names = r.outputs.map((o) => o.name);
    const durations = Object.fromEntries(r.outputs.map((o) => [o.name, probe(o.file).duration]));
    const gate = await exportGate(edit, outDir, workDir, durations, opts.only?.length ? names : undefined);
    for (const o of gate.outputs)
      (o.ok ? log : warn)(
        `export gate ${o.ok ? 'PASS' : 'FAIL'} ${o.name}: ${o.length ? `length ${o.length.seconds}s${o.length.min ? ` (${o.length.min}-${o.length.max}s)` : ''}, ` : ''}${o.framesRead} frames read, foreign-text frames ${o.foreignFrames.length}, e-mail frames ${o.emailFrames.length}, text issues ${o.textIssues.length}${o.phone ? `, phone-readable ${o.phone.readable}/${o.phone.moments}` : ''}${o.stills ? `, longest still ${o.stills.longest}s (max ${o.stills.limit}s)` : ''}${o.sync ? `, actions in sync ${o.sync.cued}/${o.sync.actions}${o.sync.missing.length ? ` (not said: ${o.sync.missing.join('; ')})` : ''}` : ''}${o.clicks ? `, measured on the file ${o.clicks.inSync}/${o.clicks.checked} in sync${o.clicks.unverified ? ` (${o.clicks.unverified} without a visible change)` : ''}${o.clicks.timings.filter((x) => !x.ok).map((x) => ` [${x.scene}: ${x.label}: ${x.note}]`).join('')}` : ''}`,
      );
    log(`export gate: ${gate.ready ? 'READY' : 'NOT READY'} (out/${id}/export-check.json)`);
    return { ...r, gate };
  } finally {
    if (prev === undefined) delete process.env.GEMINI_FORBIDDEN;
    else process.env.GEMINI_FORBIDDEN = prev;
  }
}
