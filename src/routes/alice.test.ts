import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { describe, it } from "node:test";
import { GOODBYE, GREETING, HELP_TEXT, RESET_CONFIRMATION, TOO_LONG } from "../services/dialog.ts";
import { GeminiError } from "../services/gemini.ts";
import { aliceRequest, buildTestApp, stubGemini, testEnv } from "../test-helpers.ts";
import { MAX_RESPONSE_CHARS, truncateForSpeech } from "./alice.ts";

function post(app: Awaited<ReturnType<typeof buildTestApp>>["app"], payload: unknown) {
  return app.inject({ method: "POST", url: "/alice", payload: payload as object });
}

describe("POST /alice", () => {
  it("answers in the shape Alice expects", async () => {
    const { app, cleanup } = await buildTestApp({ gemini: stubGemini("Москва — столица России.") });

    const response = await post(app, aliceRequest("Какая столица России?"));

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), {
      response: { text: "Москва — столица России.", end_session: false },
      session_state: { failures: 0 },
      version: "1.0",
    });
    await cleanup();
  });

  describe("session state", () => {
    it("reports a failure streak back to Alice, who returns it next turn", async () => {
      const { app, cleanup } = await buildTestApp({
        gemini: stubGemini(async () => {
          throw new GeminiError("timeout", "too slow");
        }),
      });

      const first = await post(app, aliceRequest("Вопрос"));
      assert.deepEqual(first.json().session_state, { failures: 1 });

      // Alice echoes state back verbatim; simulate that for the second turn.
      const payload = aliceRequest("Вопрос");
      payload.state = { session: { failures: 1 } };
      const second = await post(app, payload);

      assert.deepEqual(second.json().session_state, { failures: 2 });
      assert.notEqual(
        second.json().response.text,
        first.json().response.text,
        "the second apology must not repeat the first word for word",
      );
      await cleanup();
    });

    it("starts from zero when Alice sends no state", async () => {
      const { app, cleanup } = await buildTestApp({ gemini: stubGemini("Ответ.") });

      const response = await post(app, aliceRequest("Привет"));

      assert.deepEqual(response.json().session_state, { failures: 0 });
      await cleanup();
    });

    // A client that drops the field just leaves the counter at zero.
    it("ignores a malformed state instead of rejecting the request", async () => {
      const { app, cleanup } = await buildTestApp({ gemini: stubGemini("Ответ.") });
      const payload = aliceRequest("Привет");
      payload.state = { session: { failures: "не число" } };

      const response = await post(app, payload);

      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json().session_state, { failures: 0 });
      await cleanup();
    });
  });

  it("greets on launch without calling the model", async () => {
    const gemini = stubGemini("не должно вызываться");
    const { app, cleanup } = await buildTestApp({ gemini });

    const response = await post(app, aliceRequest("", { isNew: true }));

    assert.equal(response.json().response.text, GREETING);
    assert.equal(gemini.calls.length, 0);
    await cleanup();
  });

  it("stores the exchange as a pair", async () => {
    const { app, history, cleanup } = await buildTestApp({ gemini: stubGemini("Хорошо.") });

    await post(app, aliceRequest("Как дела?", { userId: "user-42" }));

    assert.deepEqual(await history.get("user-42"), [
      { role: "user", content: "как дела?" },
      { role: "assistant", content: "Хорошо." },
    ]);
    await cleanup();
  });

  it("carries context into the next turn", async () => {
    const gemini = stubGemini("Ответ.");
    const { app, cleanup } = await buildTestApp({ gemini });

    await post(app, aliceRequest("Меня зовут Егор", { userId: "user-42" }));
    await post(app, aliceRequest("Как меня зовут?", { userId: "user-42" }));

    assert.deepEqual(gemini.calls[1]?.history, [
      { role: "user", content: "меня зовут егор" },
      { role: "assistant", content: "Ответ." },
    ]);
    await cleanup();
  });

  it("keeps a signed-in user's history across devices", async () => {
    const gemini = stubGemini("Ответ.");
    const { app, cleanup } = await buildTestApp({ gemini });

    await post(app, aliceRequest("Первый", { userId: "user-42", applicationId: "phone" }));
    await post(app, aliceRequest("Второй", { userId: "user-42", applicationId: "speaker" }));

    // The second call came from another device but the same account, so it must
    // still see what was said on the first.
    assert.deepEqual(gemini.calls[1]?.history, [
      { role: "user", content: "первый" },
      { role: "assistant", content: "Ответ." },
    ]);
    await cleanup();
  });

  it("separates users who are not signed in by device", async () => {
    const gemini = stubGemini("Ответ.");
    const { app, cleanup } = await buildTestApp({ gemini });

    await post(app, aliceRequest("Первый", { applicationId: "device-a" }));
    await post(app, aliceRequest("Второй", { applicationId: "device-b" }));

    assert.equal(gemini.calls[1]?.history.length, 0);
    await cleanup();
  });

  describe("when the model fails", () => {
    it("apologises out loud with HTTP 200", async () => {
      const gemini = stubGemini(async () => {
        throw new GeminiError("unknown", "upstream exploded");
      });
      const { app, cleanup } = await buildTestApp({ gemini });

      const response = await post(app, aliceRequest("Вопрос"));

      assert.equal(response.statusCode, 200);
      assert.match(response.json().response.text, /не могу ответить/);
      assert.equal(response.json().response.end_session, false);
      await cleanup();
    });

    it("leaves no dangling user message in history", async () => {
      const gemini = stubGemini(async () => {
        throw new GeminiError("timeout", "too slow");
      });
      const { app, history, cleanup } = await buildTestApp({ gemini });

      await post(app, aliceRequest("Вопрос", { userId: "user-42" }));

      assert.deepEqual(await history.get("user-42"), []);
      await cleanup();
    });

    it("says something specific when it ran out of time", async () => {
      const gemini = stubGemini(async () => {
        throw new GeminiError("timeout", "too slow");
      });
      const { app, cleanup } = await buildTestApp({ gemini });

      const response = await post(app, aliceRequest("Вопрос"));

      assert.match(response.json().response.text, /не успел ответить/);
      await cleanup();
    });

    it("says something specific when the answer was blocked", async () => {
      const gemini = stubGemini(async () => {
        throw new GeminiError("blocked", "safety");
      });
      const { app, cleanup } = await buildTestApp({ gemini });

      const response = await post(app, aliceRequest("Вопрос"));

      assert.match(response.json().response.text, /ответ не прошёл/);
      await cleanup();
    });

    it("does not leak the internal error text into speech", async () => {
      const gemini = stubGemini(async () => {
        throw new GeminiError("auth", "API key sk-secret-123 rejected");
      });
      const { app, cleanup } = await buildTestApp({ gemini });

      const response = await post(app, aliceRequest("Вопрос"));

      assert.ok(!response.body.includes("sk-secret-123"));
      await cleanup();
    });
  });

  it("still answers when the transcript cannot be saved", async () => {
    const { app, history, cleanup } = await buildTestApp({ gemini: stubGemini("Ответ есть.") });
    history.addExchange = async () => {
      throw new Error("disk full");
    };

    const response = await post(app, aliceRequest("Вопрос"));

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().response.text, "Ответ есть.");
    await cleanup();
  });

  it("answers without context when history cannot be read", async () => {
    const gemini = stubGemini("Ответ.");
    const { app, history, cleanup } = await buildTestApp({ gemini });
    history.get = async () => {
      throw new Error("unreadable");
    };

    const response = await post(app, aliceRequest("Вопрос"));

    assert.equal(response.statusCode, 200);
    assert.deepEqual(gemini.calls[0]?.history, []);
    await cleanup();
  });

  describe("spoken commands", () => {
    it("clears history on a reset phrase", async () => {
      const gemini = stubGemini("Ответ.");
      const { app, history, cleanup } = await buildTestApp({ gemini });
      await post(app, aliceRequest("Запомни это", { userId: "user-42" }));

      const response = await post(app, aliceRequest("Начни заново", { userId: "user-42" }));

      assert.equal(response.json().response.text, RESET_CONFIRMATION);
      assert.deepEqual(await history.get("user-42"), []);
      assert.equal(gemini.calls.length, 1, "the reset phrase must not reach the model");
      await cleanup();
    });

    it("recognises reset phrases regardless of ё and punctuation", async () => {
      const { app, history, cleanup } = await buildTestApp({ gemini: stubGemini("Ответ.") });
      await post(app, aliceRequest("Запомни", { userId: "user-42" }));

      const response = await post(app, aliceRequest("Забудь всё!", { userId: "user-42" }));

      assert.equal(response.json().response.text, RESET_CONFIRMATION);
      assert.deepEqual(await history.get("user-42"), []);
      await cleanup();
    });

    it("answers help locally", async () => {
      const gemini = stubGemini("не должно вызываться");
      const { app, cleanup } = await buildTestApp({ gemini });

      const response = await post(app, aliceRequest("Что ты умеешь?"));

      assert.equal(response.json().response.text, HELP_TEXT);
      assert.equal(gemini.calls.length, 0);
      await cleanup();
    });

    it("closes the session on an exit phrase", async () => {
      const { app, cleanup } = await buildTestApp();

      const response = await post(app, aliceRequest("Хватит"));

      assert.equal(response.json().response.text, GOODBYE);
      assert.equal(response.json().response.end_session, true);
      await cleanup();
    });

    it("keeps the microphone open on a normal reply", async () => {
      const { app, cleanup } = await buildTestApp();

      const response = await post(app, aliceRequest("Расскажи анекдот"));

      assert.equal(response.json().response.end_session, false);
      await cleanup();
    });
  });

  it("refuses an oversized command without calling the model", async () => {
    const gemini = stubGemini("не должно вызываться");
    const { app, cleanup } = await buildTestApp({ gemini });

    const response = await post(app, aliceRequest("а".repeat(2000)));

    assert.equal(response.json().response.text, TOO_LONG);
    assert.equal(gemini.calls.length, 0);
    await cleanup();
  });

  it("never exceeds Alice's reply limit", async () => {
    const { app, cleanup } = await buildTestApp({
      gemini: stubGemini(`${"Очень длинный ответ. ".repeat(200)}`),
    });

    const response = await post(app, aliceRequest("Расскажи длинную историю"));

    assert.ok(response.json().response.text.length <= MAX_RESPONSE_CHARS);
    await cleanup();
  });

  it("rejects a payload that is not an Alice request", async () => {
    const { app, cleanup } = await buildTestApp();

    const response = await post(app, { hello: "world" });

    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error, "validation_error");
    await cleanup();
  });

  describe("a caller Alice did not identify", () => {
    // There is no shared "anonymous" bucket: pooling every unidentified caller
    // into one file would hand one person's transcript to the next.
    function unidentified(command: string) {
      return { session: { session_id: undefined }, request: { command }, version: "1.0" };
    }

    it("still gets an answer, just without memory", async () => {
      const { app, dir, cleanup } = await buildTestApp({ gemini: stubGemini("Ответ.") });

      const response = await post(app, unidentified("Привет"));

      assert.equal(response.statusCode, 200);
      assert.equal(response.json().response.text, "Ответ.");
      assert.deepEqual(await readdir(dir), [], "an unidentified turn must write no history");
      await cleanup();
    });

    it("cannot see what another unidentified caller said", async () => {
      const gemini = stubGemini("Ответ.");
      const { app, cleanup } = await buildTestApp({ gemini });

      await post(app, unidentified("Меня зовут Егор"));
      await post(app, unidentified("Как меня зовут?"));

      assert.deepEqual(gemini.calls[1]?.history, []);
      await cleanup();
    });
  });

  describe("when ALICE_SKILL_ID is configured", () => {
    const env = testEnv({ ALICE_SKILL_ID: "skill-1" });

    it("accepts the skill it was configured for", async () => {
      const { app, cleanup } = await buildTestApp({ env, gemini: stubGemini("Ответ.") });

      const response = await post(app, aliceRequest("Привет"));

      assert.equal(response.statusCode, 200);
      await cleanup();
    });

    it("turns away a request carrying someone else's skill id", async () => {
      const gemini = stubGemini("не должно вызываться");
      const { app, cleanup } = await buildTestApp({ env, gemini });
      const payload = aliceRequest("Привет");
      (payload.session as Record<string, unknown>).skill_id = "someone-else";

      const response = await post(app, payload);

      assert.equal(response.statusCode, 403);
      assert.equal(response.json().error, "forbidden");
      assert.equal(gemini.calls.length, 0, "an unauthorised call must not reach the model");
      await cleanup();
    });

    it("turns away a request with no skill id at all", async () => {
      const { app, cleanup } = await buildTestApp({ env });
      const payload = aliceRequest("Привет");
      (payload.session as Record<string, unknown>).skill_id = undefined;

      assert.equal((await post(app, payload)).statusCode, 403);
      await cleanup();
    });
  });

  it("checks no skill id when none is configured, so local testing still works", async () => {
    const { app, cleanup } = await buildTestApp({ gemini: stubGemini("Ответ.") });
    const payload = aliceRequest("Привет");
    (payload.session as Record<string, unknown>).skill_id = "anything-at-all";

    assert.equal((await post(app, payload)).statusCode, 200);
    await cleanup();
  });

  /**
   * The route reads history early and writes it several hundred milliseconds
   * later, once the model has answered. That is only safe because addExchange()
   * re-reads inside the per-user write queue — this pins that invariant down.
   */
  it("loses nothing when two turns from one user overlap", async () => {
    const { app, history, cleanup } = await buildTestApp({
      gemini: stubGemini(async (_history, message) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return `Ответ на «${message}».`;
      }),
    });

    const responses = await Promise.all([
      post(app, aliceRequest("Первый", { userId: "user-42" })),
      post(app, aliceRequest("Второй", { userId: "user-42" })),
    ]);

    assert.deepEqual(
      responses.map((r) => r.statusCode),
      [200, 200],
    );

    const stored = await history.get("user-42");
    assert.equal(stored.length, 4, "both exchanges must survive");
    assert.deepEqual(
      stored
        .filter((m) => m.role === "user")
        .map((m) => m.content)
        .sort(),
      ["второй", "первый"],
    );
    await cleanup();
  });

  it("accepts unknown fields that Yandex may add later", async () => {
    const { app, cleanup } = await buildTestApp();
    const payload = aliceRequest("Привет") as Record<string, unknown>;
    payload.some_future_field = { nested: true };

    const response = await post(app, payload);

    assert.equal(response.statusCode, 200);
    await cleanup();
  });
});

describe("truncateForSpeech", () => {
  it("leaves a short reply alone", () => {
    assert.equal(truncateForSpeech("Коротко.", 100), "Коротко.");
  });

  it("cuts on a sentence boundary when there is one", () => {
    const text = `${"а".repeat(60)}. ${"б".repeat(60)}`;

    assert.equal(truncateForSpeech(text, 80), `${"а".repeat(60)}.`);
  });

  it("falls back to a word boundary with an ellipsis", () => {
    const text = `${"слово ".repeat(50)}`;

    const result = truncateForSpeech(text, 40);

    assert.ok(result.length <= 40);
    assert.match(result, /…$/);
  });
});
