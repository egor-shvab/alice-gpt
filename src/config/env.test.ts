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

  it("returns a frozen object so config cannot drift at runtime", () => {
    const env = loadEnv(required);

    assert.ok(Object.isFrozen(env));
  });
});
