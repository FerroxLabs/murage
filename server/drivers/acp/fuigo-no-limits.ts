// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdirSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../../atomic.ts";
import { pathExists, readText } from "../isolation-cache.ts";
import { registerScopeReconstructor, scopedCliHome, scopeSourceOf, scopedCliHomeRoot, type ScopedCliHomeSpec } from "../scoped-cli-home.ts";
import { filterGrokConfigToml, keepConfigTables } from "./grok-scope.ts";
import { linkNoLimitsState } from "../no-limits-state.ts";
import { fileStamp } from "../../folder-trust-stamp.ts";

const KIND = "fuigo-no-limits";
const PERMISSION_ROOTS = new Set(["permission", "permissions", "ui", "sandbox", "folder_trust", "claude_compat"]);
const SHARED_STATE = ["sessions", "skills", "hooks", "agents", "logs"];
/** The owner's own models: which ones there are and how each is reached. Nothing about permission, trust, hooks or MCP servers. */
const MODEL_ROOTS = new Set(["model", "model_providers", "auth_provider"]);

/** H102: Fuigo names every new engine session with its own model call just before the answer (session_summary.rs,
 *  tool_choice session_title, max_tokens 100, flux-fast or the route's model), and every desktop turn starts a new engine,
 *  so each answer was billed twice. "host" leaves the title to Murage: chats are named by store.ts titleFromMessage, and
 *  Fuigo's session_info_update title is metadata only (core.ts METADATA_FRAME_UPDATES). The FUIGO_CONFIG and
 *  FUIGO_CONFIG_PATH overlays drop this key (their allowlist, Fuigo 1.0.51 rig), so it goes into the config.toml of every
 *  Fuigo home Murage writes. Same pin as Cloud (deploy/cloud-home/murage-turn-launch.py FUIGO_PINS). */
export const FUIGO_HOST_TITLE_PIN = '[session]\ntitle_policy = "host"\n';

function ownerConfig(home: string): string {
  try { return readText(join(home, "config.toml")); } catch { return ""; /* an empty owner config is valid */ }
}

/** The model lists of the owner's provider keys, used where they are, so a turn offers the models the picker read from the owner's
 *  home and a refreshed list lands there. Linked only when the owner has the folder; it is never made for them. The sign-in store
 *  (subscriptions) is NOT linked: Fuigo up to 1.0.54 refuses a store folder that is a link, so its models would be listed and no
 *  reply could use them. */
function linkProviderKeys(turnHome: string, stateHome: string): void {
  if (statSync(join(stateHome, "provider-keys"), { throwIfNoEntry: false })?.isDirectory()) linkNoLimitsState(turnHome, stateHome, ["provider-keys"]);
}

const stateHomeOf = (home: string): string => home.startsWith(scopedCliHomeRoot(KIND)) ? scopeSourceOf(home) ?? home : home;

/** The owner's [session] table is left out of the copy, so the pin's table is the only one and always wins. */
function noLimitsConfig(home: string): string {
  return `${filterGrokConfigToml(ownerConfig(home), new Set([...PERMISSION_ROOTS, "session"]))}\n[claude_compat]\nimported = true\n${FUIGO_HOST_TITLE_PIN}`;
}

/** Native user denies and mode pins must not outrank the owner's No limits
 * choice. The unchanged launch ask policy still routes every call to Murage's
 * wipe/catastrophe verdict. No rules or credentials are changed in the real home. */
function spec(realHome: string, botId?: string): ScopedCliHomeSpec {
  // Sessions and the owner's extensions are the same state at every level.
  // Only native permission configuration gets a filtered, private copy.
  for (const name of SHARED_STATE) if (!pathExists(join(realHome, name))) mkdirSync(join(realHome, name), { recursive: true, mode: 0o700 });
  // The login is not shared into the scope at all: the engine reads it where it is (FUIGO_AUTH_PATH, ledger C01).
  const privateFiles = new Set(["config.toml", "trusted_folders.toml", "permissions.toml", "permission.toml", "policy.toml", "auth.json", "auth.json.lock"]);
  // Only the owner's folders are shared: an owner FILE (active_sessions.json, AGENTS.md, ...) would need a file symlink, which a
  // Windows account with Developer Mode off cannot make; a state file gets its own copy (linkNoLimitsState), any other stays the scope's own (ledger C01, MAIN-RULING C01 FIX (1)).
  const share = readdirSync(realHome).filter(name => !privateFiles.has(name) && statSync(join(realHome, name), { throwIfNoEntry: false })?.isDirectory() === true);
  return { kind: KIND, realHome, botId, share, mergeSharedDirectories: ["sessions"],
    generated: () => ({ "config.toml": noLimitsConfig(realHome) }) };
}
registerScopeReconstructor(KIND, ({ realHome, botId }) => spec(realHome, botId));
/** Is this a No limits scope? Murage made that home, so it is never the owner's own. */
export const isFuigoNoLimitsScope = (home: string): boolean => home.startsWith(scopedCliHomeRoot(KIND));
export function applyFuigoNoLimitsHome(env: Record<string, string | undefined>, botId?: string): void {
  const current = env.FUIGO_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".fuigo");
  const realHome = isFuigoNoLimitsScope(current) ? scopeSourceOf(current) ?? current : current;
  env.FUIGO_HOME = scopedCliHome(spec(realHome, botId));
  // The engine reads, refreshes and locks the owner's own login file in place; an owner who already names one keeps it.
  const login = join(realHome, "auth.json");
  if (!env.FUIGO_AUTH_PATH && pathExists(login)) env.FUIGO_AUTH_PATH = realpathSync(login);
  linkNoLimitsState(env.FUIGO_HOME, realHome, ["sessions", "logs", ...["skills", "hooks", "agents", "AGENTS.md"].filter(name => pathExists(join(realHome, name)))]);
}

/** The private launch home shares native state without sharing a saved folder grant. */
export function populateFuigoNoLimitsTurnHome(sourceHome: string, turnHome: string): void {
  const stateHome = stateHomeOf(sourceHome);
  writeFileAtomic(join(turnHome, "config.toml"), noLimitsConfig(stateHome), { mode: 0o600 });
  linkNoLimitsState(turnHome, stateHome, SHARED_STATE);
  linkProviderKeys(turnHome, stateHome);
}

/** An automatic turn's private home starts without the owner's native configuration, except their own models (MODEL_ROOTS): the
 *  picker offers those, so the turn must reach them. The host title (H102) is its only other setting. */
export function populateFuigoAutomaticTurnHome(sourceHome: string, turnHome: string): void {
  const stateHome = stateHomeOf(sourceHome);
  const models = keepConfigTables(ownerConfig(stateHome), MODEL_ROOTS);
  writeFileAtomic(join(turnHome, "config.toml"), `${models}${models && !models.endsWith("\n") ? "\n" : ""}${FUIGO_HOST_TITLE_PIN}`, { mode: 0o600 });
  linkProviderKeys(turnHome, stateHome);
}

/** What a private launch home holds: each file's bytes, and each link's target. Two homes that read the same start the same engine. */
export function fuigoTurnHomeContent(turnHome: string): Array<[string, string]> {
  return readdirSync(turnHome, { withFileTypes: true }).map((entry): [string, string] => {
    const path = join(turnHome, entry.name);
    return [entry.name, entry.isSymbolicLink() ? readlinkSync(path) : entry.isFile() ? readText(path) : "folder"];
  }).sort(([a], [b]) => a < b ? -1 : 1);
}

/** What the owner's own extensions, linked into a No limits home, hold now. */
export function fuigoOwnerExtensions(sourceHome: string): Promise<string[]> {
  return fileStamp([stateHomeOf(sourceHome)], ["skills", "hooks", "agents"]);
}
