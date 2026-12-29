// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H211 (b2) C1, _small/DESIGN-H211-AUTORETRY-1026.md rev 5: the last Forget stamp this device learned, in memory and in this device's
// storage under one key. Only a string is ever learned: a null answer, a failed read or a malformed answer keeps the kept value, because a
// Forget writes a fresh random value before its first delete, so an older value can only fail to match (fail closed). Each press stamps
// its own entry with the value held at the press (C2); nothing here reads the server.
export const FORGET_STAMP_STORAGE_KEY = "murage-forget-stamp-1026";

type StampStorage = Pick<Storage, "getItem" | "setItem">;
let held: string | undefined;
const changed = new Set<() => void>();
/** Calls `listener` whenever another stamp or another run of the server is learned, the first one included, or the details were dropped: what the server holds only in its
 * memory (a step's detail) may be gone. Answers the removal. */
export function onForgetStamp(listener: () => void): () => void { changed.add(listener); return () => { changed.delete(listener); }; }

function storage(): StampStorage | undefined {
  try { return typeof localStorage === "undefined" ? undefined : localStorage; } catch { return undefined; }
}

/** Page start (before hydrate): the value this device kept, if any. Storage that cannot be read leaves memory only. */
export function loadForgetStamp(from: StampStorage | undefined = storage()): void {
  held = undefined;
  try { const raw = from?.getItem(FORGET_STAMP_STORAGE_KEY); if (typeof raw === "string" && raw) held = raw; } catch { /* memory only */ }
}

/** The value held now: what a press writes onto its own entry. */
export const heldForgetStamp = (): string | undefined => held;

/** A string answer (the GET, the owner-stream event, a check's answer) is learned; anything else changes nothing. */
export function learnForgetStamp(value: unknown, to: StampStorage | undefined = storage()): void {
  if (typeof value !== "string" || !value || value === held) return;
  held = value;
  try { to?.setItem(FORGET_STAMP_STORAGE_KEY, value); } catch { /* memory only */ }
  for (const listener of [...changed]) listener();
}

/** The server let go of the steps' details though no new stamp was written (a Forget that could not start): the held value still counts. */
export function detailsDropped(): void { for (const listener of [...changed]) listener(); }

let run: string | undefined;
/** The live stream's hello says which run of the server answers. */
export function learnServerRun(bootId: unknown): void {
  if (typeof bootId !== "string" || !bootId || bootId === run) return;
  run = bootId;
  for (const listener of [...changed]) listener();
}

/** What a stamp read answered: a value, no answer (network, abort, 5xx, a null stamp), or anything else (fail closed). */
export type ForgetStampAnswer = { kind: "stamp"; value: string } | { kind: "none" } | { kind: "other" };
