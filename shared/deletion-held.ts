// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The answer to a deletion that memory cannot carry out because it was set aside at this start (server/store.ts assertCanDelete): an older
// folder whose memory could not be updated, or damage in what memory keeps of that chat, room or bot. It may stay so at the next start, so
// the sentence promises nothing. The server sends both; the app shows the sentence for the code.
export const DELETION_HELD_CODE = "deletion_held";
export const DELETION_HELD_MESSAGE = "Murage could not read all of its memory when it started, so it cannot delete this completely. Nothing was changed.";
/** How the full-disk sentence below begins. The app knows it by this alone, so the first screen does not carry the whole sentence. */
export const DELETION_HELD_DISK_START = "Your disk is almost full";
/** The same refusal when only a full disk holds memory back (memory/open-set-aside.ts): opening Murage again does not help before there is room. */
export const DELETION_HELD_DISK_MESSAGE = `${DELETION_HELD_DISK_START}, so Murage could not open its memory and cannot delete anything yet. Nothing was changed.`;
