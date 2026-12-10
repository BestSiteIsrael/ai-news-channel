// The recording station agent. Windows Task Scheduler runs it every 15 minutes on the owner's PC:
// it pulls the repo, finds an episode waiting to be recorded, films it in Chrome and produces it.
//
// Private mode (PIPELINE_LOCAL=true in station.env, the POC default): the recording, the narration,
// the audio and all four videos stay on this computer (work/ and out/, both gitignored). Nothing is
// uploaded to GitHub releases and nothing is published. Each day's result is appended to
// work/seven-day/log.jsonl.
// Public mode (old behaviour): upload the recording to a release and start the cloud production.
//
// Usage: npm run station           [--id <episode>] [--no-pull]
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadChannel, ROOT, paths } from '../lib/config.ts';
import { dispatchWorkflow, downloadReleaseAsset, tarCreate, uploadReleaseAsset } from '../lib/github.ts';
import { readUsage, setStage, summarizeUsage } from '../lib/usage.ts';
import { log, todayIn, warn } from '../lib/util.ts';
import { recordClean } from '../record/clean.ts';
import { recordOrFallback } from '../record/fallback.ts';
import { localStore } from '../store/local.ts';
import { loadStationEnv } from './env.ts';

loadStationEnv();
const args = process.argv.slice(2);
const forceId = args.includes('--id') ? args[args.indexOf('--id') + 1] : undefined;
const lock = path.join(ROOT, 'work', 'station.lock');
const privateMode = ['1', 'true', 'yes'].includes((process.env.PIPELINE_LOCAL ?? '').toLowerCase());

function dayLog(entry: Record<string, unknown>) {
  const file = path.join(paths.work, 'seven-day', 'log.jsonl');
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
}

async function main() {
  mkdirSync(path.dirname(lock), { recursive: true });
  if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs < 3 * 3600_000) {
    log('station: another run is in progress, exiting');
    return;
  }
  writeFileSync(lock, String(process.pid));
  try {
    if (!args.includes('--no-pull')) {
      // Latest code and episodes. Reinstall dependencies only when they changed.
      const before = readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8');
      execFileSync('git', ['pull', '--ff-only', '--quiet'], { cwd: ROOT, stdio: 'inherit' });
      if (readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8') !== before) {
        log('station: dependencies changed, running npm ci');
        execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--no-audit', '--no-fund'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
      }
    }

    const waiting = localStore
      .list()
      .filter((e) => (forceId ? e.id === forceId : e.format === 'walkthrough' && e.status === 'awaiting_recording' && (privateMode || e.recordWhere === 'station')))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (let ep of waiting) {
      const workDir = path.join(paths.work, ep.id);
      const recDir = path.join(workDir, 'rec');
      if (!ep.plan) continue;

      if (privateMode) {
        const { produce } = await import('../pipeline.ts');
        const usageBefore = readUsage().length;
        log(`station: producing ${ep.id} "${ep.script.episodeTitle}" privately (${ep.plan.steps.length} steps, ${ep.recordWhere})`);
        const t0 = Date.now();
        try {
          // English-only clean take; a topic that cannot be made English (or a missing station)
          // is skipped and replaced by a public-screen episode recorded in cloud mode.
          const done = await recordOrFallback(ep);
          if (done.ep.id !== ep.id) log(`station: ${ep.id} skipped (${ep.skipped?.kind}); producing fallback ${done.ep.id} instead`);
          ep = done.ep;
          await produce(ep, { upload: false });
          const usage = summarizeUsage(readUsage().slice(usageBefore));
          dayLog({ day: todayIn(loadChannel().timezone), id: ep.id, title: ep.script.episodeTitle, where: ep.recordWhere, ok: true, minutes: Math.round((Date.now() - t0) / 600) / 100, outputs: ep.outputs, usage });
          try {
            execFileSync(process.execPath, ['--import', 'tsx', path.join(ROOT, 'src/cli.ts'), 'verify', '--id', ep.id], { cwd: ROOT, stdio: 'inherit' });
          } catch (e) {
            warn(`station: verify failed: ${(e as Error).message.slice(0, 200)}`);
          }
        } catch (e) {
          dayLog({ day: todayIn(loadChannel().timezone), id: ep.id, title: ep.script.episodeTitle, where: ep.recordWhere, ok: false, error: String((e as Error).message).slice(0, 500), usage: summarizeUsage(readUsage().slice(usageBefore)) });
          throw e;
        }
        return; // one per run
      }

      const tag = `rec-${ep.id}`;
      if (!forceId && (await downloadReleaseAsset(tag, 'recording.json', path.join(workDir, 'probe.json')).catch(() => false))) continue;
      log(`station: recording ${ep.id} "${ep.script.episodeTitle}" (${ep.plan.steps.length} steps)`);
      rmSync(recDir, { recursive: true, force: true });
      mkdirSync(recDir, { recursive: true });
      const rec = await recordClean(ep.plan, { episodeId: ep.id, outDir: recDir, where: 'station', profileDir: process.env.STATION_PROFILE, channel: 'chrome' });
      const ok = rec.steps.filter((s) => s.ok).length;
      log(`station: ${ok}/${rec.steps.length} steps recorded`);
      const archive = path.join(workDir, 'rec.tgz');
      tarCreate(archive, recDir, ['.']);
      await uploadReleaseAsset(tag, archive, { title: `Recording ${ep.id}`, notes: `Recorded on the station. ${ok}/${rec.steps.length} steps succeeded.` });
      await uploadReleaseAsset(tag, path.join(recDir, 'recording.json'), { title: `Recording ${ep.id}` });
      await dispatchWorkflow('produce.yml', { episode_id: ep.id, preview: 'true' });
      return; // one per run
    }
    log('station: nothing to record');
  } finally {
    rmSync(lock, { force: true });
  }
}

main().catch((e) => {
  warn(`station failed: ${(e as Error).stack ?? e}`);
  rmSync(lock, { force: true });
  process.exit(1);
});
