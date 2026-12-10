// Lab: which Google account(s) the station profile is signed in to, and which calendars the active
// account shows. Prints only whether each address equals EXPECTED_GOOGLE (others are masked); saves
// nothing to disk. Usage: EXPECTED_GOOGLE=<address> npx tsx lab/verify-account.ts
import { chromium } from 'playwright';
import { loadStationEnv } from '../src/station/env.ts';

loadStationEnv();
const expected = (process.env.EXPECTED_GOOGLE ?? '').toLowerCase();
const mask = (e: string) => (e.toLowerCase() === expected ? `${e} (EXPECTED)` : e.replace(/^(.).*(@.*)$/, '$1***$2') + ' (other)');
const ctx = await chromium.launchPersistentContext(process.env.STATION_PROFILE!, { channel: 'chrome', headless: false, viewport: { width: 1600, height: 900 } });
const page = ctx.pages()[0] ?? (await ctx.newPage());

// Every signed-in account, in account-chooser order (authuser 0 is the default/active one).
await page.goto('https://accounts.google.com/SignOutOptions?hl=en', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3000);
const body = await page.locator('body').innerText();
const all = [...new Set(body.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? [])];
console.log('signed-in accounts (chooser order):', all.map(mask).join(', ') || 'none found');

// Active account as Calendar sees it (authuser=0) and the calendars it shows.
await page.goto('https://calendar.google.com/calendar/u/0/r/settings?hl=en', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(5000);
const calText = await page.locator('body').innerText();
const calEmails = [...new Set(calText.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? [])];
console.log('calendar u/0 addresses on settings page:', calEmails.map(mask).join(', ') || 'none');
const acct = await page.locator('a[aria-label*="Google Account"]').first().getAttribute('aria-label').catch(() => null);
const acctEmail = acct?.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/)?.[0];
console.log('calendar u/0 account button:', acctEmail ? mask(acctEmail) : `unreadable (${acct ? 'label without address' : 'no label'})`);
await page.goto('https://calendar.google.com/calendar/u/0/r/week/2026/12/17?hl=en', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(5000);
const cals = await page.locator('[role="checkbox"], input[type="checkbox"]').evaluateAll((els) =>
  els.map((e) => `${e.getAttribute('aria-label') ?? (e as HTMLInputElement).labels?.[0]?.innerText ?? '?'}=${e.getAttribute('aria-checked') ?? (e as HTMLInputElement).checked}`),
);
console.log('calendar list (name=shown):', cals.join(' | '));
await ctx.close();
