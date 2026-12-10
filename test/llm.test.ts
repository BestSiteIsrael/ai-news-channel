import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { z } from 'zod';

// A fake OpenAI-compatible provider that exercises the fallback paths.
test('LLM client falls back across models, drops response_format, repairs JSON', async () => {
  const calls: string[] = [];
  let answered = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      // Only chat requests count (the client may first list the provider's models).
      if (req.method !== 'POST') return void res.writeHead(404).end('{}');
      const b = JSON.parse(body || '{}');
      calls.push(`${b.model}${b.response_format ? '+json' : ''}`);
      if (b.model === 'gone-model') {
        res.writeHead(404).end('{"error":"model not found"}');
      } else if (b.response_format) {
        res.writeHead(400).end('{"error":"response_format is not supported"}');
      } else {
        answered++;
        // First answer breaks the schema, second is fenced but valid.
        const content = answered === 1 ? '{"wrong":1}' : '```json\n{"title":"ok","n":2}\n```';
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content } }] }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  for (const k of ['GEMINI_API_KEY', 'GROQ_API_KEY', 'CEREBRAS_API_KEY', 'OPENROUTER_API_KEY']) delete process.env[k];
  process.env.LLM_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.LLM_API_KEY = 'test';
  process.env.LLM_MODELS = 'gone-model,good-model';
  const { chatJson } = await import('../src/lib/llm.ts');
  const out = await chatJson([{ role: 'user', content: 'hi' }], z.object({ title: z.string(), n: z.number() }));
  server.close();
  assert.deepEqual(out, { title: 'ok', n: 2 });
  assert.equal(calls[0], 'gone-model+json');
  assert.ok(calls.includes('good-model+json'));
  assert.ok(calls.includes('good-model'));
});
