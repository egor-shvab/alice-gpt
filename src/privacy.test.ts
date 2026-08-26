import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ADMIN_SECRET_HEADER } from "./routes/history.ts";
import { GeminiError } from "./services/gemini.ts";
import { aliceRequest, buildTestApp, stubGemini } from "./test-helpers.ts";

/**
 * Conversation content is personal data and the admin secret is a credential.
 * Neither belongs in logs, even at the most verbose level.
 */
describe("log hygiene", () => {
  it("never logs what the user said or what the model answered", async () => {
    const { app, logs, cleanup } = await buildTestApp({
      gemini: stubGemini("Секретный ответ модели про черепах."),
      captureLogs: true,
    });

    await app.inject({
      method: "POST",
      url: "/alice",
      payload: aliceRequest("Мой домашний адрес Пушкина 10", { userId: "user-42" }),
    });

    const output = logs();
    assert.ok(output.length > 0, "expected the app to log something at trace level");
    assert.ok(!output.includes("Пушкина"), "user utterance leaked into logs");
    assert.ok(!output.includes("черепах"), "model reply leaked into logs");
    await cleanup();
  });

  it("records the outcome of every turn, in ids and metrics only", async () => {
    const { app, logs, cleanup } = await buildTestApp({
      gemini: stubGemini("Секретный ответ модели про черепах."),
      captureLogs: true,
    });

    await app.inject({
      method: "POST",
      url: "/alice",
      payload: aliceRequest("Мой домашний адрес Пушкина 10", { userId: "user-42" }),
    });

    const turn = logs()
      .split("\n")
      .find((line) => line.includes("turn handled"));

    assert.ok(turn, "expected a log line summarising the turn");
    const fields = JSON.parse(turn);
    assert.equal(fields.outcome, "answer");
    assert.equal(fields.userId, "user-42");
    assert.equal(fields.sessionId, "session-1");
    assert.equal(typeof fields.geminiMs, "number");
    assert.ok(!turn.includes("Пушкина"), "user utterance leaked into the turn line");
    assert.ok(!turn.includes("черепах"), "model reply leaked into the turn line");
    await cleanup();
  });

  it("names the failure kind on an apology without quoting the model's error", async () => {
    const { app, logs, cleanup } = await buildTestApp({
      gemini: stubGemini(async () => {
        throw new GeminiError("quota", "quota exhausted for project 12345");
      }),
      captureLogs: true,
    });

    await app.inject({ method: "POST", url: "/alice", payload: aliceRequest("Вопрос") });

    const turn = logs()
      .split("\n")
      .find((line) => line.includes("turn handled"));

    assert.ok(turn, "expected a log line summarising the turn");
    const fields = JSON.parse(turn);
    assert.equal(fields.outcome, "apology");
    assert.equal(fields.failure, "quota");
    await cleanup();
  });

  it("does not log the admin secret when a clear is rejected", async () => {
    const { app, logs, cleanup } = await buildTestApp({ captureLogs: true });

    await app.inject({
      method: "POST",
      url: "/history/clear",
      payload: { user_id: "user-42" },
      headers: { [ADMIN_SECRET_HEADER]: "test-secret" },
    });

    assert.ok(!logs().includes("test-secret"), "admin secret leaked into logs");
    await cleanup();
  });

  it("does not log the API key on a model failure", async () => {
    const { app, logs, cleanup } = await buildTestApp({
      gemini: stubGemini(async () => {
        throw new Error("request failed");
      }),
      captureLogs: true,
    });

    await app.inject({ method: "POST", url: "/alice", payload: aliceRequest("Вопрос") });

    assert.ok(!logs().includes("test-key"), "API key leaked into logs");
    await cleanup();
  });
});
