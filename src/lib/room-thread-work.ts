// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Threads of one project run at the same time, so "is it working" is a question about one thread. `group.working` answers for
// the whole room; a composer or a call that reads it shows Stop on an idle thread because another one is busy.
import type { Group } from "@/state/store";

/** Whether the room's open thread is working (hand-offs between members included). Without the server's per-thread map, the room's own flags. */
export function roomThreadWorking(group: Pick<Group, "threadId" | "working" | "busyBotId" | "workingThreads">): boolean {
  if (group.workingThreads) return Boolean(group.workingThreads[group.threadId] || group.busyBotId);
  return Boolean(group.working || group.busyBotId);
}
