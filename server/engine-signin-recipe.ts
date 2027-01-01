// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How a desktop signs an engine in (1.0.14, design ENGINE-SIGNIN-SIMPLE-1014.md): one fixed row per driver, and
// the exact argv and environment that row runs with. Pure: the route in server/index.ts hands in the live facts. Argv is
// never free text and nothing here comes from a renderer or a bot.
//
// Kinds, by what each CLI did detached with no TTY in a throwaway Linux container (no sign-in completed):
//   headless  it opens the owner's browser by itself, so electron/engine-login-local.mjs runs it with all stdio on ignore.
//   terminal  it needs a real terminal (a picker, or it refuses without a TTY). One button opens the recipe in a terminal.
//   none      no sign-in to run: an API key, an engine with no account, or a command that could not be resolved.
import { hermesHome, hermesProfileOf } from "./hermes-profiles.ts";
import { openclawAgentOf, openclawStateDir } from "./openclaw-profiles.ts";
import { ENGINE_ACCOUNT_NAMES, pinEngineAccount } from "./engine-account-env.ts";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export type EngineSigninKind = "headless" | "terminal" | "none";
/** Exact allow-list of a sign-in child's environment (G5), before the instance's own account keys. */
export const SIGNIN_BASE_ENV = Object.freeze(["PATH", "HOME", "USERPROFILE", "SystemRoot", "PATHEXT"]);
/** Rev 4 C5: the only names a row may add. Each says where an engine keeps its sign-in, and nothing else. A row with any
 * other name is refused here, so SSL_CERT_FILE, BASH_ENV, a proxy or a blocked name can never come back through a row. */
export const SIGNIN_ACCOUNT_ROOT_KEYS = Object.freeze(["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CODE_FORCE_WINDOWS_CREDMAN", "CODEX_HOME", "GROK_HOME", "GROK_AUTH_PATH", "KIMI_CODE_HOME", "CURSOR_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "DSH_HOME", "OPENCODE_CONFIG_DIR", "CLINE_DIR", "CLINE_DATA_DIR", "CLINE_PROVIDER_SETTINGS_PATH", "COMMANDCODE_API_ENV", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", "FACTORY_HOME_OVERRIDE", "HERMES_HOME", "FUIGO_HOME", "COPILOT_HOME", "LOCALAPPDATA", "APPDATA"]);
const ACCOUNT_ROOT_KEY_SET = new Set<string>(SIGNIN_ACCOUNT_ROOT_KEYS);
/** What the engine's own browser opener needs, and nothing else (amends G5). Read from the desktop session only, never from
 * instance environment, except for the approved account-root keys above. An instance cannot choose another display or shell. */
export const SIGNIN_OPENER_ENV: Readonly<Partial<Record<NodeJS.Platform, readonly string[]>>> = Object.freeze({
  linux: Object.freeze(["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS"]),
  win32: Object.freeze(["ComSpec", "windir", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"]),
});

interface SigninRoot { key?: string; fallback: readonly string[]; suffix?: readonly string[]; platforms?: Partial<Record<NodeJS.Platform, SigninRoot>> }

export interface EngineSigninRow {
  kind: EngineSigninKind;
  /** Arguments after the executable. Fixed. */
  args: readonly string[];
  /** The names this driver reads for its sign-in home. The only names past the base list. */
  accountKeys: readonly string[];
  root: SigninRoot;
  /** Plain measured reason for the kind, for the next reader. */
  measured: string;
}

/** What names or replaces a Claude login besides its folders. */
export const CLAUDE_LOGIN_NAMES = Object.freeze([
  "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "CLAUDE_CODE_OAUTH_SCOPES",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_PROFILE",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
] as const);

const NO_ROOT: SigninRoot = { fallback: [] };
const none = (measured: string): EngineSigninRow => ({ kind: "none", args: [], accountKeys: [], root: NO_ROOT, measured });
const terminal = (args: readonly string[], accountKeys: readonly string[], root: SigninRoot, measured: string): EngineSigninRow =>
  ({ kind: "terminal", args, accountKeys, root, measured });

/** Every driver Murage ships. A driver with no row is "none", and a test holds every driver with a sign-in command to a row. */
export const ENGINE_SIGNIN_TABLE: Readonly<Record<string, EngineSigninRow>> = Object.freeze({
  codex: { kind: "headless", args: ["login"], accountKeys: ["CODEX_HOME"], root: { key: "CODEX_HOME", fallback: [".codex"] }, measured: "0.166.0 detached: listens on 127.0.0.1:1455, opener called" },
  claudeAgent: { kind: "headless", args: ["auth", "login"], accountKeys: ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CODE_FORCE_WINDOWS_CREDMAN"], root: { key: "CLAUDE_CONFIG_DIR", fallback: [".claude"] }, measured: "2.1.316 detached: listens on a random port, opener called" },
  // Bare `login` picked device code in the container, so the row names the browser flow.
  grokAgent: { kind: "headless", args: ["login", "--oauth"], accountKeys: ["GROK_HOME", "GROK_AUTH_PATH"], root: { key: "GROK_HOME", fallback: [".grok"] }, measured: "1.0.70 detached: listens on a random port, opener called, alive 91 s" },
  kimiAgent: { kind: "headless", args: ["login", "--region", "global"], accountKeys: ["KIMI_CODE_HOME"], root: { key: "KIMI_CODE_HOME", fallback: [".kimi-code"] }, measured: "2.4.1 detached: device code only, the CLI opens the page itself" },
  cursorAgent: { kind: "headless", args: ["login"], accountKeys: ["CURSOR_CONFIG_DIR", "XDG_CONFIG_HOME"],
    root: { key: "CURSOR_CONFIG_DIR", fallback: [".cursor"], platforms: { linux: { key: "XDG_CONFIG_HOME", fallback: [".config", "cursor"], suffix: ["cursor"] }, darwin: { fallback: [".cursor"] } } }, measured: "2026.10.22 detached: opener called, process stayed alive" },
  opencodeGo: terminal(["auth", "login"], ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "OPENCODE_CONFIG_DIR"], { key: "XDG_DATA_HOME", fallback: [".local", "share", "opencode"], suffix: ["opencode"] }, "a picker, not headless"),
  // Not measured in a container: `copilot login` is GitHub's device flow, which shows a one-time code to type.
  deepseekAgent: terminal(["web"], ["DSH_HOME"], { key: "DSH_HOME", fallback: [".dsh"] }, "dsh web opens Settings, Models for the API key"),
  qwenAgent: terminal([], [], { fallback: [".qwen"] }, "interactive /auth selects the sign-in method"),
  copilotAgent: terminal(["login"], ["COPILOT_HOME"], { key: "COPILOT_HOME", fallback: [".copilot"] }, "device flow: shows a one-time code"),
  // Not measured in a container: `cmd login` opens a browser; COMMAND_CODE_API_KEY signs a server in without it.
  // Not measured in a container: `kiro-cli login` offers a method picker.
  kiroAgent: terminal(["login"], ["XDG_DATA_HOME", "LOCALAPPDATA"], {
    key: "XDG_DATA_HOME", fallback: [".local", "share", "kiro-cli"], suffix: ["kiro-cli"],
    platforms: {
      darwin: { fallback: ["Library", "Application Support", "kiro-cli"] },
      win32: { key: "LOCALAPPDATA", fallback: ["AppData", "Local", "kiro-cli"], suffix: ["kiro-cli"] },
    },
  }, "not measured; a terminal until a container proves it headless"),
  // Not measured in a container: `omp login` is the CLI's own sign-in and needs a terminal.
  ompAgent: terminal(["login"], [], { fallback: [".omp"] }, "not measured; a terminal until a container proves it headless"),
  devinAgent: terminal(["auth", "login"], ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "APPDATA"], {
    key: "XDG_DATA_HOME", fallback: [".local", "share", "devin"], suffix: ["devin"],
    platforms: { win32: { key: "APPDATA", fallback: ["AppData", "Roaming", "devin"], suffix: ["devin"] } },
  }, "explicit terminal sign-in"),
  commandCodeAgent: terminal(["login"], ["COMMANDCODE_API_ENV"], { fallback: [".commandcode"] }, "not measured; a terminal until a container proves it headless"),
  clineAgent: terminal(["auth"], ["CLINE_DIR", "CLINE_DATA_DIR", "CLINE_PROVIDER_SETTINGS_PATH"], { key: "CLINE_DIR", fallback: [".cline"] }, "refuses without a TTY"),
  // Not measured yet (GAP-MUSE-PROBES.md probe 6): `muse login` comes from upstream and OpenClaw, and a terminal works
  // whether or not it needs a TTY. Muse keeps its sign-in under $XDG_CONFIG_HOME/muse or ~/.config/muse.
  museCode: terminal(["login"], ["XDG_CONFIG_HOME"], { key: "XDG_CONFIG_HOME", fallback: [".config", "muse"], suffix: ["muse"] }, "not measured (probe 6); a terminal until a container proves it headless"),
  droidAgent: terminal([], ["FACTORY_HOME_OVERRIDE"], { key: "FACTORY_HOME_OVERRIDE", fallback: [".factory"], suffix: [".factory"] }, "1.1.0 pipes: draws a picker and prints no link"),
  openclawAgent: terminal(["onboard"], ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"], { fallback: [".openclaw"] }, "2026.10.5 pipes: refuses, needs a TTY"),
  hermesAgent: terminal(["setup"], ["HERMES_HOME"], { key: "HERMES_HOME", fallback: [".hermes"] }, "0.22.5 pipes: refuses, no TTY, prints no link"),
  // agy 1.4.12 has no sign-in subcommand: `auth` and `login` are refused as stray arguments, so a first run is the sign-in.
  antigravityAgent: terminal([], [], { fallback: [".gemini"] }, "1.4.12 pipes: prints nothing, no sign-in subcommand"),
  // Stays on FluxKeyCard in EngineSetup. Bare `login` exits 2 with no TTY, so it is never called here.
  fuigoAgent: none("the Flux key card, or a plan through Murage"),
  // The sign-in command itself holds the API key in argv, so it never gets a run button: the key box in Engines takes it.
  minimax: none("an API key in argv; the key path takes it"),
  grok: none("API key"),
  "openai-compat": none("API key or local server"),
  piAgent: none("no account of its own"),
  geminiAgent: none("no sign-in command"),
  customAcp: none("owner's own agent"),
  boxAgent: none("runs on the box"),
});

const lower = (name: string) => name.toUpperCase();

/** `{ ...source, ...instance }` the way the platform reads names: on Windows `Path` and `PATH` are one variable. */
function mergedEnv(source: Record<string, string | undefined>, instance: Record<string, string> | undefined, platform: NodeJS.Platform) {
  const map = new Map<string, string>();
  const key = (name: string) => platform === "win32" ? lower(name) : name;
  for (const layer of [source, instance ?? {}]) for (const [name, value] of Object.entries(layer)) if (typeof value === "string") map.set(key(name), value);
  return (name: string) => map.get(key(name));
}

const clean = (value: string | undefined): string | undefined => typeof value === "string" && value.length > 0 && !/[\u0000\r\n]/.test(value) ? value : undefined;

export interface SigninEnvInput {
  row: Pick<EngineSigninRow, "accountKeys">;
  source: Record<string, string | undefined>;
  instanceEnvironment?: Record<string, string>;
  /** The PATH the server launches engines with. */
  searchPath: string;
  platform: NodeJS.Platform;
  /** The environment a chat of this instance gets (ProviderInstance.accountEnvironment). It alone says where the account is. */
  account?: Record<string, string | undefined>;
}

/** The whole environment of a sign-in child, and the names of everything left out. Nothing passes by default:
 * no token, key, base URL, proxy, NODE_OPTIONS, DYLD_* or LD_PRELOAD reaches a sign-in, whatever its spelling. */
export function buildSigninEnv({ row, source, instanceEnvironment, searchPath, platform, account }: SigninEnvInput): { env: Record<string, string>; unsetKeys: string[] } {
  const read = account ? mergedEnv(account, undefined, platform) : mergedEnv(source, instanceEnvironment, platform);
  const env: Record<string, string> = {};
  for (const name of SIGNIN_BASE_ENV) {
    if (name === "PATH") continue;
    if (platform !== "win32" && (name === "USERPROFILE" || name === "SystemRoot" || name === "PATHEXT")) continue;
    const value = clean(read(name));
    if (value) env[name] = value;
  }
  env.PATH = searchPath;
  for (const name of row.accountKeys) {
    if (!ACCOUNT_ROOT_KEY_SET.has(name)) continue;
    const value = read(name);
    // Set and empty is a choice of its own: Claude reads an empty secure store name as the default one.
    if (value === "" || clean(value)) env[name] = value!;
  }
  const session = mergedEnv(source, undefined, platform);
  for (const name of SIGNIN_OPENER_ENV[platform] ?? []) {
    // An approved account-root override (Kiro's LOCALAPPDATA) already won over the desktop session.
    if (env[name]) continue;
    const value = clean(session(name));
    if (value) env[name] = value;
  }
  pinEngineAccount(env, source, platform);
  const kept = new Set(Object.keys(env).map(lower));
  const unsetKeys = [...new Set(Object.keys(source).filter((name) => !kept.has(lower(name))))].sort();
  return { env, unsetKeys };
}

export interface ResolvedArgv { command: string; args: string[] }

export interface SigninExecutableInput {
  /** The instance's cli value. */
  cli: string;
  args: readonly string[];
  platform: NodeJS.Platform;
  /** resolveCli: Windows shims to their target, a wrapper's fixed words ahead of the args. */
  resolve: (cli: string, args: string[]) => ResolvedArgv;
  /** Absolute paths for a bare name, on the PATH engines launch with, first one first. */
  candidates: (name: string) => string[];
  /** realpath; throws when the file is gone. */
  realpath: (file: string) => string;
}

/** Absolute realpath and prefix args (A6, G4), or null when there is none, or a Windows shim could not be read. Never a shell. */
export function resolveSigninArgv({ cli, args, platform, resolve, candidates, realpath }: SigninExecutableInput): string[] | null {
  const resolved = resolve(cli, [...args]);
  const absolute = (platform === "win32" ? win32 : posix).isAbsolute(resolved.command) ? resolved.command : candidates(resolved.command)[0];
  if (!absolute) return null;
  let real: string;
  try { real = realpath(absolute); } catch { return null; }
  if (!real || !(platform === "win32" ? win32 : posix).isAbsolute(real)) return null;
  if (platform === "win32" && /\.(?:cmd|bat|ps1)$/i.test(real)) return null;
  return [real, ...resolved.args];
}

export interface EngineSigninRecipe {
  driverKind?: string;
  kind: EngineSigninKind;
  argv: string[];
  env: Record<string, string>;
  unsetKeys: string[];
  accountRoot: string;
  /** A terminal runs on the owner's own environment with the account name and roots pinned. */
  accountEnv: Record<string, string>;
  /** Names that would point the sign-in at another account and that a chat of this instance does not get. */
  accountUnset: string[];
  label: string;
}

export interface EngineSigninRecipeInput {
  driverKind: string;
  label: string;
  cli: string | undefined;
  source: Record<string, string | undefined>;
  instanceEnvironment?: Record<string, string>;
  searchPath: string;
  platform: NodeJS.Platform;
  account?: Record<string, string | undefined>;
  /** The instance's saved config: a Hermes profile or an OpenClaw agent has a sign-in of its own. */
  config?: unknown;
  resolve: SigninExecutableInput["resolve"];
  candidates: SigninExecutableInput["candidates"];
  realpath: SigninExecutableInput["realpath"];
}

function accountRootOf(row: EngineSigninRow, read: (name: string) => string | undefined, platform: NodeJS.Platform): string {
  const home = (row === ENGINE_SIGNIN_TABLE.copilotAgent && platform === "win32" && read("USERPROFILE")) || read("HOME") || read("USERPROFILE") || homedir();
  const paths = platform === "win32" ? win32 : posix;
  const root = row.root.platforms?.[platform] ?? row.root;
  if (root.key) {
    const set = clean(read(root.key));
    if (set && paths.isAbsolute(set)) return paths.join(set, ...(root.suffix ?? []));
  }
  return root.fallback.length ? paths.join(home, ...root.fallback) : "";
}

/** The one recipe for an instance. A row with nothing to run, or a command that cannot be resolved, is kind "none" with an empty argv. */
export function buildEngineSigninRecipe(input: EngineSigninRecipeInput): EngineSigninRecipe {
  const row = ENGINE_SIGNIN_TABLE[input.driverKind] ?? none("unknown driver");
  const { env, unsetKeys } = buildSigninEnv({ row, source: input.source, instanceEnvironment: input.instanceEnvironment, searchPath: input.searchPath, platform: input.platform, account: input.account });
  const read = input.account ? mergedEnv(input.account, undefined, input.platform) : mergedEnv(input.source, input.instanceEnvironment, input.platform);
  const paths = input.platform === "win32" ? win32 : posix;
  let accountRoot = accountRootOf(row, read, input.platform), args = row.args;
  if (input.driverKind === "claudeAgent" && env.CLAUDE_SECURESTORAGE_CONFIG_DIR) accountRoot = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  if (input.driverKind === "grokAgent" && env.GROK_AUTH_PATH) accountRoot = paths.dirname(env.GROK_AUTH_PATH);
  if (input.driverKind === "clineAgent") accountRoot = env.CLINE_PROVIDER_SETTINGS_PATH ? paths.dirname(env.CLINE_PROVIDER_SETTINGS_PATH) : paths.join(env.CLINE_DATA_DIR || paths.join(accountRoot, "data"), "settings");
  if (input.driverKind === "hermesAgent") {
    const profile = hermesProfileOf(input.config);
    args = ["-p", profile, ...args];
    accountRoot = hermesHome({ ...env }, profile);
  }
  if (input.driverKind === "openclawAgent") {
    const agent = openclawAgentOf(input.config);
    if ((input.config as { agent?: unknown } | null | undefined)?.agent === agent) args = ["models", "auth", "login", "--agent", agent];
    accountRoot = paths.join(openclawStateDir({ ...env }), "agents", agent, "agent");
  }
  const argv = row.kind !== "none" && input.cli
    ? resolveSigninArgv({ cli: input.cli, args, platform: input.platform, resolve: input.resolve, candidates: input.candidates, realpath: input.realpath })
    : null;
  const accountEnv = Object.fromEntries(row.accountKeys.flatMap((name) => ACCOUNT_ROOT_KEY_SET.has(name) && env[name] !== undefined ? [[name, env[name]]] : []));
  // The owner's terminal has the desktop's home; an instance with a home of its own signs in there.
  const home = input.platform === "win32" ? "USERPROFILE" : "HOME";
  if (env[home] && env[home] !== mergedEnv(input.source, undefined, input.platform)(home)) accountEnv[home] = env[home];
  const accountUnset = [...row.accountKeys, ...(input.driverKind === "claudeAgent" ? CLAUDE_LOGIN_NAMES : [])].filter(name => read(name) === undefined);
  if (!argv) return { kind: "none", argv: [], env: {}, unsetKeys: [], accountRoot, accountEnv, accountUnset, label: input.label };
  for (const name of ENGINE_ACCOUNT_NAMES) if (env[name]) accountEnv[name] = env[name];
  return { kind: row.kind, driverKind: input.driverKind, argv, env, unsetKeys, accountRoot, accountEnv, accountUnset, label: input.label };
}

/** `command` for the owner's own terminal. Where that terminal would sign in to another account than this instance's chats use, the
 *  names that decide it are set for this one command and put back afterwards. */
export function accountCommand(command: string, recipe: Pick<EngineSigninRecipe, "accountEnv" | "accountUnset">, terminal: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string {
  const has = mergedEnv(terminal, undefined, platform);
  const values = Object.entries(recipe.accountEnv).filter(([name, value]) => !(ENGINE_ACCOUNT_NAMES as readonly string[]).includes(name) && has(name) !== value);
  return scopedShellCommand(command, recipe.accountUnset.filter(name => has(name) !== undefined), values, platform);
}

export function scopedShellCommand(command: string, unset: readonly string[], values: readonly (readonly [string, string])[], platform: NodeJS.Platform = process.platform): string {
  if (!unset.length && !values.length) return command;
  if (platform === "win32") {
    const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
    const names = [...new Set([...unset, ...values.map(([name]) => name)])];
    return `& { $murageAccountKeys = ${names.map(quote).join(",")}; $murageAccountSaved = @{}; foreach ($key in $murageAccountKeys) { $murageAccountSaved[$key] = [Environment]::GetEnvironmentVariable($key, 'Process'); [Environment]::SetEnvironmentVariable($key, $null, 'Process') }; try { ${values.map(([name, value]) => `$env:${name} = ${quote(value)}; `).join("")}${command} } finally { foreach ($key in $murageAccountKeys) { [Environment]::SetEnvironmentVariable($key, $murageAccountSaved[$key], 'Process') } } }`;
  }
  const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
  return `(${unset.length ? `unset ${unset.join(" ")}; ` : ""}${values.map(([name, value]) => `export ${name}=${quote(value)}; `).join("")}${command})`;
}

/** SWEEP-1210 SE27: an engine Murage signs in itself (a row here) is never sent to a terminal command; the owner reads the
 *  line next to Murage's own Sign in button. An engine with no row keeps its own note. */
export function signInNeededLine(driverKind: string, name: string, own: string): string {
  const row = ENGINE_SIGNIN_TABLE[driverKind];
  return row && row.kind !== "none" ? `${name} is not signed in. Sign in below.` : own;
}
