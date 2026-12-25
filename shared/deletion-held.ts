// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The answer to a deletion in an older data folder whose memory could not be updated at this start (server/store.ts assertCanDelete).
// The server sends both; the app shows the sentence for the code.
export const DELETION_HELD_CODE = "deletion_held";
export const DELETION_HELD_MESSAGE = "Murage could not open its memory when it started, so it cannot delete anything yet. Nothing was changed. Quit Murage, open it again, then try once more.";
