import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { HistoryService } from "../services/history.ts";

export const ADMIN_SECRET_HEADER = "x-admin-secret";

const ClearRequestSchema = z.object({
  user_id: z.string().min(1),
});

export interface HistoryRouteDeps {
  history: HistoryService;
  clearSecret: string;
}

/**
 * Operational counterpart to the spoken reset phrase: an HTTP route is not
 * reachable from inside a voice session, so both exist.
 */
export function registerHistoryRoutes(app: FastifyInstance, deps: HistoryRouteDeps): void {
  app.post("/history/clear", async (request, reply) => {
    // Authorise before parsing, so an unauthenticated caller learns nothing.
    const provided = request.headers[ADMIN_SECRET_HEADER];
    if (typeof provided !== "string" || !secretsMatch(provided, deps.clearSecret)) {
      request.log.warn({ ip: request.ip }, "rejected unauthorised history clear");
      return reply.code(401).send({ error: "unauthorized", message: "Invalid or missing secret" });
    }

    const parsed = ClearRequestSchema.safeParse(request.body);
    if (!parsed.success) throw parsed.error;

    await deps.history.clear(parsed.data.user_id);
    request.log.info({ userId: parsed.data.user_id }, "history cleared");

    return { cleared: true, user_id: parsed.data.user_id };
  });
}

/** Constant-time comparison so the endpoint cannot be probed byte by byte. */
function secretsMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");

  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
