import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { aliceRequest, buildTestApp, stubGemini } from "../test-helpers.ts";
import { ADMIN_SECRET_HEADER } from "./history.ts";

const SECRET = "test-secret";

function clear(
  app: Awaited<ReturnType<typeof buildTestApp>>["app"],
  body: unknown,
  secret?: string,
) {
  return app.inject({
    method: "POST",
    url: "/history/clear",
    payload: body as object,
    headers: secret === undefined ? {} : { [ADMIN_SECRET_HEADER]: secret },
  });
}

describe("POST /history/clear", () => {
  it("clears a user's history", async () => {
    const { app, history, cleanup } = await buildTestApp({ gemini: stubGemini("Ответ.") });
    await app.inject({
      method: "POST",
      url: "/alice",
      payload: aliceRequest("Запомни это", { userId: "user-42" }),
    });

    const response = await clear(app, { user_id: "user-42" }, SECRET);

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { cleared: true, user_id: "user-42" });
    assert.deepEqual(await history.get("user-42"), []);
    await cleanup();
  });

  it("rejects a missing secret", async () => {
    const { app, cleanup } = await buildTestApp();

    const response = await clear(app, { user_id: "user-42" });

    assert.equal(response.statusCode, 401);
    await cleanup();
  });

  it("rejects a wrong secret", async () => {
    const { app, cleanup } = await buildTestApp();

    const response = await clear(app, { user_id: "user-42" }, "not-the-secret");

    assert.equal(response.statusCode, 401);
    await cleanup();
  });

  it("rejects a secret of a different length without throwing", async () => {
    const { app, cleanup } = await buildTestApp();

    const response = await clear(app, { user_id: "user-42" }, "short");

    assert.equal(response.statusCode, 401);
    await cleanup();
  });

  it("checks the secret before looking at the body", async () => {
    const { app, cleanup } = await buildTestApp();

    const response = await clear(app, { nonsense: true }, "wrong");

    assert.equal(response.statusCode, 401);
    assert.equal(response.json().error, "unauthorized");
    await cleanup();
  });

  it("validates the body once authorised", async () => {
    const { app, cleanup } = await buildTestApp();

    const response = await clear(app, { nonsense: true }, SECRET);

    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error, "validation_error");
    await cleanup();
  });

  it("is not an error to clear a user who has no history", async () => {
    const { app, cleanup } = await buildTestApp();

    const response = await clear(app, { user_id: "never-spoke" }, SECRET);

    assert.equal(response.statusCode, 200);
    await cleanup();
  });

  it("leaves other users untouched", async () => {
    const { app, history, cleanup } = await buildTestApp({ gemini: stubGemini("Ответ.") });
    for (const userId of ["user-1", "user-2"]) {
      await app.inject({
        method: "POST",
        url: "/alice",
        payload: aliceRequest("Привет", { userId }),
      });
    }

    await clear(app, { user_id: "user-1" }, SECRET);

    assert.deepEqual(await history.get("user-1"), []);
    assert.equal((await history.get("user-2")).length, 2);
    await cleanup();
  });
});
