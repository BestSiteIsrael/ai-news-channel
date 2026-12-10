// Operator-driven recording for sites that refuse automated browsers (claude.ai shows a Cloudflare
// "Verify you are human" check to Playwright-driven Chrome; we never try to get around that).
//
// A person performs the steps in a normal Chrome window (no automation, no DevTools protocol) that
// runs full screen on the capture monitor. ffmpeg records only that monitor; a small logger records
// when and where each mouse click lands and when Enter is pressed (no other keys).
//
//   npx tsx src/station/capture.ts record --id <episode> [--url https://claude.ai/new]
//     -> work/<id>/capture/{raw.mkv, recording.mp4, clicks.json, click-NN-{before,after}.jpg}
//   npx tsx src/station/capture.ts build --id <episode> --map <map.json>
//     -> work/<id>/rec/{recording.mp4, recording.json, step-NN.jpg}: the same format the bot
//        recorder writes, so the rest of the pipeline is unchanged.
//
// map.json lists the plan steps in order, each tied to a click (index into clicks.json), an Enter
// press, or a time, after looking at the click stills:
//   [{ "id": "r1", "action": "goto", "at": 0.5, "note": "…", "url": "https://claude.ai/new" },
//    { "id": "r2", "action": "click", "click": 0, "note": "…", "box": {x,y,w,h}? },
//    { "id": "r7", "action": "type", "click": 5, "text": "…", "note": "…" },
//    { "id": "r8", "action": "press", "enter": 0, "note": "…" },
//    { "id": "r9", "action": "look", "at": 61.2, "box": {x,y,w,h}, "note": "…" }]
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { paths, ROOT } from '../lib/config.ts';
import { log } from '../lib/util.ts';
import type { Box, RecStepResult, Recording } from '../record/types.ts';
import { chromePath, loadStationEnv } from './env.ts';

loadStationEnv();
const FF = ffmpegPath as unknown as string;
const [cmd, ...args] = process.argv.slice(2);
const opt = (n: string) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
const id = opt('id');
if (!id) throw new Error('--id is required');
const capDir = takeDir(false);
// The capture monitor (default: the second 1920x1080 screen, to the right of the main one).
// CAPTURE_OUTPUT is ffmpeg ddagrab's output index of that screen (1 here, checked against a GDI grab).
const MON = { x: Number(process.env.CAPTURE_X ?? 1920), y: Number(process.env.CAPTURE_Y ?? 0), w: 1920, h: 1080 };

type Ev = { type: 'start' | 'click' | 'enter'; t: number; x?: number; y?: number };

/** ffmpeg's description of a file (it exits non-zero when given only an input, so read stderr). */
function ffInfo(file: string): string {
  const r = spawnSync(FF, ['-hide_banner', '-i', file], { encoding: 'utf8' });
  return r.stderr ?? '';
}

/** Newest existing take folder (capture, capture-2, ...) or the next free name. Takes are never deleted. */
function takeDir(next: boolean): string {
  const base = path.join(paths.work, id!);
  const named = opt('take');
  if (named) return path.join(base, named);
  let n = 1;
  const name = (k: number) => (k === 1 ? 'capture' : `capture-${k}`);
  while (existsSync(path.join(base, name(n + 1))) || (next && existsSync(path.join(base, name(n))))) n++;
  return path.join(base, name(n));
}

function profileChromeCount(): number {
  const r = spawnSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | ? { $_.CommandLine -like '*${path.basename(process.env.STATION_PROFILE!)}*' }).Count`], { encoding: 'utf8' });
  return Number(r.stdout.trim() || 0);
}

/**
 * Record the capture monitor while a normal (not automated) Chrome on the station profile runs full
 * screen on it. Stops at the first of: that Chrome closes, `capture.ts stop` is run, or maxSeconds.
 */
async function capture(dir: string, url: string, maxSeconds: number, closeAfter?: number) {
  if (existsSync(dir)) throw new Error(`${dir} already exists; takes are never overwritten`);
  mkdirSync(dir, { recursive: true });
  const chrome = chromePath();
  if (!chrome) throw new Error('Google Chrome not found');
  // Chrome hands a second launch of an open profile to the running window and exits at once.
  if (profileChromeCount() > 0) throw new Error('The station Chrome profile is already open: close that Chrome window first.');
  const stop = path.join(dir, 'stop');
  const clicks = path.join(dir, 'clicks.jsonl');
  writeFileSync(path.join(paths.work, id!, 'capture-active'), dir);

  // A normal Chrome window, full screen on the capture monitor, page zoom 1.2 (1600x900 CSS = 1920x1080 px).
  const browser = spawn(
    chrome,
    [`--user-data-dir=${process.env.STATION_PROFILE}`, '--no-first-run', '--no-default-browser-check', `--window-position=${MON.x},${MON.y}`, `--window-size=${MON.w},${MON.h}`, '--start-fullscreen', '--force-device-scale-factor=1.2', '--hide-crash-restore-bubble', url],
    { stdio: 'ignore' },
  );
  // Start recording only once that window covers the capture screen (nothing else may be captured).
  await new Promise((r) => setTimeout(r, Number(process.env.CAPTURE_SETTLE_MS ?? 6000)));
  const logger = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'station/clicklog.ps1'), clicks, stop], { stdio: 'ignore' });
  const loggerDone = new Promise<void>((r) => logger.on('exit', () => r()));
  const raw = path.join(dir, 'raw.mkv');
  // Desktop Duplication (GPU) capture of the capture monitor; GDI capture cannot keep up with 1080p30.
  // Sync: ffmpeg reports how much video it has encoded; wall clock minus that, minimised over the
  // run, is when the first frame was taken (encoder latency only ever makes the difference larger).
  const ff: ChildProcess = spawn(
    FF,
    ['-y', '-v', 'error', '-progress', 'pipe:1', '-stats_period', '0.2', '-f', 'lavfi', '-i', `ddagrab=output_idx=${process.env.CAPTURE_OUTPUT ?? 1}:framerate=30:draw_mouse=0`, '-vf', 'hwdownload,format=bgra', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '14', raw],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const ffDone = new Promise<void>((r) => ff.on('exit', () => r()));
  let start = Infinity;
  ff.stdout!.on('data', (d: Buffer) => {
    const now = Date.now() / 1000;
    for (const m of d.toString().matchAll(/out_time_us=(\d+)/g)) {
      const us = Number(m[1]);
      if (us > 0) start = Math.min(start, now - us / 1e6);
    }
  });
  await new Promise((r) => setTimeout(r, 500));
  let exited = false;
  browser.on('exit', () => (exited = true));
  const t0 = Date.now();
  log(`capture: recording the second monitor into ${dir}. Stops when that Chrome closes, on "capture.ts stop --id ${id}", or after ${maxSeconds}s.`);
  let why = '';
  for (;;) {
    await new Promise((r) => setTimeout(r, 500));
    const el = (Date.now() - t0) / 1000;
    if (exited && profileChromeCount() === 0) why = 'Chrome closed';
    else if (existsSync(stop)) why = 'stop requested';
    else if (el > maxSeconds) why = 'time limit';
    else if (closeAfter !== undefined && el > closeAfter) why = 'preflight done';
    if (why) break;
  }
  if (profileChromeCount() > 0 && why !== 'Chrome closed') {
    // Close only the station profile's Chrome (the window this command opened).
    spawnSync('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | ? { $_.CommandLine -like '*${path.basename(process.env.STATION_PROFILE!)}*' -and $_.CommandLine -notlike '*--type=*' } | % { taskkill /F /T /PID $_.ProcessId | Out-Null }`]);
    await new Promise((r) => setTimeout(r, 1500));
  }
  ff.stdin?.write('q');
  await ffDone;
  writeFileSync(stop, '');
  await loggerDone;
  rmSync(path.join(paths.work, id!, 'capture-active'), { force: true });

  // A clean constant-rate copy starting at 0; `start` is its first frame on the wall clock.
  if (!Number.isFinite(start)) throw new Error('could not determine the capture start time');
  const video = path.join(dir, 'recording.mp4');
  execFileSync(FF, ['-y', '-v', 'error', '-i', raw, '-vf', 'setpts=PTS-STARTPTS,fps=30,format=yuv420p', '-c:v', 'libx264', '-crf', '16', '-preset', 'veryfast', '-movflags', '+faststart', video]);
  rmSync(raw, { force: true }); // intermediate of this take only; recording.mp4 is the take
  const dm = ffInfo(video).match(/Duration: (\d+):(\d+):([\d.]+)/);
  const dur = dm ? Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]) : 0;

  const evs = readFileSync(clicks, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Ev);
  const inMon = (e: Ev) => e.x! >= MON.x && e.x! < MON.x + MON.w && e.y! >= MON.y && e.y! < MON.y + MON.h;
  const out = {
    start,
    duration: dur,
    stoppedBy: why,
    clicks: evs.filter((e) => e.type === 'click' && inMon(e)).map((e) => ({ t: Math.round((e.t / 1000 - start) * 1000) / 1000, x: e.x! - MON.x, y: e.y! - MON.y })),
    clicksOtherScreens: evs.filter((e) => e.type === 'click' && !inMon(e)).length,
    enters: evs.filter((e) => e.type === 'enter').map((e) => ({ t: Math.round((e.t / 1000 - start) * 1000) / 1000 })),
  };
  writeFileSync(path.join(dir, 'clicks.json'), JSON.stringify(out, null, 2));
  // Review sheet: one frame every 2 s with its time, for checking the whole take before any use.
  mkdirSync(path.join(dir, 'review'), { recursive: true });
  execFileSync(FF, ['-y', '-v', 'error', '-i', video, '-vf', 'fps=1/2,scale=640:-2,tile=4x4', '-q:v', '4', path.join(dir, 'review', 'sheet-%02d.jpg')]);
  log(`capture: ${dur.toFixed(1)}s video (${why}), ${out.clicks.length} clicks on the capture screen, ${out.clicksOtherScreens} elsewhere, ${out.enters.length} Enter presses -> ${dir}`);
}

type MapStep = { id: string; action: RecStepResult['action']; note: string; click?: number; enter?: number; at?: number; box?: Box; url?: string; text?: string; title?: string };

function build() {
  const cap = JSON.parse(readFileSync(path.join(capDir, 'clicks.json'), 'utf8')) as { duration: number; clicks: { t: number; x: number; y: number }[]; enters: { t: number }[] };
  const map = JSON.parse(readFileSync(opt('map')!, 'utf8')) as MapStep[];
  const recDir = path.join(paths.work, id!, 'rec');
  mkdirSync(recDir, { recursive: true });
  const act = map.map((m) => {
    if (m.click !== undefined) return cap.clicks[m.click].t;
    if (m.enter !== undefined) return cap.enters[m.enter].t;
    if (m.at !== undefined) return m.at;
    throw new Error(`step ${m.id}: needs click, enter or at`);
  });
  const steps: RecStepResult[] = map.map((m, i) => {
    const c = m.click !== undefined ? cap.clicks[m.click] : undefined;
    // Without a measured element box, use a button-sized box around the click point.
    const box = m.box ?? (c ? { x: c.x - 80, y: c.y - 24, w: 160, h: 48 } : undefined);
    const tStart = i === 0 ? 0 : Math.max(act[i - 1] + 0.3, act[i] - 3);
    const tEnd = i + 1 < map.length ? Math.max(act[i] + 0.4, act[i + 1] - 0.6) : cap.duration;
    return { id: m.id, action: m.action, note: m.note, ok: true, tStart, tAction: act[i], tEnd, box, via: 'locator', url: m.url ?? '', title: m.title ?? '', shot: `step-${String(i + 1).padStart(2, '0')}.jpg`, text: m.text };
  });
  // Contiguous: each step starts where the previous one ended.
  for (let i = 1; i < steps.length; i++) steps[i].tStart = Math.min(steps[i].tStart, steps[i - 1].tEnd);
  for (const s of steps) execFileSync(FF, ['-y', '-v', 'error', '-ss', Math.max(0, s.tEnd - 0.1).toFixed(3), '-i', path.join(capDir, 'recording.mp4'), '-frames:v', '1', '-q:v', '3', path.join(recDir, s.shot)]);
  execFileSync(FF, ['-y', '-v', 'error', '-i', path.join(capDir, 'recording.mp4'), '-c', 'copy', path.join(recDir, 'recording.mp4')]);
  const rec: Recording = { episodeId: id!, createdAt: new Date().toISOString(), where: 'station', width: 1920, height: 1080, fps: 30, video: 'recording.mp4', duration: cap.duration, steps };
  writeFileSync(path.join(recDir, 'recording.json'), JSON.stringify(rec, null, 2));
  log(`capture build: ${steps.length} steps -> ${recDir}`);
}

if (cmd === 'record') await capture(takeDir(true), opt('url') ?? 'https://claude.ai/new', Number(opt('max') ?? 900));
else if (cmd === 'preflight') await capture(takeDir(true).replace(/capture(-\d+)?$/, `preflight-${Date.now()}`), opt('url') ?? 'https://claude.ai/new', 120, Number(opt('seconds') ?? 25));
else if (cmd === 'stop') {
  const f = path.join(paths.work, id, 'capture-active');
  if (existsSync(f)) writeFileSync(path.join(readFileSync(f, 'utf8'), 'stop'), '');
  console.log(existsSync(f) ? 'stop requested' : 'no capture running');
}
else if (cmd === 'build') build();
else console.log('usage: capture.ts record|preflight|stop|build --id <episode> [--map map.json] [--url …]');
