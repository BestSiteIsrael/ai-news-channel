# The AI Signal — a new AI tool every day, and exactly how to use it

Every morning this repo picks the most useful new AI tool or feature that people can try today,
reads its official pages, writes a fact-checked step-by-step tutorial, films real screenshots of
those pages (zooming in on exactly what is being explained), narrates it with a natural AI voice,
and renders a 5–7 minute tutorial plus two vertical tip shorts.

```
 GitHub Actions (free)                                   Wix Headless (control panel + website)
 ─────────────────────                                   ──────────────────────────────────────
 daily.yml  06:07 IL ─► ingest RSS + Hacker News         Episodes collection  ← script for review
                      ► LLM editor picks 4 stories        tick "Approved ✔" (or "Rejected ✖")
                      ► fetch articles, write script                │
                      ► 2nd LLM pass fact-checks ───────────────────┘
 produce.yml (every 2h, or now via "Run workflow")
                      ► Kokoro TTS voice (open source, CPU)
                      ► Remotion render: 1080p episode, 9:16 shorts, thumbnail
                      ► YouTube upload (when configured)
                      ► GitHub Release with the MP4s (TikTok / Reels / manual)
                      ► status back to Wix; published episodes listed on the site
```

| Piece | Tool | Cost |
|---|---|---|
| News sources | 13 RSS feeds + Hacker News (`config/sources.json`) | free |
| Story selection, script, fact-check | Gemini API free tier (fallbacks: Groq, Cerebras, OpenRouter free models) | free tier |
| Voice | Gemini TTS (voice "Charon"), fallbacks Chatterbox (MIT) and Kokoro (Apache 2.0); word timings via faster-whisper | free tier |
| Visuals | Playwright screenshots of the official product, docs and repo pages; code windows | free |
| Video | [Remotion](https://remotion.dev) templates in `remotion/` | free for individuals/small teams |
| Runs | GitHub Actions (public repo) | free |
| Control panel + website | Wix Headless CMS | — |

## Daily flow

1. `daily.yml` writes `episodes/<date>.json` (status `pending_approval`) and mirrors it to Wix.
2. You read the script in the Wix dashboard → CMS → **Episodes (control panel)** and tick **Approved ✔**.
   Or on GitHub: Actions → *Produce* → Run workflow → episode id.
3. `produce.yml` renders, uploads and marks it `published`. Files are attached to a release `episode-<date>`.

Set the repo variable `APPROVAL_REQUIRED=false` to skip step 2 (fully automatic).

## Configuration

`config/channel.json` — name, voice (`af_heart`; any Kokoro voice), stories per episode, brand colors, LLM model order.
`config/sources.json` — feeds and keywords.

Repo **variables** (optional): `APPROVAL_REQUIRED`, `YOUTUBE_API_AUDITED`, `YOUTUBE_PRIVACY`, `VOICE_ID`, `LLM_MODELS`.
Repo **secrets**: `GEMINI_API_KEY` (required — free at aistudio.google.com/apikey), optional fallbacks `GROQ_API_KEY`, `CEREBRAS_API_KEY`, `OPENROUTER_API_KEY`, or `LLM_API_KEY` + variable `LLM_BASE_URL` for any OpenAI-compatible provider; `WIX_API_KEY`, `YT_CLIENT_ID`, `YT_CLIENT_SECRET`, `YT_REFRESH_TOKEN`.

Step-by-step setup in Hebrew: [SETUP.he.md](SETUP.he.md).

### YouTube note
YouTube locks videos uploaded by an API project that has not passed its compliance audit to **private**,
with no appeal. So uploads stay off until you set `YOUTUBE_API_AUDITED=true`; until then, upload the
files from the GitHub release (title, description and tags are in `upload-info.txt`).

## Local commands

```bash
npm ci && pip install -r requirements.txt
npm run demo            # render a template preview from sample data (no network/LLM needed)
npm run daily           # needs GEMINI_API_KEY (or another provider key)
npm run produce -- --id 2026-12-06 --no-upload
npm run studio          # Remotion Studio to tweak the templates
npm test
```

Pipeline smoke test in CI: Actions → *Produce* → Run workflow → episode id `demo` (renders sample data, never uploads).

Kokoro model files go in `models/` (see the download step in `produce.yml`).
