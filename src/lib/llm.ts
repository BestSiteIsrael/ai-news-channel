import type { z } from 'zod';
import { loadChannel, type LlmProvider } from './config.ts';
import { log, sleep, warn } from './util.ts';
import { assertGeminiAllowed, recordUsage } from './usage.ts';

/**
 * OpenAI-compatible chat client with a chain of free providers.
 * Each provider is used only when its API key env var is set; on rate limits,
 * quota errors or unknown models the next model / provider is tried.
 * Model ids drift over time, so when none of the configured ids exist the
 * provider's /models list is searched with the `prefer` patterns.
 */
export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string | ContentPart[] };

type Target = { provider: LlmProvider; key: string; model: string };

class LlmError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

export function activeProviders(): { provider: LlmProvider; key: string }[] {
  const { llm } = loadChannel();
  return llm.providers
    .map((p) => ({ provider: p, key: process.env[p.keyEnv] ?? '' }))
    .filter((x) => x.key && x.provider.baseUrl);
}

const discovered = new Map<string, string[]>();

/** Ask the provider which models exist and order them by the preference patterns. */
async function discoverModels(p: LlmProvider, key: string): Promise<string[]> {
  if (discovered.has(p.name)) return discovered.get(p.name)!;
  let ids: string[] = [];
  try {
    if (p.name === 'gemini') assertGeminiAllowed('list models');
    const t0 = Date.now();
    const res = await fetch(`${p.baseUrl.replace(/\/$/, '')}/models`, { headers: { authorization: `Bearer ${key}` } });
    recordUsage({ provider: p.name, model: '-', kind: 'list-models', status: res.status, ok: res.ok, attempt: 0, ms: Date.now() - t0 });
    if (res.ok) {
      const data = (await res.json()) as { data?: { id: string }[] };
      const all = (data.data ?? []).map((m) => m.id.replace(/^models\//, ''));
      const avoid = new RegExp(p.avoid ?? 'embed|tts|audio|image|vision-only|guard|whisper|transcribe|live', 'i');
      for (const pat of p.prefer ?? []) {
        const re = new RegExp(pat, 'i');
        for (const id of all) if (re.test(id) && !avoid.test(id) && !ids.includes(id)) ids.push(id);
      }
    }
  } catch {
    /* ignore — discovery is best effort */
  }
  ids = ids.slice(0, 4);
  discovered.set(p.name, ids);
  if (ids.length) log(`LLM ${p.name}: discovered models ${ids.join(', ')}`);
  return ids;
}

const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS ?? 240_000);

async function chatOnce(t: Target, messages: ChatMessage[], json: boolean, maxTokens: number, extra: boolean, attempt = 0): Promise<string> {
  if (t.provider.name === 'gemini') assertGeminiAllowed(`chat ${t.model}`);
  const t0 = Date.now();
  const body: Record<string, unknown> = { model: t.model, messages, temperature: 0.4, max_tokens: maxTokens, ...(extra ? t.provider.extraBody : {}) };
  if (json && t.provider.jsonMode !== false) body.response_format = { type: 'json_object' };
  const res = await fetch(`${t.provider.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${t.key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
  }).catch((e) => {
    recordUsage({ provider: t.provider.name, model: t.model, kind: 'chat', status: 0, ok: false, attempt, ms: Date.now() - t0, error: String(e).slice(0, 200) });
    throw e;
  });
  const text = await res.text();
  let usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } } | undefined;
  try {
    usage = res.ok ? JSON.parse(text).usage : undefined;
  } catch {
    /* recorded below without tokens */
  }
  recordUsage({
    provider: t.provider.name,
    model: t.model,
    kind: 'chat',
    status: res.status,
    ok: res.ok,
    attempt,
    ms: Date.now() - t0,
    promptTokens: usage?.prompt_tokens,
    outputTokens: usage?.completion_tokens,
    thoughtTokens: usage?.completion_tokens_details?.reasoning_tokens,
    totalTokens: usage?.total_tokens,
    error: res.ok ? undefined : `${(text.match(/"quotaId":\s*"[^"]+"/g) ?? []).join(' ')} ${text.slice(0, 300)}`.trim(),
  });
  if (!res.ok) {
    // Keep the quota id (e.g. GenerateRequestsPerDayPerProjectPerModel-FreeTier): it says whether waiting helps.
    const quota = [...new Set(text.match(/"quotaId":\s*"([^"]+)"/g)?.map((q) => q.replace(/.*"([^"]+)"$/, '$1')) ?? [])].join(',');
    throw new LlmError(`${t.provider.name}/${t.model} HTTP ${res.status}${quota ? ` [${quota}]` : ''}: ${text.slice(0, 300)}`, res.status);
  }
  let data: { choices?: { message?: { content?: string | null }; finish_reason?: string }[] };
  try {
    data = JSON.parse(text);
  } catch {
    throw new LlmError(`${t.provider.name}/${t.model} returned non-JSON: ${text.slice(0, 120)}`, 502);
  }
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new LlmError(`${t.provider.name}/${t.model} returned no content (finish: ${data.choices?.[0]?.finish_reason})`, 502);
  return content;
}

let preferred: Target | undefined;

/** Models whose free daily quota ran out during this run: not asked again until tomorrow's run. */
const exhausted = new Set<string>();

async function* targets(): AsyncGenerator<Target> {
  const fresh = (t: Target) => !exhausted.has(`${t.provider.name}/${t.model}`);
  if (preferred && fresh(preferred)) yield preferred;
  for (const { provider, key } of activeProviders()) {
    const seen = new Set<string>();
    const all = [...provider.models, ...(await discoverModels(provider, key)), ...(provider.lastResort ?? [])];
    for (const model of all) {
      if (seen.has(model)) continue;
      seen.add(model);
      const t = { provider, key, model };
      if (fresh(t)) yield t;
    }
  }
}

export async function chat(messages: ChatMessage[], opts: { json?: boolean; maxTokens?: number; vision?: boolean } = {}): Promise<string> {
  // Render-only commands must never reach any model (and must not fall through to another provider).
  assertGeminiAllowed('chat');
  if (activeProviders().length === 0) {
    throw new Error('No LLM API key found. Set GEMINI_API_KEY (free at aistudio.google.com/apikey) or another provider key from config/channel.json.');
  }
  // A daily run must not need rescuing because every free model is briefly overloaded: when a whole
  // round failed only on transient errors (5xx / per-minute 429), wait and go round again.
  let lastErr: unknown;
  for (let round = 0; ; round++) {
    const r = await chatRound(messages, opts);
    if (r.ok) return r.out;
    lastErr = r.err;
    if (!r.transientOnly || round >= 3) break;
    const wait = 60000 * 2 ** round;
    warn(`LLM: every model is temporarily unavailable; trying again in ${wait / 1000}s (round ${round + 2} of 4)`);
    await sleep(wait);
  }
  throw lastErr instanceof Error ? lastErr : new Error('All LLM providers failed');
}

/** A per-day free-tier limit (waiting minutes will not help); per-minute 429s say "quota" too. */
const DAILY_LIMIT = /PerDay|per day|daily/i;

async function chatRound(
  messages: ChatMessage[],
  opts: { json?: boolean; maxTokens?: number; vision?: boolean },
): Promise<{ ok: true; out: string } | { ok: false; err: unknown; transientOnly: boolean }> {
  let lastErr: unknown;
  let transientOnly = true;
  let any = false;
  const tried = new Set<string>();
  for await (const t of targets()) {
    const id = `${t.provider.name}/${t.model}`;
    if (tried.has(id)) continue;
    if (opts.vision && !t.provider.vision) continue;
    tried.add(id);
    let json = opts.json ?? false;
    let extra = Boolean(t.provider.extraBody);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const out = await chatOnce(t, messages, json, opts.maxTokens ?? 8000, extra, attempt);
        if (preferred?.model !== t.model || preferred?.provider.name !== t.provider.name) log(`LLM using ${id}`);
        preferred = t;
        return { ok: true, out };
      } catch (e) {
        lastErr = e;
        const status = (e as LlmError).status ?? 0;
        const msg = String((e as Error).message);
        if (attempt === 0) any = true;
        const transient = status >= 500 || (status === 429 && !DAILY_LIMIT.test(msg));
        // A model that does not exist (404) is not a reason to give up waiting for the others.
        if (!transient && status !== 404) transientOnly = false;
        if (status === 429 && DAILY_LIMIT.test(msg)) {
          exhausted.add(id);
          warn(`LLM: ${id} has used its free daily quota; skipping it for the rest of this run`);
        }
        if (status === 404) {
          exhausted.add(id);
          warn(`LLM: ${id} is not available (404); skipping it for the rest of this run`);
        }
        warn(msg.slice(0, 240));
        if (status === 400 && extra && /reasoning|unknown|unrecognized|invalid/i.test(msg)) {
          extra = false;
          continue;
        }
        // Some endpoints reject response_format: retry once without it (the prompt still asks for JSON).
        if (status === 400 && json && /response_format|json/i.test(msg)) {
          json = false;
          continue;
        }
        if ((status === 429 || status >= 500) && attempt < 2 && !DAILY_LIMIT.test(msg)) {
          await sleep(status === 429 ? 20000 : 4000);
          continue;
        }
        break; // unknown model, auth, daily quota -> next target
      }
    }
    if (preferred && `${preferred.provider.name}/${preferred.model}` === id) preferred = undefined;
  }
  return { ok: false, err: lastErr, transientOnly: any && transientOnly };
}

export function extractJson(text: string): unknown {
  const trimmed = text
    .trim()
    .replace(/^<think>[\s\S]*?<\/think>/i, '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '');
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error('Model did not return JSON');
  }
}

/** Ask for JSON, validate with zod, and give the model up to two chances to repair invalid output. */
export async function chatJson<T>(messages: ChatMessage[], schema: z.ZodType<T>, maxTokens = 8000, vision = false): Promise<T> {
  let raw = await chat(messages, { json: true, maxTokens, vision });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return schema.parse(extractJson(raw));
    } catch (e) {
      if (attempt === 2) throw e;
      warn('Invalid JSON from model, asking it to repair:', String((e as Error).message).slice(0, 300));
      raw = await chat(
        [
          ...messages,
          { role: 'assistant', content: raw.slice(0, 12000) },
          {
            role: 'user',
            content: `Your JSON did not match the required schema. Error: ${String((e as Error).message).slice(0, 800)}\nReturn the complete corrected JSON only.`,
          },
        ],
        { json: true, maxTokens, vision },
      );
    }
  }
  throw new Error('unreachable');
}
