// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The words a chat shows while its engine has not confirmed it closed (SR11). They live in shared/ because the
// failure card (shared/turn-error-code.ts) shows W4 too; server/direct-late-close.ts re-exports them.

/** The activity line written when a retained run is released by its engine's later close. */
export const ENGINE_CLOSED_LATE_NOTE = "Engine closed; you can continue this conversation.";
// SR11c (board :22121(A), :25685): the stuck state is per chat, so
// a new chat is the way out unless it needs what the stuck one holds; then only a restart frees it.
/** W1: the engine never confirmed it stopped (no Stop press is named; "stopped" is the engine's own exit). */
export const ENGINE_STOP_UNCONFIRMED_SENTENCE = "The engine did not confirm it stopped, so this chat stays busy until it does. You can continue in a new chat. If anything else has to wait for this chat, restart Murage.";
/** The activity line written when a run is retained (reportUnconfirmedDirectStop); the views key on the `error: ` mark. */
export const PROVIDER_STOP_UNCONFIRMED_LINE = `error: ${ENGINE_STOP_UNCONFIRMED_SENTENCE}`;
/** W3: a driver's own line when its engine has not finished closing a turn. */
export const engineNotClosedSentence = (engine: string): string => `${engine} has not finished closing, so this chat stays busy until it does. You can continue in a new chat. If anything else has to wait for this chat, restart Murage.`;
/** W4: a send refused because an earlier engine of this chat has not closed. */
export const sendRefusedNotClosedSentence = (engine: string): string => `${engine} has not finished closing in this chat, so this message was not sent. Try again in a moment, or continue in a new chat. If anything else has to wait for this chat, restart Murage.`;

export const localTimeoutLine = (engine: string) => `${engine} did not answer in time. Try again in a moment.`;

/** The version check before a Claude Code turn ran out of time (server/drivers/claude-guards.ts). Approved by the owner word for word. */
export const CLAUDE_NO_ANSWER_SENTENCE = "Claude Code didn't answer in time. Send your message again.";

export const RESTORE_ENGINE_NOT_CLOSED_ERROR = "An engine that used this project folder has not finished closing, so the files were not restored. Restart Murage, then restore them.";
