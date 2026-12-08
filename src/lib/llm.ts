import type { z } from 'zod';
import { loadChannel, type LlmProvider } from './config.ts';
import { log, sleep, warn } from './util.ts';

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
    const res = await fetch(`${p.baseUrl.replace(/\/$/, '')}/models`, { headers: { authorization: `Bearer ${key}` } });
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

async function chatOnce(t: Target, messages: ChatMessage[], json: boolean, maxTokens: number, extra: boolean): Promise<string> {
  const body: Record<string, unknown> = { model: t.model, messages, temperature: 0.4, max_tokens: maxTokens, ...(extra ? t.provider.extraBody : {}) };
  if (json && t.provider.jsonMode !== false) body.response_format = { type: 'json_object' };
  const res = await fetch(`${t.provider.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${t.key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new LlmError(`${t.provider.name}/${t.model} HTTP ${res.status}: ${text.slice(0, 300)}`, res.status);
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

async function* targets(): AsyncGenerator<Target> {
  if (preferred) yield preferred;
  for (const { provider, key } of activeProviders()) {
    for (const model of provider.models) yield { provider, key, model };
    for (const model of await discoverModels(provider, key)) {
      if (!provider.models.includes(model)) yield { provider, key, model };
    }
  }
}

export async function chat(messages: ChatMessage[], opts: { json?: boolean; maxTokens?: number; vision?: boolean } = {}): Promise<string> {
  if (activeProviders().length === 0) {
    throw new Error('No LLM API key found. Set GEMINI_API_KEY (free at aistudio.google.com/apikey) or another provider key from config/channel.json.');
  }
  let lastErr: unknown;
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
        const out = await chatOnce(t, messages, json, opts.maxTokens ?? 8000, extra);
        if (preferred?.model !== t.model || preferred?.provider.name !== t.provider.name) log(`LLM using ${id}`);
        preferred = t;
        return out;
      } catch (e) {
        lastErr = e;
        const status = (e as LlmError).status ?? 0;
        const msg = String((e as Error).message);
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
        if ((status === 429 || status >= 500) && attempt < 2 && !/quota|exhausted|per day|daily/i.test(msg)) {
          await sleep(status === 429 ? 20000 : 4000);
          continue;
        }
        break; // unknown model, auth, daily quota -> next target
      }
    }
    if (preferred && `${preferred.provider.name}/${preferred.model}` === id) preferred = undefined;
  }
  throw lastErr instanceof Error ? lastErr : new Error('All LLM providers failed');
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
