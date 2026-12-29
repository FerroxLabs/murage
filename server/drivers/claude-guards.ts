// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What stands between a Claude Code CLI and a Murage spawn: the qualified minimum version (a cheap
// `--version` probe before any launch), and, as the fallback for whatever the probe cannot see,
// the CLI's own refusal of the isolation flags in Murage's words.
import { realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { CLAUDE_NO_ANSWER_SENTENCE } from "../../shared/engine-close-copy.ts";
import { execCli, resolveCli } from "../procs.ts";
import { isCliExecutable } from "../env-path.ts";
import { engineLaunchFile } from "./isolation-cache.ts";

/** The 2.1.292 floor artifact contains Sonnet 5.5; see the captured support
 * evidence in docs/verification/model-defaults-artifacts.json. */
export const CLAUDE_MIN_VERSION = "2.1.292";

/** `2.1.295 (Claude Code)` -> [2, 1, 295]; null when no version is in the text. */
export function parseClaudeVersion(text: string): number[] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True only for a version that parses and is older than the minimum. */
export function claudeVersionBelow(version: string, minimum = CLAUDE_MIN_VERSION): boolean {
  const have = parseClaudeVersion(version);
  const need = parseClaudeVersion(minimum);
  if (!have || !need) return false;
  for (let i = 0; i < 3; i++) if (have[i]! !== need[i]!) return have[i]! < need[i]!;
  return false;
}

/** Raised before any launch when the installed Claude Code is older than the qualified minimum. The
 * turn settles through the same update_required path as a CLI that refuses a model or a flag. */
export class ClaudeUpdateRequired extends Error {
  readonly version: string;
  readonly code = "update_required";
  constructor(version: string) {
    super(CLAUDE_UPDATE_MESSAGE);
    this.name = "ClaudeUpdateRequired";
    this.version = version;
  }
}

/** The version check ran out of time: it says nothing about the version, so no update is offered and nothing is remembered. */
export class ClaudeNoAnswer extends Error {
  readonly code = "no_answer";
  constructor() { super(CLAUDE_NO_ANSWER_SENTENCE); this.name = "ClaudeNoAnswer"; }
}

export class ClaudeProbeMissing extends Error {
  readonly code = "ENOENT";
}

/** Failed probes block launches and are retried after this backoff. A probe that only ran out of time is not kept: the next message asks again. */
export const VERSION_FAILURE_BACKOFF_MS = 10 * 60_000;
/** A good answer stands while the executable is unchanged; past this age it is read again beside the messages, because a wrapper
 * script's target can change underneath it. */
const VERSION_SUCCESS_TTL_MS = 6 * 60 * 60_000;
interface VersionEntry { identity: string; at: number; version: Promise<string | null>; failed?: boolean; timedOut?: boolean; missing?: Error;
  /** The answer was good; the check that refreshes it runs beside the messages, never in front of them. */
  good?: boolean; refreshing?: boolean }
const versionCache = new Map<string, VersionEntry>();
export function resetClaudeVersionGate(): void { versionCache.clear(); }

/** The verdict on `cli --version`: "below" for a parsed version older than the minimum, "unknown"
 * for output with no version in it, "ok" otherwise. */
export function claudeVersionVerdict(output: string): "ok" | "below" | "unknown" {
  if (!parseClaudeVersion(output)) return "unknown";
  return claudeVersionBelow(output) ? "below" : "ok";
}

/** Path, mtime and size of each file the configured CLI launches through (the executable found on
 * the spawn PATH, and a Windows shim's script), so an update or reinstall is a new identity and is
 * probed again, and an unchanged CLI never is. Never its contents. */
export function claudeExecutableIdentity(cli: string, env: NodeJS.ProcessEnv): string {
  const resolved = resolveCli(cli, [], env.PATH ?? env.Path);
  const found = (name: string): string | undefined => {
    if (isAbsolute(name) || name.includes("/") || name.includes("\\")) return name;
    for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
      if (!dir) continue;
      const path = join(dir, name);
      if (isCliExecutable(path)) return path;
    }
    return undefined;
  };
  const stamp = (path: string | undefined): string => {
    if (!path) return "?";
    try {
      const real = realpathSync(path);
      const s = statSync(real);
      return `${real}@${s.mtimeMs}:${s.size}`;
    } catch { return `${path}@?`; }
  };
  const files = [stamp(found(resolved.command)), ...resolved.args.filter((arg) => isAbsolute(arg)).map(stamp)];
  return [cli, ...files].join("\n");
}

/** The X.Y.Z of the `--version` answer last probed for `cli`, or null when none is known (never probes). */
export async function knownClaudeCliVersion(cli: string): Promise<string | null> {
  const entry = versionCache.get(cli);
  if (!entry) return null;
  const answer = await entry.version;
  return answer?.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
}

/** Require a readable, qualified version before launch. Successes are kept by executable identity: once this app run read a good version
 * from a file, no message waits for that unchanged file again (an aged answer is refreshed beside it, and only a version read as too old takes
 * it back). Failed probes are backed off, a probe that ran out of time is forgotten; cancellation still ends the wait immediately. */
export async function requireClaudeCliVersion(cli: string, env: NodeJS.ProcessEnv, signal?: AbortSignal, run: typeof execCli = execCli, probeEnv?: () => Promise<NodeJS.ProcessEnv>): Promise<void> {
  if (signal?.aborted) return;
  engineLaunchFile(cli, { PATH: env.PATH }); // Preserve ENOENT when the binary is absent.
  const now = Date.now();
  const identity = claudeExecutableIdentity(cli, env);
  let entry = versionCache.get(cli);
  const held = entry?.identity === identity ? entry : undefined;
  if (held?.good) {
    if (now - held.at > VERSION_SUCCESS_TTL_MS && !held.refreshing) {
      held.refreshing = true;
      const fresh = probeVersion(cli, env, identity, run, probeEnv);
      void fresh.version.then((answer) => {
        held.refreshing = false;
        if (answer !== null && versionCache.get(cli) === held) versionCache.set(cli, fresh);
      });
    }
    return;
  }
  if (!held || now - held.at > (held.failed ? VERSION_FAILURE_BACKOFF_MS : VERSION_SUCCESS_TTL_MS)) {
    const fresh = probeVersion(cli, env, identity, run, probeEnv);
    versionCache.set(cli, entry = fresh);
    void fresh.version.then(() => { if (fresh.timedOut && versionCache.get(cli) === fresh) versionCache.delete(cli); });
  }
  const pending = entry!;
  const version = signal
    ? await new Promise<string | null | "aborted">((resolveWait) => {
        const onAbort = () => resolveWait("aborted");
        signal.addEventListener("abort", onAbort, { once: true });
        pending.version.then((value) => { signal.removeEventListener("abort", onAbort); resolveWait(value); });
      })
    : await pending.version;
  if (version === "aborted") return;
  // Keep a missing binary distinct from an unqualified installed version.
  if (pending.missing) throw new ClaudeProbeMissing(pending.missing.message);
  if (pending.timedOut) throw new ClaudeNoAnswer();
  if (version === null || claudeVersionVerdict(version) !== "ok") {
    throw new ClaudeUpdateRequired(version ?? "unknown");
  }
}

function probeVersion(cli: string, env: NodeJS.ProcessEnv, identity: string, run: typeof execCli, probeEnv?: () => Promise<NodeJS.ProcessEnv>): VersionEntry {
  const fresh: VersionEntry = { identity, at: Date.now(), version: Promise.resolve(null) };
  // the probe runs on `probeEnv` when given (the handed map a turn gets); a hand that cannot be made is a failed probe
  fresh.version = (probeEnv ? probeEnv().catch(() => null) : Promise.resolve(env)).then((spawnEnv) => new Promise<string | null>((resolveVersion) => {
    // the backoff runs from the failure, not from when the probe started
    const failed = () => { fresh.failed = true; fresh.at = Date.now(); resolveVersion(null); };
    if (!spawnEnv) return failed();
    // The file probed is the file the turn launches: resolved from the Murage env's PATH (engineLaunchFile), never the handed
    // map's shell PATH, which can name another build first. The handed map is only the env the probe runs with. No file
    // on that PATH is a failed probe, as an unspawnable cli always was.
    let probeFile: string;
    try { probeFile = engineLaunchFile(cli, { PATH: env.PATH }); } catch { return failed(); }
    run(probeFile, ["--version"], { timeout: 8000, env: spawnEnv }, (err, stdout) => {
      const failure = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
      if (failure?.code === "ENOENT") fresh.missing = failure;
      // killed at the time limit (as cliVersionReader reads it)
      fresh.timedOut = failure?.killed === true && typeof failure.code !== "string";
      if (failure) return failed();
      const answer = String(stdout ?? "").trim();
      fresh.good = claudeVersionVerdict(answer) === "ok";
      resolveVersion(answer);
    });
  }));
  return fresh;
}

export const CLAUDE_MANAGED_MCP_CONFLICT = "CLAUDE_MANAGED_MCP_CONFLICT";

export const CLAUDE_UPDATE_MESSAGE = "Claude Code needs an update to run Murage's bots. Run 'claude update', then try again.";
export const CLAUDE_MANAGED_MCP_MESSAGE =
  "This computer's managed Claude Code policy (managed-mcp.json) decides which MCP servers run, so Murage can't add its own tools beside it. Ask your administrator to allow Murage, or pick another engine for this bot.";

export interface ClaudeLaunchRefusal {
  stopReason: "update_required" | "managed_mcp_conflict";
  message: string;
  claudeUpdate?: true;
  errorKind?: typeof CLAUDE_MANAGED_MCP_CONFLICT;
}

/** The flags Murage launches Claude Code with (turns, helpers and the auth probe). Only a refusal
 * of one of these is ours to translate: an unknown option the owner smuggled in some other way is
 * not an update prompt. */
export const CLAUDE_LAUNCH_FLAGS = [
  "--strict-mcp-config", "--mcp-config", "--settings", "--disallowedTools", "--allowedTools", "--tools", "--effort",
  "--system-prompt-snapshot", "--append-system-prompt-file", "--include-partial-messages", "--no-session-persistence", "--add-dir",
  "--permission-mode", "--permission-prompt-tool", "--session-id", "--resume", "--model", "--output-format",
  "--input-format", "--verbose", "--no-chrome",
] as const;
const LAUNCH_FLAG = new Set<string>(CLAUDE_LAUNCH_FLAGS);

/** Reads a CLI's startup output for a refusal of Murage's own command line. Two answers count:
 * `error: unknown option '--x'` for one of CLAUDE_LAUNCH_FLAGS (a release older than the flag;
 * commander's wording on 2.1.281 and 2.1.295, with or without `error:` and in either quote, and
 * `--x=value`), and the refusal of `--strict-mcp-config` when a managed MCP policy is deployed
 * (`You cannot use --strict-mcp-config when an enterprise MCP config is present`, both versions on
 * the rig). Anything else, including an unknown option that is not ours, is not a refusal. Callers
 * pass only what the CLI printed before it started work (no `init` yet, or a one-shot that
 * failed), never a running turn's later output. */
export function claudeLaunchRefusal(output: string): ClaudeLaunchRefusal | null {
  if (/you cannot use --strict-mcp-config when an enterprise MCP config is present/i.test(output)) {
    return { stopReason: "managed_mcp_conflict", message: CLAUDE_MANAGED_MCP_MESSAGE, errorKind: CLAUDE_MANAGED_MCP_CONFLICT };
  }
  for (const match of output.matchAll(/^\s*(?:error:\s*)?unknown option:?\s*['"`]?(--[A-Za-z][\w-]*)/gim)) {
    if (LAUNCH_FLAG.has(match[1]!)) return { stopReason: "update_required", message: CLAUDE_UPDATE_MESSAGE, claudeUpdate: true };
  }
  return null;
}

/** The same refusal as an Error for one-shot helper calls, with `code` set to
 * CLAUDE_MANAGED_MCP_CONFLICT or `update_required`. */
export function claudeLaunchRefusalError(output: string): (Error & { code: string }) | null {
  const refusal = claudeLaunchRefusal(output);
  if (!refusal) return null;
  const error = new Error(refusal.message) as Error & { code: string };
  error.code = refusal.errorKind ?? refusal.stopReason;
  return error;
}
