# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

| Action | Command |
|--------|---------|
| Dev Server | `bun run dev` (http://localhost:5173) |
| Build | `bun run build` |
| Type Check (native TypeScript 7) | `bun run typecheck` |
| Type Check (TypeScript 6 compatibility) | `bun run typecheck:compat` |
| Test (run once) | `bun run test` |
| Test (watch) | `bun run test:watch` |
| Preview Build | `bun run preview` |

**Runtime**: Use the pinned Bun version for package management and scripts. Vercel functions target Node.js 24, with a minimum security version of 24.24.0 in `engines.node` and local version files. `@types/node` stays on the compatible 24.x type definitions. Verify the deployed patch version separately; Vercel manages it. Do not change global Node/Bun installations for repository maintenance.

**TypeScript**: `@typescript/native` aliases TypeScript 7 and owns `tsc`; `typescript` aliases `@typescript/typescript6`, which re-exports the real TypeScript 6 compiler API through `@typescript/old`. `tsc6` checks compatibility. Preserve both until Vercel and other compiler-API consumers no longer need the legacy API. See [toolchain notes](docs/toolchain.md).

**Pre-commit**: Run `bun run typecheck`, `bun run test:all`, and `bun run build`. Tests cover services, IndexedDB, React lifecycle, server authorization, PGlite/PostgreSQL and the Codex CLI. Verify changed UI in a browser as well.

**Test setup**: Vitest + happy-dom + fake-indexeddb. Tests live alongside source as `*.test.ts`. Config: `vitest.config.ts`. Setup file: `src/test/setup.ts`. See `src/services/*.test.ts` for examples — when adding a new service, add a test file co-located with it.

No ESLint or Prettier configured. Follow existing code patterns.

## Architecture

AI-powered vocabulary learning PWA for Chinese speakers. Users enter English/German words and get Chinese translations, example sentences, etymology, and TTS pronunciation — all via OpenAI.

**Tech stack**: React 19, Vite 8, Tailwind CSS 4, Supabase (auth + Postgres), OpenAI gpt-6-luna, Bun.

### App Structure

`App.tsx` (~1000 lines) is the main orchestrator. It composes hooks for business logic and renders the full UI. All state lives here — hooks handle the async/caching complexity.

**Hooks layer** (each hook encapsulates one domain):
- `useWords` — Core word CRUD. Account-owned cache-first loading (IndexedDB → authenticated learning API). Offline writes with sync.
- `useSentences` — Saved sentence management. Same cache-first + offline pattern as useWords. Refuses a second copy of the same sentence (`sentenceIdentity` in `sameText.ts`). `findSaved` drives the stars beside examples; a star may only remove what a star saved, never a sentence the user typed (`source_type` 'input').
- `useMaterialCollection` — Shared account isolation, pending-change projection, paginated refresh and stale-response guards for words/sentences.
- `useReview` — Daily review: reads the review-state projection, asks `dailyPlan.ts` for today's portion, runs the session (missed items repeat at the end, up to `REPEAT_LIMIT`), and queues events. Only the first answer of a local day creates an event. Today's completion and pending repeats live in localStorage (`reviewToday.ts`). `home` is one question of the same daily portion for the home page, or one page of never-asked old words (`group`, 6 there, 8 per page in the 复习 tab via `currentGroup`): it re-plans after every answer instead of holding a list, is replaced while untouched if it became outdated, and is `null` during a session. `gradeQuestion`/`gradeGroup` serve both; `gradeWord` records a gap filled in the story (a right answer before the due date is not counted, a miss is).
- `useNewSentences` — Shelf of freshly written practice sentences behind `useReview`. Prepares them in the background for today's and tomorrow's plan (web AI key and network required), never shows a loading state. `useReview` picks the sentence when a question becomes current and keeps it fixed after that.
- `useStory` — Daily serial story: which episode to read today, and a background worker that keeps two unread episodes ready (one per day is read). With three episodes left it offers three lines for the next story (`nextLines`, the first is the default; the pick is stored in the cloud). When a story ends the picked line or that default starts by itself the next day, without needing AI, so a used-up daily limit never holds it up. A pick this build does not know (a newer library on another device) falls back to the default and must never send the worker round in circles (`fits`, `prepared.pick`); while the last episode is still unread the worker already prepares episode 1 of the next one locally (`prepared`), and only creates it in the cloud once the old one is finished, so a swap in between leaves no empty story behind. The worker also fills in missing tap glossaries (unread episodes first, then read ones). Syncs with the cloud before every request so two devices do not write the same episode; one window writes at a time (Web Locks).
- `useAuth` — Supabase auth state, password recovery.
- `useNetworkStatus` — Online/offline detection, pending sync count, auto-sync triggers (on reconnect + every 30s).
- `useTheme` — Dark/light mode with localStorage persistence.
- `useToast` / `useUndo` — Notification and undo-delete state.

**Services layer**:
- `openai.ts` — All text AI calls go through `callOpenAI<T>()`. Returns typed result or `null`. Cleans markdown code blocks from JSON responses before parsing. Uses `gpt-6-luna` (a call may name another model; only the story's writing, proofreading and wish scripts do) via Chat Completions with `max_completion_tokens` and an explicit `reasoning_effort`: `medium` for word and sentence analysis (these are saved, and nobody checks them again), `low` for generators. In blind comparisons on real entries the prompt wording mattered most, then the effort: `low` had about twice as many flawed etymologies and grammar notes as `medium` for roughly half a second less. Reasoning tokens count against `max_completion_tokens`, so keep the limit generous. `WORD_RULES` is shared by automatic detection and manual language choice; change it once, for both. Etymology and grammar points may be empty by design, never ask the model to always supply them. `corrected` carries a fixed spelling for the user to accept or refuse in the add form; German noun capitals and articles are enforced in code, not left to the model. Chinese input is translated into the language selected in the form (`corrected` then holds the translation); an untranslated answer is rejected, and so is saving Chinese as the original. `isChinese` decides locally whether text needs translating: Chinese with or without foreign words in it (PPT, T恤, Google Maps), also a single foreign word with its gloss ("Haus 房子"). Text that merely contains Chinese ("My name is 李明", "Hallo 李明", "google maps 导航") is left to the model and can still be saved without it. After a greeting or before a foreign sentence only something shaped like a name counts (a common surname first): "Hallo 大家" is Chinese to translate.
- `tts.ts` — TTS fallback: session cache → IndexedDB → Realtime generation (one retry for temporary failures) → browser SpeechSynthesis. Cancels superseded generation and playback. `realtimeSpeech.ts` obtains an ephemeral credential through `/api/openai/v1/realtime/client_secrets`, then connects directly to OpenAI over WebSocket, voice `marin`, speed `0.9`. Every call says whether it reads a `word` (`gpt-realtime-2.1`) or a `sentence` (`gpt-realtime-2.1-mini`): in a blind comparison of 480 word clips per model the full one had about half the faults (39 against 76), sentences showed no difference. Blurred German consonants (laufen as naufen) remain on both, and a changed prompt, speed or voice did not cure them. A word is compared with the model's own transcript (`saidAsWritten`), regenerated once on a mismatch, and stored only when it matches; sentences are not checked. Text-only input, no microphone access; completed 24 kHz mono PCM becomes a cached WAV Blob. Keep the 25-second generation deadline, cancellation cleanup, and partial-output rejection.
- `wordsCache.ts` / `sentencesCache.ts` — Compatibility helpers over the account-owned material store.
- `materialStore.ts` / `materialQueue.ts` — Durable UUID-based requests, canonical records, receipts, aliases and per-owner synchronization. Preserve unowned legacy data as a recovery backup; never automatically upload it under the current account.
- `materialEdit.ts` — Editing saved words and sentences. `planWordEdit`/`planSentenceEdit` diff the draft against the content shown when the dialog opened (send only changed fields; a sentence and its translation always go together) and list other records that hold the same example sentence; `applyMaterialEdits` checks duplicates, saves the main record first, then the others. The record id never changes, so SRS progress stays.
- `srs.ts` — Scheduling maths (SM-2 variant), mirrored by the SQL function `learning_record_event`; change both or neither. The SQL function also decides whether an event counts: late events never do, and a web answer counts only once per local day (Codex answers are not limited). Sentences use the TypeScript version on the server too (`server/sentenceReview.ts`).
- `dailyPlan.ts` — Pure selection rules for the daily portion: `DAILY_SIZE` questions, or a triage mode (3 practice questions plus 30 never-reviewed old words) while the pre-2027 backlog lasts. With fewer than 30 old words left, one portion takes all of them and no newer words, topped up to `DAILY_SIZE` when that is not enough; at 6 or fewer the day is a normal one. The two sizes meet there on purpose: a second device that misjudges the mode is then off by a few questions at most, so do not raise that threshold. A review state alone cannot tell a first-ever miss from an old word answered for the first time; practice always comes first in a triage portion, so misses before the first known old word count as practice, unless last night's portion was finished after midnight (known old words came before the practice was full). It never exposes the total overdue count; keep it that way. Items that share a source sentence appear at most once a day, because one answer reveals the others. Items skipped with 换一题 (`later`) keep a reserved slot and come last; the plan is rebuilt after every home answer, so without that they would be crowded out. For the same reason hold a slot only for something that can still be asked today (`askable`): an unfillable one blocks new words or never lets the portion end. `cloze.ts` finds the target word inside its example.
- `newSentences.ts` — Practice sentences for words on a correct streak: `gap` (fill in) from reps 1, `say` (Chinese to full sentence) from reps 3; a miss resets reps and the word goes back to 看词想意思. `writeReviewSentences` asks for three drafts built around the target plus the user's other saved words, `acceptDraft` checks what code can check, `checkReviewSentences` lists defects in a separate call; only flawless ones are kept. Attempts are capped per day in localStorage (each costs two AI calls). Local to the device (IndexedDB), graded as the word, no change to events or schedule. In a blind review of 137 picked sentences for unseen words about 4% still had a real error, so keep the "这句不对" button; medium effort for writing was not better than low.
- `storyScripts.ts` / `storyWriter.ts` / `story.ts` / `storyStore.ts` — Serial story. The 32 scripts (premise, truth, ten beats) are written beforehand and were each rated by blind readers, because plots invented by the small model came out dry and confusing; add more before they run out (letting the live model invent them was built and tested in December 2026: seasons averaged 6.5 of 10 against 8 for these; reading its own plan cold only stops the bad ones, choosing the best of four and repairing after a cold read did not help), and never put two with the same twist (somebody "knew all along", a community keeping a kind secret) next to each other. An episode takes five calls: `stageEpisode` weaves 6 or 7 saved words into the beat first (words that only decorate read as forced), `writeEpisode` tells it, `checkEpisode` judges every gap word, `proofread` corrects the finished text, `explainWords` lists dictionary form and meaning of every word for tapping (`content.gloss`; failing there never blocks the episode). Writing and proofreading use the larger `gpt-6.2-sol` at low effort, with the default model as fallback: of 26 known errors it found all, the default model 11 with more effort. `writeScript` turns the user's own one-line wish into a script (written and revised by the larger model). `story.ts` picks the words to offer (missed, learning and newly saved ones first), checks what code can check, splits a sentence into tappable pieces (`sentencePieces`; the open gap is never tappable, it would show the answer) and chooses the four options; `storyStore.ts` keeps the local copy and syncs, the cloud wins. The server may only change `read_on` of a stored episode, so a glossary added later stays on the device. The `inflected` check in `story.ts` keeps an answer from standing in an earlier sentence; it uses separate endings per word class, because plain stem matching took "sich" for "sicher". Story requests need a larger `max_completion_tokens` (16384): with 8192 the reasoning sometimes used it all up. In a blind review of eight seasons (80 episodes, two readers each) no gap word was wrong; seasons written by the larger model scored 7.9 of 10 with 3 real errors, by the default model 6.8 with 7. About five of the 6 or 7 planned words survive the checks; planning 7 or 8 left six, but blind readers found those episodes worse (6.3 against 7.3 of 10, twice as many forced words, two misused gap words), so do not simply raise the number. A tapped word may be saved, so its entry must stand on its own: `readEntry` takes "not" and its meaning out of a verb's entry (`withoutNegation`), otherwise "don’t … hear" would be saved as 没听见. `levelOf` decides from the last three read episodes whether the next one is written a little harder or easier; code decides, the model left it unchanged when asked. Each level has its own sample text (`LEVELS` in `storyWriter.ts`), because the model follows samples and not numbers (83, 107 and 145 words on average, with only the numbers changed they hardly differed). Three blind readers of twelve first drafts placed the harder ones half a CEFR step higher and liked them best (6.6 of 10 against 5.5 and 5.3); the easier ones are shorter, not simpler in language. Keep the staging step free of levels: asking for a shorter scene there used up the tokens. A word is asked at most three times in one story (`MAX_ASKED`), otherwise the same prop turned up in eight of ten episodes. Change prompts and scripts only with a blind comparison.
- `entries.ts` — Words and sentences are one notebook: filtering, search, date grouping and counts for both (`groupEntries`, `countEntries`; counts always equal the rows shown). A starred word example (`source_type` 'word') is left out of the mixed lists while the card of that word is shown. `exportMarkdown.ts` builds the export from the same groups.
- `sameText.ts` — One rule each for "the same sentence" and "the same word". `sentenceIdentity` ignores spacing, outer quotes, a final full stop or exclamation mark and the first letter's case; keep the question mark and inner case (German Sie/sie). `wordFinder` also matches a German noun saved with and without its article: looked-up words are stored without one (it stands at the start of the meaning instead, "das Steuer; 方向盘"), sentence keywords carry one, so never compare the two directly.
- `audioCache.ts` — IndexedDB for TTS audio blobs. Key format: `{language}_{text}` for sentences, `word_{language}_{text}` for words. A word clip without the prefix is from before the model change: it plays only when nothing new can be generated (offline, no key, failure) and is deleted once the new clip is stored.
- `syncQueue.ts` — Coordinates material and review-event synchronization through the shared API. Temporary failures remain retryable; confirmed writes atomically update the material cache and remove the matching request.

**Key components**:
- `VirtualEntryList` — Window-based virtual scrolling via @tanstack/react-virtual, for words and sentences in every tab. Critical for performance with large lists. Keep it a direct child of the page root: it watches the root's size to find its own position. `useKeepInPlace` holds the tapped sentence still while a key word added from it is inserted above.
- `ReviewSession` / `ReviewCard` — Start, question and done screens. Grading buttons do not exist until the answer is revealed. App hides everything else while a session runs.
- `QuickQuestion` — The home page question (全部 tab, and any tab right after saving). Uses `ReviewCard` with `inline`. The home page is for looking words up: keep it below search and tabs, hidden while searching or adding, and switchable off in settings. While the answer is hidden, `givesAway` rows in the lists are replaced by `ConcealedRow`. Below it stands at most one line about an unread episode that opens the 故事 tab; the user asked for the story to have its own place, so keep the rest of it off the home and review pages.
- `WordGrid` — A page of old words: tap the unknown ones, compare meanings, save together.
- `StorySection` (`StoryCard`, `StoryText`, `StoryNext`, `StoryPicker`, `ToldStories`) — The 故事 tab: today's episode, the three lines for the next story (`StoryNext`), tapping a word for its meaning and saving it (tapping one saved before today counts as forgotten when the episode is finished, unless the reader says 其实记得; a word whose example is that very sentence was saved from it: marked, listed at the end of the episode, and the only kind that can be taken out again there), choosing or changing a story, which one starts tomorrow, what is being written or why not, the episodes already read and the stories already told. A dot on the tab marks an unread episode, like the one on 复习. `TABS` in `constants.ts` is the only list of tabs; 复习 and 故事 show no entry list (`listed` in App), except that a search on 故事 lists the matches and keeps the story mounted but hidden (`lookingUp`).
- `SwipeableCard` / `SwipeableSentenceCard` — Touch swipe-to-delete (threshold -60px) plus edit and delete buttons. The sentence card is a `SwipeableCard`; its key words can be added to the vocabulary with one tap.
- `EditDialog` — Drawer for editing a saved word or sentence, opened from the list cards or from a revealed review question. Its AI button only fills the form and never replaces an existing example.
- `SettingsDialog` / `SettingsPanel` — Accessible settings drawer, Codex connection, optional webpage AI, synchronization recovery and cache management.
- `Icons` — SVG icon collection. Speaker icon is state-aware (playing/cached indicators).

### Offline/PWA Data Flow

Cache-first architecture: load the current account's IndexedDB projection first, then refresh from the authenticated learning API. Background reads do not hide cached content.

Persist complete operations with stable UUIDs before sending. `useNetworkStatus` synchronizes on login, reconnect and its retry interval. Merge pending additions/deletions/updates with cloud snapshots. A lost response retries the same request; only acknowledged writes leave the queue. Failed saves keep the draft, explicit offline saves report pending status, and failed undo remains available. See `docs/app-reliability.md`.

Service worker is auto-generated by `vite-plugin-pwa` (Workbox). It handles static asset caching; data sync is entirely manual via the hooks + syncQueue.

### API Proxy

Dev server proxies `/api/openai` → `https://api.openai.com` with TLS verification (configured in `vite.config.ts`). Production uses Vercel rewrites. Realtime credential creation uses this HTTP proxy; the authenticated WebSocket connects directly to `wss://api.openai.com` using only the short-lived credential, never the long-lived API key in the socket URL or subprotocol.

### Supabase Schema

The Codex integration adds `api_access_tokens`, `learning_preferences`, `practice_sessions`, `review_events`, `sentence_review_events`, `stories`, `story_episodes`, and private `word_write_requests` / `sentence_write_requests` receipts. These tables and learning RPCs are service-role-only; the server validates JWTs/personal tokens and passes the trusted owner ID. Personal tokens are hashed, scoped, expiring and revocable. Browser and Codex submit immutable review events via `/api/v1/events`; direct authenticated writes to `review_states` are revoked after the upgrade. Default Codex practice uses `/practice-materials`: 10 mixed English/German word/sentence sources, earliest due dates first, random within equal dates. It reuses existing SRS initialization and never resets progress. Saved sentences have their own schedule in the web app only: events with `kind: "sentence"` (login session required) append to `sentence_review_events`, and the server folds them into a state on read, so there is no sentence state table. Codex does not read or write it; its sentence-only attempts still belong in session summaries. `POST /words` requires the separate `vocabulary:write` scope and is idempotent; old tokens do not gain this scope automatically. See `docs/codex-learning-api.md` for deployment order and `docs/codex-integration-plan.md` for API contracts. New CLI-generated migrations are under `supabase/migrations/`; keep historical `migrations/` unchanged. Name each file with the version production registered for it (`supabase_migrations.schema_migrations`), otherwise a CLI push would replay it.

`server/` contains the authenticated API implementation, `api/learning.ts` its Vercel entrypoint. `bun run dev:api` starts the loopback development API, proxied by Vite. `SUPABASE_SERVICE_ROLE_KEY` is server-only; never give it a `VITE_` prefix. The installable companion Skill lives in `integrations/codex/vocab-review/` and is installed with `bun run codex:install`. It has no local word database; only credentials, pending writes and session handles.

Three tables with Row Level Security (authenticated users can only access their own data):
- `words` — id, user_id, word, meaning, language ('en'|'de'), example, example_cn, category ('daily'|'professional'|'formal'|''), date, created_at, etymology. PK: id. FK: user_id → auth.users(id) (no ON DELETE CASCADE). UNIQUE (user_id, word, language) only blocks identical spellings within one account; the shared word API serializes normalized deduplication (case and surrounding spaces) and stores request receipts; the stored word preserves its original casing (e.g. German nouns like "Haus").
- `saved_sentences` — id, user_id, sentence, sentence_cn, language, scene, source_type ('word'|'combined'|'input'), source_words (JSONB array), keywords (JSONB array — 句子输入的重点词 `{word,meaning,partOfSpeech?}`), grammar (JSONB array — 句子输入的语法点 `{point,explanation}`), created_at. PK: id. FK: user_id → auth.users(id) ON DELETE CASCADE.
- `review_states` — word_id, user_id, due, interval_days, ease, reps, lapses, last_reviewed_at, updated_at. PK: word_id. FK: word_id → words(id) ON DELETE CASCADE (deleting a word also removes its review state); user_id → auth.users(id) (no ON DELETE CASCADE). Index: (user_id, due). One SRS review state per word.

All application tables enable RLS and revoke `anon` access. `words` and `saved_sentences` keep authenticated CRUD grants with owner policies (`saved_sentences` has no UPDATE policy). `review_states` grants authenticated SELECT only; mutations use the server event API. Learning API tables and private write receipt tables grant access only to `service_role`. This role bypasses RLS and must remain server-only.

Supabase began gradually disabling automatic grants on new `public` tables for new projects on 2026-05-30. From 2026-10-30, existing projects also stop automatically granting access to tables created afterward; grants on existing tables remain. See [Supabase discussion #45329](https://github.com/orgs/supabase/discussions/45329). Every new application table must declare the required grants and RLS policies explicitly. Write owner policies as `(SELECT auth.uid()) = user_id`: a bare `auth.uid()` is evaluated for every row. Revoke any existing `anon` grants when anonymous access is not needed, including grants inherited from older project defaults.

Canonical DDL in `schema.sql` (single source of truth): run it for a new database. Walkthrough in `SUPABASE_SETUP.md`; existing database upgrades use the relevant scripts in `migrations/`.

## Code Conventions

### Language & Localization
- **Code identifiers**: English (`getSession`, `deleteWord`)
- **UI text & code comments**: Chinese Simplified (`// 获取初始会话`, `"已保存"`)

### React Patterns
- Function declaration syntax for components, exported with `memo()`
- `useMemo`, `useCallback` used proactively for performance
- State treated as immutable

### Import Order
React → Types → Components → Constants → Services → Hooks

### Styling (Tailwind v4)
- Dark mode via `dark:` prefix on all color-dependent classes
- Device detection via CSS capability queries, NOT screen width:
  - `.hover-device-show` / `.hover-device-hide` — mouse/trackpad
  - `.touch-device-show` / `.touch-device-hide` — touch devices
- Custom animations in `index.css`: `.animate-pulse-ring`, `.animate-slide-up`, `.animate-slide-in`

### TypeScript
- Strict mode enabled. Avoid `any`.
- Shared types in `types.ts`. Key types: `Word`, `SavedSentence`, `AIContent`, `DetectedContent`.
- Constants in `constants.ts`: timing values (`DEBOUNCE_DELAY`, `UNDO_DURATION`), language configs, category configs with Tailwind styles, `STORAGE_KEYS`, `TABS`.

## Environment

```env
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_ANON_KEY=your-anon-key
# Optional — can be set in app settings UI
VITE_OPENAI_API_KEY=sk-proj-xxxxx
```

### Docker/OrbStack
Dev server defaults to loopback. For explicit container/LAN access use `VITE_DEV_LAN=1` and, when needed, `VITE_DEV_ALLOWED_HOSTS=your-hostname` (comma-separated). Keep hostname checks enabled.
