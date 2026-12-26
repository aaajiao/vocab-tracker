# Vocab Tracker

A multi-language vocabulary learning app powered by AI. Enter a word and get Chinese translations, contextual examples, etymology analysis, and natural voice pronunciation — all generated automatically.

![React](https://img.shields.io/badge/React-19.3-61DAFB?logo=react)
![Vite](https://img.shields.io/badge/Vite-8.4-646CFF?logo=vite)
![Tailwind](https://img.shields.io/badge/Tailwind_CSS-4.3-38B2AC?logo=tailwind-css)
![OpenAI](https://img.shields.io/badge/OpenAI-GPT--6--Luna-412991?logo=openai)

## Features

- **AI Translation** — Automatic Chinese translations via OpenAI gpt-6-luna
- **Contextual Examples** — Sentences generated based on word context (Daily / Professional / Formal)
- **Etymology Analysis** — Word origin breakdowns (Latin, Greek, etc.) with collapsible UI
- **Combined Sentences** — AI creates sentences using multiple saved words to reinforce memory
- **Scene Tags** — Sentences auto-tagged with applicable scenes (Daily Conversation, Workplace, etc.)
- **High-Quality TTS** — Natural pronunciation via OpenAI TTS with visual feedback
- **Bilingual Support** — English and German vocabulary
- **Daily Review** — About ten questions a day: recall a word's meaning, fill the gap in its example, or say a saved sentence from its Chinese translation. Answer first, then reveal and grade; missed items come back at the end of the session
- **Serial Story** — A tab of its own with one short, funny episode a day, written from your own saved words: pick the missing word as you read, tap any other word for its meaning and save it with one more tap, then come back tomorrow for the next part. When a story ends the next one begins by itself; more than thirty are ready, or describe your own
- **Sentences** — Type in whole sentences with translation, key words and grammar notes, or bookmark examples and combined sentences. They live in the same list as your words, and their key words can be added with one tap
- **Dark Mode** — Manual light/dark toggle with persistence
- **Virtual Scrolling** — Smooth performance for large vocabulary lists
- **Statistics** — Real-time vocabulary count by language and daily additions
- **Search** — Find words and sentences by original text, translation or key word
- **Date Grouping** — Words and sentences organized by the day they were added
- **Markdown Export** — Export words and sentences as Markdown
- **Codex Practice** — Authenticated vocabulary API, personal review Skill, contextual conversations, saved practice history, and shared review scheduling
- **Cloud Sync** — Supabase backend for cross-device sync
- **PWA + Offline** — Full offline access via Service Worker + IndexedDB; offline edits auto-sync when back online

## Quick Start

### Prerequisites

- [Bun](https://bun.sh/) 1.4.5 for package management and project scripts; Node.js 24.24.0 or newer within 24.x for deployment-compatible Node tooling (`.nvmrc` / `.node-version` pin the security baseline)
- [OpenAI API Key](https://platform.openai.com/api-keys) (required for AI features)

### Install & Run

```bash
git clone https://github.com/aaajiao/vocab-tracker.git
cd vocab-tracker
bun install
```

Create a `.env` file:

```env
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_ANON_KEY=your-supabase-anon-key

# Optional — can also be set in the app settings UI
VITE_OPENAI_API_KEY=sk-proj-xxxxx

# Required by the learning API that loads and saves words, sentences and reviews.
# Server-only: never prefix this secret with VITE_.
SUPABASE_SERVICE_ROLE_KEY=your-server-only-key
```

Start the learning API and the web app in two terminals. Without the API you can sign in, but nothing loads or syncs:

```bash
bun run dev:api
bun run dev
```

Visit http://localhost:5173

## Codex vocabulary practice

Open **Settings → Codex 练习** to create a connection. Install the companion Skill with `bun run codex:install`, then connect in your terminal. Codex automatically builds 10 exercises from your words and saved sentences across English and German, prioritizing the same spaced-repetition schedule used on the website. It saves completed attempts and summaries, and can add words or sentences when you ask. No language, category, or session settings are required. See [setup, API, and deployment details](docs/codex-learning-api.md).

The Skill uses the same learning API as the website; see [Install & Run](#install--run) for running it locally.

## macOS App

Download **VocabTracker.dmg** from the [Releases](https://github.com/aaajiao/vocab-tracker/releases) page.

## Deployment (Vercel)

Push to your Git repository. Vercel will auto-detect Vite and deploy. Configure these environment variables in the Vercel dashboard:

- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY` — required by the learning API; server-only, never expose it with a `VITE_` prefix

## Tech Stack

- **Frontend**: React 19, Vite 8, Tailwind CSS 4
- **Backend / Storage**: Supabase (Auth + Postgres)
- **AI**: OpenAI gpt-6-luna (translation, word notes & examples, stories), OpenAI gpt-6.2-sol (writing and proofreading the stories), OpenAI gpt-realtime-2.1 for words and gpt-realtime-2.1-mini for sentences, both with the marin voice (audio)
- **Tooling / Runtime**: Bun 1.4.5, TypeScript 7 with TypeScript 6 API compatibility; Vercel functions run on Node.js 24. See [toolchain and local-network setup](docs/toolchain.md).

## Project Structure

```
src/
├── App.tsx              # Main application component
├── main.tsx             # Entry point
├── index.css            # Global styles + Tailwind
├── types.ts             # Shared TypeScript interfaces
├── constants.ts         # App-wide constants
├── supabaseClient.ts    # Supabase client
├── components/          # UI components
├── hooks/               # Custom React hooks
└── services/            # API integrations (OpenAI, TTS, caching)
```

Other top-level files: `CLAUDE.md` (agent dev guide), `SUPABASE_SETUP.md`, `schema.sql` (canonical DB schema), `migrations/` (one-shot SQL migrations), `vite.config.ts`, `package.json`, `bun.lock`.

### AI model migration

Text generation uses Chat Completions with `max_completion_tokens` and an explicit `reasoning_effort`: `medium` for word and sentence analysis, `low` for generated sentences. Speech generation obtains a short-lived Realtime credential through the existing OpenAI proxy, connects directly to OpenAI over WebSocket, and converts completed PCM output into cached WAV clips. It uses text input only and does not request microphone access. Clips use `marin` at speed `0.9`, with explicit Standard German or General American pronunciation and complete word endings. Words are read by the full `gpt-realtime-2.1`: on its own, a word was misread or spelled out by the mini model in 2 to 3 of 100 cases. A word clip is stored only when the model's own transcript matches the word; it is generated a second time when it does not. Word clips from before this change are replaced the next time the word is played, and still serve offline until then. Sentences showed no difference between the two models and stay on the mini. Interrupted requests are cancelled, temporary errors are retried once, and failed generation falls back to browser speech.

The [October 1, 2026 deprecation notice](https://developers.openai.com/api/docs/deprecations#2026-10-01-text-to-speech-models) retires the old GPT-4o Mini TTS snapshots on January 6, 2027 and recommends `gpt-realtime-2.1-mini`. See the [Realtime guide](https://developers.openai.com/api/docs/guides/realtime-conversations) and [GPT-6 migration guidance](https://developers.openai.com/api/docs/guides/latest-model#migration-quickstart).

## Supabase Setup

For a fresh project, run [`schema.sql`](./schema.sql) in the Supabase SQL Editor — it creates all tables, indexes, grants, and RLS policies in one shot. See [SUPABASE_SETUP.md](./SUPABASE_SETUP.md) for the bilingual step-by-step walkthrough and explanations. Past schema changes live in [`migrations/`](./migrations/).

## Changelog

See [CHANGELOG.md](./CHANGELOG.md).

## License

MIT
