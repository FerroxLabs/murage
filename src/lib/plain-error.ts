// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Adapted from OpenMausBot #2540, Apache-2.0 (see NOTICE).
// A technical error shown as one plain line, with the original kept for a
// Details link. Patterns are deliberately narrow and match the WHOLE message:
// a sentence a person or a bot wrote is never rewritten.
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ROUTINE_UNSAVED } from "../../shared/routine-request";
import { plainTurnError } from "../../shared/turn-error-code.ts";
import { LOCAL_SERVER_KIND_LABELS } from "../../shared/local-models";
import { localTimeoutLine, CLAUDE_NO_ANSWER_SENTENCE, ENGINE_STOP_UNCONFIRMED_SENTENCE, RESTORE_ENGINE_NOT_CLOSED_ERROR, engineNotClosedSentence, sendRefusedNotClosedSentence } from "../../shared/engine-close-copy.ts";
import { ENGINE_EXIT_DISK, ENGINE_EXIT_MEMORY } from "../../shared/engine-exit-reason.ts";
import { FUIGO_SIGN_IN_SENTENCES } from "../../shared/fuigo-sign-in.ts";
import { SIDEBAR_TEXT_CHARS } from "../../shared/sidebar-line.ts";

const namedCloseMessages = [
  [engineNotClosedSentence, "engineClose.named"],
  [sendRefusedNotClosedSentence, "engineClose.sendRefused"],
] as const;

/** Localize the fixed server sentences while keeping stored activity and API replies readable in English. */
export function localizedEngineClose(message: string, sidebar = false): string | undefined {
  const marker = /^error:\s*/.exec(message)?.[0] ?? "";
  const raw = message.slice(marker.length).trim();
  const line = plainTurnError(raw) ?? raw;
  const codexKey = /^Check the ([a-z][\w-]{0,79}) API key( \([a-z_][\w]{0,79}\))? in Codex\.$/i.exec(line);
  if (codexKey) return t("engineCheck.codexProvider", { provider: codexKey[1], variable: codexKey[2] ?? "" });
  const refused = /^Your ([a-z][\w-]*) key was refused$/i.exec(line);
  if (refused) return t("providerError.named.key.title", { service: refused[1] });
  if (line === "The MiniMax login changed. Check the key and server address.") return t("engineCheck.miniMaxChanged");
  if (line === "Choose another model for this bot.") return t("engineCheck.otherModel");
  if (line === "Murage could not check Codex just now. Try again.") return t("connectorHealth.unverified", { app: "Codex" });
  const truncated = sidebar && [...message].length === SIDEBAR_TEXT_CHARS;
  const matches = (sentence: string) => line === sentence || (truncated &&
    [...`${marker}${sentence}`].slice(0, SIDEBAR_TEXT_CHARS).join("") === message);
  if (matches(ENGINE_STOP_UNCONFIRMED_SENTENCE)) return t("engineClose.stopUnconfirmed");
  for (const engine of Object.values(LOCAL_SERVER_KIND_LABELS)) {
    if (matches(localTimeoutLine(engine))) return t("engineClose.localTimeout", { engine });
  }
  if (matches(CLAUDE_NO_ANSWER_SENTENCE)) return t("engineClose.noAnswer");
  if (line === RESTORE_ENGINE_NOT_CLOSED_ERROR) return t("engineClose.restoreBlocked");
  if (matches(FUIGO_SIGN_IN_SENTENCES.chatgpt)) return t("fuigoSignIn.chatgpt");
  if (matches(FUIGO_SIGN_IN_SENTENCES.xai)) return t("fuigoSignIn.xai");
  const closed = /^([^\r\n]+?) closed(?: \([^()\r\n]*\))? before it finished its reply: ([^\r\n]+)$/.exec(line);
  if (closed && (closed[2] === ENGINE_EXIT_MEMORY || closed[2] === ENGINE_EXIT_DISK)) return t(closed[2] === ENGINE_EXIT_MEMORY ? "engineClose.outOfMemory" : "engineClose.diskFull", { engine: closed[1]! });
  const separator = line.indexOf(" has not finished closing");
  if (separator <= 0) return undefined;
  const engine = line.slice(0, separator);
  if (/[\r\n]/.test(engine)) return undefined;
  for (const [sentence, key] of namedCloseMessages) {
    if (matches(sentence(engine))) return t(key, { engine: engine === "The engine" ? t("engineClose.engine") : engine });
  }
  return undefined;
}

export interface PlainError {
  /** What to show. */
  line: string;
  /** The original text when `line` replaced it; null when the message was already plain. */
  details: string | null;
}

const NETWORK = /^(?:TypeError:\s*)?(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?|fetch failed|Network request failed|The network connection was lost\.?)$/i;
const NODE_CODE = /^(?:Error:\s*)?(?:connect |read |write |getaddrinfo )?(E(?:CONNREFUSED|CONNRESET|NOTFOUND|TIMEDOUT|PIPE|HOSTUNREACH|NETUNREACH|AI_AGAIN)|ERR_[A-Z_]+)\b[^\n]*$/;
const STATUS = /^(?:HTTP\s*)?(?:status\s*)?([1-5]\d{2})(?:\s+[A-Za-z][A-Za-z ]{0,40})?$/i;
const STACK = /^[A-Za-z]*Error: [^\n]*\n\s+at\s/;

function keyForStatus(code: number): LocaleKey {
  if (code === 401 || code === 403) return "err.plain.signIn";
  if (code === 404) return "err.plain.notFound";
  if (code === 429) return "err.plain.rateLimit";
  if (code >= 500) return "err.plain.server";
  return "err.plain.internal";
}

function looksLikeJsonBody(text: string): boolean {
  if (!/^[{[]/.test(text) || !/[}\]]$/.test(text)) return false;
  try { JSON.parse(text); return true; } catch { return false; }
}

export function plainError(message: string): PlainError {
  const text = message.trim();
  const keep: PlainError = { line: message, details: null };
  if (!text) return keep;
  if (text === ROUTINE_UNSAVED) return { line: t("automations.routineUnsaved"), details: null };
  const engineClose = localizedEngineClose(text);
  if (engineClose !== undefined) return { line: engineClose, details: engineClose === message ? null : message };
  const plain = (key: LocaleKey): PlainError => ({ line: t(key), details: message });
  if (NETWORK.test(text) || /^E(?:CONNREFUSED|CONNRESET|NOTFOUND|TIMEDOUT|HOSTUNREACH|NETUNREACH|AI_AGAIN)\b/.test(text)) return plain("err.plain.network");
  const status = STATUS.exec(text);
  if (status) return plain(keyForStatus(Number(status[1])));
  if (/^(?:rate limit(?:ed)?|too many requests)\b[^.\n]{0,40}$/i.test(text)) return plain("err.plain.rateLimit");
  if (/^(?:unauthorized|forbidden)$/i.test(text)) return plain("err.plain.signIn");
  if (looksLikeJsonBody(text)) return plain("err.plain.badReply");
  if (STACK.test(text)) return plain("err.plain.internal");
  if (NODE_CODE.test(text)) return plain("err.plain.internal");
  return keep;
}
