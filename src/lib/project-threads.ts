// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// What a project's threads are and how each one stands: read by the project page and by the project's row in the sidebar,
// so both always say the same.
import { selectProjectMainTask } from "../../shared/project";
import type { Bot, Group, GroupTask } from "@/state/store";
import type { ProjectRead } from "./project-client";
import { roomThreadWorking } from "./room-thread-work";
import { allHeldTasks } from "./task-window";

export type ThreadStatus = "waiting" | "working" | "queued" | "idle" | "done";

/** Main is the project's first thread: where the owner talks to the project and the lead answers. */
export function mainThread(group: Group): GroupTask | null {
  return selectProjectMainTask(group) ?? null;
}

export function threadStatus(group: Group, task: GroupTask): ThreadStatus {
  if (task.projectStatus) return task.projectStatus;
  if (task.subtasks?.length || (group.threadId === task.threadId && roomThreadWorking(group))) return "working";
  return "idle";
}

export const leadOf = (group: Group, project: ProjectRead | null, members: Bot[]): Bot | null => {
  const id = project?.settings.leadBotId ?? (group.defaultResponder?.kind === "member" ? group.defaultResponder.botId : null);
  return members.find((bot) => bot.id === id) ?? members[0] ?? null;
};

const lastAt = (task: GroupTask) => task.lastActivityAt ?? task.createdAt;
/** The threads beside Main, newest activity first. */
export function otherThreads(group: Group): GroupTask[] {
  const main = mainThread(group);
  return allHeldTasks(group).filter((task) => task.threadId !== main?.threadId).sort((a, b) => lastAt(b) - lastAt(a));
}
