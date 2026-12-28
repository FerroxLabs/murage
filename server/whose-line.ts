// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Whose words a stored line is, by the marks the server wrote on it. The conversation's owner is not always the line's: a webhook, a phone
// share or a caller nobody proved writes into the owner's own chat too. One rule for a press (press-origin.ts) and for memory.
import type { Message } from "./store.ts";

/** Outside events: a webhook or an app trigger ("webhook"), and a start Murage made with no person behind it ("message"). */
const OUTSIDE_KINDS: ReadonlySet<string> = new Set(["webhook", "message"]);
/** `guest`: the conversation belongs to a channel contact. `cloudHome`: this server is a Cloud home. */
export type LineFacts = { guest: boolean; cloudHome: boolean };

/** THE one place the desktop and a Cloud home differ. On a Cloud home "unproven" can also be the owner in a remembered browser, so such
 * a line runs there as it does today. Everywhere else it is a caller nobody proved. */
export const unprovenIsSomeoneElse = (facts: Pick<LineFacts, "cloudHome">): boolean => !facts.cloudHome;

/** Whose line this is, when its marks say it is not the owner's: an outside event's, or a person's nobody proved is the owner. */
export function someoneElsesLine(line: Pick<Message, "automation" | "origin" | "via">, facts: LineFacts): "outside" | "person" | undefined {
  if (line.automation && OUTSIDE_KINDS.has(line.automation.kind) && line.origin !== "desktop" && line.origin !== "companion") return "outside";
  if (facts.guest || line.via) return "person";
  return line.origin === "unproven" && unprovenIsSomeoneElse(facts) ? "person" : undefined;
}

/** SPEAKER-1027: the same rule for a line memory keeps, on this server. */
export const notTheOwnersWords = (line: Pick<Message, "automation" | "origin" | "via">): boolean =>
  someoneElsesLine(line, { guest: false, cloudHome: process.env.MURAGE_CLOUD_ROLE === "home" }) !== undefined;
