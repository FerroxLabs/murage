// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory page client of the 1.0.26 memory core (DESIGN-MEMRAW-1025 sections 5 and 6; MAIN-RULING 2026-12-01T12:39:46Z).
// The owner's four actions at server/memcore/door.ts MEMCORE_OWNER_ACTIONS, through POST /api/memory/action (memory/settings.ts
// memoryOwnerRoute, which proves the owner first). Owners: this client and MemoryNotesCard = lane q1026-memsettings; the door and
// its route = lane q1025-memcore / q1025-memraw-cutover.
import { t } from "./review-words-pack";

type Request = (path: string, init: RequestInit) => Promise<unknown>;

export interface CoreNote { noteId: string; botId: string; place: string; text: string; at: number; state: "active" | "replaced" | "archived"; pinned: boolean; outsideDerived?: true }
export interface HeldSave { heldId: string; botId: string; place: string; text: string; at: number }
export interface NotesPage { notes: CoreNote[]; before?: number; waiting: HeldSave[] }
/** Section C (SEAN YES :15131): an owner line still recallable that holds one of a forgotten note's words, listed by a stored forget by id. */
export interface AlsoLine { id: string; threadId: string; text: string }
export type RescueCopy = { place: string; date?: string };
export function rescueText(copies: RescueCopy[]): string {
  return copies.map(({ place, date }) => date ? t("memoryNotes.rescueFolder", { date, place }) : t("memoryNotes.rescueFile", { place })).join("\n");
}
export function rescueNotice(answer: unknown): string | undefined {
  const result = answer as { rescueCopies?: RescueCopy[]; derivedCleanup?: string } | null;
  if (result?.rescueCopies) return [t("memorySettings.forgetHeld.title"), rescueText(result.rescueCopies)].join("\n");
  if (result?.derivedCleanup === "pending") return t("memorySettings.forgetHeld.title");
}
export interface ForgetAnswer { rescueCopies?: RescueCopy[]; notes: number; entries: number; stored: boolean; done: boolean; pending: string[]; also?: AlsoLine[] }
export interface HeldResult { heldId: string; noteId?: string; declined?: true; error?: string }

const post = (request: Request, body: object) => request("/api/memory/action", { method: "POST", body: JSON.stringify(body) });

export const listNotes = (request: Request, query: { botId?: string; before?: number; limit?: number } = {}) =>
  post(request, { action: "notes-list", ...query }) as Promise<NotesPage>;
export const forgetNotes = (request: Request, noteIds: string[]) =>
  post(request, { action: "notes-forget", noteIds }) as Promise<ForgetAnswer>;
/** "Forget these too": exactly the listed lines leave recall (door.ts lines-forget). */
export const forgetLines = (request: Request, lines: AlsoLine[]) =>
  post(request, { action: "lines-forget", lines: lines.map(({ id, threadId }) => ({ id, threadId })) }) as Promise<{ rescueCopies?: RescueCopy[]; lines: number; stored: boolean; done: boolean }>;
export const decideHeld = (request: Request, decision: "held-approve" | "held-decline", heldIds: string[]) =>
  post(request, { action: decision, heldIds }) as Promise<{ results: HeldResult[] }>;

/** With the core switched off the server knows no notes-list action and refuses it as bad arguments: the card is not shown. */
export const coreSwitchedOff = (cause: unknown) => {
  const error = cause as { status?: number; body?: { error?: unknown } } | null;
  return error?.status === 400 && error.body?.error === "INVALID_MEMORY_ARGUMENTS";
};

/** Where a note is read, in the owner's words (server/memcore/places.ts). */
export function placeKind(place: string): { kind: "direct" | "workspace" | "room" | "team" | "project" | "guest" | "other"; id?: string } {
  if (place === "workspace") return { kind: "workspace" };
  const [kind, ...rest] = place.split(":"), id = rest.join(":");
  if (kind === "direct" || kind === "guest") return { kind };
  if (kind === "room" || kind === "team" || kind === "project") return { kind, id };
  return { kind: "other" };
}
