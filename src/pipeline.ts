import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildStories } from './content/extract.ts';
import { ingest } from './ingest/index.ts';
import { loadChannel, paths } from './lib/config.ts';
import { log, setActionOutput, todayIn, warn } from './lib/util.ts';
import { uploadVideo, youtubeEnabled } from './publish/youtube.ts';
import { recordCovered } from './rank/history.ts';
import { selectStories } from './rank/select.ts';
import { renderEpisode } from './render/index.ts';
import { factCheck } from './script/factcheck.ts';
import { writeScript, youtubeDescription } from './script/write.ts';
import { localStore } from './store/local.ts';
import { mirrorToWix, wixEnabled, wixStore } from './store/wix.ts';
import { narrate } from './tts/index.ts';
import type { Episode } from './types.ts';

/** Stage 1 (every morning): find the news and write a fact-checked script. */
export async function runDaily(): Promise<Episode | undefined> {
  const ch = loadChannel();
  const date = todayIn(ch.timezone);
  const items = await ingest();
  if (items.length === 0) throw new Error('No news items fetched — every source failed or nothing was published in the window.');

  const clusters = await selectStories(items);
  if (clusters.length < 2) {
    warn('Fewer than 2 new stories today; skipping the episode.');
    return undefined;
  }
  const stories = await buildStories(clusters);
  const script = await writeScript(stories, date);
  const report = await factCheck(script, stories);

  const now = new Date().toISOString();
  const ep: Episode = {
    id: localStore.nextId(date),
    date,
    status: ch.approval.required ? 'pending_approval' : 'approved',
    createdAt: now,
    updatedAt: now,
    stories,
    script,
    factCheck: report,
  };
  localStore.save(ep);
  recordCovered(stories.flatMap((s) => [{ url: s.url, title: s.title }, ...s.relatedUrls.map((u) => ({ url: u, title: s.title }))]), date);
  await mirrorToWix(ep);
  setActionOutput('episode_id', ep.id);
  setActionOutput('status', ep.status);
  log(`daily: episode ${ep.id} saved as ${ep.status}`);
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

/** Stage 2: narrate, render, publish. */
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
    const s = ep.script;
    const narrations = await narrate(
      [
        { id: 'intro', text: s.intro },
        ...s.segments.map((seg, i) => ({ id: `seg-${i}`, text: seg.narration })),
        { id: 'outro', text: s.outro },
        ...s.shorts.map((sh, i) => ({ id: `short-${i}`, text: sh.narration })),
      ],
      workDir,
    );
    const files = await renderEpisode(ep, narrations, workDir, outDir);
    ep.outputs = { longVideo: files.longVideo, shorts: files.shorts, thumbnail: files.thumbnail };

    const description = youtubeDescription(s, ep.stories, ch.name);
    // Everything needed for a manual upload (TikTok, Reels, or YouTube before the API audit).
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      path.join(outDir, 'upload-info.txt'),
      [
        `EPISODE (YouTube, landscape)\nTitle: ${s.episodeTitle}\n\n${description}\n\nTags: ${s.tags.join(', ')}`,
        ...s.shorts.map((sh, i) => `SHORT ${i + 1} (YouTube Shorts / TikTok / Reels)\nTitle: ${sh.title} #Shorts\nCaption: ${sh.hook} Source: ${ep.stories.find((x) => x.id === sh.storyId)?.url ?? ''}\n#ai #ainews #tech`),
      ].join('\n\n-----\n\n'),
    );

    const canUpload = !opts.preview && opts.upload && ch.youtube.autoUpload && youtubeEnabled();
    if (canUpload && !ch.youtube.apiProjectAudited) {
      warn('YouTube upload skipped: the API project is not audited yet, so YouTube would lock the videos as private. Upload the files manually, or set YOUTUBE_API_AUDITED=true after the audit.');
    } else if (canUpload) {
      const meta = { categoryId: ch.youtube.categoryId, privacyStatus: ch.youtube.privacyStatus, defaultLanguage: ch.youtube.defaultLanguage };
      const longId = await uploadVideo(files.longVideo, { ...meta, title: s.episodeTitle, description, tags: s.tags }, files.thumbnail);
      const shortIds: string[] = [];
      if (ch.youtube.uploadShorts) {
        for (let i = 0; i < files.shorts.length; i++) {
          const sh = s.shorts[i];
          const story = ep.stories.find((x) => x.id === sh.storyId);
          shortIds.push(
            await uploadVideo(files.shorts[i], {
              ...meta,
              title: `${sh.title} #Shorts`.slice(0, 100),
              description: `${sh.hook}\n\nSource: ${story?.url ?? ''}\n\nFull daily briefing: https://youtu.be/${longId}\n\n#ai #ainews #Shorts`,
              tags: [...s.tags.slice(0, 8), 'shorts'],
            }),
          );
        }
      }
      ep.youtube = { longVideoId: longId, shortIds };
    } else {
      log('YouTube upload not configured — videos are ready in the output folder / GitHub release.');
    }
    // A preview renders the videos for review and leaves the approval state untouched.
    ep.status = opts.preview ? statusBefore : 'published';
    ep.error = undefined;
  } catch (e) {
    ep.status = opts.preview ? statusBefore : 'failed';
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
