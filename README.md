# alice-gpt

Backend for a Yandex Alice voice skill. Alice posts to `/alice`, the service loads that user's conversation history, sends it to the Gemini API, and answers in Alice's response format. The assistant has no persona beyond the prompt file and speaks Russian.

No database: history is one JSON file per user under `data/conversations/`. No Docker, no queue, no cache — a single Node process on a single disk.

## Requirements

Node.js 24 or newer. The app runs its TypeScript sources directly in development and compiled JavaScript in production.

## Getting started

```bash
npm install
cp .env.example .env
```

Fill in the two values that have no default:

- `GEMINI_API_KEY` — from Google AI Studio
- `HISTORY_CLEAR_SECRET` — a long random string; it is the only thing protecting `POST /history/clear`

One more is worth setting once the skill exists: `ALICE_SKILL_ID`. The webhook is public and Yandex does not sign its requests, so a matching skill id is the only thing that tells Alice apart from anyone else who finds the URL. Leave it unset while testing locally.

Then:

```bash
npm run dev
```

The server refuses to start on invalid configuration or an unusable API key/model, naming the problem — a failed start beats discovering it on a user's first question.

Try it without Alice:

```bash
curl -s localhost:3000/alice -H 'content-type: application/json' -d '{"session":{"new":true,"user":{"user_id":"local-test"}},"request":{"command":"привет, как тебя зовут"},"version":"1.0"}'
```

## Routes

| Route | Purpose |
|---|---|
| `POST /alice` | The Alice webhook — the only conversational route |
| `POST /history/clear` | Clears one user's history; requires the `x-admin-secret` header |
| `GET /health` | Uptime check |

## Scripts

```bash
npm run dev        # watch mode
npm test           # node:test, no network or API key needed
npm run typecheck  # tsc --noEmit — type stripping does no checking, this does
npm run lint       # biome check .
npm run build      # compile to dist/
npm start          # run dist/
```

## Editing what it says

The persona and all response rules live in `data/system-prompt.txt`, read at startup — edit it and restart, no code change. The skill is meant for private use, so the prompt puts no topics off limits and Gemini's own safety filters are switched off in `src/services/gemini.ts`. Keep answers to two or three spoken sentences: Alice abandons the webhook at about three seconds, and long replies are poor voice UX regardless.

## Documentation

- [DEPLOY.md](DEPLOY.md) — server setup, TLS, systemd, model choice with measured latencies, backups, troubleshooting
- [CLAUDE.md](CLAUDE.md) — architecture and the constraints behind each design decision
