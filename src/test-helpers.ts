import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.ts";
import { type Env, loadEnv } from "./config/env.ts";
import type { ReplyGenerator } from "./services/gemini.ts";
import { HistoryService } from "./services/history.ts";
import type { Message } from "./types.ts";

/** A valid config for tests. Logging is silenced so test output stays readable. */
export function testEnv(overrides: Record<string, string> = {}): Env {
  return loadEnv({
    GEMINI_API_KEY: "test-key",
    HISTORY_CLEAR_SECRET: "test-secret",
    LOG_LEVEL: "silent",
    NODE_ENV: "test",
    ...overrides,
  });
}

export interface GeminiStub extends ReplyGenerator {
  calls: Array<{ history: Message[]; message: string }>;
}

/** Stands in for the model: either a canned reply or a function, plus a call log. */
export function stubGemini(
  behaviour: string | ((history: Message[], message: string) => Promise<string>),
): GeminiStub {
  const calls: Array<{ history: Message[]; message: string }> = [];

  return {
    calls,
    async reply(history, message) {
      calls.push({ history, message });
      return typeof behaviour === "string" ? behaviour : behaviour(history, message);
    },
  };
}

export interface TestApp {
  app: FastifyInstance;
  history: HistoryService;
  gemini: GeminiStub;
  dir: string;
  /** Everything the app logged, when `captureLogs` was requested. */
  logs: () => string;
  cleanup: () => Promise<void>;
}

export async function buildTestApp(
  options: { gemini?: GeminiStub; env?: Env; maxMessages?: number; captureLogs?: boolean } = {},
): Promise<TestApp> {
  const dir = await mkdtemp(path.join(tmpdir(), "alice-gpt-app-"));
  const env = options.env ?? testEnv(options.captureLogs ? { LOG_LEVEL: "trace" } : {});

  const history = new HistoryService({
    dir,
    maxMessages: options.maxMessages ?? env.MAX_HISTORY_MESSAGES,
    retentionDays: env.HISTORY_RETENTION_DAYS,
  });
  await history.init();

  const gemini = options.gemini ?? stubGemini("Ответ модели.");

  const captured: string[] = [];
  const logStream = new Writable({
    write(chunk, _encoding, callback) {
      captured.push(String(chunk));
      callback();
    },
  });

  const app = buildApp({
    env,
    history,
    gemini,
    ...(options.captureLogs ? { logStream } : {}),
  });
  history.logger = app.log;

  return {
    app,
    history,
    gemini,
    dir,
    logs: () => captured.join(""),
    cleanup: async () => {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** A minimal but realistic Alice webhook payload. */
export function aliceRequest(
  command: string,
  options: { userId?: string; applicationId?: string; isNew?: boolean } = {},
): Record<string, unknown> {
  const session: Record<string, unknown> = {
    session_id: "session-1",
    message_id: 0,
    skill_id: "skill-1",
    new: options.isNew ?? false,
    application: { application_id: options.applicationId ?? "device-1" },
  };

  if (options.userId) session.user = { user_id: options.userId };

  return {
    meta: { locale: "ru-RU", timezone: "Europe/Moscow", client_id: "ru.yandex.searchplugin/1" },
    session,
    request: {
      type: "SimpleUtterance",
      command: command.toLowerCase(),
      original_utterance: command,
      markup: { dangerous_context: false },
      nlu: { tokens: [], entities: [], intents: {} },
    },
    state: {},
    version: "1.0",
  };
}
