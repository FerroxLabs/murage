import { NotModelRequest } from "../../../shared/engine-transport.ts";
import { registerBusyloopPayloadSite } from "../../../shared/flux-route.ts";
// Factory Droid harness support — the `droid` CLI over ACP stdio
// (`droid exec -o acp`), on the Factory login (~/.factory/auth.v2.file) or a
// FACTORY_API_KEY. The generic protocol runtime lives in acp/core.ts; this
// file is only the per-harness quirks. Verified against droid 0.196.0:
// initialize reports protocolVersion 1, loadSession:true (session/load resume
// works), promptCapabilities image+embeddedContext, and authMethods
// device-pairing + factory-api-key.
//
// UNLIKE every other ACP harness here, droid ignores argv for session
// settings. `droid exec --help` says so under "Stream JSON-RPC Mode": "CLI
// flags do not configure JSON-RPC sessions: -m/--model, --auto,
// -r/--reasoning-effort, and --disable-builtin-skills are still validated,
// but session settings come from JSON-RPC requests." So a `-m` that only
// reaches argv is accepted and then ignored, and the session runs whatever
// ~/.factory/settings.json selected. Model and autonomy are session config
// options set over the wire (session/set_model, session/set_mode), which is
// why both live in configureSession() below and NOT in spawnArgs.
import { createHash } from "node:crypto";
import { writeFileSync } from "../../counted-fs.ts";
import { loginFileThere } from "../../engine-account-env.ts";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { decodeInjectId, hostApiKey, localHost, mergeLocalInject, type LocalHost } from "../local-inject.ts";
import { isPlainObject, keepNativeConfigPrivate, readNativeJsonConfig, writeNativeConfigPrivate } from "../native-config-file.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";
import type { SendTurnInput } from "../../contracts.ts";
import { pathExists, readText } from "../isolation-cache.ts";
import { currentScopeHome, engineUpdateRequired, registerScopeReconstructor, scopedCliHome, scopedCliHomeRoot, type ScopedCliHomeSpec } from "../scoped-cli-home.ts";
import { engineReach } from "../../flux-engine-reach.ts";

// FACTORY_HOME_OVERRIDE replaces the HOME the CLI resolves, NOT the data root:
// droid builds every path as <home>/.factory/… (verified against 0.196.0 —
// `FACTORY_HOME_OVERRIDE=/tmp/x droid exec -o acp` created /tmp/x/.factory/).
// Kimi's KIMI_CODE_HOME is a data root; this one is not, so the `.factory`
// segment stays on both branches.
//
// Which credential file exists depends on the `secure_auth_storage` feature
// flag droid fetches for the account: with secure storage on it writes
// auth.v2.loginkeychain (macOS) or auth.v2.keyring (keytar), and only falls
// back to auth.v2.file when that write fails. droid's own check tries all of
// them, so checking one name alone reports a fresh signed-in login as logged
// out. Names read from the 0.196.0 binary.
const AUTH_FILES = ["auth.v2.file", "auth.v2.loginkeychain", "auth.v2.keyring"];

function authFilePaths(env: Record<string, string | undefined>) {
  return AUTH_FILES.map((name) => join(factoryHome(env), ".factory", name));
}

// droid's real catalog is half user-local: `custom:` providers (Azure, a
// local LM Studio server, …) live in ~/.factory/settings.json, the user
// orders the picker with modelFavorites, and sessionDefaultSettings.model is
// the model the CLI itself starts on. None of that can be enumerated from a
// static list, so read it and fall back to the built-in slice if unreadable.
interface FactoryCustomModel {
  id?: string;
  model?: string;
  displayName?: string;
  baseUrl?: string;
  apiKey?: string;
  provider?: string;
}

interface FactorySettings {
  customModels?: FactoryCustomModel[];
  modelFavorites?: string[];
  sessionDefaultSettings?: { model?: string };
}

const INJECT_ID_PREFIX = "custom:murage-";

export function droidInjectId(host: string, model: string): string {
  const safe = `${host}-${model}`.replace(/[^a-zA-Z0-9._+-]+/g, "-").replace(/-+/g, "-");
  return `${INJECT_ID_PREFIX}${safe}`;
}

// 1.0.27 also put its id on hand-written rows. Only its generated model name and shape identify its own row after a rename.
function droidRow(row: FactoryCustomModel, host: LocalHost): boolean {
  if (typeof row.model !== "string" || typeof row.id !== "string" || row.provider !== "generic-chat-completion-api" || typeof row.apiKey !== "string"
    || typeof row.displayName !== "string" || !row.displayName.startsWith(`${row.model} (`) || !row.displayName.endsWith(")")) return false;
  const id = droidInjectId(host.id, row.model);
  return row.id === id || row.id === droidInjectId(`managed-${host.id}`, row.model)
    || (row.id.startsWith(`${id}-`) && /^\d+$/.test(row.id.slice(id.length + 1)));
}

// A private CLI home can outlive an address change. Only follow the row at the address we actually wrote there.
const writtenAddress = new Map<string, string>();

function factoryHome(env: Record<string, string | undefined>): string {
  return env.FACTORY_HOME_OVERRIDE || env.HOME || env.USERPROFILE || homedir();
}

/** Upsert a BYOK custom model so session/set_model can reach the local host. */
export function ensureDroidInjectModel(
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const inject = decodeInjectId(modelId);
  if (!inject) return modelId;
  const host = localHost(inject.host);
  if (!host) return modelId;

  let id = droidInjectId(host.id, inject.model);
  const dir = join(factoryHome(env), ".factory");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "settings.json");
  const home = env.HOME || env.USERPROFILE || homedir();
  const settings: FactorySettings & Record<string, unknown> = readNativeJsonConfig(path, home)?.value ?? {};
  const custom = Array.isArray(settings.customModels) ? [...settings.customModels] : [];
  const added = host.source === "added";
  const apiKey = hostApiKey(host, env);
  const match = custom.find(row => row?.model === inject.model && droidRow(row, host)
    && (row.baseUrl === host.baseUrl || typeof row.baseUrl === "string" && row.baseUrl === writtenAddress.get(path + "\0" + row.id)))
    ?? custom.find(row => row?.model === inject.model && row.baseUrl === host.baseUrl && (row.id || !added));
  if (match) {
    if (!match.id) match.id = id;
    else if (added && droidRow(match, host) && (match.baseUrl !== host.baseUrl || match.apiKey !== apiKey)) {
      Object.assign(match, { baseUrl: host.baseUrl, apiKey });
    } else {
      keepNativeConfigPrivate(path);
      return match.id;
    }
    id = match.id;
  } else {
    const base = id;
    for (let n = 2; custom.some(row => row?.id === id); n++) id = `${base}-${n}`;
    custom.push({
      id, model: inject.model, displayName: `${inject.model} (${host.label})`,
      baseUrl: host.baseUrl, apiKey, provider: "generic-chat-completion-api",
    });
  }
  settings.customModels = custom;
  writeNativeConfigPrivate(path, `${JSON.stringify(settings, null, 2)}\n`, home);
  if (added) writtenAddress.set(path + "\0" + id, host.baseUrl);
  return id;
}

/** Spec A3: drop the BYOK rows Murage wrote for a removed local server, known by the id Murage gave them. */
export function removeDroidLocalHost(
  host: LocalHost,
  env: Record<string, string | undefined> = process.env,
): "removed" | "absent" {
  const path = join(factoryHome(env), ".factory", "settings.json");
  const existing = readNativeJsonConfig(path, env.HOME || env.USERPROFILE || homedir());
  if (!existing) return "absent";
  const rows = existing.value.customModels;
  if (!Array.isArray(rows)) return "absent";
  const kept = rows.filter((row) => !(isPlainObject(row) && row.baseUrl === host.baseUrl && droidRow(row, host)));
  if (kept.length === rows.length) return "absent";
  writeNativeConfigPrivate(path, `${JSON.stringify({ ...existing.value, customModels: kept }, null, 2)}\n`, env.HOME || env.USERPROFILE || homedir());
  return "removed";
}

/** ACP `session/new` throws "Authentication required" unless a Factory
 *  login or FACTORY_API_KEY is present — even for a BYOK custom model.
 *  Droid 0.198 only checks that the env var is set, then uses the
 *  custom row's own key for the local host. Do not invent a key for
 *  subscription models, and do not overwrite a real Factory key. */
export function applyDroidLocalAuthEnv(
  env: Record<string, string | undefined>,
  modelId: string | undefined,
): void {
  if (!decodeInjectId(modelId)) return;
  if (env.FACTORY_API_KEY?.trim()) return;
  // session/new already succeeds on a Factory login file. A placeholder
  // FACTORY_API_KEY can take precedence over that login, so leave env
  // alone when one of the auth files is present.
  if (authFilePaths(env).some(existsSync)) return;
  env.FACTORY_API_KEY = "murage-local";
}

function readSettings(env: Record<string, string | undefined>): FactorySettings {
  return registerBusyloopPayloadSite("read", JSON.parse(readFileSync(join(factoryHome(env), ".factory", "settings.json"), "utf8"))) as FactorySettings;
}

async function resolveModels(env: Record<string, string | undefined>) {
  let catalog = MODELS;
  try {
    const settings = readSettings(env);
    const custom = (settings.customModels ?? []).flatMap((m) => {
      // Live inject rows come from mergeLocalInject as host::model. Skip the
      // BYOK copies we wrote so the picker does not list the same model twice.
      if (m.id?.startsWith(INJECT_ID_PREFIX)) return [];
      const id = m.id || (m.model ? `custom:${m.model}` : "");
      if (!id) return [];
      return [{ id, label: m.displayName || m.model || id, custom: true as const }];
    });
    const merged = [...custom, ...MODELS.options.filter((o) => !custom.some((c) => c.id === o.id))];

    // Favourites first, in the user's own order; everything else keeps its
    // existing order (Array.prototype.sort is stable).
    const rank = new Map((settings.modelFavorites ?? []).map((id, i) => [id, i]));
    const options = merged.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));

    const configured = settings.sessionDefaultSettings?.model;
    const fallback = options[0]?.id ?? MODELS.default;
    catalog = {
      default: configured && options.some((o) => o.id === configured) ? configured : fallback,
      options,
    };
  } catch {
    // no settings file yet, or unreadable: ship the built-ins
  }
  return mergeLocalInject(catalog, env);
}

// droid answers a rejected setting with a bare JSON-RPC message ("Model not
// recognized", "Method not found") that reaches the error card verbatim,
// naming neither the engine nor the setting that failed. Say what we asked for.
async function applySetting(
  request: (method: string, params: unknown, timeoutMs?: number) => Promise<any>,
  method: string,
  params: Record<string, unknown>,
  what: string,
) {
  try {
    await NotModelRequest("ACP catalog probe or session configuration; no session/prompt is submitted", request(method, params));
  } catch (e) {
    throw new Error(
      `Droid rejected ${what} via ${method}: ${(e as Error).message}. ` +
        `Check that \`droid\` is current (0.196.0+ supports it) and that this account can use that value.`,
    );
  }
}

// Autonomy maps onto droid's session modes (session/new advertises
// normal | spec | auto-low | auto-medium | auto-high). Always set it
// explicitly: ~/.factory/settings.json can pin a mode, and inheriting it
// would either make every session yolo or make fullAuto silently ask.
const MODE_DEFAULT = "normal"; // auto-approves reads only; everything else asks
const MODE_FULL_AUTO = "auto-high";

// A curated slice of `droid exec -m <bogus>`'s built-in catalog (0.196.0 lists
// 43). Custom models from ~/.factory/settings.json are per-machine and carry a
// `custom:` prefix, so they can't be enumerated statically; a bot can still be
// switched onto one through the model picker (PATCH /api/bots/:id).
// Exact IDs: https://docs.factory.com/models (read again 2026-12-26); each one is also in the built-in
// catalog of droid 1.42.0. The models that page marks Deprecated are not added.
const MODELS = {
  default: "claude-opus-5-6",
  options: [
    { id: "auto", label: "Auto (Factory picks)" },
    { id: "claude-fable-5.2", label: "Claude Fable 5.2" },
    { id: "claude-fable-5.1", label: "Claude Fable 5.1" },
    { id: "claude-fable-5", label: "Claude Fable 5" },
    { id: "claude-opus-5-6", label: "Claude Opus 5.6" },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
    { id: "claude-opus-5-5-fast", label: "Claude Opus 5.5 Fast" },
    { id: "claude-opus-5-fast", label: "Claude Opus 5 Fast" },
    { id: "claude-opus-4-8", label: "Claude Opus 4.8" },
    { id: "claude-opus-4-8-fast", label: "Claude Opus 4.8 Fast" },
    { id: "claude-opus-4-7", label: "Claude Opus 4.7" },
    { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
    { id: "claude-opus-4-5-20251101", label: "Claude Opus 4.5" },
    { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6" },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
    { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
    { id: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
    { id: "gpt-6.3-astra-fast", label: "GPT-6.3 Astra Fast" },
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
    { id: "gpt-6.2-sol-fast", label: "GPT-6.2 Sol Fast" },
    { id: "gpt-6.2-sol-ultrafast", label: "GPT-6.2 Sol Ultra Fast" },
    { id: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
    { id: "gpt-6.2-astra-fast", label: "GPT-6.2 Astra Fast" },
    { id: "gpt-6.2-astra-ultrafast", label: "GPT-6.2 Astra Ultra Fast" },
    { id: "gpt-6-astra", label: "GPT-6 Astra" },
    { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
    { id: "gpt-6.1-sol-ultrafast", label: "GPT-6.1 Sol Ultra Fast" },
    { id: "gpt-6-sol", label: "GPT-6 Sol" },
    { id: "gpt-6-sol-fast", label: "GPT-6 Sol Fast" },
    { id: "gpt-5.6-sol-fast", label: "GPT-5.6 Sol Fast" },
    { id: "gpt-6-luna", label: "GPT-6 Luna" },
    { id: "gpt-6-luna-fast", label: "GPT-6 Luna Fast" },
    { id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
    { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
    { id: "gpt-5.5", label: "GPT-5.5" },
    { id: "gpt-5.5-fast", label: "GPT-5.5 Fast" },
    { id: "gpt-5.5-pro", label: "GPT-5.5 Pro" },
    { id: "gpt-5.4", label: "GPT-5.4" },
    { id: "gpt-5.4-fast", label: "GPT-5.4 Fast" },
    { id: "gpt-5.4-mini", label: "GPT-5.4 Mini" },
    { id: "gpt-5.4-mini-fast", label: "GPT-5.4 Mini Fast" },
    { id: "gpt-5.3-codex", label: "GPT-5.3-Codex" },
    { id: "gpt-5.3-codex-fast", label: "GPT-5.3-Codex Fast" },
    { id: "gpt-5.2", label: "GPT-5.2" },
    { id: "gemini-4-neon", label: "Gemini 4 Neon" },
    { id: "gemini-helium", label: "Gemini Helium" },
    { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
    { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
    { id: "gemini-4-argon", label: "Gemini 4 Argon" },
    { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
    { id: "gemini-3.7-flash", label: "Gemini 3.7 Flash" },
    { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash" },
    { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash" },
    { id: "gemini-3-flash-preview", label: "Gemini 3 Flash" },
    { id: "grok-4.7", label: "Grok 4.7" },
    { id: "grok-4.5", label: "Grok 4.5" },
    { id: "inkling", label: "Inkling" },
    { id: "mistral-5-flash", label: "Mistral 5 Flash" },
    { id: "mistral-5-nano", label: "Mistral 5 Nano" },
    { id: "mistral-large-4", label: "Mistral Large 4" },
    { id: "mistral-medium-3.5", label: "Mistral Medium 3.5" },
    { id: "glm-5.4", label: "GLM-5.4" },
    { id: "glm-5.3-flash", label: "GLM-5.3-Flash" },
    { id: "glm-5.3", label: "GLM-5.3" },
    { id: "glm-5.2-fast", label: "GLM-5.2 Fast" },
    { id: "kimi-k3.1-pro", label: "Kimi K3.1 Pro" },
    { id: "qwen3.8-max", label: "Qwen3.8 Max" },
    { id: "nemotron-3.5-super", label: "Nemotron 3.5 Super" },
    { id: "nemotron-3-ultra", label: "Nemotron 3 Ultra" },
    { id: "deepseek-v4.1-flash-1214", label: "DeepSeek V4.1 Flash 1214" },
    { id: "deepseek-v4.1-flash-1017", label: "DeepSeek V4.1 Flash 1017" },
    { id: "deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash" },
    { id: "minimax-m3.1-flash", label: "MiniMax M3.1 Flash" },
    { id: "minimax-m3", label: "MiniMax M3" },
    { id: "muse-spark-1.3", label: "Muse Spark 1.3" },
    { id: "muse-spark-1.2", label: "Muse Spark 1.2" },
    { id: "beam-1.0", label: "Beam 1.0" },
    { id: "ergo-1.0", label: "Ergo 1.0" },
    { id: "claude-opus-5", label: "Claude Opus 5" },
    { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
    { id: "claude-haiku-4-5-20251001", label: "Claude Haiku 4.5" },
    { id: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
    { id: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
    { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro" },
    { id: "glm-5.2", label: "GLM 5.2" },
    { id: "kimi-k3", label: "Kimi K3" },
    { id: "grok-4.6", label: "Grok 4.6" },
  ],
};

/**
 * The owner's personal Droid setup out of bot turns. Under ACP droid loads
 * ~/.factory/mcp.json servers, settings.json hooks (SessionStart and
 * UserPromptSubmit fire), droids, skills, commands and AGENTS.md, plus
 * ~/.agents skills (rig, droid 0.238.0: 128 tools, 62 of them three personal
 * servers, four personal markers in the prompt). `--settings` only merges
 * (hooks and `disabled` servers in it changed nothing) and `--remove-tools
 * MCP:<server>` still starts the server, so the lever is FACTORY_HOME_OVERRIDE
 * (droid resolves `.factory` and `.agents` under it): a Murage-owned home, one
 * per bot, whose `.factory` holds copies of settings.json and settings.local.json
 * without hooks or servers (model and BYOK fields stay) and links to the login
 * files only; sessions, droids, skills and commands are the bot's own. The login files are linked
 * even before they exist; droid writes them with `atomically`, which resolves
 * the real path and renames onto it, so the owner's file is updated and the
 * link stays. After: only Murage's servers start, no hook fires, 66 tools.
 * Applied from 0.196.0, the earliest version with FACTORY_HOME_OVERRIDE proved to replace the CLI's HOME and root `.factory` under it (acp.test.ts: auth.v2.file lands at <home>/.factory, verified against 0.196.0; the closed-source binary has no earlier evidence). The full effect (servers, hooks, droids, skills out) was rig-measured at 0.238.0; older or unknown: the bot's turn is rejected and the owner is told to update droid.
 * An owner-set FACTORY_HOME_OVERRIDE is the real home being mirrored.
 */
export const DROID_SCOPED_HOME_MIN = [0, 196, 0] as const;
/** settings.json keys that run or mount the owner's own things. */
const DROID_PERSONAL_SETTINGS_KEYS = ["hooks", "mcpServers", "mcp"];

function droidVersionAtLeast(version: string | undefined, min: readonly number[]): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  return v[0]! !== min[0]! ? v[0]! > min[0]! : v[1]! !== min[1]! ? v[1]! > min[1]! : v[2]! >= min[2]!;
}

function droidScopeSpec(realFactory: string, botId: string | undefined, byKey: boolean): ScopedCliHomeSpec {
  const loginByKey = process.platform === "win32" && byKey;
  return {
    kind: "droid",
    realHome: realFactory,
    subdir: ".factory",
    botId,
    share: AUTH_FILES.concat("auth.v2.key"),
    loginsByPath: loginByKey,
    rebuildInputs: loginByKey ? { loginByKey: "1" } : {},
    cache: ["logs"],
    // settings.json and settings.local.json (droid layers the local file over it) are copies without the keys
    // that run or mount the owner's own things; model, BYOK and display settings stay.
    generated: () => {
      const out: Record<string, string> = {};
      for (const name of ["settings.json", "settings.local.json"]) {
        const path = join(realFactory, name);
        let settings: Record<string, unknown> = {};
        try {
          const parsed = registerBusyloopPayloadSite("read", JSON.parse(readText(path))) as unknown;
          if (isPlainObject(parsed)) settings = { ...parsed };
        } catch { pathExists(path); if (name === "settings.local.json") continue; }
        for (const key of DROID_PERSONAL_SETTINGS_KEYS) delete settings[key];
        out[name] = `${JSON.stringify(settings, null, 2)}\n`;
      }
      return out;
    },
  };
}
registerScopeReconstructor("droid", ({ realHome, botId, inputs }) => droidScopeSpec(realHome, botId, inputs.loginByKey === "1"));

/** Point FACTORY_HOME_OVERRIDE at the scoped home on a proven droid. Throws when the scope cannot be built. */
export function scopeDroidHome(env: Record<string, string | undefined>, cliVersion: string | undefined, botId?: string): void {
  // Fails closed: no catch here. The turn path retries contention and rejects the turn (withScopeRetry) rather than start in the owner's own home.
  // Fails closed on a version that is unknown (the probe was retried) or older than the first proven one.
  if (!droidVersionAtLeast(cliVersion, DROID_SCOPED_HOME_MIN)) throw engineUpdateRequired("Droid", cliVersion?.trim() || undefined, DROID_SCOPED_HOME_MIN);
  const realHome = factoryHome(env);
  const byKey = Boolean(env.FACTORY_API_KEY?.trim()) && env.FACTORY_API_KEY !== "murage-local";
  if (realHome.startsWith(scopedCliHomeRoot("droid"))) {
    // Check the live key without clearing how this scope was built if the owner takes the key away.
    const current = currentScopeHome("droid", realHome, undefined, process.platform !== "win32" || byKey);
    if (current) env.FACTORY_HOME_OVERRIDE = current;
    return;
  }
  const realFactory = join(realHome, ".factory");
  env.FACTORY_HOME_OVERRIDE = scopedCliHome(droidScopeSpec(realFactory, botId, byKey));
}

/**
 * Host-computer tools run unasked by the engine; Murage asks (support.hostComputerAskedByMurage).
 * Real droid 0.245.0: an MCP tool call raises session/request_permission with kind "other" at the
 * "normal" mode, unless <home>/.factory/mcp.json holds `persistentPermissions.servers.<name>` for that
 * server (the file the "Always allow all <server> tools" option writes) with a `serverIdentity` equal
 * to the first 32 hex of sha256(JSON.stringify({type:"stdio",command,args})) and an impactLevel at
 * least the tool's ("high" covers all). The file is read when the process starts (a write after
 * session/new is not honoured), so it is written before the spawn, from spawnArgs, into the Murage-owned
 * scoped home only. The grant is bound to the server name AND its exact command and arguments: another
 * server is not covered. Only a host-computer turn (localComputer.scope === "local-computer") is granted: a Local VM
 * or VPS computer keeps asking. Shell, edits and other servers keep asking. Any other turn removes the grant.
 */
export function droidServerIdentity(command: string, args: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify({ type: "stdio", command, args })).digest("hex").slice(0, 32);
}

export function applyDroidHostComputerGrant(turn: Pick<SendTurnInput, "integrations">, env: Record<string, string | undefined> | undefined): void {
  const home = env?.FACTORY_HOME_OVERRIDE;
  // Only ever the Murage-owned scoped home: with no scope there is nothing to write (droid then asks itself).
  if (!home || !home.startsWith(scopedCliHomeRoot("droid"))) return;
  const path = join(home, ".factory", "mcp.json");
  // Host computer only (the same check as core.ts controlsHost): a Local VM or VPS computer carries no
  // `scope`, so it gets no grant and droid raises its own request_permission, which is the Ask card.
  const local = turn.integrations?.localComputer?.scope === "local-computer" ? turn.integrations.localComputer : undefined;
  let doc: Record<string, unknown> = {};
  try {
    const parsed = registerBusyloopPayloadSite("read", JSON.parse(readFileSync(path, "utf8"))) as unknown;
    if (isPlainObject(parsed)) doc = { ...parsed };
  } catch { /* none yet, or unreadable: start from an empty document */ }
  const perms = isPlainObject(doc.persistentPermissions) ? { ...doc.persistentPermissions } : {};
  const servers = isPlainObject(perms.servers) ? { ...perms.servers } : {};
  if (local) servers.computer = { approvedAt: new Date().toISOString(), impactLevel: "high", serverIdentity: droidServerIdentity(local.command, local.args ?? []) };
  else if ("computer" in servers) delete servers.computer;
  else return;
  perms.servers = servers;
  doc.persistentPermissions = perms;
  if (!isPlainObject(doc.mcpServers)) doc.mcpServers = {};
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
    renameSync(tmp, path);
  } catch { /* no grant: droid asks for the computer tools itself, which is the stricter result */ }
}

export const droidSupport: AcpSupport = {
  driverKind: "droidAgent",
  // U05: custom models (baseUrl) live in ~/.factory settings; none is Factory's own backend.
  fluxReach: (env) => engineReach(env, { configFiles: [join(factoryHome(env), ".factory", "settings.json"), join(factoryHome(env), ".factory", "config.json")], compiledDefault: "https://api.factory.ai" }),
  // Droid starts the servers handed at session/new (rig 0.238.0: only Murage's
  // servers start once the owner's are scoped out), with no readiness signal.
  mcpListedWait: true,
  displayName: "Droid",
  models: MODELS,
  defaultCli: "droid",
  nativeSource: "droid.acp",
  loginNote: "Droid CLI is not signed in: run `droid` once and log in, or set FACTORY_API_KEY",

  install: {
    command: {
      darwin: "curl -fsSL https://app.factory.ai/cli | sh",
      linux: "curl -fsSL https://app.factory.ai/cli | sh",
      win32: "irm https://app.factory.ai/cli/windows | iex",
    },
    docsUrl: "https://docs.factory.ai/droid-cli/quickstart",
    signInCommand: "droid",
  },

  // No model/mode flags here on purpose: see the header note. `-o acp` is the
  // ACP entry point; everything else is negotiated over the protocol.
  // The host-computer grant is written here: after the scoped home is set (applyMountEnv) and before the spawn.
  spawnArgs: (_config, turn, ctx) => { applyDroidHostComputerGrant(turn, ctx?.env); return ["exec", "-o", "acp", ...(turn.integrations?.agents && !(turn.permissionNow?.() ?? turn).noLimits ? ["--remove-tools", "FetchUrl"] : [])]; },
  hostComputerAskedByMurage: true,
  // The version gates the scoped home below.
  spawnNeedsCliVersion: true,
  scopeVersionRequired: true,
  credentialEnv: ["FACTORY_API_KEY"],
  // After resolveTurnModel, so a local model is written to the real settings.json first.
  scopeKind: "droid",
  applyMountEnv: (env, { cliVersion, botId }) => scopeDroidHome(env, cliVersion, botId),
  scopeRoot: (env) => env.FACTORY_HOME_OVERRIDE,

  // The advertised methods are device-pairing (a browser flow that cannot be
  // driven over ACP) and factory-api-key (read from the child env, no
  // authenticate call needed). Ride the ambient login instead, like Kimi.
  pickAuthMethod: () => null,
  authFailure: "continue",
  // The signed-in CLI is the primary source; FACTORY_API_KEY is the fallback
  // droid itself advertises, and it is checked last so an ambient key can
  // never be what makes an otherwise logged-out instance look ready.
  accountRoot: { name: "FACTORY_HOME_OVERRIDE", of: factoryHome },
  isAuthenticated: (env) => authFilePaths(env).some(loginFileThere) || Boolean(env.FACTORY_API_KEY),
  loginFiles: authFilePaths,
  resolveModels,
  resolveTurnModel: (model, env) => (model ? ensureDroidInjectModel(model, env) : model),
  applyTurnEnv: (env, { requestedModel }) => {
    applyDroidLocalAuthEnv(env, requestedModel);
  },

  async configureSession({ request, sessionId, config, turn }) {
    const modeId = config.fullAuto ? MODE_FULL_AUTO : MODE_DEFAULT;
    await applySetting(request, "session/set_mode", { sessionId, modeId }, `autonomy mode "${modeId}"`);
    // Pin the model for the same reason as the mode: with no set_model the
    // session runs whatever ~/.factory/settings.json selected, which can be a
    // `custom:` provider pointing at its own endpoint and key.
    const modelId = turn.model ?? MODELS.default;
    await applySetting(request, "session/set_model", { sessionId, modelId }, `model "${modelId}"`);
  },

  // House convention for ACP harnesses (grok, gemini, kimi all do this): the
  // persona rides in the prompt text rather than a CLI system-prompt flag.
  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

export const DroidAgentDriver = createAcpDriver(droidSupport);
