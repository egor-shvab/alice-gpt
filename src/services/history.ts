import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export type Role = "user" | "assistant";

export interface Message {
  role: Role;
  content: string;
}

const MessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
});

const HistorySchema = z.array(MessageSchema);

/** Minimal structural subset of the Fastify/pino logger. */
export interface HistoryLogger {
  warn(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
}

export interface HistoryServiceOptions {
  dir: string;
  maxMessages: number;
  retentionDays: number;
  logger?: HistoryLogger;
}

/** Alice ids are opaque external strings, so only this shape is trusted as a filename. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Per-user conversation history in one JSON file each. This is the only place in
 * the codebase that touches the filesystem.
 */
export class HistoryService {
  private readonly dir: string;
  private readonly maxMessages: number;
  private readonly retentionMs: number;

  /** Assignable after construction: the app's logger only exists once the app is built. */
  logger: HistoryLogger | undefined;

  /** One promise chain per user, so overlapping requests cannot interleave read-modify-write. */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(options: HistoryServiceOptions) {
    this.dir = path.resolve(options.dir);
    this.maxMessages = options.maxMessages;
    this.retentionMs = options.retentionDays * 24 * 60 * 60 * 1000;
    this.logger = options.logger;
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  async get(userId: string): Promise<Message[]> {
    const file = this.fileFor(userId);

    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }

    const parsed = safeParseHistory(raw);
    if (!parsed) {
      // A damaged file must not brick the user forever; start them over instead.
      this.logger?.warn({ file }, "discarding unreadable history file");
      return [];
    }

    return parsed;
  }

  addUserMessage(userId: string, content: string): Promise<Message[]> {
    return this.append(userId, [{ role: "user", content }]);
  }

  addAssistantMessage(userId: string, content: string): Promise<Message[]> {
    return this.append(userId, [{ role: "assistant", content }]);
  }

  /**
   * Persists a full turn at once. The route uses this rather than two appends so a
   * failed or timed-out model call leaves no dangling user message behind.
   */
  addExchange(userId: string, userContent: string, assistantContent: string): Promise<Message[]> {
    return this.append(userId, [
      { role: "user", content: userContent },
      { role: "assistant", content: assistantContent },
    ]);
  }

  clear(userId: string): Promise<void> {
    return this.enqueue(userId, async () => {
      await rm(this.fileFor(userId), { force: true });
    });
  }

  /** Deletes conversation files untouched for longer than the retention window. */
  async purgeIdle(now: number = Date.now()): Promise<number> {
    const cutoff = now - this.retentionMs;

    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if (isNotFound(error)) return 0;
      throw error;
    }

    let removed = 0;
    for (const name of names) {
      if (!name.endsWith(".json")) continue;

      const file = path.join(this.dir, name);
      try {
        const info = await stat(file);
        if (info.mtimeMs < cutoff) {
          await rm(file, { force: true });
          removed += 1;
        }
      } catch (error) {
        if (!isNotFound(error)) {
          this.logger?.warn({ file, err: error }, "could not purge history file");
        }
      }
    }

    if (removed > 0) {
      this.logger?.info({ removed }, "purged idle conversations");
    }
    return removed;
  }

  private append(userId: string, additions: Message[]): Promise<Message[]> {
    return this.enqueue(userId, async () => {
      const current = await this.get(userId);
      const next = this.trim([...current, ...additions]);
      await this.write(userId, next);
      return next;
    });
  }

  /**
   * Enforces the size cap and keeps the transcript starting on a user turn — Gemini
   * rejects a history that opens with a model message.
   */
  private trim(messages: Message[]): Message[] {
    const capped =
      messages.length > this.maxMessages ? messages.slice(-this.maxMessages) : messages;

    let start = 0;
    while (start < capped.length && capped[start]?.role !== "user") {
      start += 1;
    }

    return start === 0 ? capped : capped.slice(start);
  }

  /** Writes via a temp file and rename so a crash cannot leave truncated JSON behind. */
  private async write(userId: string, messages: Message[]): Promise<void> {
    const file = this.fileFor(userId);
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;

    await mkdir(this.dir, { recursive: true });

    try {
      await writeFile(temp, JSON.stringify(messages), "utf8");
      await rename(temp, file);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  private fileFor(userId: string): string {
    const file = path.join(this.dir, `${sanitizeUserId(userId)}.json`);

    // Defence in depth: sanitizeUserId already makes traversal impossible.
    const resolved = path.resolve(file);
    if (path.dirname(resolved) !== this.dir) {
      throw new Error("resolved history path escaped the conversations directory");
    }

    return resolved;
  }

  private enqueue<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(userId) ?? Promise.resolve();

    // Run whether or not the previous task settled cleanly, so one failure
    // cannot wedge the queue for that user.
    const result = previous.then(task, task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );

    this.queues.set(userId, tail);
    void tail.then(() => {
      if (this.queues.get(userId) === tail) this.queues.delete(userId);
    });

    return result;
  }
}

/** Readable ids pass through; anything else is hashed so it can never shape a path. */
export function sanitizeUserId(userId: string): string {
  if (SAFE_ID.test(userId)) return userId;
  return createHash("sha256").update(userId).digest("hex").slice(0, 32);
}

function safeParseHistory(raw: string): Message[] | null {
  try {
    const result = HistorySchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}
