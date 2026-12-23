// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
export type OwnWriteState = "waiting" | "approved" | "applying" | "applied" | "declined" | "expired" | "unknown";
export interface OwnWriteCardData {
  version: 1; holdId: string; stateRevision: number; state: OwnWriteState;
  tool: string; bodyHash: string; ref: string; detail: string; restored?: boolean;
}
export const OWN_WRITE_COPY = {
  title: "Review this change", allow: "Allow", deny: "Don't allow", waiting: "Waiting for you",
  approved: "Approved", applying: "Making this change", applied: "Change made", declined: "Not allowed",
  expired: "Expired", unknown: "Check the result before trying again", restored: "This request came from a backup. Ask your bot to try again.",
  unavailable: "This change could not be made. Ask your bot to try again.",
} as const;
/** One labelled line of a writer card. `key` is the body field (the card localizes known top-level keys); `parents` are the keys of the
 * objects it sits in, outermost first (empty for a top-level field); `value` is plain text, a yes/no, or null when the proposal sets the
 * field to nothing (an empty text clears it, so the owner must see it). */
export interface OwnWriteField { key: string; parents: string[]; value: string | boolean | null }
/** SC-ACT B2: the card shows the proposal as labelled plain fields, never raw JSON. `detail` is the card's JSON text, so cards an older build
 * stored read the same way. Nested objects open into their own fields, each naming its parents (Sean YES :14985); a list shows one item per
 * line; text that is not a JSON object is one plain value with no label. */
export function ownWriteFields(detail: string): OwnWriteField[] {
  let parsed: unknown;
  try { parsed = JSON.parse(detail); } catch { return detail ? [{ key: "", parents: [], value: detail }] : []; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed === null || parsed === "" ? [] : [{ key: "", parents: [], value: lines(parsed) }];
  const fields: OwnWriteField[] = [];
  const walk = (value: Record<string, unknown>, parents: string[]) => {
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (item && typeof item === "object" && !Array.isArray(item)) walk(item as Record<string, unknown>, [...parents, key]);
      else { const value = typeof item === "boolean" ? item : lines(item); fields.push({ key, parents, value: value === "" ? null : value }); }
    }
  };
  walk(parsed as Record<string, unknown>, []);
  return fields;
}
const lines = (value: unknown) => Array.isArray(value) ? value.map(plain).filter(Boolean).join("\n") : plain(value);
function plain(value: unknown): string {
  if (Array.isArray(value)) return value.map(plain).filter(Boolean).join(", ");
  if (value && typeof value === "object") return Object.values(value).map(plain).filter(Boolean).join(" · ");
  return value === null || value === undefined ? "" : String(value);
}
