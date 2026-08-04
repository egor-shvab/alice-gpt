import "dotenv/config";
import { buildApp } from "./app.ts";
import { type Env, loadEnv } from "./config/env.ts";
import { loadSystemPrompt } from "./config/system-prompt.ts";
import { checkModelAvailable, GeminiError, GeminiService } from "./services/gemini.ts";
import { HistoryService } from "./services/history.ts";

const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

let env: Env;
try {
  env = loadEnv();
} catch (error) {
  // The logger needs config that we just failed to read, so stderr it is.
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const systemPrompt = await loadSystemPrompt(env.SYSTEM_PROMPT_PATH);

const history = new HistoryService({
  dir: env.CONVERSATIONS_DIR,
  maxMessages: env.MAX_HISTORY_MESSAGES,
  retentionDays: env.HISTORY_RETENTION_DAYS,
});
await history.init();

const gemini = new GeminiService({
  apiKey: env.GEMINI_API_KEY,
  model: env.GEMINI_MODEL,
  systemPrompt: systemPrompt.prompt,
  maxOutputTokens: env.GEMINI_MAX_OUTPUT_TOKENS,
  timeoutMs: env.GEMINI_TIMEOUT_MS,
  ...(env.GEMINI_THINKING_BUDGET === undefined
    ? {}
    : { thinkingBudget: env.GEMINI_THINKING_BUDGET }),
});

const app = buildApp({ env, history, gemini });

// The services are built before the app, so they get its logger now.
history.logger = app.log;
gemini.logger = app.log;

if (systemPrompt.created) {
  app.log.info({ file: systemPrompt.file }, "created system prompt from the default template");
} else if (systemPrompt.usedDefault) {
  app.log.warn({ file: systemPrompt.file }, "system prompt file is empty; using the default");
}

const preflightStartedAt = Date.now();
try {
  await checkModelAvailable(env.GEMINI_API_KEY, env.GEMINI_MODEL);
  app.log.info(
    { model: env.GEMINI_MODEL, ms: Date.now() - preflightStartedAt },
    "gemini preflight ok",
  );
} catch (error) {
  const kind = error instanceof GeminiError ? error.kind : "unknown";

  // A bad key or a retired model never fixes itself, so fail at boot rather than
  // apologise to every user forever. Anything else may well be transient.
  if (kind === "auth" || kind === "model") {
    app.log.error(
      { err: error, model: env.GEMINI_MODEL },
      "gemini rejected our configuration; refusing to start",
    );
    process.exit(1);
  }

  app.log.warn({ err: error }, "gemini preflight failed; starting anyway");
}

async function purgeIdleConversations(): Promise<void> {
  try {
    await history.purgeIdle();
  } catch (error) {
    app.log.warn({ err: error }, "could not purge idle conversations");
  }
}

await purgeIdleConversations();
// A single process owns the data directory, so an interval is enough; no cron needed.
setInterval(purgeIdleConversations, PURGE_INTERVAL_MS).unref();

let shuttingDown = false;

/**
 * Stops accepting connections and lets in-flight requests finish, so a deploy
 * cannot interrupt a history write midway.
 */
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  app.log.info({ signal }, "shutting down");
  try {
    await app.close();
    process.exit(0);
  } catch (error) {
    app.log.error({ err: error }, "error during shutdown");
    process.exit(1);
  }
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}

try {
  await app.listen({ port: env.PORT, host: "0.0.0.0" });
  app.log.info(
    {
      model: env.GEMINI_MODEL,
      timeoutMs: env.GEMINI_TIMEOUT_MS,
      maxHistoryMessages: env.MAX_HISTORY_MESSAGES,
      retentionDays: env.HISTORY_RETENTION_DAYS,
      conversationsDir: env.CONVERSATIONS_DIR,
    },
    "alice-gpt ready",
  );
} catch (error) {
  app.log.error({ err: error }, "failed to start server");
  process.exit(1);
}
