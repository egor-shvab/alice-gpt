import { z } from "zod";

/**
 * Only the fields we actually use are described. Every object is loose because
 * Yandex extends this payload over time, and a strict schema would start
 * rejecting requests that are perfectly valid.
 */
export const AliceRequestSchema = z.looseObject({
  session: z.looseObject({
    session_id: z.string().optional(),
    message_id: z.number().optional(),
    // Checked against ALICE_SKILL_ID when that is configured.
    skill_id: z.string().optional(),
    // Legacy top-level id, superseded by session.user / session.application.
    user_id: z.string().optional(),
    new: z.boolean().optional(),
    user: z.looseObject({ user_id: z.string() }).optional(),
    application: z.looseObject({ application_id: z.string() }).optional(),
  }),
  request: z
    .looseObject({
      type: z.string().optional(),
      command: z.string().optional(),
      original_utterance: z.string().optional(),
    })
    .optional(),
  version: z.string().default("1.0"),
});

export type AliceRequest = z.infer<typeof AliceRequestSchema>;
export type AliceSession = AliceRequest["session"];

export interface AliceResponse {
  response: {
    text: string;
    end_session: boolean;
  };
  version: string;
}

/**
 * `user.user_id` follows a signed-in user across devices but is absent when they
 * are not signed in; `application.application_id` is always present but is
 * per-install. Prefer continuity, fall back to something stable.
 *
 * Returns null when the payload carries no identifier at all. There is
 * deliberately no catch-all fallback: a shared constant such as "anonymous" would
 * pool every such caller into one history file, handing one person's transcript
 * to the next. A turn without an identifier is answered without memory instead.
 */
export function resolveUserId(session: AliceSession): string | null {
  return (
    session.user?.user_id ??
    session.application?.application_id ??
    session.user_id ??
    session.session_id ??
    null
  );
}
