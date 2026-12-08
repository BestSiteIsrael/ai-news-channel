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
import { narrate } from './tts/index.ts';
import type { Episode, Story } from './types.ts';
import { capturePages } from './visuals/capture.ts';
import { planRecording } from './record/plan.ts';
import { record } from './record/station.ts';
import type { Recording } from './record/types.ts';
import { downloadReleaseAsset, githubEnabled, tarCreate, tarExtract, uploadReleaseAsset } from './lib/github.ts';
import { renderWalkEpisode } from './render/walk.ts';
import { writeWalkScript } from './script/walk.ts';

/** Stage 1 (every morning): pick today's tool, research it, write and fact-check the tutorial. */
export async function runDaily(): Promise<Episode | undefined> {
  const ch = loadChannel();
  const date = todayIn(ch.timezone);
  const items = await ingest();
  if (items.length === 0) throw new Error('No news items fetched — every source failed or nothing was published in the window.');

  const candidates = await selectStories(items);
  // Research topics in rank order and plan the screen recording of the first one with enough
  // first-hand material (official docs / repo). The narration is written later, from the recording.
  let story: Story | undefined;
  let planned: Awaited<ReturnType<typeof planRecording>> | undefined;
  for (const c of candidates) {
    const s = await researchTopic(c);
    if (!s || !researchedEnough(s)) {
      log(`research: not enough first-hand material for "${c.lead.title.slice(0, 60)}", trying the next topic`);
      continue;
    }
    try {
      planned = await planRecording(s);
      story = s;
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
export async function produce(ep: Episode, opts: { upload: boolean; preview?: boolean }) {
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
      if (opts.preview) ep.status = 'pending_approval';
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
  if (githubEnabled() && (await downloadReleaseAsset(tag, 'rec.tgz', archive))) {
    tarExtract(archive, recDir);
    log(`record: using the recording from release ${tag}`);
    return JSON.parse(readFileSync(file, 'utf8')) as Recording;
  }
  if (!ep.plan) throw new Error(`Episode ${ep.id} has no recording plan`);
  if (ep.recordWhere === 'station') throw new Error(`Episode ${ep.id} must be recorded on the recording station (signed-in accounts); no recording found yet.`);
  log(`record: filming ${ep.plan.steps.length} steps in the cloud`);
  const rec = await record(ep.plan, { episodeId: ep.id, outDir: recDir, where: 'cloud' });
  // Keep it, so approval re-renders exactly what was previewed.
  if (githubEnabled()) {
    tarCreate(archive, recDir, ['.']);
    await uploadReleaseAsset(tag, archive, { title: `Recording ${ep.id}`, notes: 'Screen recording used to produce this episode.' }).catch((e) => warn(`could not store the recording: ${(e as Error).message}`));
  }
  return rec;
}

async function produceWalkthrough(ep: Episode, workDir: string, outDir: string, opts: { upload: boolean; preview?: boolean }) {
  const ch = loadChannel();
  const story = ep.stories[0];
  const recDir = path.join(workDir, 'rec');
  mkdirSync(recDir, { recursive: true });

  // 1. The screen recording.
  const rec = await ensureRecording(ep, recDir);
  const ok = rec.steps.filter((x) => x.ok).length;
  log(`record: ${ok}/${rec.steps.length} steps recorded (${rec.duration.toFixed(1)}s, ${rec.where})`);
  if (ok < 3) throw new Error(`Only ${ok} recording steps succeeded — not enough for a tutorial. Failures: ${rec.steps.filter((x) => !x.ok).map((x) => `${x.id} ${x.error}`).join('; ')}`);
  ep.recordedAt ??= rec.createdAt;

  // 2. Narration written from what was actually recorded (once; approval re-renders the same script).
  if (!ep.script.scenes.length) {
    const meta = ep.script;
    ep.script = await writeWalkScript(story, rec, recDir, meta);
    ep.factCheck = await factCheck(ep.script, story);
    localStore.save(ep);
  }
  const s = ep.script;

  // 3. Voice.
  const narrations = await narrate([...s.scenes.map((x) => ({ id: x.id, text: x.narration })), ...s.shorts.map((x) => ({ id: x.id, text: x.narration }))], workDir);
  log(`voice engines used: ${[...new Set(narrations.map((n) => n.engine))].join(', ')}`);

  // 4. Video.
  const files = await renderWalkEpisode(ep, narrations, rec, recDir, workDir, outDir);
  ep.outputs = { longVideo: files.longVideo, shorts: files.shorts, thumbnail: files.thumbnail };
  const description = youtubeDescription(s, story, ch.name, files.chapters);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    path.join(outDir, 'upload-info.txt'),
    [
      `TUTORIAL (YouTube, landscape)\nTitle: ${s.episodeTitle}\n\n${description}\n\nTags: ${s.tags.join(', ')}`,
      ...s.shorts.map((sh, i) => `SHORT ${i + 1} (YouTube Shorts / TikTok / Reels)\nTitle: ${sh.title} #Shorts\nCaption: ${sh.hook}\nFull tutorial on the channel. #ai #aitools #howto`),
    ].join('\n\n-----\n\n'),
  );
  if (!opts.preview && opts.upload && ch.youtube.autoUpload && youtubeEnabled() && ch.youtube.apiProjectAudited) {
    const meta = { categoryId: ch.youtube.categoryId, privacyStatus: ch.youtube.privacyStatus, defaultLanguage: ch.youtube.defaultLanguage };
    const longId = await uploadVideo(files.longVideo, { ...meta, title: s.episodeTitle, description, tags: s.tags }, files.thumbnail);
    ep.youtube = { longVideoId: longId, shortIds: [] };
  }
}
