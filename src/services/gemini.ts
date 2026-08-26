import {
  type Content,
  type GenerateContentParameters,
  type GenerateContentResponse,
  GoogleGenAI,
} from "@google/genai";
import type { Logger, Message } from "../types.ts";

export type GeminiFailure =
  | "timeout"
  | "blocked"
  | "auth"
  | "quota"
  | "empty"
  | "model"
  | "unknown";

/** One error type for every model failure, so the route can answer with speech instead of a 500. */
export class GeminiError extends Error {
  readonly kind: GeminiFailure;

  constructor(kind: GeminiFailure, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GeminiError";
    this.kind = kind;
  }
}

/** The single network call, injectable so the failure paths can be tested offline. */
export type GenerateContent = (
  request: GenerateContentParameters,
) => Promise<GenerateContentResponse>;

export interface GeminiServiceOptions {
  apiKey: string;
  model: string;
  systemPrompt: string;
  maxOutputTokens: number;
  timeoutMs: number;
  /** Sent only when defined; flash-lite models reject the field. */
  thinkingBudget?: number;
  logger?: Logger;
  generate?: GenerateContent;
}

/** Model-side reasons that mean "refused", as opposed to "finished" or "ran out of room". */
const BLOCKING_FINISH_REASONS = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"]);

export interface ReplyGenerator {
  reply(history: Message[], userMessage: string): Promise<string>;
}

export class GeminiService implements ReplyGenerator {
  private readonly generate: GenerateContent;
  private readonly model: string;
  private readonly systemPrompt: string;
  private readonly maxOutputTokens: number;
  private readonly timeoutMs: number;
  private readonly thinkingBudget: number | undefined;

  /** Assignable after construction: the app's logger only exists once the app is built. */
  logger: Logger | undefined;

  constructor(options: GeminiServiceOptions) {
    if (options.generate) {
      this.generate = options.generate;
    } else {
      const client = new GoogleGenAI({ apiKey: options.apiKey });
      this.generate = (request) => client.models.generateContent(request);
    }

    this.model = options.model;
    this.systemPrompt = options.systemPrompt;
    this.maxOutputTokens = options.maxOutputTokens;
    this.timeoutMs = options.timeoutMs;
    this.thinkingBudget = options.thinkingBudget;
    this.logger = options.logger;
  }

  /** Sends the whole conversation and returns the reply text. Throws only GeminiError. */
  async reply(history: Message[], userMessage: string): Promise<string> {
    const contents = [...history, { role: "user" as const, content: userMessage }].map(toContent);

    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const startedAt = Date.now();

    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new GeminiError("timeout", `Gemini did not answer within ${this.timeoutMs}ms`));
      }, this.timeoutMs);
    });

    const request = this.generate({
      model: this.model,
      contents,
      config: {
        systemInstruction: this.systemPrompt,
        maxOutputTokens: this.maxOutputTokens,
        abortSignal: controller.signal,
        // Omitted unless configured: flash-lite models reject the field with a 400,
        // and they do not reason before answering anyway.
        ...(this.thinkingBudget === undefined
          ? {}
          : { thinkingConfig: { thinkingBudget: this.thinkingBudget } }),
      },
    });

    // Whichever promise loses the race must not surface as an unhandled rejection.
    request.catch(() => undefined);

    try {
      const response = await Promise.race([request, deadline]);
      const latencyMs = Date.now() - startedAt;

      const blockReason = response.promptFeedback?.blockReason;
      if (blockReason) {
        throw new GeminiError("blocked", `Gemini blocked the prompt: ${blockReason}`);
      }

      const finishReason = String(response.candidates?.[0]?.finishReason ?? "");
      if (BLOCKING_FINISH_REASONS.has(finishReason)) {
        throw new GeminiError("blocked", `Gemini refused to answer: ${finishReason}`);
      }

      const text = response.text?.trim();

      this.logger?.debug(
        {
          latencyMs,
          finishReason,
          promptTokens: response.usageMetadata?.promptTokenCount,
          responseTokens: response.usageMetadata?.candidatesTokenCount,
          historyMessages: history.length,
        },
        "gemini call finished",
      );

      if (!text) {
        throw new GeminiError("empty", `Gemini returned no text (finishReason: ${finishReason})`);
      }

      return text;
    } catch (error) {
      throw toGeminiError(error, controller.signal.aborted, this.timeoutMs);
    } finally {
      clearTimeout(timer);
    }
  }
}

const API_BASE = "https://generativelanguage.googleapis.com/v1beta";

/**
 * Startup check: confirms the key and model are usable, and — just as importantly —
 * opens the TLS connection so the first real question does not pay for the
 * handshake. Cold-start latency alone can exceed Alice's timeout.
 *
 * `fetchImpl` exists so the classification below can be tested without a network
 * or a key, like the rest of the suite.
 */
export async function checkModelAvailable(
  apiKey: string,
  model: string,
  timeoutMs = 5000,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(`${API_BASE}/models/${encodeURIComponent(model)}`, {
      headers: { "x-goog-api-key": apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new GeminiError("unknown", `Could not reach Gemini: ${String(error)}`, { cause: error });
  }

  if (response.ok) return;

  const body = await response.text().catch(() => "");
  throw toGeminiError(
    Object.assign(new Error(body || response.statusText), { status: response.status }),
    false,
    timeoutMs,
  );
}

/** Storage speaks user/assistant; the API speaks user/model. Translate at this boundary only. */
function toContent(message: Message): Content {
  return {
    role: message.role === "assistant" ? "model" : "user",
    parts: [{ text: message.content }],
  };
}

function toGeminiError(error: unknown, aborted: boolean, timeoutMs: number): GeminiError {
  if (error instanceof GeminiError) return error;

  if (aborted) {
    return new GeminiError("timeout", `Gemini did not answer within ${timeoutMs}ms`, {
      cause: error,
    });
  }

  const status = (error as { status?: number } | null)?.status;
  const message = error instanceof Error ? error.message : String(error);

  // A rejected key comes back as 400 API_KEY_INVALID, not 401/403, so match on both.
  const isCredentialFailure =
    status === 401 ||
    status === 403 ||
    /API_KEY_INVALID|API key not valid|PERMISSION_DENIED/i.test(message);

  if (isCredentialFailure) {
    return new GeminiError("auth", `Gemini rejected our credentials: ${message}`, { cause: error });
  }
  if (status === 429 || /RESOURCE_EXHAUSTED/i.test(message)) {
    return new GeminiError("quota", `Gemini quota exhausted: ${message}`, { cause: error });
  }
  // Misconfiguration, not a transient fault: a retired or misspelled model name.
  if (status === 404 || /NOT_FOUND|no longer available|is not found/i.test(message)) {
    return new GeminiError("model", `Gemini model unavailable: ${message}`, { cause: error });
  }

  return new GeminiError("unknown", `Gemini request failed: ${message}`, { cause: error });
}
