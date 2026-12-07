import { mkdirSync, writeFileSync } from 'node:fs';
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

const MIN_TUTORIAL_WORDS = 450;
const narrationWords = (sc: { scenes: { narration: string }[] }) => wordCount(sc.scenes.map((x) => x.narration).join(' '));

/** Stage 1 (every morning): pick today's tool, research it, write and fact-check the tutorial. */
export async function runDaily(): Promise<Episode | undefined> {
  const ch = loadChannel();
  const date = todayIn(ch.timezone);
  const items = await ingest();
  if (items.length === 0) throw new Error('No news items fetched — every source failed or nothing was published in the window.');

  const candidates = await selectStories(items);
  // Research topics in rank order; write the first one with enough first-hand material. If its
  // script still comes out too thin to teach (< MIN_TUTORIAL_WORDS), try one more topic and keep the fuller one.
  let story: Story | undefined;
  let script: Awaited<ReturnType<typeof writeScript>> | undefined;
  let fallback: Story | undefined;
  let written = 0;
  for (const c of candidates) {
    const s = await researchTopic(c);
    if (!s || !researchedEnough(s)) {
      log(`research: not enough first-hand material for "${c.lead.title.slice(0, 60)}", trying the next topic`);
      fallback ??= s;
      continue;
    }
    const draft = await writeScript(s, date);
    written++;
    if (!script || narrationWords(draft) > narrationWords(script)) {
      story = s;
      script = draft;
    }
    if (narrationWords(script) >= MIN_TUTORIAL_WORDS || written >= 2) break;
    log(`daily: "${draft.episodeTitle}" has only ${narrationWords(draft)} words — trying the next topic`);
  }
  if (!script && fallback) {
    story = fallback;
    script = await writeScript(fallback, date);
  }
  if (!story || !script) {
    warn('No topic could be researched today; skipping.');
    return undefined;
  }
  const report = await factCheck(script, story);

  const now = new Date().toISOString();
  const ep: Episode = {
    id: localStore.nextId(date),
    date,
    status: ch.approval.required ? 'pending_approval' : 'approved',
    createdAt: now,
    updatedAt: now,
    stories: [story],
    script,
    factCheck: report,
  };
  localStore.save(ep);
  recordCovered([{ url: story.url, title: story.title }, ...story.relatedUrls.map((u) => ({ url: u, title: story!.title }))], date);
  await mirrorToWix(ep);
  setActionOutput('episode_id', ep.id);
  setActionOutput('status', ep.status);
  log(`daily: episode ${ep.id} "${script.episodeTitle}" saved as ${ep.status}`);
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
