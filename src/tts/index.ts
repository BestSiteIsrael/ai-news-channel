import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadChannel, paths, ROOT } from '../lib/config.ts';

export type Narration = {
  id: string;
  out: string;
  duration: number;
  sentences: { text: string; start: number; end: number }[];
  /** Loudness per video frame, 0..1. */
  levels: number[];
};

/** Spoken text tweaks so Kokoro pronounces tech names correctly. */
export function speakable(text: string): string {
  return text
    .replace(/\bGPT-(\d)/g, 'G P T $1')
    .replace(/\bGPT\b/g, 'G P T')
    .replace(/\bLLMs\b/g, 'L L Ms')
    .replace(/\bLLM\b/g, 'L L M')
    .replace(/\bAPIs\b/g, 'A P Is')
    .replace(/\bAPI\b/g, 'A P I')
    .replace(/\bGPUs\b/g, 'G P Us')
    .replace(/\bGPU\b/g, 'G P U')
    .replace(/\bCEO\b/g, 'C E O')
    .replace(/\bxAI\b/g, 'x A I')
    .replace(/\bAI's\b/g, "A I's")
    .replace(/\bAI\b/g, 'A I')
    .replace(/\bvs\.?\b/gi, 'versus')
    .replace(/%/g, ' percent')
    .replace(/&/g, ' and ')
    .replace(/\$(\d[\d,.]*)(?:\s(billion|million|trillion))?/gi, (_m, n, unit) => `${n}${unit ? ' ' + unit : ''} dollars`);
}

export async function narrate(items: { id: string; text: string }[], workDir: string): Promise<Narration[]> {
  const ch = loadChannel();
  const modelDir = paths.models;
  if (!existsSync(path.join(modelDir, 'kokoro-v1.0.onnx'))) {
    throw new Error(`Kokoro model not found in ${modelDir}. Run: npm run models (or set KOKORO_MODEL_DIR).`);
  }
  mkdirSync(workDir, { recursive: true });
  const jobFile = path.join(workDir, 'tts-job.json');
  writeFileSync(
    jobFile,
    JSON.stringify({
      voice: ch.voice.id,
      speed: ch.voice.speed,
      items: items.map((i) => ({ id: i.id, text: speakable(i.text), out: path.join(workDir, `${i.id}.wav`) })),
    }),
  );
  const python = process.env.PYTHON ?? 'python3';
  const stdout = await new Promise<string>((resolve, reject) => {
    const p = spawn(python, [path.join(ROOT, 'src/tts/kokoro_tts.py'), jobFile], {
      env: { ...process.env, KOKORO_MODEL_DIR: modelDir },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`TTS exited with ${code}`))));
  });
  const res = JSON.parse(stdout) as { items: Narration[] };
  // Captions should show what was written, not the phonetic spelling.
  for (const n of res.items) {
    const original = items.find((i) => i.id === n.id)!.text;
    n.sentences = restoreCaptionText(n.sentences, original);
  }
  return res.items;
}

/** Map phonetic sentences back to the written text so on-screen captions read naturally. */
function restoreCaptionText(sentences: Narration['sentences'], original: string): Narration['sentences'] {
  const orig = splitLikePython(original);
  if (orig.length !== sentences.length) return sentences.map((s) => ({ ...s, text: unspeak(s.text) }));
  return sentences.map((s, i) => ({ ...s, text: orig[i] }));
}

function unspeak(t: string) {
  return t
    .replace(/\bG P T\b/g, 'GPT')
    .replace(/\bL L M(s?)\b/g, 'LLM$1')
    .replace(/\bA P I(s?)\b/g, 'API$1')
    .replace(/\bG P U(s?)\b/g, 'GPU$1')
    .replace(/\bC E O\b/g, 'CEO')
    .replace(/\bx A I\b/g, 'xAI')
    .replace(/\bA I\b/g, 'AI');
}

function splitLikePython(text: string): string[] {
  const parts = text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'“])/);
  const out: string[] = [];
  for (const p0 of parts) {
    const p = p0.trim();
    if (!p) continue;
    if (p.length > 170) {
      let buf = '';
      for (const c of p.split(/(?<=[,;:])\s+/)) {
        if (buf.length + c.length > 150 && buf) {
          out.push(buf.trim());
          buf = c;
        } else buf = `${buf} ${c}`.trim();
      }
      if (buf) out.push(buf.trim());
    } else out.push(p);
  }
  return out;
}
