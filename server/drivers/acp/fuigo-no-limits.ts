// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../../atomic.ts";
import { pathExists, readText } from "../isolation-cache.ts";
import { registerScopeReconstructor, scopedCliHome, scopeSourceOf, scopedCliHomeRoot, type ScopedCliHomeSpec } from "../scoped-cli-home.ts";
import { filterGrokConfigToml } from "./grok-scope.ts";
import { linkNoLimitsState } from "../no-limits-state.ts";

const KIND = "fuigo-no-limits";
const PERMISSION_ROOTS = new Set(["permission", "permissions", "ui", "sandbox", "folder_trust", "claude_compat"]);
const SHARED_STATE = ["sessions", "skills", "hooks", "agents", "logs"];

/** H102: Fuigo names every new engine session with its own model call just before the answer (session_summary.rs,
 *  tool_choice session_title, max_tokens 100, flux-fast or the route's model), and every desktop turn starts a new engine,
 *  so each answer was billed twice. "host" leaves the title to Murage: chats are named by store.ts titleFromMessage, and
 *  Fuigo's session_info_update title is metadata only (core.ts METADATA_FRAME_UPDATES). The FUIGO_CONFIG and
 *  FUIGO_CONFIG_PATH overlays drop this key (their allowlist, Fuigo 1.0.51 rig), so it goes into the config.toml of every
 *  Fuigo home Murage writes. Same pin as Cloud (deploy/cloud-home/murage-turn-launch.py FUIGO_PINS). */
export const FUIGO_HOST_TITLE_PIN = '[session]\ntitle_policy = "host"\n';

/** The owner's [session] table is left out of the copy, so the pin's table is the only one and always wins. */
function noLimitsConfig(home: string): string {
  let text = "";
  try { text = readText(join(home, "config.toml")); } catch { /* an empty owner config is valid */ }
  return `${filterGrokConfigToml(text, new Set([...PERMISSION_ROOTS, "session"]))}\n[claude_compat]\nimported = true\n${FUIGO_HOST_TITLE_PIN}`;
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
export function applyFuigoNoLimitsHome(env: Record<string, string | undefined>, botId?: string): void {
  const current = env.FUIGO_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".fuigo");
  const realHome = current.startsWith(scopedCliHomeRoot(KIND)) ? scopeSourceOf(current) ?? current : current;
  env.FUIGO_HOME = scopedCliHome(spec(realHome, botId));
  // The engine reads, refreshes and locks the owner's own login file in place; an owner who already names one keeps it.
  const login = join(realHome, "auth.json");
  if (!env.FUIGO_AUTH_PATH && pathExists(login)) env.FUIGO_AUTH_PATH = realpathSync(login);
  linkNoLimitsState(env.FUIGO_HOME, realHome, ["sessions", "logs", ...["skills", "hooks", "agents", "AGENTS.md"].filter(name => pathExists(join(realHome, name)))]);
}

/** The private launch home shares native state without sharing a saved folder grant. */
export function populateFuigoNoLimitsTurnHome(sourceHome: string, turnHome: string): void {
  const stateHome = sourceHome.startsWith(scopedCliHomeRoot(KIND)) ? scopeSourceOf(sourceHome) ?? sourceHome : sourceHome;
  writeFileAtomic(join(turnHome, "config.toml"), noLimitsConfig(stateHome), { mode: 0o600 });
  linkNoLimitsState(turnHome, stateHome, SHARED_STATE);
}

/** An automatic turn's private home starts without native configuration; its only setting is the host title (H102). */
export function pinFuigoTurnHomeTitle(turnHome: string): void {
  writeFileAtomic(join(turnHome, "config.toml"), FUIGO_HOST_TITLE_PIN, { mode: 0o600 });
}
