import { z } from "zod";

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().positive().max(65535).default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

  GEMINI_API_KEY: z.string().min(1),
  // A flash-lite model: fast enough for Alice's budget and it does not "think"
  // before answering. See docs/model-choice in DEPLOY.md before changing this.
  GEMINI_MODEL: z.string().min(1).default("gemini-3.5-flash-lite"),
  // Only sent when set. Thinking models need it to be 0 *and* a much larger
  // GEMINI_MAX_OUTPUT_TOKENS, because reasoning tokens come out of that budget;
  // flash-lite models reject the field entirely.
  GEMINI_THINKING_BUDGET: z.coerce.number().int().min(-1).optional(),
  // Alice abandons the webhook at ~3s; this leaves room for network and our own work.
  GEMINI_TIMEOUT_MS: z.coerce.number().int().positive().default(2200),
  // The budget for a whole turn, not just the model call: reading history happens
  // before the model timer starts, so on a slow disk the two could otherwise add up
  // past Alice's cutoff. The model gets whichever of the two is smaller.
  TURN_DEADLINE_MS: z.coerce.number().int().positive().default(2600),
  GEMINI_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(250),

  SYSTEM_PROMPT_PATH: z.string().min(1).default("./data/system-prompt.txt"),
  CONVERSATIONS_DIR: z.string().min(1).default("./data/conversations"),
  // At least one full exchange, and even so that trimming never splits a pair.
  MAX_HISTORY_MESSAGES: z.coerce
    .number()
    .int()
    .min(2)
    .multipleOf(2, { message: "must be an even number so trimming never splits an exchange" })
    .default(20),
  HISTORY_RETENTION_DAYS: z.coerce.number().int().positive().default(30),

  HISTORY_CLEAR_SECRET: z.string().min(1),

  // Optional. When set, /alice rejects any request whose session.skill_id differs.
  // Yandex does not sign its webhooks, so this is the only thing distinguishing
  // Alice from anyone else who has found the URL.
  ALICE_SKILL_ID: z.string().min(1).optional(),
});

export type Env = Readonly<z.infer<typeof EnvSchema>>;

/**
 * Parses and validates configuration. Throws with every offending variable named,
 * so a misconfigured deploy dies at startup rather than on a user's first request.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = EnvSchema.safeParse(withoutBlanks(source));

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${details}`);
  }

  return Object.freeze(result.data);
}

/**
 * Treats `FOO=` as "not set", the way a .env file reads to a human.
 *
 * Without this, a blank value survives as an empty string and `z.coerce.number()`
 * turns it into 0 — so an empty GEMINI_THINKING_BUDGET would send thinkingConfig
 * to a flash-lite model, which rejects it with a 400 on every single request.
 * A blank variable that has a default now takes that default; a blank variable
 * that is required still fails at startup, naming itself.
 */
function withoutBlanks(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const populated: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string" && value.trim().length === 0) continue;
    populated[key] = value;
  }

  return populated;
}
