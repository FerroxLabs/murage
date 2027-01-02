// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The "Always allow" grants a bot remembers, as Settings shows them. The
// server is the one that decides what a key covers (server/auto-approve.ts,
// server/stop-line.ts, shared/exact-command.ts); this only puts it in words.
import { parseExactCommandKey, parseRoutineScriptKey } from "../../shared/exact-command";
import { actionGrantWords } from "../../shared/app-action-words";
import { localeCode, t } from "@/lib/i18n";
import { taskGrantKeys } from "@/lib/task-window";

export type GrantDescription =
  | { kind: "exact"; command: string; folder: string; engine: string; approved?: string }
  | { kind: "other"; text: string };

/** Every grant the bot's defaults and its tasks hold, each once, defaults
 * first. Removing one removes it from all of them (server/index.ts). */
export function rememberedGrants(bot: { alwaysAllow?: string[]; tasks?: { alwaysAllow?: string[] }[]; grantsAll?: string[] }): string[] {
  return [...new Set([...(bot.alwaysAllow ?? []), ...taskGrantKeys(bot)])];
}

const PROGRAM_GRANT = /^(?:mcp__.+__)?(?:[\w-]+\.)?(?:bash|shell|execute|exec_command|run_command|computer_exec|terminal|powershell|pwsh):([^:\s]+)$/i;

export function describeGrant(key: string, engines: readonly { instanceId: string; displayName: string }[], approvedAt?: number): GrantDescription {
  const exact = parseExactCommandKey(key) ?? parseRoutineScriptKey(key);
  if (exact) {
    const engine = engines.find((candidate) => candidate.instanceId === exact.engine)?.displayName ?? exact.engine;
    const approved = approvedAt && Number.isFinite(new Date(approvedAt).getTime())
      ? t("ux.l1.outcome.approved") + " · " + new Date(approvedAt).toLocaleString(localeCode(), { dateStyle: "medium", timeStyle: "medium" })
      : undefined;
    return { kind: "exact", command: exact.command, folder: exact.cwd, engine, ...(approved ? { approved } : {}) };
  }
  // a delete Murage could not place, remembered by the command itself
  // (server/stop-line.ts unplacedPlace)
  if (key.startsWith("stop:delete:unplaced:")) {
    try {
      const parts: unknown = JSON.parse(key.slice("stop:delete:unplaced:".length));
      if (Array.isArray(parts) && parts.length === 2 && parts.every((part) => typeof part === "string")) {
        return { kind: "exact", command: parts[1] as string, folder: (parts[0] as string) || "its folder", engine: "any engine" };
      }
    } catch { /* not one of ours: shown as is below */ }
  }
  return { kind: "other", text: grantWords(key) };
}

function grantWords(key: string): string {
  if (key.startsWith("local-computer:")) return `${grantWords(key.slice("local-computer:".length))} on this computer`;
  // one connected-app action, "Gmail: send email"
  const action = actionGrantWords(key);
  if (action) return action;
  const program = PROGRAM_GRANT.exec(key)?.[1];
  if (program) return `Any ${program} command`;
  const stop = /^stop:(delete|pay|message|public):(.+)$/.exec(key);
  if (stop) {
    const [, kind, place] = stop;
    if (kind === "delete") return `Deleting in ${place}`;
    if (kind === "pay") return `Paying ${place}`;
    if (kind === "message") return `Messaging ${place}`;
    return `Posting publicly on ${place}`;
  }
  return key;
}
