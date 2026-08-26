import {
  type Content,
  type GenerateContentParameters,
  type GenerateContentResponse,
  GoogleGenAI,
  HarmBlockThreshold,
  HarmCategory,
  type SafetySetting,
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

/**
 * The skill is private and never faces Yandex certification, so every filter we are
 * allowed to switch off is off: a refusal here costs the user their answer and buys
 * nothing. Google enforces its own floor regardless, which is why the "blocked"
 * failure path still exists. Only the four categories the Gemini API accepts are
 * sent — civic integrity is retired and the image ones are Vertex-only.
 */
const SAFETY_SETTINGS: SafetySetting[] = [
  HarmCategory.HARM_CATEGORY_HARASSMENT,
  HarmCategory.HARM_CATEGORY_HATE_SPEECH,
  HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
  HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
].map((category) => ({ category, threshold: HarmBlockThreshold.OFF }));

export interface ReplyGenerator {
  /** `timeoutMs` overrides the configured deadline when the turn has less budget left. */
  reply(history: Message[], userMessage: string, timeoutMs?: number): Promise<string>;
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
  async reply(history: Message[], userMessage: string, budgetMs?: number): Promise<string> {
    const contents = [...history, { role: "user" as const, content: userMessage }].map(toContent);
    const startedAt = Date.now();

    // What the turn has left can only shorten this call's deadline, never extend it.
    const timeoutMs = budgetMs === undefined ? this.timeoutMs : Math.min(this.timeoutMs, budgetMs);

    const response = await this.call(contents, this.maxOutputTokens, timeoutMs);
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
  }

  /**
   * Startup check: confirms the key and model are usable and warms the connection,
   * so the first real question does not pay for the handshake — cold-start latency
   * alone can exceed Alice's timeout.
   *
   * It issues a real (tiny) generation rather than reading model metadata, and it
   * goes through the same client the real calls use. A metadata read over a
   * separate transport left the first `generateContent` after a restart measurably
   * cold: 2216ms and a timeout, against 779ms for the very next one.
   */
  async warmUp(timeoutMs: number = WARMUP_TIMEOUT_MS): Promise<void> {
    // The answer is irrelevant. Even an empty one, or one cut off by the token cap,
    // proves what preflight is actually asking: key, model and connection all work.
    await this.call([{ role: "user", parts: [{ text: "ping" }] }], WARMUP_MAX_TOKENS, timeoutMs);
  }

  /** One request against a hard deadline. Every failure leaves here as a GeminiError. */
  private async call(
    contents: Content[],
    maxOutputTokens: number,
    timeoutMs: number,
  ): Promise<GenerateContentResponse> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;

    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new GeminiError("timeout", `Gemini did not answer within ${timeoutMs}ms`));
      }, timeoutMs);
    });

    const request = this.generate({
      model: this.model,
      contents,
      config: {
        systemInstruction: this.systemPrompt,
        maxOutputTokens,
        abortSignal: controller.signal,
        safetySettings: SAFETY_SETTINGS,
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
      return await Promise.race([request, deadline]);
    } catch (error) {
      throw toGeminiError(error, controller.signal.aborted, timeoutMs);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Startup is not latency-critical, so preflight gets a far longer deadline than a turn. */
const WARMUP_TIMEOUT_MS = 5000;
const WARMUP_MAX_TOKENS = 8;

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
