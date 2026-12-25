// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The I/O meter reads this leaf without importing the database admission code that depends on the meter.
export interface ReadOnlyState { since: number; reason: string; freeBytes: number; needBytes: number }
export let readOnly: ReadOnlyState | undefined;
export function setReadOnly(state: ReadOnlyState): void { readOnly ??= state; }
export function isReadOnly(): boolean { return readOnly !== undefined; }
/** LOWDISK-DESIGN rev3a DESIGN 6: the start-window switch for a start write that met low disk. read-only-start.ts installs it while the start window
 * is open (setStartWindow), so the write funnels (atomic.ts, io-budget.ts) reach it through this leaf without importing the admission code. */
let startWriteSwitch: ((error: unknown) => void) | undefined;
export function setStartWriteSwitch(next: ((error: unknown) => void) | undefined): void { startWriteSwitch = next; }
export function startWriteFailed(error: unknown): void { startWriteSwitch?.(error); }
/** For a start step whose own failure on a full disk is handled where it happens (memory set aside, database.ts): until the returned function runs,
 * such a failure does not turn the whole start read-only, so chats stay writable. */
export function pauseStartWriteSwitch(): () => void {
  const outer = startWriteSwitch;
  startWriteSwitch = undefined;
  return () => { startWriteSwitch ??= outer; };
}
