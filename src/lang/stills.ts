import { spawnSync } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';

/**
 * Longest stretches where the recorded screen inside an export does not change (ffmpeg freezedetect on
 * the screen area only, so captions and the progress bar do not count as change). A held screen is
 * fine for a moment while the voice explains it; a long hold adds no information.
 */
export type Still = { start: number; end: number; seconds: number };

/** Screen area of each layout (see remotion/Walkthrough.tsx and WalkVertical.tsx). */
const AREA = {
  landscape: { x: 134, y: 24, w: 1651, h: 929 },
  portrait: { x: 30, y: 300, w: 1020, h: 1172 },
};

/** Longest acceptable hold: the shorts must keep moving; the tutorials may pause to explain. */
export const MAX_STILL_SECONDS = { short: 5, tutorial: 12 };

export function stillStretches(file: string, portrait: boolean, minSeconds = 2): Still[] {
  const a = portrait ? AREA.portrait : AREA.landscape;
  const r = spawnSync(
    ffmpegPath as unknown as string,
    ['-v', 'info', '-i', file, '-an', '-vf', `crop=${a.w}:${a.h}:${a.x}:${a.y},scale=480:-2,freezedetect=n=0.003:d=${minSeconds}`, '-f', 'null', '-'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  const out: Still[] = [];
  let start: number | undefined;
  for (const line of (r.stderr ?? '').split('\n')) {
    const s = line.match(/freeze_start: ([0-9.]+)/);
    if (s) start = Number(s[1]);
    const e = line.match(/freeze_end: ([0-9.]+)/);
    if (e && start !== undefined) {
      out.push({ start, end: Number(e[1]), seconds: Number(e[1]) - start });
      start = undefined;
    }
  }
  if (start !== undefined) {
    const d = (r.stderr ?? '').match(/Duration: (\d+):(\d+):([0-9.]+)/);
    const end = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : start;
    out.push({ start, end, seconds: end - start });
  }
  return out.sort((x, y) => y.seconds - x.seconds);
}
