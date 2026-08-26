import type { FastifyInstance } from "fastify";
import {
  AliceRequestSchema,
  type AliceResponse,
  resolveFailureStreak,
  resolveUserId,
} from "../schemas/alice.ts";
import type { DialogService } from "../services/dialog.ts";

/** Alice refuses a reply longer than this. */
export const MAX_RESPONSE_CHARS = 1024;

export interface AliceRouteDeps {
  dialog: DialogService;
  /** How long a whole turn may take before Alice gives up on us. */
  turnDeadlineMs: number;
  /** When configured, only Alice's own skill may call this route. */
  skillId?: string | undefined;
}

/**
 * The Alice webhook, and nothing else: parse the payload, identify the caller,
 * hand the turn to the dialog service, and shape what comes back for Alice.
 * What the assistant actually says lives in services/dialog.ts.
 */
export function registerAliceRoute(app: FastifyInstance, deps: AliceRouteDeps): void {
  app.post("/alice", async (request, reply): Promise<AliceResponse | undefined> => {
    const deadlineAt = Date.now() + deps.turnDeadlineMs;

    const parsed = AliceRequestSchema.safeParse(request.body);
    if (!parsed.success) throw parsed.error;

    const { session, request: aliceRequest, version } = parsed.data;

    // Yandex does not sign its webhooks, so a matching skill id is the only
    // evidence that a request came from our skill rather than from a stranger
    // who found the URL. Checked before any history or model work happens.
    if (deps.skillId !== undefined && session.skill_id !== deps.skillId) {
      request.log.warn({ ip: request.ip }, "rejected webhook with an unexpected skill id");
      reply.code(403).send({ error: "forbidden", message: "Unexpected skill id" });
      return undefined;
    }

    const userId = resolveUserId(session);

    // Ids only, never content: this ties every line of the turn back to a real
    // device session, which Fastify's per-process reqId counter cannot do.
    const log = request.log.child({
      sessionId: session.session_id,
      messageId: session.message_id,
      userId,
    });

    const result = await deps.dialog.handleTurn(
      {
        userId,
        command: aliceRequest?.command ?? aliceRequest?.original_utterance ?? "",
        isNewSession: session.new ?? false,
        deadlineAt,
        consecutiveFailures: resolveFailureStreak(parsed.data.state),
      },
      log,
    );

    log.info(
      {
        outcome: result.outcome,
        failure: result.failure,
        geminiMs: result.geminiMs,
        historyMessages: result.historyMessages,
      },
      "turn handled",
    );

    return {
      response: { text: truncateForSpeech(result.text), end_session: result.endSession },
      // Alice hands this back on the next turn, which is what lets the apology
      // escalate without us keeping any per-session state in memory.
      session_state: { failures: result.consecutiveFailures },
      version,
    };
  });
}

/** Keeps a reply inside Alice's limit, preferring to end on a finished sentence. */
export function truncateForSpeech(text: string, limit: number = MAX_RESPONSE_CHARS): string {
  if (text.length <= limit) return text;

  const clipped = text.slice(0, limit);

  const lastSentenceEnd = Math.max(
    clipped.lastIndexOf("."),
    clipped.lastIndexOf("!"),
    clipped.lastIndexOf("?"),
    clipped.lastIndexOf("…"),
  );

  // Only honour a sentence break that keeps most of the reply; otherwise cut on a word.
  if (lastSentenceEnd >= limit * 0.5) {
    return clipped.slice(0, lastSentenceEnd + 1).trim();
  }

  const lastSpace = clipped.lastIndexOf(" ");
  const cut = lastSpace > 0 ? clipped.slice(0, lastSpace) : clipped.slice(0, limit - 1);

  return `${cut.trim()}…`;
}
