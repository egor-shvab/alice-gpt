/**
 * Types shared across layers. They live here rather than in whichever module
 * happened to need them first, so that no module has to import another purely
 * for a type — the Gemini integration, in particular, knows nothing about storage.
 */

export type Role = "user" | "assistant";

/**
 * One turn of conversation as it is stored and replayed. Deliberately minimal:
 * no timestamps, ids or metadata until a feature actually needs them.
 */
export interface Message {
  role: Role;
  content: string;
}

/** The structural subset of the Fastify/pino logger that services rely on. */
export interface Logger {
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}
