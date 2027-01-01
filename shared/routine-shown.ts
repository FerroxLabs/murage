// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { LEVEL_IDS, type LevelId } from "./level-examples.ts";
import type { KnownConnection } from "./provider-connections.ts";

/** What a press on a start card switches on, as identities: whose accounts pay for the scheduled run and which instructions it follows.
 *  The card makes this mark of what it knows and sends it with the press; the server makes it again of what is true in the step that
 *  switches the routine on (server/index.ts routineAsShown), and only the same mark switches it on. It never holds a name a person
 *  reads, nor a key: a connection counts by its id and revision, an engine's own sign-in by the mark its driver gives it. */
interface Selection { instanceId: string; model: string; connectionId?: string }
export interface PayingBot { autoApprove?: boolean; fullAccess?: boolean; noLimits?: boolean; draftOnly?: boolean; id: string; modelSelection: Selection; limitBackup?: { selection: Selection; routines?: boolean } | null; cwd?: string | null }
export interface PayingTeam { bots: readonly PayingBot[]; groups: readonly { id: string; memberIds: readonly string[]; cwd?: string | null }[] }
export interface PayingRoutine { botId: string; target?: string; groupId?: string | null; runOn?: string; prompt: string;
  attachments?: readonly { id: string; path: string; kind: string }[];
  permissionMode?: LevelId; permissionExplicit?: boolean; permissionPending?: boolean; timeoutMinutes?: number;
}
/** One engine as both sides know it. `billing` is left out while its sign-in is not proven, as in the list the window gets. */
export interface PayingEngine { instanceId: string; driverKind: string; snapshot: { authenticated?: boolean; authUnverified?: boolean; billing?: string; signIn?: string } }

const roomOf = (team: PayingTeam, routine?: PayingRoutine) => routine?.target === "room-goal" ? team.groups.find(row => row.id === routine.groupId) : undefined;
/** The bots a routine can run on. In a room that is its lead first, then every member the lead can give work to, each on its own AI. */
export const payingBotIds = (team: PayingTeam, botId: string, routine?: PayingRoutine): string[] =>
  [...new Set([routine?.botId ?? botId, ...(roomOf(team, routine)?.memberIds ?? [])])];
const selections = (bot: PayingBot): Selection[] => [bot.modelSelection, ...(bot.limitBackup?.routines ? [bot.limitBackup.selection] : [])];
/** The engines whose own sign-in the mark needs. */
export const payingEngineIds = (team: PayingTeam, botId: string, routine?: PayingRoutine): string[] => payingBotIds(team, botId, routine)
  .flatMap(id => team.bots.filter(row => row.id === id)).flatMap(selections).filter(row => !row.connectionId).map(row => row.instanceId);

export function payerMark(team: PayingTeam, botId: string, engines: readonly PayingEngine[], connections: readonly KnownConnection[], routine?: PayingRoutine): string {
  const saved = (id: string) => {
    const row = connections.find(entry => entry.id === id), used = row?.alias ? connections.find(entry => entry.id === "legacy-flux") : row;
    return [used?.id ?? id, used?.revision ?? null];
  };
  const pays = ({ instanceId, connectionId, model }: Selection, cwd: string | null) => {
    if (connectionId) return saved(connectionId);
    const engine = engines.find(row => row.instanceId === instanceId), read = engine?.snapshot;
    const proven = read && read.authenticated !== false && !read.authUnverified;
    // The model says whether the engine's sign-in pays, or a provider, a local server or Flux Router inside that engine.
    return [instanceId, model, read?.signIn ?? null, proven ? read.billing ?? null : null,
      // A folder can hold another sign-in for Claude.
      engine?.driverKind === "claudeAgent" ? cwd : null];
  };
  const room = roomOf(team, routine);
  const ids = payingBotIds(team, botId, routine);
  // Keep the stored ceiling as well as what each member could do under it.
  const ceiling = routine?.permissionMode ? LEVEL_IDS.indexOf(routine.permissionMode) : LEVEL_IDS.length - 1;
  const levels = routine ? [ceiling, ...ids.map(id => {
    const bot = team.bots.find(row => row.id === id);
    if (!bot?.autoApprove || bot.draftOnly || routine.permissionPending) return 0;
    const mode = !bot.fullAccess ? "auto" : bot.noLimits ? "unlimited" : "full";
    const rank = LEVEL_IDS.indexOf(mode);
    return mode === "unlimited" && !routine.permissionExplicit ? rank : Math.min(rank, ceiling);
  })] : [];
  return JSON.stringify([levels, routine?.timeoutMinutes ?? null, routine?.target ?? null, routine?.groupId ?? null, routine?.runOn ?? null,
    // The instructions themselves: a routine from a team file or an older version has no revision until its first change, a new name included.
    routine?.prompt ?? null, routine?.attachments?.map(row => [row.id, row.path, row.kind]) ?? [],
    // Keys saved before connections existed: every engine can take them by itself, Claude and Codex too for a Flux model.
    payingEngineIds(team, botId, routine).length ? ["legacy-flux", "legacy-xai", "legacy-openai-compatible"].map(saved) : [],
    ...ids.map(id => {
      const bot = team.bots.find(row => row.id === id);
      return [id, ...(bot ? selections(bot).map(row => pays(row, (room ? room.cwd : bot.cwd) ?? null)) : [])];
    })]);
}

/** Only stricter limits may differ. Rebuild from trusted identities, never from the supplied instructions. */
export function payerAsShown(current: string, shown: string): boolean {
  if (current === shown) return true;
  let previous: unknown;
  try { previous = JSON.parse(shown); } catch { return false; }
  if (!Array.isArray(previous)) return false;
  const [levels, minutes] = previous;
  const [now, limit, ...identity] = JSON.parse(current) as [number[], number | null, ...unknown[]];
  return Array.isArray(levels) && levels.length === now.length
    && now.every((rank, i) => Number.isInteger(levels[i]) && levels[i] < LEVEL_IDS.length && rank <= levels[i])
    && (minutes === null || (Number.isInteger(minutes) && minutes <= 240 && limit !== null && limit <= minutes))
    && JSON.stringify([levels, minutes, ...identity]) === shown;
}
