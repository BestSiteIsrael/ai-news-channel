import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paths } from './config.ts';

/**
 * Gemini (and other LLM) usage ledger: one JSON line per HTTP request, including retries and
 * failures, tagged with the pipeline stage. The Python narrator appends to the same file.
 *
 *   USAGE_LOG       file to append to (default work/usage/usage.jsonl)
 *   PIPELINE_STAGE  stage label (daily-select, research, plan, record, script, factcheck, voice, …)
 *   GEMINI_FORBIDDEN=1  any Gemini request throws: used by the render-only commands, which must
 *                   work from saved assets alone.
 */
export type UsageEntry = {
  ts: string;
  episode?: string;
  stage: string;
  provider: string;
  model: string;
  kind: 'chat' | 'tts' | 'list-models';
  status: number;
  ok: boolean;
  attempt: number;
  ms: number;
  promptTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
  error?: string;
};

export function usageLogFile(): string {
  // Unit tests (node --test) use mock providers: keep them out of the real ledger.
  if (process.env.NODE_TEST_CONTEXT) return path.join(os.tmpdir(), 'ai-signal-test-usage.jsonl');
  return process.env.USAGE_LOG || path.join(paths.work, 'usage', 'usage.jsonl');
}

export function setStage(stage: string, episode?: string) {
  process.env.PIPELINE_STAGE = stage;
  if (episode) process.env.PIPELINE_EPISODE = episode;
}

export function assertGeminiAllowed(what: string) {
  if (process.env.GEMINI_FORBIDDEN === '1') throw new Error(`Gemini call blocked (${what}): this command must run from saved assets only`);
}

export function recordUsage(e: Omit<UsageEntry, 'ts' | 'stage' | 'episode'> & { stage?: string }) {
  const file = usageLogFile();
  mkdirSync(path.dirname(file), { recursive: true });
  const entry: UsageEntry = { ts: new Date().toISOString(), episode: process.env.PIPELINE_EPISODE, stage: e.stage ?? process.env.PIPELINE_STAGE ?? 'unknown', ...e };
  appendFileSync(file, JSON.stringify(entry) + '\n');
}

export function readUsage(file = usageLogFile()): UsageEntry[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as UsageEntry);
}

/** Requests and tokens per (stage, provider/model). */
export function summarizeUsage(entries: UsageEntry[]) {
  const rows = new Map<string, { stage: string; model: string; requests: number; ok: number; rateLimited: number; failed: number; promptTokens: number; outputTokens: number; totalTokens: number }>();
  for (const e of entries) {
    const key = `${e.stage}|${e.provider}/${e.model}`;
    const r = rows.get(key) ?? { stage: e.stage, model: `${e.provider}/${e.model}`, requests: 0, ok: 0, rateLimited: 0, failed: 0, promptTokens: 0, outputTokens: 0, totalTokens: 0 };
    r.requests++;
    if (e.ok) r.ok++;
    else if (e.status === 429) r.rateLimited++;
    else r.failed++;
    r.promptTokens += e.promptTokens ?? 0;
    r.outputTokens += e.outputTokens ?? 0;
    r.totalTokens += e.totalTokens ?? 0;
    rows.set(key, r);
  }
  return [...rows.values()];
}
