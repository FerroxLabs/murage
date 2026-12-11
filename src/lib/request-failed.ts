// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** What a failed request says when the harness gave no sentence of its own:
 * never a bare "502 Bad Gateway" (0.1.60 audit C3). */
export function requestFailedSentence(status: number): string {
  if (status === 404) return "That isn't available here.";
  if (status === 408 || status === 504) return "That took too long. Try again.";
  if (status === 429) return "Too many requests right now. Wait a moment, then try again.";
  if (status >= 500) return "Murage couldn't finish that. Try again in a moment.";
  return "Murage couldn't do that. Try again.";
}

/** The server's own sentence for a refusal: routes answer `{ error: "<code>", reason: "<sentence>" }` (server/project-routes.ts refused,
 * the project brief PATCH). The code is for callers; the person reads the sentence (SE11, SE12: rows and banners showed "not_allowed").
 * A reason with no space in it is a code, not a sentence, and is not shown. */
export function refusalSentence(body: unknown): string | undefined {
  const reason = (body as { reason?: unknown } | null | undefined)?.reason;
  return typeof reason === "string" && /\s/.test(reason.trim()) ? reason.trim() : undefined;
}

/** What a desktop request says while the answer comes from anything but this
 * launch's engine (src/lib/live-events.ts responderIsOurs). The window follows
 * the engine on its own; nothing here asks the person to do anything. */
export const RECONNECTING_SENTENCE = "Murage is reconnecting. This will clear on its own in a moment.";
