/**
 * Language checks on text: page text, accessible names, OCR output, captions and title cards.
 * Pure functions (no I/O), shared by the recorder, the export gate and the tests.
 *
 * "English only" is enforced as: no letters from a non-Latin script (Hebrew first, but also Arabic,
 * Cyrillic, Greek, CJK, Thai, Devanagari…) and, for HTML pages, a declared language that is English.
 * A Latin-script foreign language with an English `lang` attribute is not caught here; the page's
 * declared language and the locale/route switches are what keep those out.
 */

export const SCRIPTS: { name: string; re: RegExp }[] = [
  { name: 'Hebrew', re: /[֐-׿יִ-ﭏ]/u },
  { name: 'Arabic', re: /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/u },
  { name: 'Cyrillic', re: /[Ѐ-ӿ]/u },
  { name: 'Greek', re: /[Ͱ-Ͽ]/u },
  { name: 'CJK', re: /[぀-ヿ㐀-䶿一-鿿가-힯]/u },
  { name: 'Thai', re: /[฀-๿]/u },
  { name: 'Devanagari', re: /[ऀ-ॿ]/u },
];

export type ForeignWord = { word: string; script: string };

/** Words written (at least two letters) in a non-Latin script. */
export function foreignWords(text: string): ForeignWord[] {
  const out: ForeignWord[] = [];
  for (const raw of text.split(/[\s|·•,.;:!?()[\]{}"'“”‘’«»/\\]+/u)) {
    if (!raw) continue;
    for (const s of SCRIPTS) {
      const letters = [...raw].filter((c) => s.re.test(c)).length;
      if (letters >= 2) {
        out.push({ word: raw, script: s.name });
        break;
      }
    }
  }
  return out;
}

/** True for an English (or unspecified) HTML lang attribute: "", "en", "en-US", "en_GB"… */
export const isEnglishLang = (lang: string | null | undefined) => !lang || /^en([-_]|$)/i.test(lang.trim());

export const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

/** Names that must never appear on screen or in text sent to a model (from station.env, never from the repo). */
export function privateNames(): string[] {
  return (process.env.REDACT_NAMES ?? '')
    .split(/[,;\n]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 3);
}

/** Remove e-mail addresses and private names from text before it is stored or sent anywhere. */
export function scrubText(text: string, names = privateNames()): string {
  let t = text.replace(EMAIL, '[email]');
  for (const n of names) t = t.split(n).join('[name]');
  return t;
}

/** A short, safe description of what was found, for logs and reports (no personal data). */
export function describeForeign(words: ForeignWord[], max = 6): string {
  const byScript = new Map<string, number>();
  for (const w of words) byScript.set(w.script, (byScript.get(w.script) ?? 0) + 1);
  const counts = [...byScript].map(([s, n]) => `${n} ${s}`).join(', ');
  return `${counts} word(s): ${words.slice(0, max).map((w) => w.word).join(' ')}`;
}

/**
 * Language names written in their own script, as language / region pickers list them on English
 * pages (e.g. "日本語", "Ελληνικά"). These are not untranslated interface text.
 */
const LANGUAGE_NAMES = new Set(
  ('עברית العربية فارسی اردو Русский Українська Български Српски Македонски Беларуская Қазақ Ελληνικά 日本語 日本 中文 简体中文 繁體中文 简体 繁體 한국어 대한민국 ' +
    'ไทย ไทย हिन्दी हिंदी বাংলা मराठी ગુજરાતી தமிழ் తెలుగు ಕನ್ನಡ മലയാളം ਪੰਜਾਬੀ नेपाली ქართული Հայերեն ລາວ ខ្មែរ မြန်မာ ' +
    'الشرق الأوسط مصر السعودية الإمارات ישראל Россия Україна Ελλάδα 台灣 香港 中国 대한민국 ประเทศไทย भारत').split(/\s+/),
);
export const isLanguageName = (w: string) => LANGUAGE_NAMES.has(w.trim());
