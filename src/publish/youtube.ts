import { readFileSync, statSync } from 'node:fs';
import { log, warn } from '../lib/util.ts';

/**
 * YouTube Data API v3 upload with plain fetch (no SDK).
 * Needs YT_CLIENT_ID, YT_CLIENT_SECRET, YT_REFRESH_TOKEN (create them once with `npm run youtube:auth`).
 * Quota: an upload costs about 1,600 of the default 10,000 daily units -> up to ~6 uploads/day.
 */
export const youtubeEnabled = () => Boolean(process.env.YT_CLIENT_ID && process.env.YT_CLIENT_SECRET && process.env.YT_REFRESH_TOKEN);

async function accessToken(): Promise<string> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.YT_CLIENT_ID!,
      client_secret: process.env.YT_CLIENT_SECRET!,
      refresh_token: process.env.YT_REFRESH_TOKEN!,
      grant_type: 'refresh_token',
    }),
  });
  const data = (await res.json()) as { access_token?: string; error?: string; error_description?: string };
  if (!data.access_token) throw new Error(`YouTube auth failed: ${data.error} ${data.error_description ?? ''}`);
  return data.access_token;
}

export type VideoMeta = {
  title: string;
  description: string;
  tags: string[];
  categoryId: string;
  privacyStatus: 'public' | 'unlisted' | 'private';
  defaultLanguage: string;
};

export async function uploadVideo(file: string, meta: VideoMeta, thumbnail?: string): Promise<string> {
  const token = await accessToken();
  const size = statSync(file).size;
  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=UTF-8',
      'x-upload-content-length': String(size),
      'x-upload-content-type': 'video/mp4',
    },
    body: JSON.stringify({
      snippet: {
        title: meta.title.slice(0, 100),
        description: meta.description.slice(0, 4900),
        tags: meta.tags.slice(0, 15),
        categoryId: meta.categoryId,
        defaultLanguage: meta.defaultLanguage,
        defaultAudioLanguage: meta.defaultLanguage,
      },
      status: {
        privacyStatus: meta.privacyStatus,
        selfDeclaredMadeForKids: false,
        // Disclose AI generation (voice is synthetic).
        containsSyntheticMedia: true,
      },
    }),
  });
  if (!init.ok) throw new Error(`YouTube upload init ${init.status}: ${(await init.text()).slice(0, 400)}`);
  const location = init.headers.get('location');
  if (!location) throw new Error('YouTube did not return an upload URL');

  const put = await fetch(location, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'video/mp4', 'content-length': String(size) },
    body: readFileSync(file),
  });
  if (!put.ok) throw new Error(`YouTube upload ${put.status}: ${(await put.text()).slice(0, 400)}`);
  const video = (await put.json()) as { id: string };
  log(`youtube: uploaded ${file} -> https://youtu.be/${video.id}`);

  if (thumbnail) {
    // Custom thumbnails need a verified channel; a failure here is not fatal.
    const t = await fetch(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${video.id}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'image/jpeg' },
      body: readFileSync(thumbnail),
    });
    if (!t.ok) warn(`youtube thumbnail not set (${t.status}): ${(await t.text()).slice(0, 200)}`);
  }
  return video.id;
}
