// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { findTask } from "@/lib/task-window";
import type { Bot, Group } from "@/state/store";

/** The start of the run now working in a chat: what a Stop sends (`turnStartedAt`), so the server leaves a later run alone.
 * undefined: this client does not know it, and the Stop is for whatever runs there. */
export function runStart({ bot, group }: { bot?: Pick<Bot, "threadId" | "turnStartedAt" | "tasks">; group?: Pick<Group, "workingThreads"> }, threadId: string): number | undefined {
  if (group) return group.workingThreads?.[threadId]?.startedAt ?? undefined;
  if (!bot) return undefined;
  const task = findTask(bot, threadId);
  return (task ? task.turnStartedAt : bot.threadId === threadId ? bot.turnStartedAt : undefined) ?? undefined;
}
