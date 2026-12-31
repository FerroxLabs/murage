// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The words around a Delete: what else goes before it happens, and what could
// not be removed after it. Plain words, no paths to other conversations.

import { DELETION_HELD_CODE, DELETION_HELD_DISK_START, DELETION_HELD_MESSAGE } from "../../shared/deletion-held.ts";

/** What the server reports it could not remove (server/conversation-deletion.ts). */
export interface DeletionLeftover { what: string; where: string }

export const BACKUPS_LINE = "Earlier backups still contain it until they expire.";
/** Said once, whatever engine a conversation used: what Murage removes from the coding engines' files, what it does when an engine is
 * using one, and what it does not reach. The same words are in the docs (Features, Chat and teams). */
export const ENGINE_FILES_LINE = "When you delete a conversation, Murage removes its words from the coding engines' files on this computer. If an engine is using one of those files, Murage leaves that file alone, tells you, and finishes later. Murage never changes another conversation's words. Copies in backups or in an engine's online account are not removed by Murage.";

const counted = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** Lines a Delete confirmation adds under its own description: the messages
 * and saved files that go, counted, then the backups line. */
export function deletionConsequenceLines(savedFiles: number | null | undefined, messages?: number | null, engines?: readonly string[]): string[] {
  const lines: string[] = [];
  const files = savedFiles && savedFiles > 0 ? counted(savedFiles, "saved file", "saved files") : "";
  if (messages && messages > 0) lines.push(`That is ${counted(messages, "message", "messages")}${files ? ` and ${files}` : ""}.`);
  else if (files) lines.push(`This also deletes ${files}.`);
  lines.push(BACKUPS_LINE);
  if (engines?.length) lines.push(ENGINE_FILES_LINE);
  return lines;
}

/** The title of the owed note. Not shown: chats drop the owed note (chatDeletionNote) and Health and Settings show owedSettingsLines. */
export const OWED_TITLE = "Deleted. Murage finishes the rest at the next start:";
/** The title when every copy still owed waits for Murage's next update (its helper cannot load on this system): no promise of a finish. */
export const OWED_UPDATE_TITLE = "Deleted. Murage tries the rest again after its next update:";

/** One line of the owed note as the server sent it: what it covers, which engine it is, and whether it is a copy still owed.
 * `waitsForUpdate`: the helper cannot load on this system, so the copy is tried again only after Murage's next update. */
export interface OwedLine { text: string; tryAgain: boolean; covers: string[]; label?: string; waitsForUpdate?: true; /** the engine is open: a retry cannot change that, Murage finishes once it closes */ byItself?: true }
export interface OwedNote { title: string; items: string[]; retry: false; owed: true; ids: string[]; covers: string[]; lines: OwedLine[] }

/** The engine copies still owed after a Delete (the server's fixed sentences, one line per engine), kept with the ids of the lines and
 * the obligations they cover. 1.0.7 (Sean, 10-26): this is never a banner over a chat and never offers "Try again now": the next start
 * clears it, and the owner sees it as one quiet line in Settings > Engines and on the Health screen, the only places with Try again now (owedSettingsLines). */
export function owedNote(notices: unknown): OwedNote | null {
  const list = (Array.isArray(notices) ? (notices as Array<{ id?: unknown; text?: unknown; tryAgain?: unknown; covers?: unknown; label?: unknown; waitsForUpdate?: unknown; byItself?: unknown } | null>) : [])
    .filter((item): item is { id?: unknown; text: string; tryAgain?: unknown; covers?: unknown; label?: unknown; waitsForUpdate?: unknown; byItself?: unknown } => Boolean(item) && typeof item!.text === "string" && item!.text !== "");
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
  const lines: OwedLine[] = list.map((item) => ({ text: item.text, tryAgain: item.tryAgain !== false, covers: strings(item.covers), ...(typeof item.label === "string" && item.label ? { label: item.label } : {}), ...(item.byItself === true ? { byItself: true as const } : {}), ...(item.waitsForUpdate === true ? { waitsForUpdate: true as const } : {}) }));
  if (!lines.length) return null;
  const ids = list.map((item) => (typeof item.id === "string" ? item.id : "")).filter(Boolean);
  const owedLines = lines.filter((line) => line.tryAgain);
  const title = !owedLines.length ? "Deleted." : owedLines.every((line) => line.waitsForUpdate) ? OWED_UPDATE_TITLE : OWED_TITLE;
  return { title, items: lines.map((line) => line.text), retry: false, owed: true, ids, covers: [...new Set(lines.flatMap((line) => line.covers))], lines };
}

/** What a chat or room shows of the deletion note: a note a Delete just made, where the owner is. Never the owed list. */
export function chatDeletionNote<T extends { title: string; items: string[]; owed?: boolean }>(note: T | null | undefined): T | null {
  return note && !note.owed ? note : null;
}

/** The quiet lines Health and Settings > Engines show while engine copies are still owed: the server's own line for each engine, as
 * sent (MAIN 12-01T20:44:38Z: it says what the code does), the copies still being removed first, then those waiting for Murage's next
 * update, then any line that says a copy is gone (a synced folder's note). Empty when nothing is owed. */
export function owedSettingsLines(note: { owed?: boolean; lines?: OwedLine[] } | null | undefined): string[] {
  if (!note?.owed || !note.lines?.length) return [];
  const lines = note.lines;
  return [...lines.filter((line) => line.tryAgain && !line.waitsForUpdate), ...lines.filter((line) => line.tryAgain && line.waitsForUpdate), ...lines.filter((line) => !line.tryAgain)].map((line) => line.text);
}

/** The one short line that answers "Try again now" (the server's `result`). An answer without one (an older server) still says it ran.
 * A copy the retry told the owner stays is shown after it, in the words a Delete's note uses. */
export function retryResultLine(result: unknown): string {
  const answer = result as { line?: unknown; finished?: unknown; unchanged?: unknown; leftovers?: unknown } | null | undefined;
  const kept = deletionNote({ leftovers: answer?.leftovers })?.items ?? [];
  const line = answer && typeof answer.line === "string" && answer.line ? answer.line
    : answer && answer.unchanged === true ? "Nothing changed yet. A folder in use is cleared at the next start, or press Try again now once it is closed."
      : kept.length ? "" : "Tried again just now.";
  return [line, ...kept].filter(Boolean).join(" ");
}

/** The note shown after a Delete, or null when everything was removed. */
export function deletionNote(
  response: { leftovers?: unknown; failed?: unknown } | null | undefined,
  t?: (key: "projectNotice.deleted" | "projectNotice.homeFolder" | "projectNotice.sharedFolder", params?: Record<string, string>) => string,
): { title: string; items: string[]; cleanup?: "memory" | "search" | "both" } | null {
  const leftovers = Array.isArray(response?.leftovers)
    ? (response!.leftovers as unknown[]).filter((item): item is DeletionLeftover =>
      Boolean(item) && typeof (item as DeletionLeftover).what === "string" && typeof (item as DeletionLeftover).where === "string")
    : [];
  const clearing = (place: string) => leftovers.find(item => item.what === "Removed; finishing cleanup" && item.where === `local ${place}; Murage retries automatically`);
  const memory = clearing("memory"), search = clearing("search index");
  const shared = "Files this conversation made there, and the engine's history for that folder";
  const items = leftovers.filter(item => item !== memory && item !== search).map(({ what, where }) => {
    if (t && what === shared) {
      if (where === "your home folder") return t("projectNotice.homeFolder");
      const folder = /^the folder "(.*)" you chose$/s.exec(where);
      if (folder) return t("projectNotice.sharedFolder", { folder: folder[1] });
    }
    return `${what}, in ${where}.`;
  });
  if (memory || search) {
    const cleanup = memory && search ? "both" : memory ? "memory" : "search";
    const where = cleanup === "both" ? "memory and search" : cleanup;
    return { title: `Deleted. Murage is still clearing it from ${where} on this computer.`, cleanup, items };
  }
  // Files not removed yet (an engine the owner has open, a file in use) are not a line here: the next start clears them, and an
  // engine copy still owed is the quiet line in Settings > Engines (1.0.7, Sean 10-26: never a banner over the chat for it).
  if (!items.length) return null;
  return { title: t && leftovers.some(item => item.what === shared) ? t("projectNotice.deleted") : "Deleted. Murage will finish removing these when it can:", items };
}

/** The one sentence shown when a Delete of a conversation fails. The server's
 * own text never reaches the person: it was internal wording ("a bot keeps at
 * least one task"), so only the status decides what is said. */
export function deletionErrorSentence(error: unknown): string {
  const status = typeof (error as { status?: unknown } | null)?.status === "number" ? (error as { status: number }).status : 0;
  const held = (error as { body?: { code?: unknown; error?: unknown } | null } | null)?.body;
  // the server's own sentence when a full disk is why (it names what this computer's or home's owner does next)
  if (held?.code === DELETION_HELD_CODE) return typeof held.error === "string" && held.error.startsWith(DELETION_HELD_DISK_START) ? held.error : DELETION_HELD_MESSAGE;
  if (status === 409) return "This conversation is still working. Stop it first, then delete it.";
  if (status === 404) return "That conversation is already gone.";
  return "That conversation could not be deleted. Try again in a moment.";
}

/** What a dismiss tells the window: a note the server does not keep goes at once; an owed note goes only through the server's answer. */
export type DismissAction = { type: "deletionNote"; note: null } | { type: "deletionOwed"; notices: unknown; rev?: unknown; answer: true };

/** The owner dismissed the banner. An owed note is never cleared here: the server marks the lines this note showed (`covers`) and answers
 * with what is owed now, which the window applies even under the revision its own broadcast already carried. A deletion that became
 * owed while the request ran is not one of the covers, so it stays on the banner. A failed request throws and the note stays. */
export async function dismissDeletionNote(
  shown: { owed?: boolean; covers?: string[] } | null | undefined,
  post: (covers: string[]) => Promise<{ notices?: unknown; rev?: unknown } | null | undefined>,
  dispatch: (action: DismissAction) => void,
): Promise<void> {
  if (!shown?.owed) { dispatch({ type: "deletionNote", note: null }); return; }
  const response = await post(shown.covers ?? []);
  dispatch({ type: "deletionOwed", notices: response?.notices, rev: response?.rev, answer: true });
}
