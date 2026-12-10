// English-only gate regression tests. The browser test uses LOCAL FIXTURE pages (SIMULATED results:
// a fake app and fake account chooser served from 127.0.0.1), not a real service.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { foreignOnFrame, type OcrWord } from '../src/lang/ocr.ts';
import { LanguageGateError, PARAM_ROUTES, routeFor, withParam } from '../src/lang/switch.ts';
import { foreignWords, isEnglishLang, scrubText } from '../src/lang/text.ts';
import { lintNarration } from '../src/script/walk.ts';
import { stepOverBlank } from '../remotion/walk.ts';

test('foreign script detection', () => {
  assert.equal(foreignWords('Choose an account to continue').length, 0);
  assert.equal(foreignWords('עליך לבחור חשבון').length, 3);
  assert.ok(foreignWords('Настройки').length === 1);
  assert.ok(isEnglishLang('en-US') && isEnglishLang('en') && !isEnglishLang('iw') && !isEnglishLang('he'));
});

test('scrubText removes e-mails', () => {
  assert.equal(scrubText('Signed in as someone@example.com today').includes('@'), false);
});

test('session language routes are scoped to their service', () => {
  const g = routeFor('https://accounts.google.com/AccountChooser?continue=x')!;
  assert.equal(g.name, 'google-hl');
  assert.match(withParam('https://calendar.google.com/calendar/r', g), /[?&]hl=en/);
  assert.equal(withParam('https://claude.ai/new', g), 'https://claude.ai/new');
  assert.equal(routeFor('https://claude.ai/settings'), undefined);
});

test('OCR frame rule: one stray low-confidence token is not a foreign frame', () => {
  // Realistic word boxes: ~0.55x the height per letter.
  const w = (text: string, conf: number): OcrWord => ({ text, conf, x: 0, y: 0, w: Math.round([...text].length * 0.55 * 20), h: 20 });
  assert.equal(foreignOnFrame([w('Settings', 95), w('זסזס', 79)]).length, 0);
  assert.ok(foreignOnFrame([w('עליך', 80), w('לבחור', 82)]).length >= 2);
  assert.ok(foreignOnFrame([w('האפליקציה', 90)]).length >= 1);
  // A sliver or dot that OCR spells as a word is not text.
  assert.equal(foreignOnFrame([{ text: 'חוכ', conf: 75, x: 0, y: 0, w: 2, h: 5 }, { text: 'חנה', conf: 75, x: 0, y: 0, w: 19, h: 32 }]).length, 0);
});

test('narration lint drops novelty and blanket claims', () => {
  const r = lintNarration('From today, Claude can read your calendar. Click Connect to link it. It always works perfectly and every response includes sources. Pick the account you use for work.');
  assert.ok(r.removed.some((x) => /From today/.test(x)));
  assert.ok(r.removed.some((x) => /every response/.test(x)));
  assert.match(r.text, /Click Connect/);
  assert.doesNotMatch(r.text, /today|every response/i);
});

test('blank stretches are never shown', () => {
  const pieces = [{ outStart: 0, outEnd: 4, srcStart: 10, rate: 1 }];
  const out = stepOverBlank(pieces, [[11, 12.5]], 10, 20);
  for (const p of out) {
    const a = p.srcStart;
    const b = p.srcStart + (p.outEnd - p.outStart) * p.rate;
    assert.ok(b <= 11 + 1e-6 || a >= 12.5 - 1e-6, `piece ${a}-${b} overlaps the blank`);
  }
  assert.ok(Math.abs(out[out.length - 1].outEnd - 4) < 1e-6);
});

// ---- SIMULATED browser run on local fixture pages ----
const HE = 'עליך לבחור חשבון כדי להמשיך לאפליקציה. כניסה באמצעות חשבון אחר';
function fixtureServer() {
  return createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const en = u.searchParams.get('hl') === 'en';
    res.setHeader('content-type', 'text/html; charset=utf-8');
    const page = (lang: string, body: string) => `<!doctype html><html lang="${lang}"><body style="font:28px sans-serif;margin:80px">${body}</body></html>`;
    if (u.pathname === '/app') return res.end(page('en', `<h1>Fixture Notes App</h1><p>Write a note and save it.</p><a href="/chooser">Switch account</a>`));
    if (u.pathname === '/chooser')
      return res.end(en ? page('en', `<h1>Choose an account</h1><p>to continue to Fixture Notes App</p><p>Use another account</p>`) : page('he', `<h1 dir="rtl">${HE}</h1>`));
    if (u.pathname === '/locked') return res.end(page('he', `<h1 dir="rtl">${HE}</h1><p dir="rtl">הגדרות החשבון נעולות</p>`));
    res.statusCode = 404;
    res.end('');
  });
}

test('SIMULATED: Hebrew chooser mid-flow is detected, switched via a session route, and retaken clean', { timeout: 600_000 }, async () => {
  const { recordClean } = await import('../src/record/clean.ts');
  const srv = fixtureServer().listen(0);
  const port = (srv.address() as { port: number }).port;
  PARAM_ROUTES.push({ name: 'fixture-hl', host: /^127\.0\.0\.1$/, param: 'hl', value: 'en' });
  const dir = mkdtempSync(path.join(tmpdir(), 'lang-fixture-'));
  try {
    const rec = await recordClean(
      {
        requiresLogin: [],
        steps: [
          { id: 'r1', action: 'goto', url: `http://127.0.0.1:${port}/app`, note: 'Open the app' },
          { id: 'r2', action: 'goto', url: `http://127.0.0.1:${port}/chooser`, note: 'Account chooser' },
          { id: 'r3', action: 'look', target: 'Choose an account', note: 'The chooser', timeout: 10 },
        ],
      } as never,
      { episodeId: 'fixture', outDir: path.join(dir, 'rec'), where: 'cloud', skipTutorialCheck: true },
    );
    assert.equal(rec.language?.takes[0].result, 'rejected');
    assert.equal(rec.language?.takes.at(-1)?.result, 'accepted');
    assert.ok(rec.language?.routes.includes('fixture-hl'));
    assert.ok(rec.steps.every((s) => s.ok));
  } finally {
    PARAM_ROUTES.pop();
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SIMULATED: a screen with no supported route stops the topic (fallback trigger)', { timeout: 600_000 }, async () => {
  const { recordClean } = await import('../src/record/clean.ts');
  const srv = fixtureServer().listen(0);
  const port = (srv.address() as { port: number }).port;
  const dir = mkdtempSync(path.join(tmpdir(), 'lang-fixture-'));
  try {
    await assert.rejects(
      recordClean(
        {
          requiresLogin: [],
          steps: [
            { id: 'r1', action: 'goto', url: `http://127.0.0.1:${port}/app`, note: 'Open the app' },
            { id: 'r2', action: 'goto', url: `http://127.0.0.1:${port}/locked`, note: 'Settings' },
          ],
        } as never,
        { episodeId: 'fixture', outDir: path.join(dir, 'rec'), where: 'cloud', skipTutorialCheck: true },
      ),
      (e) => e instanceof LanguageGateError && e.kind === 'unswitchable',
    );
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
