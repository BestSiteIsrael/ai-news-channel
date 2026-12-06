import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFeed } from '../src/ingest/feeds.ts';
import { isAiRelated } from '../src/ingest/index.ts';
import { cluster, sameStory } from '../src/rank/select.ts';
import { toCaptions } from '../src/render/index.ts';
import { speakable } from '../src/tts/index.ts';
import { canonicalUrl } from '../src/lib/util.ts';
import type { NewsItem } from '../src/types.ts';

const feed = { name: 'Test', url: 'https://example.com/feed', weight: 2, official: true, aiOnly: true };

test('parses RSS 2.0', () => {
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>x</title>
    <item><title><![CDATA[New model <b>launch</b>]]></title><link>https://example.com/a?utm_source=rss</link>
    <pubDate>Fri, 05 Dec 2026 10:00:00 GMT</pubDate><description>&lt;p&gt;Hello &amp; welcome&lt;/p&gt;</description></item>
  </channel></rss>`;
  const items = parseFeed(xml, feed);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'New model launch');
  assert.equal(items[0].url, 'https://example.com/a');
  assert.equal(items[0].publishedAt, '2026-12-05T10:00:00.000Z');
  assert.match(items[0].snippet, /Hello & welcome/);
});

test('parses Atom', () => {
  const xml = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">
    <entry><title>Agents everywhere</title><link rel="alternate" href="https://example.org/b/"/>
    <published>2026-12-04T08:00:00Z</published><summary>Sum</summary></entry></feed>`;
  const items = parseFeed(xml, feed);
  assert.equal(items.length, 1);
  assert.equal(items[0].url, 'https://example.org/b');
});

test('canonical URLs drop tracking and www', () => {
  assert.equal(canonicalUrl('https://www.site.com/p/?utm_medium=x&id=3#top'), 'https://site.com/p/?id=3');
});

test('AI relevance filter', () => {
  const kw = ['ai', 'llm', 'model', 'models', 'openai', 'fine-tun\\w*'];
  assert.ok(isAiRelated({ title: 'OpenAI ships a new model', snippet: '' }, kw));
  assert.ok(isAiRelated({ title: 'Fine-tuning tips', snippet: '' }, kw));
  assert.ok(!isAiRelated({ title: 'Rust 2.0 released', snippet: 'compiler news' }, kw));
  assert.ok(!isAiRelated({ title: 'Said the pain was gone', snippet: '' }, kw));
});

test('same-story detection is strict enough', () => {
  assert.ok(sameStory('OpenAI releases GPT-6 with longer context', 'OpenAI releases GPT-6, with much longer context window'));
  assert.ok(!sameStory('OpenAI launches Sora app', 'OpenAI launches new API pricing'));
});

test('clusters the same URL and similar headlines', () => {
  const base = { source: 'A', official: false, weight: 1, publishedAt: new Date().toISOString(), snippet: '' };
  const items: NewsItem[] = [
    { ...base, id: '1', title: 'Google unveils Gemini 4 Ultra model today', url: 'https://a.com/1' },
    { ...base, id: '2', title: 'Google unveils Gemini 4 Ultra model', url: 'https://b.com/2', official: true, weight: 3 },
    { ...base, id: '3', title: 'Meta releases Llama 5', url: 'https://c.com/3' },
    { ...base, id: '4', title: 'Meta releases Llama 5', url: 'https://c.com/3', hnPoints: 400 },
  ];
  const c = cluster(items);
  assert.equal(c.length, 2);
  assert.equal(c[0].lead.url, 'https://b.com/2'); // official source leads
  assert.equal(c[1].lead.hnPoints, 400);
});

test('captions split long sentences and keep timing', () => {
  const caps = toCaptions(
    {
      id: 'x',
      out: '',
      duration: 10,
      levels: [],
      sentences: [{ text: 'This is a fairly long sentence that should be split into a few caption chunks for small screens.', start: 0, end: 6 }],
    },
    40,
  );
  assert.ok(caps.length >= 2);
  assert.equal(caps[0].startFrame, 0);
  assert.equal(caps[caps.length - 1].endFrame, 180);
  assert.ok(caps.every((c) => c.text.length <= 48));
});

test('speakable spells out acronyms and money', () => {
  assert.equal(speakable('GPT-5 costs $20 per month at 50%'), 'G P T 5 costs 20 dollars per month at 50 percent');
  assert.equal(speakable('The AI API'), 'The A I A P I');
});
