import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import path from 'node:path';
import { paths, ROOT } from './lib/config.ts';
import { log, warn } from './lib/util.ts';
import { approvedEpisodes, produce, renderFromSaved, rewriteEpisode, runDaily, savedNarration } from './pipeline.ts';
import { readUsage, summarizeUsage, usageLogFile } from './lib/usage.ts';
import { loadStationEnv } from './station/env.ts';
import { buildEdit, loadEdit, saveEdit, type EditData } from './render/walk.ts';
import { actionMoments, audioLag, captionTiming, frameDiff, grabFrame, probe } from './verify.ts';
import type { Recording } from './record/types.ts';
import { readableText } from './content/extract.ts';
import { fetchText } from './lib/util.ts';
import { localStore } from './store/local.ts';
import { mirrorToWix } from './store/wix.ts';
import type { Episode } from './types.ts';
void copyFileSync;

loadStationEnv(); // station.env (gitignored) when running on the recording station
const [cmd, ...args] = process.argv.slice(2);

function loadDemo(): Episode {
  const raw = readFileSync(path.join(ROOT, 'test/fixtures/demo-episode.json'), 'utf8').replaceAll('{{ROOT}}', ROOT);
  return JSON.parse(raw) as Episode;
}
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main() {
  switch (cmd) {
    case 'daily': {
      const ep = opt('rewrite') ? await rewriteEpisode(opt('rewrite')!) : await runDaily();
      if (ep && flag('produce') && ep.status === 'approved') await produce(ep, { upload: !flag('no-upload') });
      break;
    }
    case 'produce': {
      if (opt('id') === 'demo' && !localStore.get('demo')) {
        // Pipeline smoke test with the sample episode (invented tool, never uploaded).
        localStore.save(loadDemo());
        args.push('--no-upload');
      }
      const eps = await approvedEpisodes(opt('id'));
      if (!eps.length) {
        log('Nothing approved to produce.');
        break;
      }
      const ep = eps[0];
      if (ep.status === 'published' && !flag('force') && !flag('preview')) {
        log(`Episode ${ep.id} is already published; pass --force to produce it again.`);
        break;
      }
      // One episode per run keeps CI jobs short; the next run picks up the rest.
      await produce(ep, { upload: !flag('no-upload'), preview: flag('preview'), only: opt('only')?.split(','), force: flag('force') });
      break;
    }
    case 'new-episode': {
      // Create an episode from a hand-checked file: { id, date, story, plan, recordWhere, script: {topic, episodeTitle, …} }.
      const file = opt('file');
      if (!file) throw new Error('--file <episode.json> is required');
      const ep = JSON.parse(readFileSync(file, 'utf8')) as Episode;
      const now = new Date().toISOString();
      ep.createdAt ??= now;
      ep.status = 'awaiting_recording';
      ep.format = 'walkthrough';
      ep.factCheck ??= [];
      // Research pages listed without text are fetched now (plain fetch + Readability, no model calls).
      for (const pg of ep.stories[0]?.pages ?? []) {
        if (pg.text) continue;
        const html = await fetchText(pg.url);
        pg.text = readableText(html, pg.url).slice(0, 12000);
        log(`research page ${pg.id}: ${pg.text.length} chars from ${pg.url}`);
      }
      localStore.save(ep);
      log(`episode ${ep.id} saved to ${localStore.file(ep.id)}`);
      break;
    }
    case 'run-episode': {
      // Private end-to-end run of one saved episode: clean English take (or automatic public-screen
      // fallback), then script, voice, edit, four renders and the export gate. Nothing is published.
      const { recordOrFallback } = await import('./record/fallback.ts');
      const first = localStore.get(opt('id')!);
      if (!first) throw new Error(`no episode ${opt('id')}`);
      const before = readUsage().length;
      let { ep } = await recordOrFallback(first);
      try {
        await produce(ep, { upload: false, preview: true });
      } catch (e) {
        // A library walkthrough whose script cannot reach the agreed length (no voice spent yet): move to
        // the next verified walkthrough rather than voicing a thin tutorial.
        const { PreVoiceShort } = await import('./script/budget.ts');
        if (!(e instanceof PreVoiceShort && ep.library)) throw e;
        warn(`run-episode: ${ep.id} (${ep.library}) ${(e as Error).message}; trying the next verified walkthrough`);
        ep.status = 'skipped';
        ep.skipped = { at: new Date().toISOString(), kind: 'library-too-short', reason: (e as Error).message.slice(0, 500) };
        localStore.save(ep);
        ({ ep } = await recordOrFallback(localStore.get(first.id)!, 3, [ep.library]));
        await produce(ep, { upload: false, preview: true });
      }
      ep.status = 'pending_approval';
      localStore.save(ep);
      const used = readUsage().slice(before);
      log(`run-episode: produced ${ep.id}${ep.fallbackFor ? ` (fallback for ${ep.fallbackFor})` : ''}; model requests: ${used.length}`);
      break;
    }
    case 'verify-library': {
      // Replay every fallback tutorial (or --id) in a fresh headless browser, as a cloud run would,
      // and check its controls and expected result. No model calls (no vision, no script, no voice).
      const { loadLibrary, replayEntry } = await import('./record/library.ts');
      const before = readUsage().length;
      const only = opt('id');
      let bad = 0;
      for (const e of loadLibrary().filter((x) => !only || x.id === only)) {
        const dir = path.join(paths.work, 'library-verify', e.id, 'rec');
        try {
          const rec = await replayEntry(e, `library-${e.id}`, dir);
          const footage = rec.steps.filter((s) => s.ok).reduce((a, s) => a + s.tEnd - s.tStart, 0);
          log(`verify-library: ${e.id} OK — ${rec.steps.length} steps, ${footage.toFixed(1)} s footage, result: ${Object.keys(e.expect).map((id) => `${id} "${(rec.steps.find((s) => s.id === id)?.pageText ?? '').slice(0, 160)}"`).join(' | ')}`);
        } catch (err) {
          bad++;
          log(`verify-library: ${e.id} FAILED — ${(err as Error).message.slice(0, 400)}`);
        }
      }
      log(`verify-library: model requests ${readUsage().length - before}`);
      if (bad) process.exitCode = 1;
      break;
    }
    case 'render': {
      // Re-render outputs from the saved edit only (no script, no voice, no model calls).
      const id = opt('id')!;
      const before = readUsage().length;
      const r = await renderFromSaved(id, path.join(paths.work, id), path.join(paths.out, id), { only: opt('only')?.split(','), force: flag('force'), editName: opt('edit') });
      const after = readUsage().length;
      log(`render: ${r.outputs.map((o) => `${o.name}${o.skipped ? ' (kept)' : ` ${o.renderSeconds}s`}`).join(', ')}`);
      log(`render: model requests during this command: ${after - before} (ledger ${usageLogFile()})`);
      break;
    }
    case 'usage': {
      const all = readUsage();
      const since = opt('since');
      const ep = opt('id');
      const rows = summarizeUsage(all.filter((e) => (!since || e.ts >= since) && (!ep || e.episode === ep)));
      console.table(rows);
      break;
    }
    case 'verify': {
      const id = opt('id')!;
      const workDir = path.join(paths.work, id);
      const outDir = path.join(paths.out, id);
      const editName = opt('edit') ?? 'edit.json';
      const edit: EditData = loadEdit(workDir, editName);
      const reviewDir = path.join(outDir, 'review');
      mkdirSync(reviewDir, { recursive: true });
      const report: Record<string, unknown>[] = [];
      for (const o of edit.outputs) {
        if (opt('only') && !opt('only')!.split(',').includes(o.name)) continue;
        const file = path.join(outDir, o.file);
        if (!existsSync(file)) {
          report.push({ name: o.name, missing: true });
          continue;
        }
        const pr = probe(file);
        const p = o.props as { opening?: { durationInFrames: number }; closing?: { durationInFrames: number } };
        const expected = o.seconds + ((p.opening?.durationInFrames ?? 0) + (p.closing?.durationInFrames ?? 0)) / 30;
        const cap = flag('no-captions') ? undefined : captionTiming(file, o, path.join(workDir, 'verify'));
        const moments = actionMoments(o);
        if (o.height > o.width) {
          moments.forEach((m, i) => grabFrame(file, m.t, path.join(reviewDir, `${o.name}-${String(i + 1).padStart(2, '0')}-${m.kind}.jpg`)));
        }
        const row = {
          name: o.name,
          file,
          size: `${pr.width}x${pr.height}`,
          sizeOk: pr.width === o.width && pr.height === o.height,
          seconds: Math.round(pr.duration * 10) / 10,
          durationOk: Math.abs(pr.duration - expected) < 0.5 && (o.name.startsWith('short') ? pr.duration <= 90 : pr.duration >= 180 && pr.duration <= 360),
          fps: pr.fps,
          audio: pr.audio ? `${pr.audioCodec} ${pr.sampleRate}Hz mean ${pr.meanDb}dB max ${pr.maxDb}dB, silent ${pr.silentSeconds}s` : 'NONE',
          audioOk: pr.audio && pr.meanDb! > -35 && pr.maxDb! <= 0,
          captions: cap,
          captionsOk: cap ? cap.matchedRatio > 0.8 && cap.p95 <= 0.3 : undefined,
          actions: moments.length,
          purpose: o.purpose,
        };
        report.push(row);
        log(`verify ${o.name}: ${row.size} ${row.seconds}s audio:${row.audioOk ? 'ok' : 'CHECK'} captions p95 ${cap?.p95 ?? '-'}s match ${cap?.matchedRatio ?? '-'}`);
      }
      writeFileSync(path.join(outDir, editName.replace(/\.json$/, '') + '.verify.json'), JSON.stringify(report, null, 2));
      console.log(JSON.stringify(report, null, 2));
      break;
    }
    case 'presenter-test': {
      // Proves presenter clips can be added later: temporary clips around the same edit, then compare timing.
      const id = opt('id')!;
      const workDir = path.join(paths.work, id);
      const outDir = path.join(paths.out, id, 'presenter-test');
      const ep = localStore.get(id)!;
      const rec = JSON.parse(readFileSync(path.join(workDir, 'rec', 'recording.json'), 'utf8')) as Recording;
      const narr = savedNarration(workDir, ep);
      if (!narr) throw new Error('no saved narration for this script');
      const FF = ffmpegPath as unknown as string;
      const clip = (name: string, w: number, h: number, secs: number, freq: number) => {
        const f = path.join(workDir, name);
        execFileSync(FF, ['-y', '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=30:duration=${secs}`, '-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=48000:duration=${secs}`, '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', f]);
        return { video: name, durationInFrames: secs * 30 };
      };
      const OPEN = 4;
      const CLOSE = 3;
      const presenter = {
        landscape: { opening: clip('tmp-presenter-open-landscape.mp4', 1920, 1080, OPEN, 440), closing: clip('tmp-presenter-close-landscape.mp4', 1920, 1080, CLOSE, 660) },
        portrait: { opening: clip('tmp-presenter-open-portrait.mp4', 1080, 1920, OPEN, 440), closing: clip('tmp-presenter-close-portrait.mp4', 1080, 1920, CLOSE, 660) },
      };
      const edit = buildEdit(ep, narr, rec, { presenter, suffix: '-presenter-test' });
      edit.outputs = edit.outputs.filter((o) => o.name.startsWith('tutorial'));
      saveEdit(workDir, edit, 'edit-presenter-test.json');
      const normal = loadEdit(workDir);
      const r = await renderFromSaved(id, workDir, outDir, { editName: 'edit-presenter-test.json', force: flag('force'), only: ['tutorial-landscape', 'tutorial-portrait'], gate: false });
      const results: Record<string, unknown>[] = [];
      for (const o of edit.outputs) {
        const test = r.outputs.find((x) => x.name === o.name)!.file;
        const base = path.join(paths.out, id, normal.outputs.find((x) => x.name === o.name)!.file);
        const pr = probe(test);
        const prBase = probe(base);
        // Same moments in both files: every action, plus evenly spaced points through the walkthrough.
        const baseOut = normal.outputs.find((x) => x.name === o.name)!;
        const ts = [...actionMoments(baseOut).map((m) => m.t), ...Array.from({ length: 12 }, (_, i) => 2 + (i * (baseOut.seconds - 4)) / 11)];
        const diffs = ts.map((t) => frameDiff(base, t, test, t + OPEN));
        const lag = audioLag(base, test, OPEN);
        const cap = captionTiming(test, o, path.join(workDir, 'verify-presenter'));
        grabFrame(test, OPEN / 2, path.join(outDir, `${o.name}-opening.jpg`), o.width > o.height ? 960 : 540);
        grabFrame(test, pr.duration - CLOSE / 2, path.join(outDir, `${o.name}-closing.jpg`), o.width > o.height ? 960 : 540);
        const row = {
          name: o.name,
          file: test,
          seconds: pr.duration,
          expected: prBase.duration + OPEN + CLOSE,
          lengthOk: Math.abs(pr.duration - (prBase.duration + OPEN + CLOSE)) < 0.1,
          framesCompared: ts.length,
          maxFrameDiff: Math.round(Math.max(...diffs) * 100) / 100,
          meanFrameDiff: Math.round((diffs.reduce((a, b) => a + b, 0) / diffs.length) * 100) / 100,
          audioShift: Math.round(lag * 1000) / 1000,
          audioShiftOk: Math.abs(lag - OPEN) < 0.02,
          captions: cap,
        };
        results.push(row);
        log(`presenter ${o.name}: +${OPEN}s/+${CLOSE}s, ${row.seconds}s vs expected ${row.expected}s, frame diff max ${row.maxFrameDiff}, audio shift ${row.audioShift}s, captions p95 ${cap.p95}s`);
      }
      writeFileSync(path.join(outDir, 'presenter-test.json'), JSON.stringify(results, null, 2));
      console.log(JSON.stringify(results, null, 2));
      break;
    }
    case 'set-release': {
      // Called by the workflow after it attaches the video files to a GitHub release.
      const ep = localStore.get(opt('id') ?? '');
      if (!ep) throw new Error(`Episode ${opt('id')} not found`);
      ep.outputs = { ...ep.outputs, releaseUrl: opt('url') };
      localStore.save(ep);
      await mirrorToWix(ep);
      log(`release for ${ep.id}: ${opt('url')}`);
      break;
    }
    case 'approve': {
      const id = opt('id') ?? args[0];
      const ep = id ? localStore.get(id) : undefined;
      if (!ep) throw new Error(`Episode ${id} not found`);
      ep.status = 'approved';
      localStore.save(ep);
      await mirrorToWix(ep);
      log(`approved ${id}`);
      break;
    }
    case 'demo': {
      // Template preview with a sample tool and a local sample page; needs no LLM.
      const ep = loadDemo();
      ep.id = 'demo-local';
      localStore.save(ep);
      await produce(ep, { upload: false });
      rmSync(localStore.file(ep.id), { force: true });
      break;
    }
    case 'status': {
      for (const e of localStore.list()) log(`${e.id}  ${e.status.padEnd(16)} ${e.script.episodeTitle}`);
      break;
    }
    default:
      console.log(`Usage:
  npm run daily              find today's news, write + fact-check the script (add --produce to render right away when approval is off)
  npm run produce            render + publish the next approved episode   [--id <episode>] [--no-upload]
  npx tsx src/cli.ts approve <episode-id>
  npm run status
  npm run demo               render a template preview from sample data`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
