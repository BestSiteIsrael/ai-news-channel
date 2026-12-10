// Lab: create the known demo event in the station's demo Google account (Calendar's own
// "create event" page, prefilled by URL; we only click its Save button). Synthetic data only.
// Usage: npx tsx lab/seed-calendar.ts <outDir>
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { loadStationEnv } from '../src/station/env.ts';

loadStationEnv();
const out = process.argv[2] ?? 'work/seed';
mkdirSync(out, { recursive: true });
const EVENT = {
  text: 'AI Signal Demo: Product Launch Review',
  // 10:00-10:30 Israel time (UTC+2) on Thursday 17 December 2026
  dates: '20261217T080000Z/20261217T083000Z',
  details: 'Synthetic demo event for The AI Signal tutorial. Agenda: final checklist, launch timing, owner for each task.',
  location: 'Demo Room 3',
};
const ctx = await chromium.launchPersistentContext(process.env.STATION_PROFILE!, { channel: 'chrome', headless: false, viewport: { width: 1600, height: 900 }, locale: 'en-US' });
const page = ctx.pages()[0] ?? (await ctx.newPage());
// Already there? Search the day view first so re-runs don't create duplicates.
await page.goto('https://calendar.google.com/calendar/r/day/2026/12/17', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(5000);
if (await page.getByText(EVENT.text).first().isVisible().catch(() => false)) {
  console.log('event already exists');
} else {
  const q = new URLSearchParams({ action: 'TEMPLATE', ...EVENT });
  await page.goto(`https://calendar.google.com/calendar/render?${q}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(5000);
  await page.screenshot({ path: path.join(out, 'form.png') });
  // The save button: English "Save" or Hebrew "שמירה".
  const save = page.getByRole('button', { name: /^(Save|שמירה)$/ }).first();
  await save.click({ timeout: 10000 });
  await page.waitForTimeout(4000);
  await page.goto('https://calendar.google.com/calendar/r/day/2026/12/17', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(5000);
  console.log((await page.getByText(EVENT.text).first().isVisible().catch(() => false)) ? 'event created' : 'event NOT visible after save');
}
await page.screenshot({ path: path.join(out, 'day.png') });
await ctx.close();
