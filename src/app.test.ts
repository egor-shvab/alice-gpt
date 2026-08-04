import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { buildTestApp } from "./test-helpers.ts";

describe("app", () => {
  it("serves health", async () => {
    const { app, cleanup } = await buildTestApp();

    const response = await app.inject({ method: "GET", url: "/health" });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { status: "ok" });
    await cleanup();
  });

  it("returns JSON for an unknown route", async () => {
    const { app, cleanup } = await buildTestApp();

    const response = await app.inject({ method: "GET", url: "/nope" });

    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error, "not_found");
    await cleanup();
  });

  it("turns a Zod failure into a 400 listing the bad fields", async () => {
    const { app, cleanup } = await buildTestApp();
    app.post("/parse", () => z.object({ name: z.string() }).parse({}));

    const response = await app.inject({ method: "POST", url: "/parse", payload: {} });

    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error, "validation_error");
    assert.equal(response.json().issues[0].path, "name");
    await cleanup();
  });

  it("hides internal failure detail from the response body", async () => {
    const { app, cleanup } = await buildTestApp();
    app.get("/boom", () => {
      throw new Error("secret database credentials leaked here");
    });

    const response = await app.inject({ method: "GET", url: "/boom" });

    assert.equal(response.statusCode, 500);
    assert.equal(response.json().message, "Internal Server Error");
    assert.ok(!response.body.includes("secret database credentials"));
    await cleanup();
  });
});
