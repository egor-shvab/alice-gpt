import type { FastifyInstance } from "fastify";
import { AliceRequestSchema, type AliceResponse, resolveUserId } from "../schemas/alice.ts";
import type { ReplyGenerator } from "../services/gemini.ts";
import { GeminiError } from "../services/gemini.ts";
import type { HistoryService } from "../services/history.ts";

/** Alice refuses a reply longer than this. */
export const MAX_RESPONSE_CHARS = 1024;

/** Spoken commands are short; anything longer is a mistake or abuse, so we never forward it. */
export const MAX_COMMAND_CHARS = 1500;

export const GREETING =
  "Здравствуйте! Меня зовут Мимир. Спросите меня о чём угодно, и я постараюсь коротко ответить.";

export const HELP_TEXT =
  "Я Мимир. Отвечаю на любые вопросы и помню, о чём мы говорили. Просто спросите что-нибудь. " +
  "Чтобы начать разговор с чистого листа, скажите «начни заново», а чтобы выйти — «хватит».";

export const GOODBYE = "До свидания! Обращайтесь, если что-то понадобится.";

export const RESET_CONFIRMATION = "Хорошо, я забыл наш разговор. О чём поговорим теперь?";

export const TOO_LONG = "Вопрос слишком длинный. Попробуйте спросить короче.";

const RESET_PHRASES = new Set([
  "начни заново",
  "начнем заново",
  "начать заново",
  "начни сначала",
  "давай сначала",
  "забудь все",
  "забудь наш разговор",
  "очисти историю",
  "сбрось историю",
  "сброс",
  "новый разговор",
]);

const HELP_PHRASES = new Set([
  "помощь",
  "справка",
  "что ты умеешь",
  "что ты можешь",
  "что ты умеешь делать",
  "помоги",
]);

const EXIT_PHRASES = new Set([
  "хватит",
  "выход",
  "выйти",
  "стоп",
  "закончить",
  "до свидания",
  "пока",
]);

export interface AliceRouteDeps {
  history: HistoryService;
  gemini: ReplyGenerator;
}

export function registerAliceRoute(app: FastifyInstance, deps: AliceRouteDeps): void {
  app.post("/alice", async (request): Promise<AliceResponse> => {
    const parsed = AliceRequestSchema.safeParse(request.body);
    if (!parsed.success) throw parsed.error;

    const { session, request: aliceRequest, version } = parsed.data;
    const userId = resolveUserId(session);
    const command = (aliceRequest?.command ?? aliceRequest?.original_utterance ?? "").trim();
    const normalized = normalizeCommand(command);

    // Skill launch: Alice sends an empty command, and there is nothing to ask the model.
    if (command.length === 0) {
      return speak(session.new ? GREETING : HELP_TEXT, version);
    }

    if (EXIT_PHRASES.has(normalized)) {
      return speak(GOODBYE, version, true);
    }

    if (HELP_PHRASES.has(normalized)) {
      return speak(HELP_TEXT, version);
    }

    if (RESET_PHRASES.has(normalized)) {
      try {
        await deps.history.clear(userId);
      } catch (error) {
        request.log.warn({ err: error, userId }, "could not clear history");
      }
      return speak(RESET_CONFIRMATION, version);
    }

    if (command.length > MAX_COMMAND_CHARS) {
      return speak(TOO_LONG, version);
    }

    // A history we cannot read costs context; it should not cost the user an answer.
    let history: Awaited<ReturnType<HistoryService["get"]>> = [];
    try {
      history = await deps.history.get(userId);
    } catch (error) {
      request.log.warn({ err: error, userId }, "could not read history; answering without context");
    }

    let answer: string;
    try {
      answer = await deps.gemini.reply(history, command);
    } catch (error) {
      request.log.warn({ err: error, userId }, "gemini call failed");
      // Always HTTP 200: Alice turns an error status into an unhelpful generic failure.
      return speak(apologyFor(error), version);
    }

    try {
      await deps.history.addExchange(userId, command, answer);
    } catch (error) {
      // Losing the transcript is better than withholding an answer we already have.
      request.log.warn({ err: error, userId }, "could not persist exchange");
    }

    return speak(answer, version);
  });
}

function speak(text: string, version: string, endSession = false): AliceResponse {
  return {
    response: { text: truncateForSpeech(text), end_session: endSession },
    version,
  };
}

function apologyFor(error: unknown): string {
  if (!(error instanceof GeminiError)) {
    return "Извините, сейчас я не могу ответить. Попробуйте, пожалуйста, чуть позже.";
  }

  switch (error.kind) {
    case "timeout":
      return "Я задумался и не успел ответить. Повторите, пожалуйста, вопрос.";
    case "blocked":
      return "Извините, эту тему я обсуждать не могу. Спросите меня о чём-нибудь другом.";
    case "empty":
      return "У меня не получилось ответить. Попробуйте спросить по-другому.";
    default:
      return "Извините, сейчас я не могу ответить. Попробуйте, пожалуйста, чуть позже.";
  }
}

/** Lowercases, folds ё to е, and strips punctuation so phrase matching is forgiving. */
export function normalizeCommand(command: string): string {
  return command
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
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
