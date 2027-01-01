// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// What a chat says about a message an expired sign-in stopped, once the engine is signed in again. Stored in English by server/index.ts,
// shown in the reader's language by src/lib/recall-copy.ts.
export const SIGN_IN_RESUMED_LINE = "You are signed in again, so Murage sent your message again.";
export const NOT_SENT_AGAIN = "Your message was not sent again.";
export const SIGN_IN_CHANGED_LINE = "You are signed in again. Murage didn't send your message again, because this chat's folder, engine, model or account changed. Send it again if you still want it.";
export const SIGN_IN_KEY_LINE = "You are signed in again. This engine charges per use, so Murage didn't send your message again. Send it again if you still want it.";
const LEGACY_KEY_LINE = "You are signed in again, with an API key this time, so Murage didn't send your message again. Send it again if you still want it.";
export const isMeteredSignInLine = (name: string | undefined): boolean => name === SIGN_IN_KEY_LINE || name === LEGACY_KEY_LINE;
/** These follow the stopped message's own card. Under a sign-in card they take its place and its Send again. */
export const isSignInSkipLine = (name: string | undefined): boolean => name === NOT_SENT_AGAIN || name === SIGN_IN_CHANGED_LINE || isMeteredSignInLine(name);
