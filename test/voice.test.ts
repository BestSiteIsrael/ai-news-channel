import { test } from 'node:test';
import assert from 'node:assert/strict';
import { oneVoice } from '../src/tts/index.ts';

test('a narration that mixes voices never reaches the edit', () => {
  const n = (id: string, voice: string) => ({ id, engine: 'gemini', voice });
  assert.equal(oneVoice([n('s1', 'gemini:a:Charon'), n('s2', 'gemini:a:Charon')]), 'gemini:a:Charon');
  // Same engine, different Gemini models: still a mix.
  assert.throws(() => oneVoice([n('s1', 'gemini:gemini-3.8-flash-tts:Charon'), n('s2', 'gemini:gemini-3.1-flash-tts-preview:Charon:styled')]), /mixes voices/);
  assert.throws(() => oneVoice([n('s1', 'gemini:a:Charon'), { id: 's2', engine: 'kokoro', voice: 'kokoro:am_michael' }]), /mixes voices/);
});
