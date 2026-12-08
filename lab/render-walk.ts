// Lab: render a Walkthrough from a recording (recording.json + recording.mp4 in DIR) with placeholder narration.
// Usage: npx tsx lab/render-walk.ts <dir> [out.mp4]
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { bundle } from '@remotion/bundler';
import { renderMedia, selectComposition } from '@remotion/renderer';
import ffmpegPath from 'ffmpeg-static';
import type { WalkthroughProps, WalkScene, WordT } from '../remotion/types.ts';
import type { Recording } from '../src/record/types.ts';

const dir = path.resolve(process.argv[2] ?? 'lab-out');
const out = path.resolve(process.argv[3] ?? path.join(dir, 'walk.mp4'));
const rec = JSON.parse(readFileSync(path.join(dir, 'recording.json'), 'utf8')) as Recording;
const work = path.join(dir, 'pub');
mkdirSync(work, { recursive: true });
copyFileSync(path.join(dir, rec.video), path.join(work, 'rec.mp4'));

const words = (text: string, dur: number): WordT[] => {
  const ws = text.split(' ');
  return ws.map((w, i) => ({ w, s: Math.round((i / ws.length) * dur * 30), e: Math.round(((i + 1) / ws.length) * dur * 30) }));
};
const silence = (name: string, dur: number) => {
  execFileSync(ffmpegPath as unknown as string, ['-y', '-v', 'error', '-f', 'lavfi', '-i', `anullsrc=r=24000:cl=mono`, '-t', String(dur), path.join(work, name)]);
  return name;
};
const st = (id: string) => rec.steps.find((s) => s.id === id)!;
const evs = (ids: string[], cues: number[]) =>
  ids.map((id, i) => ({ src: st(id).tAction, kind: st(id).action as 'click', box: st(id).box, cue: cues[i] }));

const scenes: WalkScene[] = [
  { role: 'hook', title: 'Agent Skills', audio: silence('a1.wav', 3), durationInFrames: 90, words: words('Claude can now learn new skills from GitHub', 3), levels: [], visual: { kind: 'card', text: 'Teach Claude new skills', sub: 'in under two minutes' } },
  { role: 'step', title: 'Open the skills repo', label: 'Step 1', audio: silence('a2.wav', 9), durationInFrames: 270, words: words('First open the official skills repository on GitHub and scroll down to see how a skill is built', 9), levels: [], visual: { kind: 'rec', clip: { video: 'rec.mp4', from: 0, to: st('s4').tEnd, events: evs(['s3', 's4'], [5, 7.5]) } } },
  { role: 'step', title: 'Pick a skill', label: 'Step 2', audio: silence('a3.wav', 10), durationInFrames: 300, words: words('Now click the skills folder, pick the PDF skill, and open its SKILL dot md file to see the instructions', 10), levels: [], visual: { kind: 'rec', clip: { video: 'rec.mp4', from: st('s5').tStart, to: st('s8').tEnd, events: evs(['s5', 's6', 's7'], [2.2, 4.8, 7.2]) } } },
];
const props: WalkthroughProps = {
  channelName: 'The AI Signal',
  brand: { background: '#060912', surface: '#0E1424', primary: '#7C5CFF', accent: '#22D3EE', text: '#F4F6FB', muted: '#8A93A8' },
  topic: 'Agent Skills',
  scenes,
};
const serveUrl = await bundle({ entryPoint: path.resolve('remotion/index.ts'), publicDir: work });
const browserExecutable = process.env.REMOTION_BROWSER || null;
const comp = await selectComposition({ serveUrl, id: 'Walkthrough', inputProps: props, browserExecutable });
await renderMedia({ serveUrl, composition: comp, codec: 'h264', outputLocation: out, inputProps: props, browserExecutable, crf: 22, x264Preset: 'veryfast', concurrency: Number(process.env.CONC ?? 4), scale: Number(process.env.SCALE ?? 1) });
console.log('rendered', out);
