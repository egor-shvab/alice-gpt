import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadEnv } from "./env.ts";

const required = { GEMINI_API_KEY: "test-key", HISTORY_CLEAR_SECRET: "test-secret" };

describe("loadEnv", () => {
  it("applies defaults for everything optional", () => {
    const env = loadEnv(required);

    assert.equal(env.PORT, 3000);
    assert.equal(env.NODE_ENV, "development");
    assert.equal(env.MAX_HISTORY_MESSAGES, 20);
    assert.equal(env.GEMINI_TIMEOUT_MS, 2200);
    assert.equal(env.HISTORY_RETENTION_DAYS, 30);
  });

  it("coerces numeric strings, since every env var arrives as text", () => {
    const env = loadEnv({ ...required, PORT: "8080", MAX_HISTORY_MESSAGES: "10" });

    assert.equal(env.PORT, 8080);
    assert.equal(env.MAX_HISTORY_MESSAGES, 10);
  });

  it("names every missing variable at once", () => {
    assert.throws(
      () => loadEnv({}),
      (error: Error) =>
        error.message.includes("GEMINI_API_KEY") && error.message.includes("HISTORY_CLEAR_SECRET"),
    );
  });

  it("rejects an odd history cap that would split an exchange", () => {
    assert.throws(() => loadEnv({ ...required, MAX_HISTORY_MESSAGES: "15" }), /even number/);
  });

  it("rejects an out-of-range port", () => {
    assert.throws(() => loadEnv({ ...required, PORT: "70000" }), /PORT/);
  });

  describe("a variable that is declared but left empty", () => {
    // `GEMINI_THINKING_BUDGET=` used to coerce to 0, which sends thinkingConfig to
    // a model that rejects it — a blank line turning into an outage on every request.
    it("counts as unset rather than coercing to zero", () => {
      const env = loadEnv({ ...required, GEMINI_THINKING_BUDGET: "" });

      assert.equal(env.GEMINI_THINKING_BUDGET, undefined);
    });

    it("falls back to the default when the variable has one", () => {
      const env = loadEnv({ ...required, PORT: "", GEMINI_MODEL: "  " });

      assert.equal(env.PORT, 3000);
      assert.equal(env.GEMINI_MODEL, "gemini-3.5-flash-lite");
    });

    it("still fails loudly when the variable is required", () => {
      assert.throws(() => loadEnv({ ...required, GEMINI_API_KEY: "" }), /GEMINI_API_KEY/);
    });
  });

  it("leaves ALICE_SKILL_ID unset unless a deployment configures it", () => {
    assert.equal(loadEnv(required).ALICE_SKILL_ID, undefined);
    assert.equal(loadEnv({ ...required, ALICE_SKILL_ID: "abc-123" }).ALICE_SKILL_ID, "abc-123");
  });

  it("returns a frozen object so config cannot drift at runtime", () => {
    const env = loadEnv(required);

    assert.ok(Object.isFrozen(env));
  });
});
