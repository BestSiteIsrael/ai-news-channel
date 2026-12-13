import { usageLogFile } from '../lib/usage.ts';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadChannel, paths, ROOT } from '../lib/config.ts';

export type Word = { w: string; start: number; end: number };

export type Narration = {
  id: string;
  out: string;
  duration: number;
  engine: string;
  /** The exact voice: engine, and for Gemini the model, voice name and style (one per episode). */
  voice?: string;
  words: Word[];
  /** Loudness per video frame, 0..1. */
  levels: number[];
};

/** The episode's single voice, or an error naming the mix (a mixed track never reaches the edit). */
export function oneVoice(items: { id: string; engine: string; voice?: string }[]): string {
  const voices = new Set(items.map((n) => n.voice ?? n.engine));
  if (voices.size !== 1) throw new Error(`voice: the narration mixes voices (${[...voices].join(', ')}); it must be voiced again as a whole`);
  return [...voices][0];
}

/** Narrates each item with the configured engines (Gemini TTS first) and returns word timings. */
export async function narrate(items: { id: string; text: string }[], workDir: string): Promise<Narration[]> {
  const ch = loadChannel();
  mkdirSync(workDir, { recursive: true });
  const jobFile = path.join(workDir, 'tts-job.json');
  writeFileSync(
    jobFile,
    JSON.stringify({
      engines: process.env.TTS_ENGINES ? process.env.TTS_ENGINES.split(',') : ch.voice.engines,
      voice: ch.voice,
      items: items.map((i) => ({ id: i.id, text: i.text, out: path.join(workDir, `${i.id}.wav`) })),
    }),
  );
  const python = process.env.PYTHON ?? 'python3';
  const stdout = await new Promise<string>((resolve, reject) => {
    const p = spawn(python, [path.join(ROOT, 'src/tts/narrate.py'), jobFile], {
      // The voice requests go to the same ledger as the chat requests (on every machine).
      env: { ...process.env, KOKORO_MODEL_DIR: paths.models, USAGE_LOG: usageLogFile() },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`TTS exited with ${code}`))));
  });
  // The result is the last JSON line; anything a TTS library printed before it is ignored.
  const line = stdout.trim().split('\n').reverse().find((l) => l.startsWith('{"items"'));
  if (!line) throw new Error(`TTS returned no result: ${stdout.slice(-300)}`);
  const r = JSON.parse(line) as { items: Narration[]; voice?: string; requests?: Record<string, number> };
  oneVoice(r.items);
  return r.items;
}
