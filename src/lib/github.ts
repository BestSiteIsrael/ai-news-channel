import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadChannel } from './config.ts';
import { log } from './util.ts';

/**
 * Minimal GitHub REST helpers used to pass recordings between the recording station (the owner's PC)
 * and the cloud: each episode's recording lives as rec.tgz in a release tagged rec-<episode>.
 */
const API = 'https://api.github.com';

export function repoName(): string {
  return process.env.GITHUB_REPOSITORY || loadChannel().repo || 'BestSiteIsrael/ai-news-channel';
}

function headers(extra: Record<string, string> = {}): Record<string, string> {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.env.STATION_GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN is not set');
  return { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...extra };
}

export const githubEnabled = () => Boolean(process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.env.STATION_GITHUB_TOKEN);

type Release = { id: number; upload_url: string; html_url: string; assets: { id: number; name: string; url: string }[] };

async function getRelease(tag: string): Promise<Release | undefined> {
  const res = await fetch(`${API}/repos/${repoName()}/releases/tags/${encodeURIComponent(tag)}`, { headers: headers() });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`GitHub release ${tag}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as Release;
}

/** Download an asset of a release to `dest`. Returns false when the release or asset does not exist. */
export async function downloadReleaseAsset(tag: string, name: string, dest: string): Promise<boolean> {
  const rel = await getRelease(tag);
  const asset = rel?.assets.find((a) => a.name === name);
  if (!asset) return false;
  const res = await fetch(asset.url, { headers: headers({ accept: 'application/octet-stream' }), redirect: 'follow' });
  if (!res.ok) throw new Error(`download ${tag}/${name}: HTTP ${res.status}`);
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  return true;
}

/** Create the release if needed and upload (replace) one asset. Returns the release URL. */
export async function uploadReleaseAsset(tag: string, file: string, opts: { title: string; notes?: string; prerelease?: boolean }): Promise<string> {
  let rel = await getRelease(tag);
  if (!rel) {
    const res = await fetch(`${API}/repos/${repoName()}/releases`, {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ tag_name: tag, target_commitish: 'main', name: opts.title, body: opts.notes ?? '', prerelease: opts.prerelease ?? true }),
    });
    if (!res.ok) throw new Error(`create release ${tag}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    rel = (await res.json()) as Release;
  }
  const name = path.basename(file);
  const old = rel.assets.find((a) => a.name === name);
  if (old) await fetch(`${API}/repos/${repoName()}/releases/assets/${old.id}`, { method: 'DELETE', headers: headers() });
  const uploadUrl = rel.upload_url.replace(/\{.*\}$/, '') + `?name=${encodeURIComponent(name)}`;
  const res = await fetch(uploadUrl, { method: 'POST', headers: headers({ 'content-type': 'application/octet-stream' }), body: readFileSync(file) });
  if (!res.ok) throw new Error(`upload ${name} to ${tag}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  log(`github: uploaded ${name} to release ${tag}`);
  return rel.html_url;
}

export async function dispatchWorkflow(workflow: string, inputs: Record<string, string>): Promise<void> {
  const res = await fetch(`${API}/repos/${repoName()}/actions/workflows/${workflow}/dispatches`, {
    method: 'POST',
    headers: headers({ 'content-type': 'application/json' }),
    body: JSON.stringify({ ref: 'main', inputs }),
  });
  if (!res.ok) throw new Error(`dispatch ${workflow}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  log(`github: started ${workflow} ${JSON.stringify(inputs)}`);
}

/** tar is built into Linux, macOS and Windows 10+. */
export function tarCreate(archive: string, dir: string, entries: string[]) {
  execFileSync('tar', ['-czf', archive, '-C', dir, ...entries], { stdio: 'inherit' });
}
export function tarExtract(archive: string, dir: string) {
  execFileSync('tar', ['-xzf', archive, '-C', dir], { stdio: 'inherit' });
}
