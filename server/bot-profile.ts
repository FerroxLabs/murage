import { z } from "zod";

import { AVATAR_ZOOM_MAX, AVATAR_ZOOM_MIN } from "../shared/bot-avatar.ts";
import { botAvatarCropSchema, botAvatarUrlSchema, mascotBodySchema, mascotPropSchema } from "../shared/bot-avatar-schema.ts";
import { BOT_PROFILE_LIMITS } from "../shared/bot-profile.ts";
import { MASCOT_PROP_ERROR } from "../shared/mascot-props.ts";

import type { BotRecord } from "./store.ts";

export const BOT_PROFILE_PATCH_FIELDS = [
  "name",
  "title",
  "description",
  "persona",
  "notifications",
  "avatarUrl",
  "avatarCrop",
  "avatarZoom",
  "avatarFocusX",
  "avatarFocusY",
  "mascotBody",
  "mascotProp",
  "voice",
  "voiceProvider",
  "speakReplies",
  "suggestNextSteps",
] as const;

export const REPLY_LANGUAGE_MAX = 60;

const profilePatchSchema = z.object({
  name: z
    .string({ error: "name must be a string" })
    .max(BOT_PROFILE_LIMITS.name, { error: "name must be at most 100 characters" })
    .refine((value) => Boolean(value.trim()), { error: "name must not be empty" })
    // A name is shown and written into backups' lists (Kimi audit #1).
    .refine((value) => !/[\x00-\x1f\x7f]/.test(value), { error: "name must not contain control characters" })
    .optional(),
  title: z
    .string({ error: "title must be a string" })
    .max(BOT_PROFILE_LIMITS.title, { error: "title must be at most 200 characters" })
    .optional(),
  description: z
    .string({ error: "description must be a string" })
    .max(BOT_PROFILE_LIMITS.description, { error: `description must be at most ${BOT_PROFILE_LIMITS.description} characters` })
    .optional(),
  // The voice note. Deliberately the SHORTEST profile field: it is appended
  // to the persona string on every turn and read by nothing that routes,
  // draws or publishes this bot, so a brief written here would never be seen
  // by the Chief deciding who does the work.
  persona: z
    .string({ error: "persona must be a string" })
    .max(BOT_PROFILE_LIMITS.persona, { error: "persona must be at most 280 characters" })
    .optional(),
  // Settings v10 G7: the language this bot answers in; "" goes back to unchanged (stored as absent).
  replyLanguage: z
    .string({ error: "replyLanguage must be a string" })
    .max(REPLY_LANGUAGE_MAX, { error: "replyLanguage must be at most 60 characters" })
    .optional(),
  notifications: z.boolean({ error: "notifications must be true or false" }).optional(),
  avatarUrl: z
    .union([botAvatarUrlSchema, z.literal(""), z.null()], {
      error: "avatarUrl must be a stored PNG, JPEG, GIF, or WebP attachment",
    })
    .optional(),
  avatarCrop: botAvatarCropSchema.optional(),
  avatarZoom: z.number({ error: "avatarZoom must be a number from 1 to 3" }).finite().min(AVATAR_ZOOM_MIN).max(AVATAR_ZOOM_MAX).optional(),
  avatarFocusX: z.number({ error: "avatarFocusX must be a number from 0 to 1" }).finite().min(0).max(1).optional(),
  avatarFocusY: z.number({ error: "avatarFocusY must be a number from 0 to 1" }).finite().min(0).max(1).optional(),
  mascotBody: mascotBodySchema.optional(),
  // H63: one of the fixed props; null or "" takes it off (stored as absent).
  mascotProp: z.union([mascotPropSchema, z.literal(""), z.null()], { error: MASCOT_PROP_ERROR }).optional(),
  voice: z
    .string({ error: "voice must be a string" })
    .max(BOT_PROFILE_LIMITS.voice, { error: "voice must be at most 200 characters" })
    .optional(),
  // Which voice service speaks for this agent; "" goes back to the
  // workspace default. The voice id above belongs to this service.
  voiceProvider: z
    .enum(["flux", "xai", "elevenlabs", "system", ""], { error: "voiceProvider must be flux, xai, elevenlabs or system" })
    .optional(),
  speakReplies: z.boolean({ error: "speakReplies must be true or false" }).optional(),
  // 1.0.26 D9: "Suggest next steps" under this bot's replies (shared/suggested-next.ts); absent = off (P08).
  suggestNextSteps: z.boolean({ error: "suggestNextSteps must be true or false" }).optional(),
});

export type BotProfilePatchInput = z.input<typeof profilePatchSchema>;

export type BotProfilePatch = Partial<
  Pick<
    BotRecord,
    | "name"
    | "title"
    | "description"
    | "persona"
    | "replyLanguage"
    | "notifications"
    | "avatarUrl"
    | "avatarCrop"
    | "avatarZoom"
    | "avatarFocusX"
    | "avatarFocusY"
    | "mascotBody"
    | "mascotProp"
    | "voice"
    | "voiceProvider"
    | "speakReplies"
    | "suggestNextSteps"
  >
>;

export type BotProfilePatchResult =
  | { ok: true; patch: BotProfilePatch }
  | { ok: false; error: string };

/**
 * The shared validation boundary for profile fields. The desktop's broad bot
 * PATCH passes strict=false; paired clients use strict=true so a future bot
 * field cannot silently become remotely writable.
 *
 * avatarUrl deliberately uses `undefined` as the normalized clear value.
 * Store persistence already omits undefined fields, while wireBot sends null
 * back to clients so Codable and object-spread clients both clear stale data.
 */
export function parseBotProfilePatch(input: BotProfilePatchInput, strict = false): BotProfilePatchResult {
  // G7: the reply language is an owner setting on the desktop endpoint only; paired clients may not write it.
  if (strict && (input as { replyLanguage?: unknown }).replyLanguage !== undefined) return { ok: false, error: "unsupported profile field: replyLanguage" };
  const parsed = (strict ? profilePatchSchema.strict() : profilePatchSchema).safeParse(input);
  if (!parsed.success) {
    const unsupported = parsed.error.issues.find((issue) => issue.code === "unrecognized_keys");
    if (unsupported?.code === "unrecognized_keys") {
      return { ok: false, error: `unsupported profile field: ${unsupported.keys[0] ?? "unknown"}` };
    }
    const issue = parsed.error.issues[0];
    if (issue?.path[0] === "avatarCrop") {
      return { ok: false, error: "avatarCrop must be mascot, circle, rounded, or square" };
    }
    return { ok: false, error: issue?.message ?? "invalid profile patch" };
  }

  const { avatarUrl, persona, replyLanguage, voiceProvider, mascotProp, ...fields } = parsed.data;
  const patch: BotProfilePatch = fields;
  if (mascotProp !== undefined) patch.mascotProp = mascotProp || undefined;
  // "" goes back to the workspace's voice service: stored as absent
  if (voiceProvider !== undefined) patch.voiceProvider = voiceProvider || undefined;
  if (avatarUrl !== undefined) patch.avatarUrl = avatarUrl || undefined;
  // Same clear-value rule as avatarUrl: absent, never an empty string. A
  // cleared voice note must leave no `Personality:` line on the next turn.
  if (persona !== undefined) patch.persona = persona.trim() || undefined;
  if (replyLanguage !== undefined) patch.replyLanguage = replyLanguage.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() || undefined;
  return { ok: true, patch };
}
