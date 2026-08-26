import type { Logger } from "../types.ts";
import { GeminiError, type GeminiFailure, type ReplyGenerator } from "./gemini.ts";
import type { HistoryService } from "./history.ts";

/**
 * What the assistant does with a turn, and everything it says. Deliberately knows
 * nothing about HTTP or Alice's payload format: those follow Yandex's contract,
 * while this follows what we want Мимир to be, and the two change for entirely
 * different reasons.
 */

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

/** How the turn was resolved. Logged on every request, so an apology rate is visible. */
export type TurnOutcome =
  | "greeting"
  | "help"
  | "reset"
  | "exit"
  | "too_long"
  | "answer"
  | "apology";

export interface Turn {
  /** Null when Alice sent no identifier: the turn is answered, but without memory. */
  userId: string | null;
  command: string;
  isNewSession: boolean;
}

export interface TurnResult {
  text: string;
  endSession: boolean;
  outcome: TurnOutcome;
  /** Present only when the model was actually called. */
  geminiMs?: number;
  historyMessages?: number;
  /** Present only when the outcome is an apology. */
  failure?: GeminiFailure;
}

export interface DialogServiceOptions {
  history: HistoryService;
  gemini: ReplyGenerator;
}

export class DialogService {
  private readonly history: HistoryService;
  private readonly gemini: ReplyGenerator;

  constructor(options: DialogServiceOptions) {
    this.history = options.history;
    this.gemini = options.gemini;
  }

  /**
   * Resolves one turn. The logger is passed per call rather than held on the
   * service, so the request-scoped one is used and the service stays stateless.
   */
  async handleTurn(turn: Turn, log: Logger): Promise<TurnResult> {
    const command = turn.command.trim();
    const normalized = normalizeCommand(command);

    // Skill launch: Alice sends an empty command, and there is nothing to ask the model.
    if (command.length === 0) {
      return turn.isNewSession
        ? { text: GREETING, endSession: false, outcome: "greeting" }
        : { text: HELP_TEXT, endSession: false, outcome: "help" };
    }

    if (EXIT_PHRASES.has(normalized)) {
      return { text: GOODBYE, endSession: true, outcome: "exit" };
    }

    if (HELP_PHRASES.has(normalized)) {
      return { text: HELP_TEXT, endSession: false, outcome: "help" };
    }

    if (RESET_PHRASES.has(normalized)) {
      try {
        if (turn.userId !== null) await this.history.clear(turn.userId);
      } catch (error) {
        log.warn({ err: error }, "could not clear history");
      }
      return { text: RESET_CONFIRMATION, endSession: false, outcome: "reset" };
    }

    if (command.length > MAX_COMMAND_CHARS) {
      return { text: TOO_LONG, endSession: false, outcome: "too_long" };
    }

    const history = await this.load(turn.userId, log);
    const startedAt = Date.now();

    let answer: string;
    try {
      answer = await this.gemini.reply(history, command);
    } catch (error) {
      const failure = error instanceof GeminiError ? error.kind : "unknown";
      log.warn({ err: error, failure }, "gemini call failed");

      return {
        text: apologyFor(error),
        endSession: false,
        outcome: "apology",
        geminiMs: Date.now() - startedAt,
        historyMessages: history.length,
        failure,
      };
    }

    const geminiMs = Date.now() - startedAt;

    if (turn.userId !== null) {
      try {
        await this.history.addExchange(turn.userId, command, answer);
      } catch (error) {
        // Losing the transcript is better than withholding an answer we already have.
        log.warn({ err: error }, "could not persist exchange");
      }
    }

    return {
      text: answer,
      endSession: false,
      outcome: "answer",
      geminiMs,
      historyMessages: history.length,
    };
  }

  /** A history we cannot read costs context; it should not cost the user an answer. */
  private async load(userId: string | null, log: Logger) {
    if (userId === null) return [];

    try {
      return await this.history.get(userId);
    } catch (error) {
      log.warn({ err: error }, "could not read history; answering without context");
      return [];
    }
  }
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
