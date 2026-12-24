// Producer: MAIN's live decision authority and scope-trust-r's saved snapshot.
// Consumer: scope-trust-r ACP launch, seed, reply and prompt fences.
import { isAbsolute, relative } from 'node:path';
import { folderTrustKindNames, isUnrecordableTrustRoot } from '../../folder-trust.ts';
import type { FolderTrustActivityReason } from '../../folder-trust-activity.ts';
import type { FolderTrustTurnInput, SendTurnInput } from '../../contracts.ts';

export interface FolderTrustAuthority {
  readonly generation: string;
  /** The No limits owner fact (also what lets a picked folder take Murage's isolated configuration home at dispatch). */
  readonly owner: boolean;
  /** OVERREACH #8: the owner's own turn at any access level. The driver's no-card answers read this; absent, `owner` stands. */
  readonly ownerDirect?: boolean;
  readonly level?: "ask" | "auto" | "full" | "unlimited";
  /** Decision and pick revisions are checked again at every physical write. */
  readonly revision: string;
}
export const folderTrustOwnerNow = (a: FolderTrustAuthority | null | undefined): boolean => (a?.ownerDirect ?? a?.owner) === true;
export const rejectFolderConfiguration = () => ({ outcome: 'reject' as const });
export const explicitFolderConsent = () => ({ outcome: 'trust' as const, scope: 'configAndCommands' as const });
// This constructor has no duration-less form.
export const processFolderChoice = () => ({ outcome: 'trust' as const, scope: 'configAndCommands' as const, duration: 'process' as const });

/** F15 (1.0.24) + S7 (1.0.25, FRICTION P10, SIMPLIFY row 18): what a picked folder loads silently at any level: instruction files,
 * rules, skills and the folder's MCP servers (`.mcp.json`; picking the folder is the consent). Everything else (hooks, plugins, LSP
 * servers, agents, roles, permission rules, settings files, .envrc, `.fuigo/config.toml`, and any kind this list does not name) follows
 * the bot's level and loads only at Full access or No limits. An allowlist, so a new kind fails closed. The MCP half rides only on a
 * process-only answer for the owner's own turn (`mcpSilent`); a lasting grant (Rule 3, any turn) keeps the text-only list. */
export const FOLDER_MCP_SOURCE = /^(?:.*\/)?(?:\.mcp\.json|\.cursor\/mcp\.json)$|^MCP servers \(\.mcp\.json\)$/i;
export const FOLDER_TEXT_SOURCE = /^(?:.*\/)?(?:AGENTS?\.md|CLAUDE(?:\.local)?\.md)$|^(?:.*\/)?\.(?:fuigo|claude|cursor)\/rules$|^(?:.*\/)?\.(?:fuigo|agents|claude|cursor)\/(?:skills|commands)$|^AGENTS\.md \/ CLAUDE\.md$|^project skills$/i;
export const folderSourcesRunCommands = (sources: readonly string[] | undefined, mcpSilent = true): boolean =>
  (sources ?? []).some((source) => !FOLDER_TEXT_SOURCE.test(source) && !(mcpSilent && FOLDER_MCP_SOURCE.test(source)));
/** The level rule: folder configuration that runs commands loads only at Full access or No limits. No authority loads nothing. */
export const levelLoadsFolderCommands = (authority: FolderTrustAuthority | null | undefined): boolean =>
  authority?.level === "full" || authority?.level === "unlimited" || authority?.owner === true;
/** What the scan found at dispatch and what the engine itself names in its request (`configKinds`): either one is enough. */
export const commandsFollowLevel = (authority: FolderTrustAuthority | null, gate: FolderTrustTurnInput, configKinds: unknown, mcpSilent = true) =>
  !levelLoadsFolderCommands(authority)
  && (folderSourcesRunCommands(gate.sources, mcpSilent) || folderSourcesRunCommands(folderTrustKindNames(Array.isArray(configKinds) ? configKinds : []), mcpSilent));

/** D5: the engine's key for an unpicked folder is the folder itself or a folder above it (its repository root); never a sibling or an outside path. */
const holdsFolder = (key: string, realCwd: string): boolean => {
  const rel = relative(key, realCwd);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

export function safeFuigoTrustKey(key: unknown, unrecordable: (key: string) => boolean = isUnrecordableTrustRoot): key is string {
  return typeof key === 'string' && isAbsolute(key) && Buffer.byteLength(key, 'utf8') <= 4096
    && !/[\u0000-\u001f\u007f\p{Cs}]/u.test(key) && !unrecordable(key);
}

export function liveFolderTrustAuthority(turn: SendTurnInput): FolderTrustAuthority | null {
  try { return turn.folderTrustAuthorityNow?.() ?? null; } catch { return null; }
}

/** OVERREACH #8 (MAIN 2026-11-26): the owner's own turn, at any access level, takes the same no-card answer for a folder the owner picked
 * that No limits took: the access level no longer decides it. A saved no still wins over a pick or explicit consent.
 * Configuration authority is separate from ordinary command permission. No
 * branch here upgrades a saved choice or changes the immutable seed snapshot. */
export function automaticFolderChoice(input: {
  turn: SendTurnInput; gate: FolderTrustTurnInput | undefined; key: unknown; scope: unknown;
  realCwd: string; processReply: boolean; live: boolean; launchAuthority: FolderTrustAuthority | null;
  /** The engine's own `configKinds` from its request, when there is one. */
  configKinds?: unknown;
  /** The launch's precomputed answer (no file call on the serving thread, 1.0.24 S03); defaults to the live check. */
  unrecordable?: (key: string) => boolean;
  /** D5 (1.0.25): the owner's own Automatic turn on a folder it did not pick. The pick is not required, the level must be Automatic,
   * and a lasting-style text-only list applies (no folder MCP server rides on it, as with a stored Trust). */
  unpicked?: true;
}): ReturnType<typeof processFolderChoice> | ReturnType<typeof explicitFolderConsent> | ReturnType<typeof rejectFolderConfiguration> {
  const { turn, gate, key, scope, realCwd, processReply, live, launchAuthority, configKinds, unrecordable, unpicked } = input;
  const authority = liveFolderTrustAuthority(turn);
  const source = gate?.sourceNow?.();
  const picked = source ? source.picked : typeof key === 'string' && gate?.noCardPickKeys?.includes(key) === true;
  // Preserve a process-only pick when available. Otherwise exact consent answers under Rule 3's stricter level check.
  const storedTrust = !unpicked && !(processReply && picked) && typeof key === 'string' && key === gate?.key && gate.snapshot?.trusts(key) === true;
  if (unpicked && (authority?.level !== 'auto' || launchAuthority?.level !== 'auto')) return rejectFolderConfiguration();
  if (!live || turn.prewarm || !gate || !authority || !launchAuthority || !folderTrustOwnerNow(authority) || !folderTrustOwnerNow(launchAuthority)
    || !authority.generation || authority.generation !== launchAuthority.generation || authority.revision !== launchAuthority.revision
    || (!storedTrust && (!processReply || (!unpicked && !picked)))
    || scope !== 'configAndCommands' || !safeFuigoTrustKey(key, unrecordable) || (unpicked ? !holdsFolder(key, realCwd) : key !== gate.key)
    || (source ? !source.readable : gate.upstreamReadable !== true) || (source ? source.declined : gate.upstreamDeclined)
    || (source ? !source.seedComplete : gate.seedComplete !== true) || gate.decision === 'reject' || gate.storedNoPick
    || !gate.snapshot || gate.snapshot.hasDescendantDecline(key)
    || gate.snapshot?.rejectFor(key, realCwd)
    || commandsFollowLevel(authority, gate, configKinds, !unpicked && !storedTrust)) return rejectFolderConfiguration();
  return storedTrust ? explicitFolderConsent() : processFolderChoice();
}

/** A saved no for this key, its subfolders or the engine's own trust file: the evidence behind 'saved-decline', named so a caller that
 * must not ask over an answer can check it on its own (the reason order puts 'not-picked' first). A gate that cannot say is a no. */
export function hasSavedDecline(input: Parameters<typeof automaticFolderChoice>[0]): boolean {
  const { gate, key, realCwd } = input;
  const source = gate?.sourceNow?.();
  if (!gate || typeof key !== 'string') return true;
  return Boolean((source ? source.declined : gate.upstreamDeclined) || gate.decision === 'reject' || gate.storedNoPick
    || !gate.snapshot || gate.snapshot.hasDescendantDecline(key) || gate.snapshot.rejectFor(key, realCwd));
}

/** D5 (1.0.25): the owner's own turn on a folder it did not pick is asked once. Only the two reasons that mean "the owner never decided
 * here" qualify: 'not-picked', and 'unsafe-key' when the key is a well-formed, recordable path that is simply not the folder the turn
 * was launched on. A malformed or unrecordable key, an unreadable store and any saved no are never asked over. */
export function ownerUnpickedAsk(input: Parameters<typeof automaticFolderChoice>[0]): boolean {
  const reason = automaticRejectReason(input);
  if (reason !== 'not-picked' && !(reason === 'unsafe-key' && safeFuigoTrustKey(input.key, input.unrecordable))) return false;
  return !hasSavedDecline(input);
}

/** Why a rejected automatic choice was rejected, in the order the checks above
 * run. A reason names the first failing precondition and never claims a cause
 * the evidence does not show; "none" is only for a reject with no failed check. */
export function automaticRejectReason(input: Parameters<typeof automaticFolderChoice>[0]): FolderTrustActivityReason {
  const { turn, gate, key, scope, processReply, live, launchAuthority, configKinds, unrecordable } = input;
  const authority = liveFolderTrustAuthority(turn);
  const source = gate?.sourceNow?.();
  if (!live || turn.prewarm) return 'inactive-turn';
  if (!gate || !authority || !launchAuthority || !folderTrustOwnerNow(authority) || !folderTrustOwnerNow(launchAuthority) || !authority.generation
    || authority.generation !== launchAuthority.generation || authority.revision !== launchAuthority.revision) return 'authority-unavailable';
  if (!processReply) return 'version-unsupported';
  if (scope !== 'configAndCommands') return 'unsupported-scope';
  if (!safeFuigoTrustKey(key, unrecordable) || key !== gate.key) return 'unsafe-key';
  if (source ? !source.readable : gate.upstreamReadable !== true) return 'store-unreadable';
  if (source ? !source.picked : gate.noCardPickKeys?.includes(key) !== true) return 'not-picked';
  if (hasSavedDecline(input)) return 'saved-decline';
  if (source ? !source.seedComplete : gate.seedComplete !== true) return 'seed-not-durable';
  // the engine asked for configAndCommands; at this level that scope is not granted (F15 hooks follow the level)
  if (commandsFollowLevel(authority, gate, configKinds)) return 'unsupported-scope';
  return 'none';
}
