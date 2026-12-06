import type { z } from 'zod';
import { loadChannel } from './config.ts';
import { log, sleep, warn } from './util.ts';

/**
 * Minimal OpenAI-compatible chat client.
 * Default target is GitHub Models, which is free (rate limited) and needs no extra
 * secret inside GitHub Actions: the workflow's GITHUB_TOKEN with `models: read` is enough.
 * Any OpenAI-compatible endpoint works via LLM_BASE_URL + LLM_API_KEY + LLM_MODELS.
 */
export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

function apiKey(): string {
  const k = process.env.LLM_API_KEY || process.env.GITHUB_TOKEN || process.env.GH_MODELS_TOKEN;
  if (!k) throw new Error('No LLM key. In GitHub Actions grant `models: read`; locally set LLM_API_KEY (or GITHUB_TOKEN).');
  return k;
}

let preferredModel: string | undefined;

async function chatOnce(model: string, messages: ChatMessage[], json: boolean, maxTokens: number): Promise<string> {
  const { llm } = loadChannel();
  const res = await fetch(`${llm.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey()}` },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.4,
      max_tokens: maxTokens,
      ...(json ? { response_format: { type: 'json_object' } } : {}),
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`LLM ${model} HTTP ${res.status}: ${body.slice(0, 300)}`) as Error & { status: number };
    err.status = res.status;
    throw err;
  }
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error(`LLM ${model} returned no content`);
  return content;
}

/** Try the configured models in order; falls through on rate limits / unknown models. */
export async function chat(messages: ChatMessage[], opts: { json?: boolean; maxTokens?: number } = {}): Promise<string> {
  const { llm } = loadChannel();
  const models = preferredModel ? [preferredModel, ...llm.models.filter((m) => m !== preferredModel)] : llm.models;
  let lastErr: unknown;
  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const out = await chatOnce(model, messages, opts.json ?? false, opts.maxTokens ?? 3000);
        if (preferredModel !== model) log(`LLM using ${model}`);
        preferredModel = model;
        return out;
      } catch (e) {
        lastErr = e;
        const status = (e as { status?: number }).status ?? 0;
        warn(String((e as Error).message).slice(0, 200));
        if (status === 429 && attempt === 0) {
          await sleep(15000);
          continue;
        }
        if (status >= 500 && attempt === 0) {
          await sleep(3000);
          continue;
        }
        break; // 4xx (unknown model, token limit, daily quota) -> next model
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('All LLM models failed');
}

function extractJson(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error('Model did not return JSON');
  }
}

/** Ask for JSON, validate with zod, and give the model one chance to repair invalid output. */
export async function chatJson<T>(messages: ChatMessage[], schema: z.ZodType<T>, maxTokens = 3000): Promise<T> {
  let raw = await chat(messages, { json: true, maxTokens });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return schema.parse(extractJson(raw));
    } catch (e) {
      if (attempt === 1) throw e;
      warn('Invalid JSON from model, asking it to repair:', String((e as Error).message).slice(0, 300));
      raw = await chat(
        [
          ...messages,
          { role: 'assistant', content: raw },
          {
            role: 'user',
            content: `Your JSON did not match the required schema. Error: ${String((e as Error).message).slice(0, 800)}\nReturn the corrected JSON only.`,
          },
        ],
        { json: true, maxTokens },
      );
    }
  }
  throw new Error('unreachable');
}
