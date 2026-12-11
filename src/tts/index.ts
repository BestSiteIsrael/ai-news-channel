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
  words: Word[];
  /** Loudness per video frame, 0..1. */
  levels: number[];
};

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
  return (JSON.parse(line) as { items: Narration[] }).items;
}
