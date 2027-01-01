// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { localEngineLabel } from "./local-models.ts";

/** Only a private view may use the live account name. Never read a label from a message stamp. */
export function engineAccountLabel(instance: { driverKind: string; displayName?: string }, owner: boolean): string {
  return (owner && instance.displayName) || localEngineLabel(instance.driverKind);
}

/** The host marks only the current private task. A cached task or a sharing change cannot carry the permission across. */
export function privateAccountChat(bot: { shared?: boolean; threadId: string; accountThreadId?: string | null; tasks?: { threadId: string; sharedWork?: unknown }[] }): boolean {
  return bot.shared === false && bot.accountThreadId === bot.threadId && !bot.tasks?.find(task => task.threadId === bot.threadId)?.sharedWork;
}

/** Limit notices keep their reference even when there was no provider row to stamp. */
export function accountNotice<T extends { tool?: { name: string; accountRef?: string } }>(
  row: T, instances: readonly { instanceId: string; displayName: string; driverKind: string }[], owner: boolean,
): T {
  const tool = row.tool;
  if (!owner || !tool?.accountRef) return row;
  const instance = instances.find(item => item.instanceId === tool.accountRef);
  if (!instance) return row;
  const name = tool.name.replace(engineAccountLabel(instance, false), () => engineAccountLabel(instance, true));
  return { ...row, tool: { ...tool, name } };
}

/** Change only what the button shows. The original option index still decides what gets billed. */
export function accountOption(option: string, choice: { selection?: { instanceId: string } } | undefined,
  instances?: readonly { instanceId: string; displayName: string }[]): string {
  const id = choice?.selection?.instanceId;
  const instance = id && instances?.find(item => item.instanceId === id);
  return instance ? option.replace(/^[^(]+/, () => instance.displayName + " ") : option;
}

/** Only engines with a non-interactive identity check and a matching logout. */
export function engineAccountCommands(driver: string) {
  switch (driver) {
    case "claudeAgent": return { status: ["auth", "status", "--json"], logout: ["auth", "logout"] };
    case "cursorAgent": return { status: ["status", "--format", "json"], logout: ["logout"] };
    case "codex": return { status: ["login", "status"], logout: ["logout"] };
    case "kiroAgent": return { status: ["whoami"], logout: ["logout"] };
  }
}
