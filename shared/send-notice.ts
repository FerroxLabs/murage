// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the server tells a person about a message they sent, as a CODE and never
// as a sentence. The code is what is stored (in the send record and in the
// transcript's notice line); the words are written by the language packs
// (src/locales, keys `sendNotice.<code>`), so the notice reads in the person's
// own language on every device, and a pack that has not caught up falls back to
// the English below.

import { QUESTION_NOT_USED } from "./questions.ts";

/** An owner message can still reach acceptance while it waits on the server's write queue. */
export const OWNER_SEND_QUEUE_MS = 30_000;

export const SEND_NOTICE_CODES = ["notRecorded", "lateRefused", "notConfirmed", "refused", "toolTurnRefused", "stepTurnRefused", "compactNeedsSession", "commandNeedsSession", "commandModelChanged", "savedForRestart", "forgotten", "questionsOpen", "answerNotUsed"] as const;
export type SendNoticeCode = (typeof SEND_NOTICE_CODES)[number];
export type NativeTurnNoticeCode = Extract<SendNoticeCode, "toolTurnRefused" | "stepTurnRefused">;

/** The prefix of a transcript notice line's tool name: `send-notice:<code>`. */
export const SEND_NOTICE_PREFIX = "send-notice:";

/** English, for the surfaces that have no language pack (a Markdown export, a log). */
export const SEND_NOTICE_ENGLISH: Record<SendNoticeCode, string> = {
  toolTurnRefused: "I couldn't use that tool on this turn, so I stopped here. Your next message will work as usual.",
  stepTurnRefused: "I couldn't use that step on this turn, so I stopped here. Your next message will work as usual.",
  compactNeedsSession: "Nothing to compact yet: this chat's engine session is being rebuilt from the conversation. Send a message first, then try /compact again.",
  commandNeedsSession: "That command runs on the engine's current session, which is being rebuilt. Send a message first, then try it again.",
  commandModelChanged: "The model for this conversation changed. Send a message first, then run the command again.",
  notRecorded: "Murage couldn't record that message, so nothing was sent. Your words are still in the box. Try again in a moment.",
  lateRefused: "The bot could not take that message in time and a newer one had already gone ahead, so it was not run. Send it again if you still want it.",
  notConfirmed: "This message may not have reached the bot before Murage closed. It was not sent again. Send it again if you still want it.",
  refused: "This message could not start, so it was not sent. Your words are still here. Send it again when you are ready.",
  savedForRestart: "Murage is restarting. Your message is saved and will run when Murage is back, so there is no need to send it again.",
  // a held chip's line that a Forget rewrote (MAIN ruling W). Sent only as a chip's noticeDetail and never stored: an app that does not know
  // this code (1.0.25, an older phone app) reads the chip's `notice`, "refused" (server/send-store.ts pendingItem)
  forgotten: "Some words in this message were forgotten, so it will not be sent. Write a new message if you still want it.",
  // typed words that do not say which question they answer: nothing was sent, and they stay in the box
  questionsOpen: "More than one question is open. Please answer on the card.",
  answerNotUsed: QUESTION_NOT_USED,
};

export function isSendNoticeCode(value: unknown): value is SendNoticeCode {
  return typeof value === "string" && (SEND_NOTICE_CODES as readonly string[]).includes(value);
}

/** The activity tool name that carries a notice code. */
export function sendNoticeActivityName(code: SendNoticeCode): string {
  return `${SEND_NOTICE_PREFIX}${code}`;
}

/** The code a transcript notice line carries, or undefined for any other activity name. */
export function sendNoticeCode(name: string | undefined | null): SendNoticeCode | undefined {
  if (typeof name !== "string" || !name.startsWith(SEND_NOTICE_PREFIX)) return undefined;
  const code = name.slice(SEND_NOTICE_PREFIX.length);
  return isSendNoticeCode(code) ? code : undefined;
}

/** English reading of a notice line, for surfaces with no renderer locale. */
export function sendNoticeDisplayName(name: string | undefined | null): string | undefined {
  const code = sendNoticeCode(name);
  return code ? SEND_NOTICE_ENGLISH[code] : undefined;
}
