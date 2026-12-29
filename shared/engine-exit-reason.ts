// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Why an engine closed when it wrote more than Murage keeps to quote (server/drivers/acp/core.ts EngineStderrCapture): one of these fixed
// sentences, never its own words. Read by src/lib/plain-error.ts, which shows the line in the reader's language.
const REASONS = [
  ["it ran out of memory.", /heap out of memory|out of memory|cannot allocate memory|bad_alloc|\bENOMEM\b/i],
  ["the disk is full.", /no space left on device|disk is full|not enough space on the disk/i],
] as const;
export type EngineExitReason = (typeof REASONS)[number][0];
export const ENGINE_EXIT_MEMORY = REASONS[0][0], ENGINE_EXIT_DISK = REASONS[1][0];
/** Lines that follow the engine's last words: blank, a stack frame, a stack's heading. */
const STACK_LINE = /^\s*$|^\s*at\s|^\s*\d+: 0x|^\s*-{3,}/;
/** The engine went on after such a line, so it is not why it closed. */
const WENT_ON = /\b(?:warn(?:ing)?|retry(?:ing)?|recover(?:ed|ing)?)\b/i;
/** The reason the last words name, or undefined: nothing else about them is ever shown. An earlier line is no cause: more was written after it. */
export function engineExitReason(ending: string): EngineExitReason | undefined {
  const last = ending.split(/[\r\n]+/).findLast((line) => !STACK_LINE.test(line));
  return last === undefined || WENT_ON.test(last) ? undefined : REASONS.find(([, pattern]) => pattern.test(last))?.[0];
}
