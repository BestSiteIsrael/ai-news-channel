// One-time setup on the recording station: opens Chrome with the bot's own profile so you can sign in
// to the bot's Google, Claude and ChatGPT accounts by hand. The recorder reuses these sessions.
// Usage: npm run station:login
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { chromePath, loadStationEnv } from './env.ts';

loadStationEnv();
const profile = process.env.STATION_PROFILE!;
mkdirSync(profile, { recursive: true });
const chrome = chromePath();
if (!chrome) {
  console.error('Google Chrome was not found. Install it from https://www.google.com/chrome/ and run this again.');
  process.exit(1);
}
const urls = ['https://accounts.google.com/', 'https://claude.ai/login', 'https://chatgpt.com/auth/login'];
spawn(chrome, [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', ...urls], { detached: true, stdio: 'ignore' }).unref();
console.log(`Chrome opened with the bot profile (${profile}).
Sign in to the bot's Google account, then to Claude and ChatGPT with "Continue with Google".
When all three show you signed in, close that Chrome window. That's it — the recorder will use these sessions.`);
