# Implementation Roadmap

From empty directory to a production Yandex Alice webhook. Each phase ends with a milestone you can actually verify — no phase is "done" because the code was written, only because its exit criteria pass.

Phases 0–3 are strictly sequential. Phase 4 (Gemini) and Phase 5 (Alice route) can overlap once Phase 1 is done, since they touch different files.

---

## Architectural decisions

All resolved. Rationale is recorded here so a future session can see *why* and not relitigate it.

### 1. ESM (`"type": "module"`)

`@google/genai` is ESM-first, Node runs ESM natively, and the module format is effectively permanent once code is written against it. CommonJS would buy nothing here.

**Refined during Phase 0:** the installed runtime is Node 24.14.1, which strips TypeScript types natively — so `tsx` was dropped entirely. `npm run dev` is `node --watch src/server.ts`, `npm test` is `node --test`, `tsc` remains for type checking (stripping does none) and the production build.

This has one sharp edge, found by hitting it: Node resolves the *real* file extension, so `import { buildApp } from "./app.js"` fails at runtime when `app.ts` is what exists. The fix is `allowImportingTsExtensions` + `rewriteRelativeImportExtensions` (TS 5.7+) — source names `./app.ts`, and `tsc` rewrites it to `./app.js` on emit so `dist/` resolves too. `erasableSyntaxOnly` is also on, so `tsc` rejects any syntax Node cannot strip (`enum`, `namespace`, parameter properties) rather than letting it fail at runtime.

### 2. `node:test` as the test runner

Built into Node, zero dependencies, stable. Vitest offers a nicer watch mode and easy module mocking, but that convenience only matters if the code *needs* module mocking — and it shouldn't.

**Consequence, and the reason this is the right call:** `buildApp()` takes its dependencies (Gemini service, history service) as arguments instead of importing them directly. Tests inject stubs; nothing monkey-patches the module registry. That is a better design regardless of runner, and choosing the minimal runner is what forces it.

### 3. Biome for lint + format

One dependency and one config file covering both jobs. ESLint + typescript-eslint + Prettier is three tools and substantial config for a codebase this size. Skipping linting entirely is worse than it sounds: consistent formatting is what keeps diffs readable and stops mechanical churn from obscuring real changes.

### 4. User identity: `session.user.user_id` → fallback `session.application.application_id`

Alice sends two stable identifiers. `user.user_id` is tied to the Yandex account and follows the user across devices, **but is only present when the user is signed in**. `application.application_id` identifies the device install and is always present.

Preferring the account id gives cross-device continuity when available; the fallback guarantees every request resolves to *some* stable id. Using `application_id` alone would be simpler but silently fragments a signed-in user's history across their devices.

**Known limitation, accepted:** a user who signs in partway through will jump to a new id and appear to lose their history. Migrating history between ids means tracking id pairs and adds real complexity to prevent a rare, low-harm event. Not worth it — document, don't build.

### 5. Latency: constrain generation, don't engineer around it

The binding constraint on this whole system is Alice's ~3-second webhook timeout. Three mitigations were on the table; the decision is to combine the two cheap ones and reject the expensive one.

- **Adopt — a Flash-tier model.** *(Settled by measurement during implementation: `gemini-3.5-flash-lite`, ~750–870 ms. The originally assumed `gemini-2.5-flash` turned out to be closed to new keys, and thinking-enabled models proved unusable because reasoning tokens are drawn from the output budget. See DEPLOY.md for the numbers.)*
- **Adopt — cap the output.** `maxOutputTokens` around 200–250, plus a system prompt requiring answers of two or three spoken sentences. This is not merely a latency trick: long replies are bad voice UX regardless, since users cannot skim speech. The constraint that makes the system fast also makes it better to use.
- **Adopt — a 2.2s deadline as a safety net.** Race the Gemini call against a timer, leaving headroom inside the 3s budget for network and our own overhead. On timeout, return a spoken apology asking the user to repeat.
- **Reject — deferred delivery.** Persisting a late answer and delivering it on the next turn sounds clever and behaves badly: the user hears an answer to a question they've moved on from. It also adds pending state to a service whose value is that it has none. Rejected on both UX and complexity grounds.

**Also decided here — persist the exchange as a pair, after the model answers.** The spec's sequence (append user message, call model, append reply) leaves a dangling user message in history whenever the call fails or times out. Instead, build the request in memory from stored history plus the new message, and write both messages in a single atomic operation once a reply exists. Failures leave history exactly as it was, and each turn costs one file write instead of two.

`HistoryService` still exposes the individual append methods the spec calls for, but the route uses `addExchange()`.

**Consequence:** keep the history cap modest — default **20 messages** (10 exchanges). Every stored message is re-sent on every request, so history length is a direct input to the latency budget that decision #5 exists to protect. Voice conversations are short; a large window costs speed to buy context users rarely rely on.

### 6. Deployment: single VPS in northern/central Europe, Caddy + systemd

Two constraints collide and jointly determine this.

- **Statefulness rules out serverless and horizontal scaling.** All state is JSON files on local disk. Yandex Cloud Functions, or any multi-instance setup, would split a user's history across instances or lose it entirely. One process, one persistent disk. (This is the price of the no-database requirement, and it is an acceptable price at this scale — just not one you can quietly ignore at deploy time.)
- **Region is not a free choice.** The Gemini API is not available from all regions — notably not from Russia — so hosting inside Yandex Cloud is likely a dead end for the outbound call. Meanwhile every millisecond of round-trip to Alice's servers eats the 3-second budget. Northern/central Europe (Finland, Netherlands, Frankfurt) resolves both: reliable Gemini access, and ~30–50 ms to Moscow. **Verify Gemini reachability from the chosen provider and region before committing** — this is the single assumption most likely to invalidate the deployment plan.

Caddy terminates TLS with automatic Let's Encrypt certificates (Alice rejects self-signed), systemd handles restart-on-failure. Both are boring, and boring is the point.

---

## Phase 0 — Scaffolding

**Goal:** a running TypeScript server process, so every later phase is verifiable the moment it's written.

- `git init` (the directory is not yet a repository) and a `.gitignore` excluding `node_modules/`, `.env`, `dist/`, and **`data/conversations/`** — user conversation logs must never enter version control.
- `package.json` (ESM) with scripts: `dev` (`node --watch`), `build`, `start`, `test`, `typecheck`, `lint`, `format`.
- `tsconfig.json`: `strict`, `NodeNext`, `erasableSyntaxOnly`, TS-extension rewriting, output to `dist/`; `tsconfig.build.json` excludes tests from the build.
- Runtime deps: `fastify`, `@google/genai`, `zod`, `dotenv`. Dev deps: `typescript`, `@types/node`, `@biomejs/biome`.
- `.env.example` listing every variable with placeholder values, committed. `.env` is not.
- Minimal `src/app.ts` + `src/server.ts` with `GET /health`.

**Exit criteria:** `npm run dev` serves `GET /health`; `npm run build && npm start` serves the same from `dist/`; `npm test` runs and reports zero tests without error.

---

## Phase 1 — Configuration and application skeleton

**Goal:** the app's foundation — config, error handling, logging — finished once so no later phase revisits it.

- `src/config/env.ts`: load `.env`, validate with Zod, export a typed frozen object. The only module that reads `process.env`.
- **Fail fast:** an invalid or missing variable exits at startup naming the offending variable. A missing API key must not surface as a 500 on the first user request.
- Variables: Gemini API key, model name, system prompt path, conversations directory, max history messages (default 20), Gemini deadline ms (default 2200), max output tokens (default 250), port, log level.
- `buildApp(deps)` in `app.ts` returns a configured Fastify instance and binds no port; `server.ts` constructs real dependencies and calls `listen()`. This split is what makes Phase 7 possible.
- Register the single error handler: Zod failures → `400` with structured JSON; everything else → `500`, generic body, full detail to the log only.
- Configure the Fastify logger — pretty in development, JSON in production.

**Exit criteria:** removing a required var produces a clear startup failure; a route that throws returns clean JSON with the stack trace in the log but not the response.

---

## Phase 2 — HistoryService

**Goal:** correct, durable per-user history. The subtlest bugs in this project live here, so it gets tests before anything is wired to it.

- `src/services/history.ts` exposing `get`, `addUserMessage`, `addAssistantMessage`, `addExchange`, `clear`. All `fs` access lives here and nowhere else.
- Auto-create the conversations directory at startup and the user's file on first message.
- **Sanitize the user id before it becomes a path.** Alice's identifiers are opaque external strings — untrusted input. Whitelist `[A-Za-z0-9_-]` or hash the id; never interpolate a raw id into a path.
- **Trim on every write** to the configured cap, dropping oldest first. Trimming lives inside the write path so no caller can forget it.
- **Serialize writes per user.** Overlapping requests doing read-modify-write lose messages. An in-process promise chain keyed by user id suffices — the app is single-process by decision #6.
- **Write atomically** (temp file + rename). A crash mid-write must not leave truncated JSON that permanently breaks that user.
- A corrupt or unparseable file is logged and replaced with a fresh history rather than failing the request.

**Exit criteria:** tests against a temp directory covering — file created on first message; trimming holds the cap exactly; 20 concurrent appends yield 20 messages; a corrupt file recovers; `../../etc/passwd` as a user id cannot escape the data directory.

---

## Phase 3 — System prompt loading

**Goal:** prompt content editable without touching code.

- Read the prompt at startup from the env-configured path; hold it in memory for the process lifetime (a restart picks up edits — re-reading per request adds a filesystem hit to the latency budget for no real gain).
- If absent, create it with a default template and log that it was created.
- The default template must include the brevity instruction from decision #5 — it is a functional requirement of the latency strategy, not stylistic advice.

**Exit criteria:** deleting the file and restarting regenerates it; editing and restarting visibly changes assistant behavior.

---

## Phase 4 — GeminiService

**Goal:** a single reliable function from conversation history to reply text.

- `src/services/gemini.ts`: one client created at startup, not per request.
- **Map roles at this boundary.** Storage uses `user`/`assistant`; the API expects `user`/`model` with `parts`. Getting this wrong yields subtly degraded replies rather than a clean error.
- Pass the system prompt as the system instruction, not as a fake first message.
- Apply `maxOutputTokens` and the request deadline from config.
- Translate failures (quota, auth, safety block, timeout) into a typed error. **A Gemini failure must produce a spoken apology, never a 500** — Alice renders an HTTP error as an unhelpful generic failure.
- Log latency and token usage per call at debug level. Latency is the metric that tells you whether decision #5 is holding.

**Exit criteria:** a scratch script sends a two-turn history and prints a coherent reply; an invalid API key produces the typed error, not an unhandled rejection; observed latency sits inside the deadline.

---

## Phase 5 — `POST /alice`

**Goal:** the webhook contract, correct end to end.

- `src/schemas/alice.ts`: Zod schema parsing only the fields used (`session.new`, `session.user`/`application`, `request.command`, `request.original_utterance`, `session_id`, `message_id`, `version`), passing unknown fields through — Yandex extends this payload over time, and a strict schema would reject future valid requests.
- Flow: resolve user id (decision #4) → load history → call Gemini with history + new message → `addExchange()` → return Alice JSON.
- Response shape `{ version, session, response: { text, tts?, end_session } }`. `text` is capped at **1024 characters** — truncate at a sentence boundary before responding, or Alice rejects the reply outright. The output token cap makes this rare; it must still be enforced.
- Handle the empty command (`request.command === ""` on launch) as a greeting without calling Gemini.
- On Gemini failure or deadline timeout: spoken apology, HTTP 200, history unchanged.

**Exit criteria:** a saved real Alice payload sent via curl returns valid Alice JSON; two sequential requests demonstrate retained context; a forced failure returns a spoken apology with HTTP 200; measured p95 sits inside the timeout budget.

---

## Phase 6 — History management

**Goal:** users can start over.

- `POST /history/clear` with its own schema, clearing via `HistoryService`, protected by a shared-secret header (the service is publicly reachable).
- **Also handle reset by voice.** An HTTP route is unreachable from a voice session, so `/alice` recognizes reset phrases ("начни заново", "забудь всё") and clears inline. Both paths ship: the route for operations, the phrase for users.

**Exit criteria:** clearing, then asking a context-dependent question, shows no prior context; the file is emptied or removed, not corrupted; the voice phrase works end to end.

---

## Phase 7 — Testing and hardening

**Goal:** confidence that a change in one place doesn't silently break another.

- Integration tests via `app.inject()` with stubbed services injected through `buildApp()` — new user, returning user, trimming at the boundary, Gemini failure, deadline timeout, malformed payload, reset phrase.
- Reject oversized input before it reaches Gemini.
- Verify behavior when the data directory is read-only or the disk is full: degrade to a spoken apology, don't crash.
- Load-check a realistic burst of concurrent users against the per-user write serialization.
- Review logs for leaked secrets and for full conversation text at default log level.

**Exit criteria:** `npm test` covers every route and the history service, and runs with no network access and no real API key.

---

## Phase 8 — Production readiness

**Goal:** deployable, observable, recoverable.

- Provision per decision #6; **confirm Gemini reachability from the chosen region first**.
- Caddy terminating TLS in front of Fastify; systemd unit with restart-on-failure; `NODE_ENV=production`.
- Graceful shutdown: stop accepting connections, let in-flight writes finish, then exit — this is what prevents corrupted history on deploy.
- **Back up `data/conversations/`.** It is the entire application state, on one disk, with no replica.
- Log rotation, plus the retention decision below.
- Keep `GET /health` for uptime monitoring.
- Register the skill in the Yandex Dialogs console, point the webhook at the deployed URL, test on a real device — device behavior differs from console testing.
- Verify path handling if developing on Windows and deploying to Linux.

**Exit criteria:** the skill answers on a real device; a forced process kill loses no history; a restart resumes with context intact.

---

## Still yours to decide

Three items are genuinely product decisions, not engineering ones. None block Phases 0–4, so work can start now.

1. **Assistant persona and behavior** — the content of `system-prompt.txt` beyond the brevity requirement. Tone, subject boundaries, refusal behavior. Needed by Phase 3.
2. **Conversation retention** — how long stored conversations are kept, and whether users can request deletion. This is partly a legal question: a skill serving Russian users touches personal-data law (152-ФЗ), and retention is easier to decide before there's production data than after. Needed by Phase 8; the technical mechanism (`clear`) already exists in Phase 6.
3. **Whether the session stays open after each reply** (`end_session: false` keeps the mic listening). Continuous listening feels conversational but can capture unintended speech. Needed by Phase 5 — I'll default to keeping it open unless you say otherwise.

---

## Risk register

| Risk | Phase | Mitigation |
|---|---|---|
| Gemini unreachable from deployment region | 8 | Verify before provisioning — invalidates the deploy plan if wrong |
| Alice timeout vs. Gemini latency | 4–5 | Flash model + output cap + 2.2s deadline (decision #5) |
| Concurrent writes lose messages | 2 | Per-user write serialization + atomic writes |
| Dangling user message on failed call | 2, 5 | `addExchange()` — persist the pair only after a reply exists |
| Unsanitized user id in a filesystem path | 2 | Whitelist or hash; explicit test |
| Gemini error surfacing as HTTP 500 | 4 | Typed errors → spoken fallback, always HTTP 200 |
| Reply exceeding Alice's 1024-char limit | 5 | Output token cap + sentence-boundary truncation |
| History continuity lost on sign-in | 4 | Accepted and documented (decision #4) |
| Data directory loss | 8 | Backups; single disk holds all state |
