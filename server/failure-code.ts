// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The few ways a failed or retried turn is described to a bot. A provider's own failure text (a path, a response body, a key's name) stays with
// the owner; a bot is told one of these and nothing else.

export const FAILURE_CODES = ["rate_limit", "auth", "timeout", "provider_error", "access", "tools", "engine", "engine_update", "other"] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

/** Sorts a provider's failure text into a code. The text itself goes no further. */
export function failureCodeFrom(detail: string | null | undefined): FailureCode {
  const text = (detail ?? "").toLowerCase();
  if (/rate.?limit|too many requests|\b429\b|quota|overloaded/.test(text)) return "rate_limit";
  if (/\b40[13]\b|unauthori[sz]ed|forbidden|auth|sign.?in|login|api key|credential|token (?:expired|invalid)/.test(text)) return "auth";
  if (/time.?d? ?out|deadline|\b408\b|\b504\b/.test(text)) return "timeout";
  if (/\b5\d\d\b|provider|upstream|server error|internal error|unavailable|bad gateway|the model is busy/.test(text)) return "provider_error";
  return "other";
}

/** The owner's line while an engine waits to try a turn again. Why it failed goes to the log, not here. */
const routineLimitWords = {
  en: ["Codex received too many requests. I’ll wait and try again.", "Codex still reports too many requests. I stopped after two retries."],
  de: ["Codex hat zu viele Anfragen erhalten. Ich warte und versuche es erneut.", "Codex meldet weiter zu viele Anfragen. Nach zwei weiteren Versuchen habe ich aufgehört."],
  es: ["Codex recibió demasiadas solicitudes. Esperaré y volveré a intentarlo.", "Codex sigue recibiendo demasiadas solicitudes. Me detuve después de dos reintentos."],
  fr: ["Codex a reçu trop de demandes. Je vais attendre et réessayer.", "Codex signale toujours trop de demandes. Je me suis arrêté après deux nouvelles tentatives."],
  hi: ["Codex को बहुत ज़्यादा अनुरोध मिले हैं। मैं थोड़ा रुककर फिर कोशिश करूँगा।", "Codex को अब भी बहुत ज़्यादा अनुरोध मिल रहे हैं। दो बार फिर कोशिश करने के बाद मैं रुक गया।"],
  ja: ["Codex へのリクエストが多すぎます。少し待ってから再試行します。", "Codex へのリクエストがまだ多すぎます。2 回再試行して停止しました。"],
  "pt-br": ["O Codex recebeu solicitações demais. Vou esperar e tentar de novo.", "O Codex continua recebendo solicitações demais. Parei depois de duas novas tentativas."],
  zh: ["Codex 收到的请求过多。我会稍等片刻再试。", "Codex 仍提示请求过多。我已重试两次，现已停止。"],
};
export function codexReplyLimitLine(language: string | undefined, stopped: boolean): string {
  const locale = language?.toLowerCase() as keyof typeof routineLimitWords;
  return (routineLimitWords[locale] ?? routineLimitWords.en)[stopped ? 1 : 0]!;
}

export const retryLine = (attempt: number, maxAttempts: number): string => `The model is busy. Trying again (attempt ${attempt} of ${maxAttempts}).`;

/** Is this activity row a retry? Rows written before the line above read `retrying: attempt 2/3 in 5s: <reason>`. */
export const isRetryLine = (name: string): boolean => /^\s*(?:retrying\b|the model is busy\. trying again\b)/i.test(name);

/** Why a turn could not START, which is more than a provider failure: Murage's own refusals at the start (a teammate this conversation cannot reach,
 * an archived bot, sharing removed, a request that no longer fits its conversation) carry their own code on the error, so the line names the real
 * reason instead of "it did not say why". `setup` is a start that failed for any other reason; its detail goes with the line for the owner. */
export const START_REFUSAL_CODES = ["not_reachable", "archived", "sharing_removed", "team_deleted", "binding_mismatch", "shared_paused", "conversation_deleted", "working_folder_missing", "setup"] as const;
export type StartRefusalCode = (typeof START_REFUSAL_CODES)[number];
export type StartFailureCode = Exclude<FailureCode, "other"> | StartRefusalCode;
export const START_FAILURE_CODES: readonly StartFailureCode[] = [...FAILURE_CODES.filter((code): code is Exclude<FailureCode, "other"> => code !== "other"), ...START_REFUSAL_CODES];

/** Sorts a failed start into a code from what the error carries, never from its words: a start is Murage's own step, and its setup
 * errors (a folder link, a missing instance) can contain "login", "provider" or "unavailable" (SE09). The error or a cause it wraps counts:
 * a known `code`, or a sign-in refusal's `data.http_status` 401 (SignInRequiredError, re-wrapped by dispatch preparation). Else `setup`. */
export function startFailureCodeFrom(error: unknown): StartFailureCode {
  for (let link = error, depth = 0; link && typeof link === "object" && depth < 4; link = (link as { cause?: unknown }).cause, depth += 1) {
    const { code, data } = link as { code?: unknown; data?: { http_status?: unknown } };
    if (typeof code === "string" && (START_FAILURE_CODES as readonly string[]).includes(code)) return code as StartFailureCode;
    if (data?.http_status === 401) return "auth";
  }
  return "setup";
}
