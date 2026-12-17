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
