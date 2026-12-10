// Lab: open the station's bot Chrome profile, visit pages, save screenshots and the visible
// controls (button/link/menu labels) so recording plans can be checked against the real UI.
// Never clicks anything unless a step says so; never types into password fields.
// Usage: npx tsx lab/station-probe.ts <outDir> <url|click:Label|wait:ms> ...
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { loadStationEnv } from '../src/station/env.ts';

loadStationEnv();
const [out, ...steps] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const ctx = await chromium.launchPersistentContext(process.env.STATION_PROFILE!, { channel: 'chrome', headless: false, viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1.2, locale: 'en-US' });
const page = ctx.pages()[0] ?? (await ctx.newPage());
let n = 0;
for (const s of steps) {
  try {
    if (s.startsWith('click:')) await page.getByText(s.slice(6), { exact: true }).first().click({ timeout: 8000 });
    else if (s.startsWith('role:')) {
      const [role, name] = s.slice(5).split('=');
      await page.getByRole(role as 'button', { name, exact: true }).first().click({ timeout: 8000 });
    } else if (s.startsWith('wait:')) await page.waitForTimeout(Number(s.slice(5)));
    else await page.goto(s, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(3500);
  } catch (e) {
    console.log(`step "${s}" failed: ${(e as Error).message.split('\n')[0]}`);
  }
  n++;
  const shot = path.join(out, `${String(n).padStart(2, '0')}.png`);
  await page.screenshot({ path: shot });
  const controls = await page.evaluate(() =>
    [...document.querySelectorAll('button, a, [role="menuitem"], [role="tab"], [role="switch"], [role="option"], input, textarea, [contenteditable="true"]')]
      .filter((e) => (e as HTMLElement).offsetParent !== null)
      .map((e) => `${e.tagName.toLowerCase()}${e.getAttribute('role') ? `[${e.getAttribute('role')}]` : ''}: ${((e as HTMLElement).innerText || e.getAttribute('aria-label') || e.getAttribute('placeholder') || '').trim().replace(/\s+/g, ' ').slice(0, 60)}`)
      .filter((x) => !x.endsWith(': ')),
  );
  // Mask anything that looks like an email address before it is written anywhere.
  const mask = (t: string) => t.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>');
  writeFileSync(path.join(out, `${String(n).padStart(2, '0')}.txt`), mask(`${page.url()}\n${await page.title()}\n\n${controls.join('\n')}`));
  console.log(`${n}: ${mask(page.url())} — "${mask(await page.title())}" (${controls.length} controls)`);
}
await ctx.close();
