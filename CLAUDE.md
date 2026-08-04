# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Status

The repository is empty — nothing has been scaffolded yet. Everything below is the agreed project spec, not a description of existing code. When you scaffold, update the Commands section with the real script names.

See [ROADMAP.md](ROADMAP.md) for the phased implementation plan and the rationale behind the architectural decisions summarized here.

## What this is

A backend for a Yandex Alice voice skill. It receives Alice webhook requests over HTTP, keeps a per-user conversation history in JSON files, forwards the full history to the Gemini API, and returns the model's reply in Alice's response format.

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
  config/env.ts        # env parsing + validation, single source of config
  routes/alice.ts      # POST /alice   — the Alice webhook
  routes/history.ts    # POST /history/clear
  services/gemini.ts   # Gemini calls, system prompt
  services/history.ts  # all file I/O for conversation history
  schemas/alice.ts     # Zod schemas for incoming Alice payloads
  app.ts               # Fastify instance, routes, error handler
  server.ts            # listen()
data/
  conversations/       # <userId>.json, one file per user
  system-prompt.txt    # loaded at startup
```

`buildApp(deps)` in `app.ts` returns a configured Fastify instance and binds no port; `server.ts` constructs the real services and calls `listen()`. Services are passed in as arguments rather than imported directly, so tests inject stubs instead of mocking modules — keep it that way.

## Rules that shape the code

**File I/O is confined to `services/history.ts`.** Routes, the Gemini service, and everything else go through that service — they never touch `fs` directly. The service owns: reading a user's history, appending a user message, appending an assistant reply, clearing history, creating the file on first message, and persisting after each change.

**History format is deliberately minimal** — a flat JSON array of `{ role: "user" | "assistant", content: string }`. Don't enrich it with timestamps, ids, or metadata unless a feature actually needs them.

**History is trimmed on every write.** The cap comes from an env var (default 20 messages); when exceeded, drop the oldest and keep the most recent. This is what keeps requests inside the context window, bounded in cost, and — most importantly — fast. It is not optional cleanup.

**The full history is sent to Gemini on every request.** The model holds no state between calls, which is why history length is a direct input to the latency budget below.

**A turn is persisted as a pair, after the model answers.** The route builds the request in memory from stored history plus the new message, then writes both messages atomically via `addExchange()` once a reply exists. Appending the user message before the call would leave dangling half-turns in history whenever Gemini fails or times out.

**Latency is the binding constraint.** Alice drops the webhook at ~3 seconds. Four things defend that budget and none are optional:

- **A flash-lite model** (`gemini-3.5-flash-lite`, measured ~750–870 ms). Do not switch models casually — measure first. Model names get retired (`gemini-2.5-flash` now 404s for new keys), and **"thinking" models are unusable here**: reasoning tokens are drawn from `maxOutputTokens`, so at 250 tokens the model spends ~237 thinking and emits a truncated fragment.
- **`thinkingConfig` is omitted unless `GEMINI_THINKING_BUDGET` is set** — flash-lite models reject the field with a 400.
- **`maxOutputTokens` ≈ 250** plus a system prompt demanding two-to-three spoken sentences.
- **A ~2.2s deadline** on the call, with a spoken apology on timeout.

**Startup preflight** (`checkModelAvailable`) verifies the key and model and opens the TLS connection. Without it the first request after a restart pays ~1.3s of handshake and times out. It exits the process on an `auth` or `model` failure — those never self-heal — and only warns on anything transient.

Anything that lengthens replies or history trades directly against this budget.

**Gemini failures return HTTP 200 with a spoken apology**, never a 500 — Alice turns an HTTP error into a generic failure the user can't act on. History stays unchanged on failure.

**Replies are capped at 1024 characters**, truncated at a sentence boundary. Alice rejects longer text outright.

**The system prompt is data, not code.** It is read from the text file at `data/system-prompt.txt` (path configurable via env) at startup. If the file is missing, the app creates it with a default template. Editing the prompt must never require a code change.

**`/alice` is the only conversational route.** No `/chat` or other test endpoints — the route is the Alice webhook contract from the start, so pointing a skill at it requires no rework. Its flow: identify the user from the Alice payload → load history → append the user message → call Gemini with the full history → append the reply → return Alice-shaped JSON.

**The user id is `session.user.user_id`, falling back to `session.application.application_id`** — the account id follows a signed-in user across devices but is absent when they aren't signed in; the device id is always present. It becomes the history filename, so sanitize it first (whitelist or hash): an opaque external string interpolated into a path is a traversal risk.

**Every incoming request is validated with Zod**, and validation failures return JSON through the single shared error handler registered in `app.ts`.

## Configuration

All settings come from `.env` via `config/env.ts`, which parses and validates them once at startup and is the only module reading `process.env`. Invalid config exits at startup naming the bad variable — never a runtime 500 on someone's first request.

The set: Gemini API key, model name, system prompt path, conversations directory, max history messages (20), Gemini deadline ms (2200), max output tokens (250), port, log level.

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
