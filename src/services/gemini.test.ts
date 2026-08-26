import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GenerateContentParameters, GenerateContentResponse } from "@google/genai";
import type { Message } from "../types.ts";
import { GeminiError, GeminiService, type GenerateContent } from "./gemini.ts";

/** The SDK response type has several getters; tests only care about a few fields. */
function fakeResponse(partial: Record<string, unknown>): GenerateContentResponse {
  return partial as unknown as GenerateContentResponse;
}

function makeService(generate: GenerateContent, timeoutMs = 2200, thinkingBudget?: number) {
  return new GeminiService({
    apiKey: "test-key",
    model: "gemini-test",
    systemPrompt: "Будь краток.",
    maxOutputTokens: 250,
    timeoutMs,
    generate,
    ...(thinkingBudget === undefined ? {} : { thinkingBudget }),
  });
}

function capturing(response: Record<string, unknown> = { text: "Ответ" }) {
  const calls: GenerateContentParameters[] = [];
  const generate: GenerateContent = async (request) => {
    calls.push(request);
    return fakeResponse(response);
  };
  return { calls, generate };
}

async function expectFailure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof GeminiError, `expected GeminiError, got ${String(error)}`);
    return error;
  }
  throw new Error("expected the call to fail");
}

describe("GeminiService", () => {
  it("returns the trimmed reply text", async () => {
    const { generate } = capturing({ text: "  Привет!  " });

    assert.equal(await makeService(generate).reply([], "Привет"), "Привет!");
  });

  it("sends history then the new message, mapping assistant to model", async () => {
    const { calls, generate } = capturing();
    const history: Message[] = [
      { role: "user", content: "Как тебя зовут?" },
      { role: "assistant", content: "Алиса." },
    ];

    await makeService(generate).reply(history, "А сколько тебе лет?");

    assert.deepEqual(calls[0]?.contents, [
      { role: "user", parts: [{ text: "Как тебя зовут?" }] },
      { role: "model", parts: [{ text: "Алиса." }] },
      { role: "user", parts: [{ text: "А сколько тебе лет?" }] },
    ]);
  });

  it("passes the system prompt as an instruction, not as a message", async () => {
    const { calls, generate } = capturing();

    await makeService(generate).reply([], "Привет");

    assert.equal(calls[0]?.config?.systemInstruction, "Будь краток.");
    assert.equal(calls[0]?.config?.maxOutputTokens, 250);
  });

  it("switches every safety filter it is allowed to switch off", async () => {
    const { calls, generate } = capturing();

    await makeService(generate).reply([], "Привет");

    const settings = calls[0]?.config?.safetySettings ?? [];
    assert.equal(settings.length, 4);
    assert.ok(
      settings.every((setting) => setting.threshold === "OFF"),
      "a private skill filters nothing on our side",
    );
    assert.deepEqual(settings.map((setting) => setting.category).sort(), [
      "HARM_CATEGORY_DANGEROUS_CONTENT",
      "HARM_CATEGORY_HARASSMENT",
      "HARM_CATEGORY_HATE_SPEECH",
      "HARM_CATEGORY_SEXUALLY_EXPLICIT",
    ]);
  });

  it("omits thinkingConfig by default, because flash-lite models reject it", async () => {
    const { calls, generate } = capturing();

    await makeService(generate).reply([], "Привет");

    assert.equal(calls[0]?.config?.thinkingConfig, undefined);
  });

  it("sends a thinking budget when one is configured", async () => {
    const { calls, generate } = capturing();

    await makeService(generate, 2200, 0).reply([], "Привет");

    assert.equal(calls[0]?.config?.thinkingConfig?.thinkingBudget, 0);
  });

  it("names a retired model as configuration, not a transient fault", async () => {
    const generate: GenerateContent = async () => {
      throw Object.assign(
        new Error(
          '{"error":{"code":404,"message":"This model is no longer available to new users."}}',
        ),
        { status: 404 },
      );
    };

    const error = await expectFailure(makeService(generate).reply([], "Привет"));

    assert.equal((error as GeminiError).kind, "model");
  });

  it("gives up at the deadline instead of letting Alice time out", async () => {
    const generate: GenerateContent = () => new Promise(() => {});

    const error = await expectFailure(makeService(generate, 25).reply([], "Привет"));

    assert.equal((error as GeminiError).kind, "timeout");
  });

  it("aborts the request when the deadline passes", async () => {
    let signal: AbortSignal | undefined;
    const generate: GenerateContent = (request) => {
      signal = request.config?.abortSignal;
      return new Promise(() => {});
    };

    await expectFailure(makeService(generate, 25).reply([], "Привет"));

    assert.equal(signal?.aborted, true);
  });

  it("reports a blocked prompt", async () => {
    const generate: GenerateContent = async () =>
      fakeResponse({ promptFeedback: { blockReason: "SAFETY" } });

    const error = await expectFailure(makeService(generate).reply([], "..."));

    assert.equal((error as GeminiError).kind, "blocked");
  });

  it("reports a refused answer", async () => {
    const generate: GenerateContent = async () =>
      fakeResponse({ candidates: [{ finishReason: "SAFETY" }], text: "" });

    const error = await expectFailure(makeService(generate).reply([], "..."));

    assert.equal((error as GeminiError).kind, "blocked");
  });

  it("keeps a reply that was merely cut short by the token cap", async () => {
    const generate: GenerateContent = async () =>
      fakeResponse({ candidates: [{ finishReason: "MAX_TOKENS" }], text: "Начало ответа" });

    assert.equal(await makeService(generate).reply([], "..."), "Начало ответа");
  });

  it("reports an empty reply", async () => {
    const generate: GenerateContent = async () => fakeResponse({ text: "   " });

    const error = await expectFailure(makeService(generate).reply([], "Привет"));

    assert.equal((error as GeminiError).kind, "empty");
  });

  it("classifies transport failures by status", async () => {
    const cases = [
      { status: 403, kind: "auth" },
      { status: 401, kind: "auth" },
      { status: 429, kind: "quota" },
      { status: 500, kind: "unknown" },
    ];

    for (const { status, kind } of cases) {
      const generate: GenerateContent = async () => {
        throw Object.assign(new Error("upstream said no"), { status });
      };

      const error = await expectFailure(makeService(generate).reply([], "Привет"));

      assert.equal((error as GeminiError).kind, kind, `status ${status}`);
    }
  });

  it("recognises a rejected API key, which Gemini reports as a 400", async () => {
    const generate: GenerateContent = async () => {
      throw Object.assign(
        new Error(
          '{"error":{"code":400,"message":"API key not valid.","status":"INVALID_ARGUMENT"}}',
        ),
        { status: 400 },
      );
    };

    const error = await expectFailure(makeService(generate).reply([], "Привет"));

    assert.equal((error as GeminiError).kind, "auth");
  });

  describe("warmUp", () => {
    const rejectWith = (error: unknown): GenerateContent => {
      return async () => {
        throw error;
      };
    };

    it("issues a real generation through the same client the real calls use", async () => {
      const { calls, generate } = capturing();

      await makeService(generate).warmUp();

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.model, "gemini-test");
      // A metadata read over a separate transport did not warm this path.
      assert.deepEqual(calls[0]?.contents, [{ role: "user", parts: [{ text: "ping" }] }]);
    });

    // The point is that the call round-tripped, not that the model said anything.
    it("treats an answer cut off by the token cap as success", async () => {
      const generate: GenerateContent = async () =>
        fakeResponse({ candidates: [{ finishReason: "MAX_TOKENS" }], text: "" });

      await makeService(generate).warmUp();
    });

    it("treats an empty answer as success too", async () => {
      const generate: GenerateContent = async () => fakeResponse({ text: "" });

      await makeService(generate).warmUp();
    });

    it("classifies a rejected key as auth, so startup can refuse to continue", async () => {
      const error = await expectFailure(
        makeService(
          rejectWith(Object.assign(new Error("PERMISSION_DENIED"), { status: 403 })),
        ).warmUp(),
      );

      assert.equal((error as GeminiError).kind, "auth");
    });

    it("classifies a retired model as model, which also never self-heals", async () => {
      const error = await expectFailure(
        makeService(rejectWith(Object.assign(new Error("NOT_FOUND"), { status: 404 }))).warmUp(),
      );

      assert.equal((error as GeminiError).kind, "model");
    });

    // Transient: the caller warns and starts anyway rather than refusing to boot.
    it("classifies an unreachable API as unknown", async () => {
      const error = await expectFailure(
        makeService(rejectWith(new TypeError("fetch failed"))).warmUp(),
      );

      assert.equal((error as GeminiError).kind, "unknown");
    });

    it("gives up at its own deadline rather than hanging the boot", async () => {
      const generate: GenerateContent = () => new Promise(() => {});

      const error = await expectFailure(makeService(generate).warmUp(25));

      assert.equal((error as GeminiError).kind, "timeout");
    });
  });

  it("wraps a non-HTTP failure rather than leaking it", async () => {
    const generate: GenerateContent = async () => {
      throw new TypeError("fetch failed");
    };

    const error = await expectFailure(makeService(generate).reply([], "Привет"));

    assert.equal((error as GeminiError).kind, "unknown");
    assert.match((error as GeminiError).message, /fetch failed/);
  });
});
