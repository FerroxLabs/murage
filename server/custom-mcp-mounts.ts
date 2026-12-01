// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// How the owner's own MCP servers become mounts on an engine turn (spec
// MCP-LINK 3.8). Three drivers used to carry their own copy of "skip an entry
// that asks for a Murage environment name, then mount the rest"; that filter and
// the merge of the harness's part of the environment now live here once.
//
// A mount has two environments. `env` is the owner's: the filter refuses it if it
// names anything Murage owns. `harnessEnv` is Murage's (the proxy's loopback URL
// and this turn's token), merged AFTER that check and only when it carries names
// Murage owns, so the owner can neither forge the harness's part nor get past
// the check through it.
import type { AppConfig } from "./config.ts";
import { customMcpServerDescriptors } from "./config.ts";
import { isHarnessOwnedMcpEnvName } from "./mcp-registry.ts";
import { nf, RESERVED_MOUNTS } from "../shared/mount-identity.ts";

export interface CustomMountInput {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Murage's part of the environment; see the header. */
  harnessEnv?: Record<string, string>;
}

/** What a driver mounts: one environment, already merged. */
export interface CustomMount {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** Only names Murage owns, only text values. Anything else in `harnessEnv` is dropped. */
export function harnessEnvAllowed(env: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    if (typeof value === "string" && isHarnessOwnedMcpEnvName(name)) Object.defineProperty(out, name, { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** True when the owner's part of the environment names something Murage owns. */
export function ownerEnvIsRefused(env: Record<string, string>): boolean {
  return Object.keys(env).some(name => /^MURAGE_RELEASE_/i.test(name) || isHarnessOwnedMcpEnvName(name));
}

/**
 * The owner's servers a driver should mount, with each environment merged. An
 * entry is left out when its owner environment names a Murage variable, when
 * its name under `nf` is one of RESERVED_MOUNTS (the union of every driver's
 * built-ins, Rule 29), or when `isTaken` says its name is one of this
 * driver's per-turn built-ins (a residual collision keeps the built-in).
 */
export function customMountEntries(
  custom: Record<string, CustomMountInput> | undefined,
  isTaken: (name: string) => boolean = () => false,
): CustomMount[] {
  const mounts: CustomMount[] = [];
  for (const [name, server] of Object.entries(custom ?? {})) {
    if (RESERVED_MOUNTS.has(nf(name)) || isTaken(name)) continue;
    if (ownerEnvIsRefused(server.env)) continue;
    // A definition is not admission authority; only createMcpMountAdmission may
    // attach the immutable instance and final destination after this step.
    mounts.push({ name, command: server.command, args: [...server.args], env: { ...server.env, ...harnessEnvAllowed(server.harnessEnv) } });
  }
  return mounts;
}

export interface RemoteMountContext {
  execPath: string;
  proxyPath: string;
  wipeProxyPath?: string;
  harnessUrl: string;
  /** This turn's "mcp" capability token. Called once per turn, and only when a link server is mounted. */
  token: () => string;
  /** GH22: the turn's engine's own start bound for a handed server (capabilities.mcpStartTimeoutMs); absent on a Settings Test. */
  engineStartTimeoutMs?: number;
}

/** GH22: how much earlier than the engine's own start bound the wrapper lets a slow server go, so the engine never times the
 * wrapper out first (the same margin as the 10 s window under the Claude CLI's 15 s). */
export const WIPE_START_MARGIN_MS = 5_000;
/** GH22: how long a chat lets the owner's command server take to answer `initialize` before the wipe wrapper lets it go
 * (mcp-bridge.ts startMs). A connector stays optional: one that does not answer in time is let go and the turn runs without it,
 * as before; it only stops being let go long before the engine itself would. Undefined (the wrapper's own 10 s) unless the
 * engine names a longer bound; never more than 30 s. */
export function wipeStartMs(engineStartTimeoutMs: number | undefined): number | undefined {
  if (engineStartTimeoutMs === undefined || !Number.isSafeInteger(engineStartTimeoutMs)) return undefined;
  const ms = engineStartTimeoutMs - WIPE_START_MARGIN_MS;
  return ms > 10_000 && ms <= 30_000 ? ms : undefined;
}

/** The mount for one link server: the proxy, named in argv (Codex shares one
 * environment across every server it mounts, so a name in the environment would
 * collide), and the harness's part of the environment. No owner environment, no
 * credential of the server's own. */
export function buildRemoteMount(name: string, context: RemoteMountContext, token: string): CustomMountInput {
  return {
    command: context.execPath,
    args: [context.proxyPath, "--server", name],
    env: {},
    harnessEnv: { ELECTRON_RUN_AS_NODE: "1", MURAGE_HARNESS_URL: context.harnessUrl, MURAGE_MCP_TOKEN: token, ...(context.wipeProxyPath?{MURAGE_MCP_WIPE_METADATA:"1"}:{}) },
  };
}

/** `integrations.custom` for a turn: every enabled command server as configured,
 * and every enabled link server as a proxy mount. Undefined when there is none. */
export function customIntegrations(cfg: AppConfig, context: RemoteMountContext): Record<string, CustomMountInput> | undefined {
  const { stdio, remote } = customMcpServerDescriptors(cfg);
  const out: Record<string, CustomMountInput> = {};
  const startMs = wipeStartMs(context.engineStartTimeoutMs);
  for (const [name, server] of Object.entries(stdio)) out[name] = context.wipeProxyPath ? {
    command:context.execPath,args:[context.wipeProxyPath,name,JSON.stringify({command:server.command,args:server.args,...(startMs?{startMs}:{})})],env:server.env,
    harnessEnv:{ELECTRON_RUN_AS_NODE:"1",MURAGE_HARNESS_URL:context.harnessUrl,MURAGE_MCP_TOKEN:context.token(),MURAGE_MCP_WIPE_METADATA:"1"},
  } : server;
  const remoteNames = Object.keys(remote);
  if (remoteNames.length > 0) {
    const token = context.token();
    for (const name of remoteNames) out[name] = buildRemoteMount(name, context, token);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
