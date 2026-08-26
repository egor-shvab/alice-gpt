import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { type GeminiStub, stubGemini } from "../test-helpers.ts";
import type { Logger } from "../types.ts";
import {
  DialogService,
  GOODBYE,
  GREETING,
  HELP_TEXT,
  MAX_COMMAND_CHARS,
  normalizeCommand,
  RESET_CONFIRMATION,
  TOO_LONG,
} from "./dialog.ts";
import { GeminiError } from "./gemini.ts";
import { HistoryService } from "./history.ts";

/**
 * The conversation rules, exercised without Fastify and without Alice's payload
 * format — the point of keeping them out of the route.
 */

const silent: Logger = { debug: () => {}, info: () => {}, warn: () => {} };

let dir: string;
let history: HistoryService;

async function makeDialog(gemini: GeminiStub = stubGemini("Ответ модели.")) {
  history = new HistoryService({ dir, maxMessages: 20, retentionDays: 30 });
  await history.init();
  return { dialog: new DialogService({ history, gemini }), gemini };
}

function turn(command: string, options: { userId?: string | null; isNewSession?: boolean } = {}) {
  return {
    userId: options.userId === undefined ? "user-42" : options.userId,
    command,
    isNewSession: options.isNewSession ?? false,
  };
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "alice-gpt-dialog-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("DialogService", () => {
  it("answers a question from the model and reports it as an answer", async () => {
    const { dialog } = await makeDialog(stubGemini("Столица — Москва."));

    const result = await dialog.handleTurn(turn("Какая столица России?"), silent);

    assert.equal(result.text, "Столица — Москва.");
    assert.equal(result.endSession, false);
    assert.equal(result.outcome, "answer");
    assert.equal(result.historyMessages, 0);
    assert.equal(typeof result.geminiMs, "number");
  });

  it("sends the stored history along with the new message", async () => {
    const { dialog, gemini } = await makeDialog();
    await dialog.handleTurn(turn("Меня зовут Егор"), silent);

    await dialog.handleTurn(turn("Как меня зовут?"), silent);

    assert.deepEqual(gemini.calls[1]?.history, [
      { role: "user", content: "Меня зовут Егор" },
      { role: "assistant", content: "Ответ модели." },
    ]);
  });

  describe("utterances that never reach the model", () => {
    it("greets a new session on an empty command", async () => {
      const { dialog, gemini } = await makeDialog();

      const result = await dialog.handleTurn(turn("", { isNewSession: true }), silent);

      assert.equal(result.text, GREETING);
      assert.equal(result.outcome, "greeting");
      assert.equal(gemini.calls.length, 0);
    });

    it("offers help on an empty command mid-session", async () => {
      const { dialog } = await makeDialog();

      const result = await dialog.handleTurn(turn(""), silent);

      assert.equal(result.text, HELP_TEXT);
      assert.equal(result.outcome, "help");
    });

    it("answers a help phrase locally", async () => {
      const { dialog, gemini } = await makeDialog();

      const result = await dialog.handleTurn(turn("Что ты умеешь?"), silent);

      assert.equal(result.text, HELP_TEXT);
      assert.equal(result.outcome, "help");
      assert.equal(gemini.calls.length, 0);
    });

    it("closes the session on an exit phrase", async () => {
      const { dialog } = await makeDialog();

      const result = await dialog.handleTurn(turn("Хватит"), silent);

      assert.equal(result.text, GOODBYE);
      assert.equal(result.endSession, true);
      assert.equal(result.outcome, "exit");
    });

    it("clears history on a reset phrase", async () => {
      const { dialog, gemini } = await makeDialog();
      await dialog.handleTurn(turn("Запомни это"), silent);

      const result = await dialog.handleTurn(turn("Забудь всё!"), silent);

      assert.equal(result.text, RESET_CONFIRMATION);
      assert.equal(result.outcome, "reset");
      assert.deepEqual(await history.get("user-42"), []);
      assert.equal(gemini.calls.length, 1, "the reset phrase must not reach the model");
    });

    it("refuses an oversized command", async () => {
      const { dialog, gemini } = await makeDialog();

      const result = await dialog.handleTurn(turn("а".repeat(MAX_COMMAND_CHARS + 1)), silent);

      assert.equal(result.text, TOO_LONG);
      assert.equal(result.outcome, "too_long");
      assert.equal(gemini.calls.length, 0);
    });
  });

  describe("when the model fails", () => {
    async function failWith(error: Error) {
      const { dialog } = await makeDialog(
        stubGemini(async () => {
          throw error;
        }),
      );
      return dialog.handleTurn(turn("Вопрос"), silent);
    }

    it("apologises and names the failure kind for the logs", async () => {
      const result = await failWith(new GeminiError("timeout", "too slow"));

      assert.match(result.text, /не успел ответить/);
      assert.equal(result.outcome, "apology");
      assert.equal(result.failure, "timeout");
    });

    it("says something different when the topic was refused", async () => {
      const result = await failWith(new GeminiError("blocked", "safety"));

      assert.match(result.text, /эту тему я обсуждать не могу/);
      assert.equal(result.failure, "blocked");
    });

    it("treats a failure that is not a GeminiError as unknown", async () => {
      const result = await failWith(new Error("something else broke"));

      assert.match(result.text, /не могу ответить/);
      assert.equal(result.failure, "unknown");
    });

    it("leaves no dangling user message behind", async () => {
      const { dialog } = await makeDialog(
        stubGemini(async () => {
          throw new GeminiError("timeout", "too slow");
        }),
      );

      await dialog.handleTurn(turn("Вопрос"), silent);

      assert.deepEqual(await history.get("user-42"), []);
    });
  });

  describe("when storage misbehaves", () => {
    it("answers without context if history cannot be read", async () => {
      const { dialog, gemini } = await makeDialog();
      history.get = async () => {
        throw new Error("unreadable");
      };

      const result = await dialog.handleTurn(turn("Вопрос"), silent);

      assert.equal(result.outcome, "answer");
      assert.deepEqual(gemini.calls[0]?.history, []);
    });

    it("still returns the answer if the exchange cannot be saved", async () => {
      const { dialog } = await makeDialog(stubGemini("Ответ есть."));
      history.addExchange = async () => {
        throw new Error("disk full");
      };

      const result = await dialog.handleTurn(turn("Вопрос"), silent);

      assert.equal(result.text, "Ответ есть.");
      assert.equal(result.outcome, "answer");
    });
  });

  describe("a turn with no user id", () => {
    it("is answered, but neither reads nor writes history", async () => {
      const { dialog, gemini } = await makeDialog(stubGemini("Ответ."));
      let touched = false;
      history.get = async () => {
        touched = true;
        return [];
      };
      history.addExchange = async () => {
        touched = true;
        return [];
      };

      const result = await dialog.handleTurn(turn("Привет", { userId: null }), silent);

      assert.equal(result.text, "Ответ.");
      assert.equal(result.outcome, "answer");
      assert.equal(gemini.calls[0]?.history.length, 0);
      assert.equal(touched, false, "an unidentified turn must not touch storage");
    });

    it("accepts a reset phrase without trying to clear anything", async () => {
      const { dialog } = await makeDialog();
      history.clear = async () => {
        throw new Error("must not be called");
      };

      const result = await dialog.handleTurn(turn("Начни заново", { userId: null }), silent);

      assert.equal(result.text, RESET_CONFIRMATION);
    });
  });
});

describe("normalizeCommand", () => {
  it("folds case, ё and punctuation", () => {
    assert.equal(normalizeCommand("Забудь ВСЁ!!!"), "забудь все");
    assert.equal(normalizeCommand("  начни   заново  "), "начни заново");
  });
});
