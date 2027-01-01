// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a step's row keeps beside its name (server/step-facts.ts writes it, the steps list reads it). Every field is optional: one that is
// absent is not known, and the row says nothing about it. None names a file or folder. Rows from before 1.0.28 have none.

/** done; failed (it ran and reported an error); denied (the owner said no); blocked (Murage stopped it); unfinished (no end was recorded). None of them where a refusal is
 * possible and nobody can say it. */
export type StepEnd = "done" | "failed" | "denied" | "blocked" | "unfinished";

export interface StepFacts {
  /** A search (its words are never kept), or a shell command the engine itself read as one of these. */
  kind?: "read" | "list" | "search";
  /** When the step ended, in ms. It began at the row's own `at`. Absent for a step with no recorded end. */
  endedAt?: number;
  ended?: StepEnd;
  /** The call was rejected by argument validation before any work began. */
  invalidArgs?: true;
}
