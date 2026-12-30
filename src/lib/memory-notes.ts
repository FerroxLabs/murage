// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory page client of the 1.0.26 memory core (DESIGN-MEMRAW-1025 sections 5 and 6; MAIN-RULING 2026-12-01T12:39:46Z).
// The owner's four actions at server/memcore/door.ts MEMCORE_OWNER_ACTIONS, through POST /api/memory/action (memory/settings.ts
// memoryOwnerRoute, which proves the owner first). Owners: this client and MemoryNotesCard = lane q1026-memsettings; the door and
// its route = lane q1025-memcore / q1025-memraw-cutover.
import { t } from "./review-words-pack";

import { forgotten } from "./memory-rows";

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
/** Said in place of "Forgotten" while Flux has not confirmed every delete (server/memory/settings.ts `fluxOpen`). */
const FLUX_COPY_OPEN = "Removed from Murage's memory. Flux has not confirmed every delete yet, so it may still keep a copy. Memory settings show what is still open.";
/** What an answer says is still open of a Forget. An open engine session holds nothing back: it lets go at its next message. */
interface ForgetLeft { rescueCopies?: RescueCopy[]; derivedCleanup?: string; stored?: boolean; pending?: string[]; fluxOpen?: boolean }
export const clearingHere = (left: ForgetLeft | null | undefined) =>
  left?.derivedCleanup === "pending" || left?.stored === false || !!left?.pending?.some(item => item !== "engine-sessions");
/** The one rule for every screen: what to say instead of "Forgotten" while anything of this Forget is open, here first and then at Flux;
 * undefined once it is finished. `clearing`: the screen's own words for a clean-up here. */
export function forgetLeft(answer: unknown, clearing = t("memorySettings.forgetHeld.title")): string | undefined {
  const left = answer as ForgetLeft | null;
  if (left?.rescueCopies) return [t("memorySettings.forgetHeld.title"), rescueText(left.rescueCopies)].join("\n");
  if (clearingHere(left)) return clearing;
  if (left?.fluxOpen) return FLUX_COPY_OPEN;
}
/** The same for the status and Try again, which speak for every Forget: a clean-up that is held, running or owed. */
export const forgetHeldHere = (status: { deletion?: { pending: number }; forget?: { all?: boolean; running?: boolean; bots: unknown[]; pending?: string[] } }) =>
  !!status.deletion?.pending || !!status.forget && (!!status.forget.all || !!status.forget.running || !!status.forget.bots.length || !!status.forget.pending?.length);
export interface ForgetAnswer { rescueCopies?: RescueCopy[]; notes: number; entries: number; stored: boolean; done: boolean; pending: string[]; also?: AlsoLine[]; fluxOpen?: boolean }
export interface HeldResult { heldId: string; noteId?: string; declined?: true; error?: string }

const post = (request: Request, body: object) => request("/api/memory/action", { method: "POST", body: JSON.stringify(body) });

export const listNotes = (request: Request, query: { botId?: string; before?: number; limit?: number } = {}) =>
  post(request, { action: "notes-list", ...query }) as Promise<NotesPage>;
export const forgetNotes = (request: Request, noteIds: string[]) =>
  post(request, { action: "notes-forget", noteIds }) as Promise<ForgetAnswer>;
/** What a forget of a saved note may say (MAIN D2, ASTRA :12518 and :12614): "Forgotten" only once no other copy holds the words. */
export function forgetSentence(answer: Pick<ForgetAnswer, "stored" | "pending" | "rescueCopies" | "fluxOpen">): string {
  // the door never answers done (engine sessions still to end); `stored` false = the file's bytes are not proven gone yet. A 1.0.24 copy
  // ("legacy-copy", legacy-v14.ts) is wiped at the next start; "legacy-copy-removing": that failed at this start and is tried again at each one
  const legacy = answer.pending.includes("legacy-copy-removing") ? t("memoryNotes.stillRemoving")
    : answer.pending.includes("legacy-copy") ? t("memoryNotes.forgottenAtNextStart") : undefined;
  if (answer.rescueCopies) return [legacy ?? t("memorySettings.forgetHeld.title"), rescueText(answer.rescueCopies)].join("\n");
  if (legacy) return legacy;
  const left = forgetLeft(answer, t("memoryNotes.notFullyForgotten"));
  if (left) return left;
  const confirmation = t("memoryReview.forgotten");
  return answer.pending.includes("engine-sessions") ? [confirmation, t("memoryNotes.forgotten")].join("\n") : confirmation;
}
/** "Forget these too": exactly the selected lines leave recall (door.ts lines-forget). */
export const forgetLines = (request: Request, lines: AlsoLine[]) =>
  post(request, { action: "lines-forget", lines: lines.map(({ id, threadId }) => ({ id, threadId })) }).finally(() => forgotten([])) as Promise<{ rescueCopies?: RescueCopy[]; lines: number; stored: boolean; done: boolean; fluxOpen?: boolean }>;
export function linesResult(answer: Awaited<ReturnType<typeof forgetLines>>) {
  return forgetSentence({ ...answer, pending: answer.done ? [] : ["engine-sessions"] });
}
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

/** Same destination on the row, the opened note and the receipt for the immutable held id. */
export function notePlace({ botId, place }: Pick<CoreNote, "botId" | "place">, state: { bots: { id: string; name: string }[]; groups: { id: string; name: string }[] }) {
  const bot = botId ? state.bots.find(item => item.id === botId)?.name ?? t("memoryNotes.unknownBot") : t("memoryNotes.allBotsNote");
  const at = placeKind(place);
  if (at.kind === "workspace") return t("memoryNotes.place.workspace");
  if (at.kind === "direct") return bot + " · " + t("memoryNotes.place.direct");
  if (at.kind === "guest") return [bot, t("memoryNotes.place.guest"), place.slice(("guest:" + botId + ":").length)].filter(Boolean).join(" · ");
  const name = state.groups.find(group => group.id === at.id)?.name;
  return bot + " · " + t("memoryNotes.place.named", { name: name ?? at.id ?? place });
}

export async function noteReadback(request: Request, item: CoreNote | HeldSave) {
  const page = await listNotes(request, item.botId ? { botId: item.botId } : {}).catch(() => null);
  const unsure = t("memoryPanel.waiting.unsure");
  if (!page) return unsure;
  if ("heldId" in item) return page.waiting.some(row => row.heldId === item.heldId)
    ? t("memoryNotes.failed") : unsure;
  if (page.notes.some(row => row.noteId === item.noteId)) return t("memoryPanel.forget.unsureTitle") + ". " + t("memoryPanel.forget.stillHere");
  return page.before === undefined ? t("memoryPage.event.removed") : unsure;
}
