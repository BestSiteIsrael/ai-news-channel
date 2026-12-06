/**
 * One-time helper to get a YouTube refresh token for the GitHub secret YT_REFRESH_TOKEN.
 *
 *   YT_CLIENT_ID=... YT_CLIENT_SECRET=... npm run youtube:auth
 *
 * Opens a consent link; after you allow access in the browser, the token is printed here.
 * The OAuth client must be of type "Desktop app" in Google Cloud Console.
 */
import http from 'node:http';

const clientId = process.env.YT_CLIENT_ID;
const clientSecret = process.env.YT_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error('Set YT_CLIENT_ID and YT_CLIENT_SECRET first (Google Cloud Console -> Credentials -> OAuth client, type Desktop app).');
  process.exit(1);
}

const PORT = 53682;
const redirect = `http://127.0.0.1:${PORT}/callback`;
const url =
  'https://accounts.google.com/o/oauth2/v2/auth?' +
  new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirect,
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',
    scope: 'https://www.googleapis.com/auth/youtube.upload',
  });

console.log('\nOpen this link, choose the channel\'s Google account and allow access:\n\n' + url + '\n');

http
  .createServer(async (req, res) => {
    if (!req.url?.startsWith('/callback')) return res.end();
    const code = new URL(req.url, redirect).searchParams.get('code');
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: code ?? '', client_id: clientId, client_secret: clientSecret, redirect_uri: redirect, grant_type: 'authorization_code' }),
    });
    const data = (await tokenRes.json()) as { refresh_token?: string; error?: string };
    if (data.refresh_token) {
      res.end('Done. You can close this tab and go back to the terminal.');
      console.log('\nYT_REFRESH_TOKEN (add it as a GitHub secret):\n\n' + data.refresh_token + '\n');
    } else {
      res.end('Something went wrong, check the terminal.');
      console.error(data);
    }
    process.exit(data.refresh_token ? 0 : 1);
  })
  .listen(PORT, '127.0.0.1');
