import { z } from "zod";

import { BOT_AVATAR_CROPS, BOT_AVATAR_URL } from "./bot-avatar.ts";
import { MASCOT_BODY_IDS } from "./mascot-bodies.ts";
import { MASCOT_PROP_ERROR, MASCOT_PROP_IDS } from "./mascot-props.ts";

// The checks for a saved bot face, apart from the drawing data on purpose: every floating window
// draws a face, and a schema beside that data would load all of zod there and split it from the app's main file.
export const botAvatarCropSchema = z.enum(BOT_AVATAR_CROPS);

export const botAvatarUrlSchema = z.string().regex(BOT_AVATAR_URL, "must be a stored PNG, JPEG, GIF, or WebP attachment");

export const mascotBodySchema = z.enum(MASCOT_BODY_IDS, {
  error: `mascotBody must be ${MASCOT_BODY_IDS.slice(0, -1).join(", ")}, or ${MASCOT_BODY_IDS.at(-1)}`,
});

export const mascotPropSchema = z.enum(MASCOT_PROP_IDS, { error: MASCOT_PROP_ERROR });
