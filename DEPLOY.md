# Deploying alice-gpt

A single Node process on one server with a persistent disk, behind Caddy for TLS.

The design is deliberately stateful: all conversation history is JSON files in `data/conversations/`. That rules out serverless platforms and horizontal scaling — a second instance would not see the first one's history. One process, one disk.

## Check this before provisioning anything

**The Gemini API is not available from every region — notably not from Russia.** Hosting inside Yandex Cloud is therefore likely a dead end for the outbound call, even though it would be closest to Alice.

From a candidate server, before anything else:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -H "x-goog-api-key: $GEMINI_API_KEY" https://generativelanguage.googleapis.com/v1beta/models
```

`200` means you are fine. `403` with a location message means pick another region. Northern or central Europe (Finland, Netherlands, Frankfurt) satisfies both constraints: Gemini works, and round-trip to Moscow is roughly 30–50 ms — which matters, because Alice abandons the webhook at about 3 seconds and that budget is shared with the model call.

## Choosing the model

`GEMINI_MODEL` defaults to `gemini-3.5-flash-lite`. That is not arbitrary — measured against a real Russian question with this app's exact configuration:

| Model | Latency | Notes |
|---|---|---|
| `gemini-3.1-flash-lite` | 705–716 ms | fastest; one 6.2 s outlier observed |
| **`gemini-3.5-flash-lite`** | **741–866 ms** | the default |
| `gemini-flash-lite-latest` | 809–862 ms | floating alias — changes under you |
| `gemini-3.6-flash`, `gemini-3.5-flash` | 1.8–2.2 s | thinking models, see below |

Two traps before you change it:

**Thinking models do not work here.** Reasoning tokens come out of `GEMINI_MAX_OUTPUT_TOKENS`. At 250 tokens, `gemini-3.6-flash` spent 237 on thinking and emitted 8 — a truncated fragment, not an answer. If you must use one, set `GEMINI_THINKING_BUDGET=0` *and* raise the token cap substantially, then re-measure against the 3-second budget.

**Flash-lite models reject `thinkingConfig` outright** with a 400. Leave `GEMINI_THINKING_BUDGET` unset for them; the app omits the field entirely when it is not configured.

**Model names get retired.** `gemini-2.5-flash` returns 404 for new keys. `ListModels` still advertises it, so the list is not proof — the app's startup preflight is. It requests the configured model at boot and **refuses to start** on a bad key or missing model, naming it in the log. That same call opens the TLS connection, without which the first question after a restart pays ~1.3 s of handshake and times out.

To see what your key can use:

```bash
curl -s -H "x-goog-api-key: $GEMINI_API_KEY" https://generativelanguage.googleapis.com/v1beta/models | grep '"name"'
```

## Requirements

- Node.js 24 or newer (the app runs TypeScript sources directly in development and compiled JS in production)
- Caddy 2
- A domain name pointing at the server, and ports 80 and 443 open — Let's Encrypt needs both

## Install

```bash
sudo useradd --system --home /opt/alice-gpt --shell /usr/sbin/nologin alice-gpt
sudo mkdir -p /opt/alice-gpt && sudo chown alice-gpt:alice-gpt /opt/alice-gpt
```

Copy the project to `/opt/alice-gpt`, then build:

```bash
cd /opt/alice-gpt && npm ci && npm run build
```

Create `/opt/alice-gpt/.env` from `.env.example`. The two values with no safe default:

- `GEMINI_API_KEY` — from Google AI Studio
- `HISTORY_CLEAR_SECRET` — a long random string; it is the only thing protecting `POST /history/clear`

Lock it down, since it holds credentials:

```bash
sudo chown alice-gpt:alice-gpt /opt/alice-gpt/.env && sudo chmod 600 /opt/alice-gpt/.env
```

The app refuses to start if configuration is missing or invalid, naming the offending variable. A failed start is the intended outcome — it beats discovering the problem on a user's first question.

## Run

```bash
sudo cp deploy/alice-gpt.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now alice-gpt
curl -s localhost:3000/health
```

Then TLS: put `deploy/Caddyfile` at `/etc/caddy/Caddyfile`, replace `alice.example.com` with the real hostname, and reload:

```bash
sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

Confirm from outside the server that `https://your-host/health` answers.

## Connect the skill

In the [Yandex Dialogs console](https://dialogs.yandex.ru/developer), create a skill, set **Backend** to your `https://your-host/alice`, and save. Test in the console, then **test on a real device** — device behaviour differs from the console, particularly around session and microphone handling.

For certification the skill already answers "помощь" and "что ты умеешь" locally, and closes on "хватит".

## Operating it

**Back up `data/conversations/`.** It is the entire application state, it lives on one disk, and there is no replica. A nightly copy off the box is enough:

```bash
0 4 * * * tar czf /var/backups/alice-gpt-$(date +\%F).tar.gz -C /opt/alice-gpt data
```

**Logs** go to the journal (`journalctl -u alice-gpt -f`) as JSON. Conversation content and the API key are deliberately never logged; keep it that way if you add logging. Set `LOG_LEVEL=debug` to see per-call model latency and token counts — the numbers that tell you whether you are living inside Alice's timeout.

**Retention** is automatic: conversations untouched for `HISTORY_RETENTION_DAYS` (default 30) are deleted at startup and once every 24 hours.

**Clearing one user** by hand:

```bash
curl -X POST https://your-host/history/clear -H "x-admin-secret: $HISTORY_CLEAR_SECRET" -H 'content-type: application/json' -d '{"user_id":"..."}'
```

**Updating:** `git pull && npm ci && npm run build && sudo systemctl restart alice-gpt`. Restart is safe — the service drains in-flight requests on SIGTERM before exiting, so no history write is cut in half.

## If something is wrong

**Alice says the skill is not responding.** Almost always latency. Check `journalctl -u alice-gpt | grep latencyMs`. If calls approach `GEMINI_TIMEOUT_MS`, lower `GEMINI_MAX_OUTPUT_TOKENS`, shorten `MAX_HISTORY_MESSAGES` (every stored message is re-sent on every request), or move to a faster model.

**Every answer is an apology.** The model call is failing. `journalctl -u alice-gpt | grep GeminiError` names the reason: `auth` is a bad or region-blocked key, `model` is a retired or misspelled model name, `quota` is exhausted limits, `blocked` is a refusal by Google's own filters on that particular question — our `safetySettings` are already at `OFF`, so there is nothing left to loosen. `auth` and `model` stop the service from starting at all, so if it is running, look at the others first.

**Only the first question after a restart fails.** The preflight is not completing. Check for `gemini preflight ok` in the log at startup; if it is missing or warns, the connection was never warmed and the first request pays the TLS handshake.

**Answers work but nothing is remembered.** Check that `data/conversations/` is writable by the service user, and that `ReadWritePaths` in the unit file still matches where the data actually lives.
