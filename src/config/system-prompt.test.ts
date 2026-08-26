import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DEFAULT_SYSTEM_PROMPT, loadSystemPrompt } from "./system-prompt.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "alice-gpt-prompt-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("loadSystemPrompt", () => {
  it("creates the file from the default template when missing", async () => {
    const file = path.join(dir, "nested", "system-prompt.txt");

    const result = await loadSystemPrompt(file);

    assert.equal(result.prompt, DEFAULT_SYSTEM_PROMPT.trim());
    assert.equal(result.created, true);
    assert.equal(await readFile(file, "utf8"), DEFAULT_SYSTEM_PROMPT);
  });

  it("reads an existing file verbatim", async () => {
    const file = path.join(dir, "system-prompt.txt");
    await writeFile(file, "  Ты — помощник по кулинарии.  \n", "utf8");

    const result = await loadSystemPrompt(file);

    assert.equal(result.prompt, "Ты — помощник по кулинарии.");
    assert.equal(result.created, false);
    assert.equal(result.usedDefault, false);
  });

  it("falls back to the default when the file is empty", async () => {
    const file = path.join(dir, "system-prompt.txt");
    await writeFile(file, "   \n\n", "utf8");

    const result = await loadSystemPrompt(file);

    assert.equal(result.prompt, DEFAULT_SYSTEM_PROMPT.trim());
    assert.equal(result.usedDefault, true);
    assert.equal(result.created, false);
  });

  it("keeps the brevity rule in the default, since latency depends on it", () => {
    assert.match(DEFAULT_SYSTEM_PROMPT, /две-три фразы/);
  });

  it("fixes the assistant's grammatical gender without giving it a name", () => {
    assert.match(DEFAULT_SYSTEM_PROMPT, /мужском роде/);
    assert.doesNotMatch(DEFAULT_SYSTEM_PROMPT, /Мимир/);
  });

  it("keeps the default free of topic restrictions", () => {
    assert.doesNotMatch(DEFAULT_SYSTEM_PROMPT, /Чего делать нельзя|Не обсуждай/);
    assert.match(DEFAULT_SYSTEM_PROMPT, /Запретных тем нет/);
  });
});
