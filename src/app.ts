import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import type { Env } from "./config/env.ts";
import { registerAliceRoute } from "./routes/alice.ts";
import { registerHistoryRoutes } from "./routes/history.ts";
import { DialogService } from "./services/dialog.ts";
import type { ReplyGenerator } from "./services/gemini.ts";
import type { HistoryService } from "./services/history.ts";

/** Services are passed in rather than imported, so tests can inject stubs. */
export interface AppDeps {
  env: Env;
  history: HistoryService;
  gemini: ReplyGenerator;
  /** Redirects log output; used by tests that assert on what we do and do not log. */
  logStream?: NodeJS.WritableStream;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({
    logger: {
      level: deps.env.LOG_LEVEL,
      ...(deps.logStream ? { stream: deps.logStream } : {}),
    },
    // Alice payloads are a few KB at most; anything larger is a mistake or abuse.
    bodyLimit: 64 * 1024,
  });

  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      error: "not_found",
      message: `Route ${request.method} ${request.url} not found`,
    });
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof ZodError) {
      reply.code(400).send({
        error: "validation_error",
        issues: error.issues.map((issue) => ({
          path: issue.path.join(".") || "(root)",
          message: issue.message,
        })),
      });
      return;
    }

    const status = error.statusCode ?? 500;

    // Anything 5xx is our bug: log it in full, tell the caller nothing specific.
    if (status >= 500) {
      request.log.error({ err: error }, "request failed");
      reply.code(500).send({ error: "internal_error", message: "Internal Server Error" });
      return;
    }

    request.log.warn({ err: error }, "request rejected");
    reply.code(status).send({ error: "bad_request", message: error.message });
  });

  app.get("/health", () => ({ status: "ok" }));

  const dialog = new DialogService({ history: deps.history, gemini: deps.gemini });

  registerAliceRoute(app, {
    dialog,
    turnDeadlineMs: deps.env.TURN_DEADLINE_MS,
    skillId: deps.env.ALICE_SKILL_ID,
  });
  registerHistoryRoutes(app, {
    history: deps.history,
    clearSecret: deps.env.HISTORY_CLEAR_SECRET,
  });

  return app;
}
