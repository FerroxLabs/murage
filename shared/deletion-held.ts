// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The answer to a deletion that memory cannot carry out because it was set aside at this start (server/store.ts assertCanDelete): an older
// folder whose memory could not be updated, or damage in what memory keeps of that chat, room or bot. It may stay so at the next start, so
// the sentence promises nothing. The server sends both; the app shows the sentence for the code.
export const DELETION_HELD_CODE = "deletion_held";
export const DELETION_HELD_MESSAGE = "Murage could not read all of its memory when it started, so it cannot delete this completely. Nothing was changed.";
