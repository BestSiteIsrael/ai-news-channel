// The recording station agent. Windows Task Scheduler runs it every 15 minutes on the owner's PC:
// it pulls the repo, finds an episode waiting to be recorded with the bot's signed-in accounts,
// films it in Chrome, uploads the recording to GitHub and starts the cloud production.
// Usage: npm run station           (or: npm run station -- --id 2026-12-09 to record a specific episode)
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT, paths } from '../lib/config.ts';
import { dispatchWorkflow, downloadReleaseAsset, tarCreate, uploadReleaseAsset } from '../lib/github.ts';
import { log, warn } from '../lib/util.ts';
import { record } from '../record/station.ts';
import { localStore } from '../store/local.ts';
import { loadStationEnv } from './env.ts';

loadStationEnv();
const args = process.argv.slice(2);
const forceId = args.includes('--id') ? args[args.indexOf('--id') + 1] : undefined;
const lock = path.join(ROOT, 'work', 'station.lock');

async function main() {
  mkdirSync(path.dirname(lock), { recursive: true });
  if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs < 2 * 3600_000) {
    log('station: another recording is running, exiting');
    return;
  }
  writeFileSync(lock, String(process.pid));
  try {
    // Latest code and episodes. Reinstall dependencies only when they changed.
    const before = readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8');
    execFileSync('git', ['pull', '--ff-only', '--quiet'], { cwd: ROOT, stdio: 'inherit' });
    if (readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8') !== before) {
      log('station: dependencies changed, running npm ci');
      execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--no-audit', '--no-fund'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
    }

    const waiting = localStore
      .list()
      .filter((e) => (forceId ? e.id === forceId : e.format === 'walkthrough' && e.recordWhere === 'station' && e.status === 'awaiting_recording'))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const ep of waiting) {
      const tag = `rec-${ep.id}`;
      const workDir = path.join(paths.work, ep.id);
      const recDir = path.join(workDir, 'rec');
      if (!forceId && (await downloadReleaseAsset(tag, 'recording.json', path.join(workDir, 'probe.json')).catch(() => false))) continue;
      if (!ep.plan) continue;
      log(`station: recording ${ep.id} "${ep.script.episodeTitle}" (${ep.plan.steps.length} steps)`);
      rmSync(recDir, { recursive: true, force: true });
      mkdirSync(recDir, { recursive: true });
      const rec = await record(ep.plan, { episodeId: ep.id, outDir: recDir, where: 'station', profileDir: process.env.STATION_PROFILE, channel: 'chrome' });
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
