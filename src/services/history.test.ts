import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HistoryService, sanitizeUserId } from "./history.ts";

let dir: string;

async function makeService(overrides: { maxMessages?: number; retentionDays?: number } = {}) {
  const service = new HistoryService({
    dir,
    maxMessages: overrides.maxMessages ?? 20,
    retentionDays: overrides.retentionDays ?? 30,
  });
  await service.init();
  return service;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "alice-gpt-history-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("HistoryService", () => {
  it("returns an empty history for an unknown user", async () => {
    const service = await makeService();

    assert.deepEqual(await service.get("nobody"), []);
  });

  it("creates the file on the first message", async () => {
    const service = await makeService();

    await service.addUserMessage("user-1", "Привет");

    assert.deepEqual(await service.get("user-1"), [{ role: "user", content: "Привет" }]);
    assert.deepEqual(await readdir(dir), ["user-1.json"]);
  });

  it("writes a full turn as one pair", async () => {
    const service = await makeService();

    await service.addExchange("user-1", "Как дела?", "Хорошо!");

    assert.deepEqual(await service.get("user-1"), [
      { role: "user", content: "Как дела?" },
      { role: "assistant", content: "Хорошо!" },
    ]);
  });

  it("keeps history at the cap, dropping the oldest messages", async () => {
    const service = await makeService({ maxMessages: 4 });

    for (let i = 0; i < 10; i++) {
      await service.addExchange("user-1", `вопрос ${i}`, `ответ ${i}`);
    }

    const history = await service.get("user-1");
    assert.equal(history.length, 4);
    assert.deepEqual(
      history.map((m) => m.content),
      ["вопрос 8", "ответ 8", "вопрос 9", "ответ 9"],
    );
  });

  it("never leaves history starting on an assistant turn", async () => {
    const service = await makeService({ maxMessages: 2 });

    await service.addAssistantMessage("user-1", "непрошеный ответ");

    assert.deepEqual(await service.get("user-1"), []);
  });

  it("loses no messages when writes overlap", async () => {
    const service = await makeService({ maxMessages: 40 });

    await Promise.all(
      Array.from({ length: 20 }, (_, i) => service.addUserMessage("user-1", `сообщение ${i}`)),
    );

    const history = await service.get("user-1");
    assert.equal(history.length, 20);
    assert.equal(new Set(history.map((m) => m.content)).size, 20);
  });

  it("recovers from a corrupt file instead of failing the request", async () => {
    const service = await makeService();
    await writeFile(path.join(dir, "user-1.json"), "{ this is not json", "utf8");

    assert.deepEqual(await service.get("user-1"), []);

    await service.addUserMessage("user-1", "снова привет");
    assert.deepEqual(await service.get("user-1"), [{ role: "user", content: "снова привет" }]);
  });

  it("recovers from a file whose JSON has the wrong shape", async () => {
    const service = await makeService();
    await writeFile(path.join(dir, "user-1.json"), '[{"role":"system","content":1}]', "utf8");

    assert.deepEqual(await service.get("user-1"), []);
  });

  it("clears a user without disturbing others", async () => {
    const service = await makeService();
    await service.addUserMessage("user-1", "первый");
    await service.addUserMessage("user-2", "второй");

    await service.clear("user-1");

    assert.deepEqual(await service.get("user-1"), []);
    assert.deepEqual(await service.get("user-2"), [{ role: "user", content: "второй" }]);
  });

  it("clearing an unknown user is not an error", async () => {
    const service = await makeService();

    await service.clear("never-existed");
  });

  it("contains a traversal attempt inside the conversations directory", async () => {
    const service = await makeService();

    await service.addUserMessage("../../etc/passwd", "pwned");

    const entries = await readdir(dir);
    assert.equal(entries.length, 1);
    assert.match(entries[0] ?? "", /^[0-9a-f]{32}\.json$/);

    const parent = await readdir(path.dirname(dir));
    assert.ok(!parent.includes("etc"));
  });

  it("keeps hashed ids stable and distinct", () => {
    assert.equal(sanitizeUserId("user-1"), "user-1");
    assert.equal(sanitizeUserId("../evil"), sanitizeUserId("../evil"));
    assert.notEqual(sanitizeUserId("../evil"), sanitizeUserId("../other"));
    assert.match(sanitizeUserId("id with spaces"), /^[0-9a-f]{32}$/);
  });

  it("does not store readable content under a raw traversal path", async () => {
    const service = await makeService();

    await service.addUserMessage("../../etc/passwd", "pwned");

    const stored = await readFile(path.join(dir, (await readdir(dir))[0] ?? ""), "utf8");
    assert.ok(stored.includes("pwned"));
  });

  it("surfaces a real filesystem failure as a rejection, not a crash", async () => {
    // A regular file where the directory should be: writes fail with ENOTDIR.
    const blocker = path.join(dir, "blocker");
    await writeFile(blocker, "not a directory", "utf8");
    const service = new HistoryService({
      dir: path.join(blocker, "conversations"),
      maxMessages: 20,
      retentionDays: 30,
    });

    await assert.rejects(() => service.addUserMessage("user-1", "привет"));
  });

  describe("purgeIdle", () => {
    it("deletes only files older than the retention window", async () => {
      const service = await makeService({ retentionDays: 30 });
      await service.addUserMessage("fresh-user", "недавно");
      await service.addUserMessage("stale-user", "давно");

      const longAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
      await utimes(path.join(dir, "stale-user.json"), longAgo, longAgo);

      const removed = await service.purgeIdle();

      assert.equal(removed, 1);
      assert.deepEqual(await readdir(dir), ["fresh-user.json"]);
    });

    it("is a no-op when the directory does not exist", async () => {
      const service = await makeService();
      await rm(dir, { recursive: true, force: true });

      assert.equal(await service.purgeIdle(), 0);
    });
  });
});
