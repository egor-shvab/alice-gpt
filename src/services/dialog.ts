import type { Logger } from "../types.ts";
import { GeminiError, type GeminiFailure, type ReplyGenerator } from "./gemini.ts";
import type { HistoryService } from "./history.ts";

/**
 * What the assistant does with a turn, and everything it says. Deliberately knows
 * nothing about HTTP or Alice's payload format: those follow Yandex's contract,
 * while this follows what we want the assistant to be, and the two change for
 * entirely different reasons.
 */

/** Spoken commands are short; anything longer is a mistake or abuse, so we never forward it. */
export const MAX_COMMAND_CHARS = 1500;

/** Below this there is no point starting a model call; apologise while we still can. */
const MIN_MODEL_BUDGET_MS = 250;

export const GREETING =
  "Здравствуйте! Спросите меня о чём угодно, и я постараюсь коротко ответить.";

export const HELP_TEXT =
  "Я голосовой ассистент на основе нейросети. Отвечаю на любые вопросы и помню, о чём мы " +
  "говорили. Просто спросите что-нибудь. " +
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
  /** Epoch ms by which we must be answering, or Alice cuts us off and speaks for us. */
  deadlineAt: number;
  /** Technical failures so far in this session, carried in Alice's own session state. */
  consecutiveFailures: number;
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
  /** The streak to carry into the next turn: reset by an answer, untouched otherwise. */
  consecutiveFailures: number;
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
    // Anything that is not a fresh answer leaves the streak exactly as it was, so
    // asking for help between two failures does not disguise them as unrelated.
    const carried = turn.consecutiveFailures;

    // Skill launch: Alice sends an empty command, and there is nothing to ask the model.
    if (command.length === 0) {
      return turn.isNewSession
        ? { text: GREETING, endSession: false, outcome: "greeting", consecutiveFailures: carried }
        : { text: HELP_TEXT, endSession: false, outcome: "help", consecutiveFailures: carried };
    }

    if (EXIT_PHRASES.has(normalized)) {
      return { text: GOODBYE, endSession: true, outcome: "exit", consecutiveFailures: carried };
    }

    if (HELP_PHRASES.has(normalized)) {
      return { text: HELP_TEXT, endSession: false, outcome: "help", consecutiveFailures: carried };
    }

    if (RESET_PHRASES.has(normalized)) {
      try {
        if (turn.userId !== null) await this.history.clear(turn.userId);
      } catch (error) {
        log.warn({ err: error }, "could not clear history");
      }
      return {
        text: RESET_CONFIRMATION,
        endSession: false,
        outcome: "reset",
        consecutiveFailures: carried,
      };
    }

    if (command.length > MAX_COMMAND_CHARS) {
      return {
        text: TOO_LONG,
        endSession: false,
        outcome: "too_long",
        consecutiveFailures: carried,
      };
    }

    const history = await this.load(turn.userId, log);
    const startedAt = Date.now();

    // Loading history happens before the model timer starts, so on a slow disk the
    // two could add up past Alice's cutoff — and then she speaks for us with a
    // generic failure instead of our own apology. Give the model whatever is left,
    // and if nothing is, do not call it at all.
    const budgetMs = turn.deadlineAt - startedAt;
    if (budgetMs < MIN_MODEL_BUDGET_MS) {
      log.warn({ budgetMs }, "turn budget spent before the model call");

      return {
        text: apologyFor(new GeminiError("timeout", "no budget left"), carried + 1),
        endSession: false,
        outcome: "apology",
        geminiMs: 0,
        historyMessages: history.length,
        failure: "timeout",
        consecutiveFailures: carried + 1,
      };
    }

    let answer: string;
    try {
      answer = await this.gemini.reply(history, command, budgetMs);
    } catch (error) {
      const failure = error instanceof GeminiError ? error.kind : "unknown";
      log.warn({ err: error, failure }, "gemini call failed");

      const streak = isMalfunction(failure) ? carried + 1 : carried;

      return {
        text: apologyFor(error, streak),
        endSession: false,
        outcome: "apology",
        geminiMs: Date.now() - startedAt,
        historyMessages: history.length,
        failure,
        consecutiveFailures: streak,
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
      consecutiveFailures: 0,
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

/**
 * A refusal is not a malfunction: the user asked something Google's filters will
 * not pass, and repeating the question is a perfectly reasonable thing for them to
 * do. Only genuine breakage counts towards the streak below.
 */
function isMalfunction(failure: GeminiFailure): boolean {
  return failure !== "blocked";
}

/**
 * What the user hears when something breaks. Hearing the identical sentence three
 * times running is what makes a voice assistant feel dead, so the wording escalates
 * with the streak — while the microphone stays open at every level, because the
 * person, not us, decides when to give up.
 */
function apologyFor(error: unknown, streak: number): string {
  const kind = error instanceof GeminiError ? error.kind : "unknown";

  if (kind === "blocked") {
    return "Извините, на этот вопрос ответ не прошёл. Попробуйте спросить по-другому.";
  }

  if (streak >= 3) {
    return "Похоже, у меня сейчас неполадки. Давайте вернёмся к этому чуть позже — я пока не могу ответить.";
  }

  if (streak === 2) {
    return kind === "timeout"
      ? "Опять не успел, извините. Кажется, я сейчас думаю слишком медленно."
      : "У меня снова не получилось ответить. Извините.";
  }

  switch (kind) {
    case "timeout":
      return "Я задумался и не успел ответить. Повторите, пожалуйста, вопрос.";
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
