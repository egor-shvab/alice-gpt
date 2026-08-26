# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Status

Implemented and green: 131 tests across both routes, all three services, config loading, and log hygiene; `npm run typecheck && npm test && npm run lint` passes with no network access and no real API key.

What is left happens outside the repository — provisioning a server, pointing a Yandex Dialogs skill at the webhook, and testing on a real device. [DEPLOY.md](DEPLOY.md) is the procedure, including the measured model-latency numbers and the region constraint on the Gemini API.

## What this is

A backend for a Yandex Alice voice skill. It receives Alice webhook requests over HTTP, keeps a per-user conversation history in JSON files, forwards the full history to the Gemini API, and returns the model's reply in Alice's response format.

The assistant has no name and answers in Russian; the persona lives entirely in `data/system-prompt.txt`. The skill is used privately and never faces Yandex certification, so the prompt places no topic off limits and every Gemini safety filter that can be switched off is (`SAFETY_SETTINGS` in `services/gemini.ts`, all categories at `OFF`). Google still enforces its own floor, which is why the `blocked` path below survives.

There is no database. Per-user history lives in one JSON file per user under `data/conversations/`.

## Stack

Node.js (ESM) · TypeScript · Fastify · `@google/genai` · Zod · dotenv. Tests use built-in `node:test`; lint and format via Biome.

**Do not introduce:** Prisma or any ORM, PostgreSQL, MongoDB, Redis, Docker, or an additional logging library (Fastify's built-in logger only).

Node 24 runs the TypeScript sources directly by stripping types, so there is no `tsx` or ts-node in the toolchain: `npm run dev` is `node --watch src/server.ts` and `npm test` is `node --test`. Type stripping does **no type checking** — `npm run typecheck` (`tsc --noEmit`) is what actually checks types, and `npm run build` compiles to `dist/` for production.

Two consequences worth knowing before editing:

- **Relative imports name the real file:** `import { env } from "./config/env.ts"`. Node resolves the actual extension, and `rewriteRelativeImportExtensions` makes `tsc` emit `./config/env.js` into `dist/`. Writing `.js` in source breaks `npm run dev`.
- **`erasableSyntaxOnly` is on**, so `enum`, `namespace`, and constructor parameter properties are rejected at typecheck. Use `const` objects with union types instead of `enum`, and assign fields explicitly in constructors.

## Layout

```
src/
  types.ts                 # Message, Role, Logger — types shared across layers
  config/env.ts            # env parsing + validation, single source of config
  config/system-prompt.ts  # loads data/system-prompt.txt at startup, creates it if absent
  routes/alice.ts          # POST /alice — the Alice webhook, transport only
  routes/history.ts        # POST /history/clear — secret-protected
  services/dialog.ts       # the turn flow and everything the assistant says
  services/gemini.ts       # Gemini calls, typed failures, startup preflight
  services/history.ts      # all file I/O for conversation history
  schemas/alice.ts         # Zod schemas for Alice payloads, user id resolution
  app.ts                   # Fastify instance, routes, error handler, GET /health
  server.ts                # builds services, preflight, purge timer, listen(), graceful shutdown
  test-helpers.ts          # buildTestApp with stubbed services, sample Alice payloads
  privacy.test.ts          # log hygiene, asserted across routes rather than per module
data/                      # git-ignored: runtime state, not source
  conversations/           # <userId>.json, one file per user
  system-prompt.txt        # the persona; edited per deployment
deploy/
  alice-gpt.service        # systemd unit
  Caddyfile                # TLS reverse proxy in front of Fastify
```

Tests sit next to their subject (`src/services/history.test.ts`), except `privacy.test.ts`, which is a property of the whole app.

`buildApp(deps)` in `app.ts` returns a configured Fastify instance and binds no port; `server.ts` constructs the real services and calls `listen()`. Services are passed in as arguments rather than imported directly, so tests inject stubs instead of mocking modules — keep it that way. Choosing `node:test`, which has no module mocking, is what enforces it.

## Rules that shape the code

**The route is transport; `services/dialog.ts` is behaviour.** `routes/alice.ts` does four things and no more: validate the payload, check the skill id, resolve the caller, and shape the reply for Alice — including the 1024-character speech cap, which is Alice's constraint. Everything the assistant *does* with a turn — phrase sets, greeting, help, exit, reset, the model call, the apology text — lives in `DialogService.handleTurn()`, which imports nothing from Fastify and knows nothing about Alice's JSON. The two follow different contracts (Yandex's payload format on one side, what we want the assistant to be on the other) and change for different reasons. It also means the conversation rules are tested directly, in `services/dialog.test.ts`, with no HTTP.

`handleTurn` takes the request logger as an argument rather than holding one, so the service stays stateless and log lines stay correlated to the request.

**File I/O is confined to `services/history.ts`.** Routes, the Gemini service, and everything else go through that service — they never touch `fs` directly. The service owns: reading a user's history, appending a user message, appending an assistant reply, clearing history, creating the file on first message, persisting after each change, and purging idle conversations.

**History format is deliberately minimal** — a flat JSON array of `{ role: "user" | "assistant", content: string }`. Don't enrich it with timestamps, ids, or metadata unless a feature actually needs them.

**History is trimmed on every write.** The cap comes from an env var (default 20 messages); when exceeded, drop the oldest and keep the most recent. This is what keeps requests inside the context window, bounded in cost, and — most importantly — fast. It is not optional cleanup. Trimming also drops any leading assistant message: Gemini rejects a history that opens with a model turn.

**Writes are serialized per user and atomic.** An in-process promise chain keyed by user id prevents overlapping read-modify-write from losing messages, and every write goes to a temp file that is then renamed, so a crash cannot leave truncated JSON that permanently breaks that user. Both are safe only because a single process owns the data directory — see the deployment constraint below.

**The full history is sent to Gemini on every request.** The model holds no state between calls, which is why history length is a direct input to the latency budget below.

**A turn is persisted as a pair, after the model answers.** The route builds the request in memory from stored history plus the new message, then writes both messages atomically via `addExchange()` once a reply exists. Appending the user message before the call would leave dangling half-turns in history whenever Gemini fails or times out. `HistoryService` still exposes the single-message appends, but the route does not use them.

**Latency is the binding constraint.** Alice drops the webhook at ~3 seconds. Four things defend that budget and none are optional:

- **A flash-lite model** (`gemini-3.5-flash-lite`, measured ~750–870 ms). Do not switch models casually — measure first. Model names get retired (`gemini-2.5-flash` now 404s for new keys), and **"thinking" models are unusable here**: reasoning tokens are drawn from `maxOutputTokens`, so at 250 tokens the model spends ~237 thinking and emits a truncated fragment.
- **`thinkingConfig` is omitted unless `GEMINI_THINKING_BUDGET` is set** — flash-lite models reject the field with a 400.
- **`maxOutputTokens` ≈ 250** plus a system prompt demanding two-to-three spoken sentences. This is not only a latency trick: users cannot skim speech, so the constraint that makes the skill fast also makes it better to use.
- **Two deadlines that compose.** `GEMINI_TIMEOUT_MS` (2200) caps one model call; `TURN_DEADLINE_MS` (2600) caps the whole turn. History loads *before* the model timer starts, so without the second one a slow disk could push us past Alice's cutoff — and then she speaks for us with a generic failure instead of our own apology. The model gets whichever is smaller, and if the budget is already spent it is not called at all.

Anything that lengthens replies or history trades directly against this budget.

**Delivering a late answer on the following turn is rejected, not unimplemented.** It answers a question the user has already moved on from, and it puts pending state back into a service whose whole value is having none.

**Startup preflight** (`checkModelAvailable`) verifies the key and model and opens the TLS connection. Without it the first request after a restart pays ~1.3s of handshake and times out. It exits the process on an `auth` or `model` failure — those never self-heal — and only warns on anything transient.

Preflight issues a **real, tiny generation through the same client the real calls use** — not a metadata read. That distinction is load-bearing: a `GET` on the model resource over a separate transport left the first `generateContent` after a restart measurably cold, at 2216ms and a timeout, against 779ms for the very next call. It costs a few tokens per restart and spares the first user after every deploy an apology. `warmUp()` treats an empty answer or one cut off by the token cap as success: the question it asks is whether the key, the model and the connection work, not whether the model said anything useful.

**Gemini failures return HTTP 200 with a spoken apology**, never a 500 — Alice turns an HTTP error into a generic failure the user can't act on. History stays unchanged on failure. The apology is specific to the typed failure kind (timeout, blocked, empty).

**The apology escalates across a streak, and the streak lives in Alice's `session_state`.** Hearing the identical sentence three times running is what makes a voice assistant feel dead, so the second failure acknowledges the repeat and the third admits to a malfunction. The microphone stays open at every level: the person decides when to give up, not us.

The counter is round-tripped through Alice rather than held in a `Map`, which keeps `DialogService` stateless — nothing to evict, nothing to race, it survives a restart, and it resets by itself when the conversation does. `state` is therefore parsed as `unknown` and read through `resolveFailureStreak`, which falls back to zero for anything unexpected: it is data we echoed ourselves, and it must never cost a user their answer.

**A refused topic never counts towards the streak.** With our safety settings at `OFF`, `blocked` means Google's own floor rejected the exchange — not our breakage, and not a position the assistant took; telling the user "у меня неполадки" would be a lie. Only genuine breakage escalates, and a single successful answer resets the count.

**Replies are capped at 1024 characters**, truncated at a sentence boundary. Alice rejects longer text outright.

**The system prompt is data, not code.** It is read from the text file at `data/system-prompt.txt` (path configurable via env) at startup and held for the process lifetime; a restart picks up edits, and re-reading per request would add a filesystem hit to the latency budget for nothing. If the file is missing, the app creates it with a default template. Editing the prompt must never require a code change.

**`/alice` is the only conversational route.** No `/chat` or other test endpoints — the route is the Alice webhook contract from the start, so pointing a skill at it requires no rework. Its flow: validate the payload → check the skill id → identify the user → hand the turn to `DialogService` (load history → call Gemini with the full history → persist the exchange as a pair) → return Alice-shaped JSON.

**Some utterances never reach the model.** An empty command (skill launch) gets the greeting or the help text; «помощь» and «что ты умеешь» get help; «хватит» closes the session; reset phrases like «начни заново» clear history inline. The phrase sets live at the top of `services/dialog.ts` and are matched after normalization (lowercased, ё→е, punctuation stripped). Help and exit are also certification requirements for a published skill.

**`POST /history/clear` exists alongside the spoken reset** because an HTTP route is unreachable from inside a voice session and a spoken phrase is unreachable from operations. It is guarded by a shared secret compared in constant time, checked before the body is parsed so an unauthorized caller learns nothing.

**Conversation text and secrets are never logged**, at any level. Logs carry ids, latency, token counts, and error kinds. `privacy.test.ts` asserts this at trace level and will fail if a new log line leaks an utterance, a reply, or the admin secret.

**Every turn logs one `info` line**, `"turn handled"`, carrying `outcome` (greeting, help, reset, exit, too_long, answer or apology), `failure` when it apologised, `geminiMs`, and `historyMessages`. That line is how you see the apology rate and the latency distribution in production; without it both are invisible at the default log level. `sessionId`, `messageId` and `userId` are bound to the request logger, because Fastify's `reqId` is a per-process counter that cannot be tied back to a real device session. Token counts stay at `debug` — cost detail, not an operational signal.

**Idle conversations are deleted.** Files untouched for `HISTORY_RETENTION_DAYS` (default 30) are purged at startup and every 24 hours after. A skill serving Russian users stores personal data, so retention is a requirement, not housekeeping.

**The user id is `session.user.user_id`, falling back to `session.application.application_id`** — the account id follows a signed-in user across devices but is absent when they aren't signed in; the device id is always present. It becomes the history filename, so it is sanitized first: ids matching `[A-Za-z0-9_-]{1,64}` pass through, anything else is hashed, because an opaque external string interpolated into a path is a traversal risk.

**There is no catch-all identity.** When a payload carries no identifier at all, `resolveUserId` returns `null` and the turn is answered without memory — nothing is read, nothing is written. Do not reintroduce a fallback constant such as `"anonymous"`: it pools every unidentified caller into one history file, which hands one person's transcript to the next.

**The webhook can be locked to one skill.** Yandex does not sign its requests, but it always sends `session.skill_id`. When `ALICE_SKILL_ID` is set, `/alice` answers 403 to anything carrying a different one, before touching history or the model — it is the only thing separating Alice from a stranger who found the URL. It is optional so that local `curl` testing keeps working; a deployment should set it.

*Accepted limitation:* a user who signs in partway through jumps to a new id and appears to lose their history. Migrating between ids means tracking id pairs to prevent a rare, low-harm event. Documented, not built.

**Every incoming request is validated with Zod**, and validation failures return JSON through the single shared error handler registered in `app.ts`. The Alice schemas are *loose* on purpose: Yandex extends the payload over time, and a strict schema would start rejecting requests that are perfectly valid.

**One process, one disk.** All state is local JSON files, so serverless and horizontal scaling are both off the table — a second instance would not see the first one's history. The per-user write serialization assumes this too. Read DEPLOY.md before changing anything about how the app is run.

**Some things were considered and deliberately not built.** Retry on a Gemini failure: a call takes ~800ms against a 2.2s deadline, so a second attempt turns a slow answer into a guaranteed Alice timeout. A readiness endpoint beyond `/health`: there is no orchestrator or load balancer to consume it. An error hierarchy beyond `GeminiError`: Zod covers validation and Fastify covers HTTP, so anything more is a layer that only forwards. Rate limiting: the `ALICE_SKILL_ID` guard addresses the same exposure without adding global mutable state. Moving the history write off the response path: a 2KB write is sub-millisecond, and deferring it would risk losing writes at shutdown.

## Configuration

All settings come from `.env` via `config/env.ts`, which parses and validates them once at startup and is the only module reading `process.env`. Invalid config exits at startup naming the bad variable — never a runtime 500 on someone's first request. `.env.example` documents every variable; keep the two in step.

The set: `GEMINI_API_KEY`, `GEMINI_MODEL`, `GEMINI_THINKING_BUDGET` (optional, normally unset), `GEMINI_TIMEOUT_MS` (2200), `GEMINI_MAX_OUTPUT_TOKENS` (250), `SYSTEM_PROMPT_PATH`, `CONVERSATIONS_DIR`, `MAX_HISTORY_MESSAGES` (20, and even, so trimming never splits an exchange), `HISTORY_RETENTION_DAYS` (30), `HISTORY_CLEAR_SECRET`, `ALICE_SKILL_ID` (optional), `TURN_DEADLINE_MS` (2600), `PORT`, `LOG_LEVEL`, `NODE_ENV`.

Only `GEMINI_API_KEY` and `HISTORY_CLEAR_SECRET` have no default; both are credentials.

**A variable written empty is read as unset.** `loadEnv` drops blank values before parsing, so `FOO=` behaves the way it reads to a human. Without that, `z.coerce.number()` turns `""` into `0` — and an empty `GEMINI_THINKING_BUDGET` would send `thinkingConfig` to a flash-lite model, which rejects it with a 400 on *every* request. Preflight does not catch it, because preflight only checks that the model exists. A blank variable with a default now takes that default; a blank credential still fails at startup, naming itself.

## Style

Minimal files, minimal abstraction. Functions where a function suffices, classes where state genuinely belongs together. No patterns applied for their own sake and no layers that only forward calls. Comment only what the logic actually requires — skip narration of self-evident code.

## Commands

```bash
npm run dev        # node --watch src/server.ts
npm test           # node --test "src/**/*.test.ts"
npm run typecheck  # tsc --noEmit — the only thing that actually checks types
npm run lint       # biome check .
npm run format     # biome check --write .
npm run build      # tsc -p tsconfig.build.json → dist/
npm start          # node dist/server.js
```

Run one test file with `node --test src/services/history.test.ts`, or one case with `node --test --test-name-pattern "trimming"`.

`npm run typecheck && npm test && npm run lint` is the gate before calling anything done.
