// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { WorkspaceAdds } from "./workspace-adds";

export const queues = new Map<string, WorkspaceAdds>();

// A closed panel can still have a copy running when the person switches chat.
export function stopWorkspaceUploads(onStopped?: (names: string[]) => void) {
  const active = [...queues.values()].filter(queue => queue.get().busy);
  const requested = active.flatMap(queue => queue.get().rows.filter(row => row.state === "sending" || row.state === "waiting").map(row => row.path));
  const stopped = active.flatMap(queue => queue.stopForChange());
  if (stopped.length) onStopped?.(stopped);
  return requested;
}
