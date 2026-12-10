// Local redaction of a manual capture before anything leaves the machine. Works on a COPY: cuts one
// time range, crops to the browser's page area, fits it into 1920x1080, and blurs or fills boxes
// (optionally only between two times). Writes a new take folder (recording.mp4 + clicks.json in the
// same shape capture.ts writes) so `capture.ts build --take <name>` can turn it into recording.json.
//
//   npx tsx src/station/redact.ts --spec work/<id>/edit/redact.json
//
// Spec (all coordinates in source pixels, all times in source seconds):
//   { "source": "…/source-copy.mp4", "clicks": "…/clicks-source.json", "out": "…/work/<id>/<take>",
//     "start": 1491, "end": 1690, "crop": {x,y,w,h}, "bg": "0xF7F7F5",
//     "boxes": [{ "x","y","w","h", "mode": "blur"|"fill", "from"?, "to"?, "why": "…" }] }
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';

const FF = ffmpegPath as unknown as string;
type Box = { x: number; y: number; w: number; h: number; mode: 'blur' | 'fill'; from?: number; to?: number; why?: string };
type Spec = { source: string; clicks: string; out: string; start: number; end: number; crop: { x: number; y: number; w: number; h: number }; bg?: string; boxes: Box[] };

const args = process.argv.slice(2);
const spec = JSON.parse(readFileSync(args[args.indexOf('--spec') + 1], 'utf8')) as Spec;
if (existsSync(spec.out)) throw new Error(`${spec.out} exists; takes are never overwritten`);
mkdirSync(spec.out, { recursive: true });

const W = 1920, H = 1080;
const c = spec.crop;
const s = Math.min(W / c.w, H / c.h);
const sw = Math.round((c.w * s) / 2) * 2, sh = Math.round((c.h * s) / 2) * 2;
const ox = Math.floor((W - sw) / 2), oy = Math.floor((H - sh) / 2);
/** Source pixel -> output pixel. */
const map = (x: number, y: number) => ({ x: Math.round((x - c.x) * s + ox), y: Math.round((y - c.y) * s + oy) });

// Boxes are applied on the source frame (before scaling), clipped to the crop.
const parts: string[] = [];
let cur = '[0:v]';
spec.boxes.forEach((b, i) => {
  const x = Math.max(b.x, c.x), y = Math.max(b.y, c.y);
  const w = Math.min(b.x + b.w, c.x + c.w) - x, h = Math.min(b.y + b.h, c.y + c.h) - y;
  if (w <= 0 || h <= 0) return;
  const en = b.from !== undefined || b.to !== undefined ? `:enable='between(t,${(b.from ?? spec.start) - spec.start},${(b.to ?? spec.end) - spec.start})'` : '';
  if (b.mode === 'fill') {
    parts.push(`${cur}drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=0xD9D9D6:t=fill${en}[v${i}]`);
  } else {
    // Mosaic then blur: nothing legible survives, layout stays recognisable.
    const r = Math.max(1, Math.min(20, Math.floor(Math.min(w, h) / 2) - 1));
    parts.push(`${cur}split[a${i}][b${i}]`, `[b${i}]crop=${w}:${h}:${x}:${y},scale=${Math.max(2, Math.round(w / 24))}:${Math.max(2, Math.round(h / 24))},scale=${w}:${h}:flags=neighbor,boxblur=${r}:2[p${i}]`, `[a${i}][p${i}]overlay=${x}:${y}${en}[v${i}]`);
  }
  cur = `[v${i}]`;
});
parts.push(`${cur}crop=${c.w}:${c.h}:${c.x}:${c.y},scale=${sw}:${sh}:flags=lanczos,pad=${W}:${H}:${ox}:${oy}:color=${spec.bg ?? '0xF7F7F5'},setsar=1,fps=30,format=yuv420p[out]`);

const video = path.join(spec.out, 'recording.mp4');
execFileSync(FF, ['-y', '-v', 'error', '-ss', String(spec.start), '-t', String(spec.end - spec.start), '-i', spec.source, '-filter_complex', parts.join(';'), '-map', '[out]', '-an', '-c:v', 'libx264', '-crf', '16', '-preset', 'medium', '-movflags', '+faststart', video]);

const src = JSON.parse(readFileSync(spec.clicks, 'utf8')) as { clicks: { t: number; x: number; y: number }[]; enters: { t: number }[] };
const inside = (p: { x: number; y: number }) => p.x >= c.x && p.x < c.x + c.w && p.y >= c.y && p.y < c.y + c.h;
const clicks = src.clicks
  .filter((k) => k.t >= spec.start && k.t <= spec.end && inside(k))
  .map((k) => ({ t: Math.round((k.t - spec.start) * 1000) / 1000, ...map(k.x, k.y), sourceT: k.t }));
// Enter presses are logged for every screen, so they are only hints; keep those in range.
const enters = src.enters.filter((e) => e.t >= spec.start && e.t <= spec.end).map((e) => ({ t: Math.round((e.t - spec.start) * 1000) / 1000, sourceT: e.t }));
writeFileSync(path.join(spec.out, 'clicks.json'), JSON.stringify({ duration: spec.end - spec.start, redactedFrom: spec, scale: s, offset: { x: ox, y: oy }, clicks, enters }, null, 2));
mkdirSync(path.join(spec.out, 'review'), { recursive: true });
execFileSync(FF, ['-y', '-v', 'error', '-i', video, '-vf', 'fps=1,scale=640:-2,tile=4x4', '-q:v', '3', path.join(spec.out, 'review', 'sheet-%02d.jpg')]);
console.log(`redacted ${spec.end - spec.start}s -> ${video}; ${clicks.length} clicks mapped; review sheets (1 frame/s) in ${path.join(spec.out, 'review')}`);
