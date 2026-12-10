import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFeed } from '../src/ingest/feeds.ts';
import { isAiRelated } from '../src/ingest/index.ts';
import { cluster, sameStory } from '../src/rank/select.ts';
import { chapterList, resolveVisual } from '../src/render/index.ts';
import { matchOnPage, validateVisual } from '../src/script/write.ts';
import { kindOf } from '../src/content/research.ts';
import { outboundLinks } from '../src/content/research.ts';
import { captionChunks } from '../remotion/components.tsx';
import { canonicalUrl } from '../src/lib/util.ts';
import type { NewsItem } from '../src/types.ts';
import type { Capture } from '../src/visuals/capture.ts';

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

test('caption chunks break at sentence ends and length', () => {
  const words = 'This is one. And this is a second sentence that is long'.split(' ').map((w, i) => ({ w, s: i * 10, e: i * 10 + 8 }));
  const c = captionChunks(words, 20);
  assert.equal(c[0].map((x) => x.w).join(' '), 'This is one.');
  assert.ok(c.every((ch) => ch.map((x) => x.w).join(' ').length <= 24));
});

test('focus phrases are kept only when they exist on the page', () => {
  const pages = [{ id: 'P1', url: 'u', title: 't', kind: 'docs' as const, text: 'Click Create API key in the top right corner.' }];
  assert.deepEqual(validateVisual({ kind: 'page', pageId: 'P1', focus: 'Create API key in the top' }, pages), { kind: 'page', pageId: 'P1', focus: 'Create API key in the top' });
  assert.deepEqual(validateVisual({ kind: 'page', pageId: 'P1', focus: 'Delete your account forever' }, pages), { kind: 'page', pageId: 'P1' });
  assert.deepEqual(validateVisual({ kind: 'page', pageId: 'P9', focus: 'x' }, pages), { kind: 'page', pageId: 'P1' });
});

test('visuals fall back to another screenshot or a card', () => {
  const caps: Capture[] = [
    { pageId: 'P1', url: 'a', file: 'p1.jpg', width: 1440, height: 3000, focus: { 'Step one here': { x: 1, y: 2, w: 3, h: 4 } }, ok: true },
    { pageId: 'P2', url: 'b', file: 'p2.jpg', width: 1440, height: 0, focus: {}, ok: false },
  ];
  const v1 = resolveVisual({ kind: 'page', pageId: 'P1', focus: 'Step one here' }, caps, 'T');
  assert.equal(v1.kind === 'page' && v1.shot.focus?.w, 3);
  const v2 = resolveVisual({ kind: 'page', pageId: 'P2', focus: 'x' }, caps, 'T');
  assert.equal(v2.kind === 'page' && v2.shot.file, 'p1.jpg');
  assert.deepEqual(resolveVisual({ kind: 'page', pageId: 'P1' }, [], 'Title'), { kind: 'card', text: 'Title' });
});

test('chapters start at 0:00 and are at least 10 s apart', () => {
  const sc = (role: string, title: string, sec: number) => ({ role, title, durationInFrames: sec * 30 });
  const ch = chapterList([sc('hook', 'H', 12), sc('what', 'What it is', 5), sc('step', 'Upload', 30), sc('step', 'Ask', 40), sc('outro', 'Bye', 10)]);
  assert.equal(ch[0], '0:00 Intro');
  assert.ok(!ch.some((c) => c.includes('What it is')));
  assert.ok(ch.includes('0:17 Upload'));
});

test('outbound links skip social and self links', () => {
  const html = '<a href="https://example.com/docs">Docs</a><a href="https://twitter.com/x">t</a><a href="/blog/post">self</a><a href="https://github.com/org/repo">Repo</a>';
  const links = outboundLinks(html, 'https://news.site/blog/post').map((l) => l.url);
  assert.deepEqual(links, ['https://example.com/docs', 'https://github.com/org/repo']);
});

test('focus matching tolerates small paraphrases', () => {
  const page = 'To get started, open Settings and click Create a new API key for your project.';
  assert.equal(matchOnPage('open Settings and click Create a new API key', page), 'open Settings and click Create a new API key');
  assert.equal(matchOnPage('open the Settings and click Create new API key', page), 'open settings and click create a new api key');
  assert.equal(matchOnPage('Delete your whole account right now please', page), undefined);
});

test('repo pages count as first-hand sources', () => {
  assert.equal(kindOf('https://github.com/openai/mcpfs', false), 'repo');
  assert.equal(kindOf('https://techcrunch.com/x', false), 'article');
  assert.equal(kindOf('https://openai.com/x', true), 'official');
});

test('researchedEnough ignores same-site pages of a blog post', async () => {
  const { researchedEnough } = await import('../src/content/research.ts');
  const page = (id: string, url: string, kind: string, len = 3000) => ({ id, url, kind, title: '', text: 'x'.repeat(len) });
  const blog = { url: 'https://someblog.com/post', pages: [page('P1', 'https://someblog.com/post', 'article'), page('P2', 'https://someblog.com/', 'official')] } as never;
  assert.equal(researchedEnough(blog), false);
  const withRepo = { url: 'https://someblog.com/post', pages: [page('P1', 'https://someblog.com/post', 'article'), page('P2', 'https://github.com/x/y', 'repo')] } as never;
  assert.equal(researchedEnough(withRepo), true);
  const vendor = { url: 'https://openai.com/index/x', pages: [page('P1', 'https://openai.com/index/x', 'article'), page('P2', 'https://platform.openai.com/docs/x', 'docs')] } as never;
  assert.equal(researchedEnough(vendor), true);
});

test('walkthrough time map pins clicks to the words that say them', async () => {
  const { timeMap, srcAt, outAt } = await import('../remotion/walk.ts');
  // 10 s of recording, click at 6 s, narration 12 s saying the click at 8 s.
  const pieces = timeMap(0, 10, 12, [{ out: 8, src: 6 }]);
  assert.ok(Math.abs(srcAt(pieces, 8) - 6) < 0.05);
  assert.ok(Math.abs((outAt(pieces, 6) ?? -1) - 8) < 0.1);
  assert.ok(Math.abs(srcAt(pieces, 11.99) - 10) < 0.1);
  // monotonic
  let prev = -1;
  for (let t = 0; t < 12; t += 0.25) {
    const s = srcAt(pieces, t);
    assert.ok(s >= prev - 1e-6);
    prev = s;
  }
  // too much recording for the time -> fast forward, never beyond 2.5x
  const fast = timeMap(0, 30, 6, []);
  assert.ok(fast.every((p) => p.rate <= 2.5));
  assert.ok(Math.abs(srcAt(fast, 5.99) - 30) < 0.1);
  // little recording for a long voice -> slow motion first, a frozen frame only for what is left
  const slow = timeMap(0, 4, 6, []);
  assert.ok(slow.every((p) => p.rate === 0 || p.rate >= 0.45));
  assert.ok(srcAt(slow, 3) > 1 && srcAt(slow, 3) < 3.9, 'still moving mid-scene');
  const tiny = timeMap(0, 0.4, 10, []);
  assert.ok(Math.abs(srcAt(tiny, 9.9) - 0.4) < 0.01);
});

test('camera zooms toward the clicked element and stays inside the frame', async () => {
  const { cameraAt, cursorAt } = await import('../remotion/walk.ts');
  const ev = [{ t: 3, box: { x: 1800, y: 40, w: 80, h: 30 }, kind: 'click' as const }];
  const far = cameraAt(ev, 0);
  assert.ok(far.scale <= 1.31);
  assert.equal(cameraAt([], 0).scale, 1);
  const at = cameraAt(ev, 3);
  assert.ok(at.scale > 1.3);
  assert.ok(at.cx + 960 / at.scale <= 1920.01 && at.cy - 540 / at.scale >= -0.01);
  const c = cursorAt(ev, 3);
  assert.ok(Math.abs(c.x - 1840) < 1 && Math.abs(c.y - 55) < 1);
  // vertical window: 1080x1080 view follows the element even at scale 1
  const v = cameraAt(ev, 10, { w: 1080, h: 1080 });
  assert.ok(v.cx > 1300);
});

test('cueTime finds when a phrase is spoken', async () => {
  const { cueTime } = await import('../src/render/walk.ts');
  const words = 'Now click your profile picture and open Settings'.split(' ').map((w, i) => ({ w, start: i * 0.5 }));
  assert.equal(cueTime(words, 'your profile picture'), 1);
  assert.equal(cueTime(words, 'open settings'), 3);
  assert.equal(cueTime(words, 'something else entirely'), undefined);
});
