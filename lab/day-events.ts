// Lab: event chips on a given day (visible calendars) plus each calendar's owner line from its
// settings entry. Prints to the console only. Usage: npx tsx lab/day-events.ts 2026/12/17
import { chromium } from 'playwright';
import { loadStationEnv } from '../src/station/env.ts';

loadStationEnv();
const day = process.argv[2] ?? '2026/12/17';
const ctx = await chromium.launchPersistentContext(process.env.STATION_PROFILE!, { channel: 'chrome', headless: false, viewport: { width: 1600, height: 900 } });
const page = ctx.pages()[0] ?? (await ctx.newPage());
await page.goto(`https://calendar.google.com/calendar/u/0/r/day/${day}?hl=en`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(6000);
const chips = await page.locator('[data-eventid]').evaluateAll((els) => els.map((e) => (e as HTMLElement).innerText.replace(/\s+/g, ' ').trim()).filter(Boolean));
console.log(`events on ${day} (visible calendars):`, chips.length ? chips.join(' || ') : 'none');
await page.goto('https://calendar.google.com/calendar/u/0/r/settings?hl=en', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(4000);
const nav = await page.locator('[role="navigation"], nav').first().innerText().catch(() => '');
console.log('settings sidebar:', nav.replace(/\s+/g, ' ').slice(0, 600));
await ctx.close();
