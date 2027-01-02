import { NotModelRequest } from "../../../shared/engine-transport.ts";
import { notOwnersTurn } from "../outsider-turn.ts";
import { atProcessExit } from "../../process-exit.ts";
import { registerBusyloopPayloadSite } from "../../../shared/flux-route.ts";
// Grok Build harness support — the official `grok` CLI over ACP stdio
// (`grok … agent stdio`), on the grok.com subscription login
// (~/.grok/auth.json), NOT the xAI API key (that driver is drivers/grok.ts).
// The generic protocol runtime lives in acp/core.ts; this file is only the
// per-harness quirks. Verified against grok 1.0.0.
import { writeFileSync } from "../../counted-fs.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelCatalog } from "../../contracts.ts";
import { boundedEnvMs } from "../env-ms.ts";
import { decodeInjectId, hostApiKey, localEntries, localHost, mergeLocalInject, type LocalHost } from "../local-inject.ts";
import { keepNativeConfigPrivate, writeNativeConfigPrivate } from "../native-config-file.ts";
import { readTomlConfigForEdit, localTables, withoutTables } from "./kimi.ts";
import { DATA_DIR } from "../../config.ts";
import { headlessTextOnlyTurn } from "../headless-text-only.ts";
import { fuigoConfigOverlay } from "../../flux-memory-headers.ts";
import { listDir, memoDeps, pathExists, readText } from "../isolation-cache.ts";
import { createAcpDriver, type AcpSupport, type AcpSessionContext } from "./core.ts";
import { fuigoToolResultDirs, sessionFolders } from "../../own-tool-results.ts";
import { scopeGrokHome } from "./grok-scope.ts";
import { forceHookGatesOff } from "./hook-gates.ts";
import { engineFolderUnavailable } from "../scoped-cli-home.ts";
import { AskStopRefusal, ASK_STOP_GROK_OLD_NOTE } from "../ask-stop.ts";
import { engineReach } from "../../flux-engine-reach.ts";
import { grokNativeTarget } from "../../engine-native-install.ts";

export const STATIC_GROK_MODELS: ModelCatalog = {
  // https://docs.x.ai/developers/models recommends Grok 4.7 for code.
  default: "grok-4.7",
  options: [
    // Upstream #1632: without a window the memory budget falls back to
    // 20,480 tokens (index.ts) for a model that takes 500k.
    { id: "grok-4.7", label: "Grok 4.7", contextWindow: 500_000 },
    { id: "grok-4.6", label: "Grok 4.6" },
    { id: "grok-4.5", label: "Grok 4.5" },
    // https://x.ai/news/grok-build-0-1 identifies this as the model powering Grok Build.
    { id: "grok-build-0.1", label: "Grok Build 0.1", contextWindow: 256_000 },
  ],
};

const SLUG = /^[a-z0-9][a-z0-9._-]*$/i;

function grokHome(env: Record<string, string | undefined>): string {
  if (env.GROK_HOME) return env.GROK_HOME;
  return join(env.HOME || env.USERPROFILE || homedir(), ".grok");
}

/** The account Grok's own program is signed in to, as its login file names it. A renewed token keeps the same `id`; another person, or another team of
 *  the same person, does not. undefined: signed out, unreadable, or more than one account. */
export function grokAccount(env: Record<string, string | undefined>): { id: string; name: string; email?: string; team: boolean } | undefined {
  try {
    if (!grokLogin(env)) return undefined;
    const saved = registerBusyloopPayloadSite("read", JSON.parse(readFileSync(env.GROK_AUTH_PATH || join(grokHome(env), "auth.json"), "utf8"))) as Record<string, Record<string, unknown> | null>;
    const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
    const accounts = Object.entries(saved).flatMap(([scope, login]) => {
      if (!scope.startsWith("https://auth.x.ai::") || !login || !text(login.key) || !text(login.user_id)) return [];
      const email = text(login.email), team = text(login.principal_type) === "Team";
      return [{ id: createHash("sha256").update(JSON.stringify([login.user_id, login.principal_type, login.principal_id, login.team_id].map(text))).digest("hex"),
        name: [email || text(login.user_id), team && text(login.team_name) ? `(${text(login.team_name)})` : ""].filter(Boolean).join(" ").slice(0, 320), ...(email ? { email } : {}), team }];
    });
    return new Set(accounts.map(account => account.id)).size === 1 ? accounts[0] : undefined;
  } catch { return undefined; }
}

/** A changed credential cannot prove the same subscription, even if it still signs in. */
export function grokLogin(env: Record<string, string | undefined>): string | false | undefined {
  // Login creates the scope before consent. Only a usable subscription entry counts.
  try {
    const file = env.GROK_AUTH_PATH || join(grokHome(env), "auth.json");
    const info = statSync(file);
    if (!info.isFile() || info.size > 1024 * 1024) return undefined;
    const raw = readFileSync(file, "utf8");
    const saved = registerBusyloopPayloadSite("read", JSON.parse(raw));
    const entries = Object.entries(saved);
    const own = entries.filter(([scope]) => scope.startsWith("https://auth.x.ai::") || scope === "https://accounts.x.ai/sign-in");
    const valid = own.some(([, value]) => {
      if (!value || typeof value !== "object") return false;
      const { key, expires_at, refresh_token } = value as Record<string, unknown>;
      if (typeof key !== "string" || !key.trim()) return false;
      return expires_at == null || (typeof expires_at === "string" && Date.parse(expires_at) > Date.now())
        || (typeof refresh_token === "string" && !!refresh_token.trim());
    });
    if (!valid && env.GROK_AUTH_PATH && (!own.length || own.length !== entries.length)) return undefined;
    return valid && createHash("sha256").update(raw).digest("hex");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : undefined;
  }
}

function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\"/g, '"');
  }
  return value;
}

/** Local slugs from ~/.grok/config.toml, plus the two cloud defaults.
 *  `grok -m <slug>` already accepts these; the picker just didn't list them. */
export function readGrokModelCatalog(env: Record<string, string | undefined> = process.env): ModelCatalog {
  const path = join(grokHome(env), "config.toml");
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return STATIC_GROK_MODELS;
  }

  const options = STATIC_GROK_MODELS.options.map((o) => ({ ...o }));
  const seen = new Set(options.map((o) => o.id));
  let configuredDefault: string | null = null;
  let current: { slug: string; name?: string } | null = null;
  let inModels = false;

  const flush = () => {
    if (!current || !SLUG.test(current.slug) || seen.has(current.slug)) {
      current = null;
      return;
    }
    seen.add(current.slug);
    options.push({ id: current.slug, label: current.name || current.slug, custom: true });
    current = null;
  };

  for (const line of text.split(/\r?\n/)) {
    const stripped = line.trim();
    if (stripped === "[models]") {
      flush();
      inModels = true;
      continue;
    }
    if (stripped.startsWith("[model.") && stripped.endsWith("]")) {
      flush();
      inModels = false;
      let inner = stripped.slice("[model.".length, -1);
      if (inner.startsWith('"') && inner.endsWith('"')) inner = inner.slice(1, -1);
      current = { slug: inner };
      continue;
    }
    if (stripped.startsWith("[")) {
      flush();
      inModels = false;
      continue;
    }
    if (!stripped || stripped.startsWith("#") || !stripped.includes("=")) continue;
    const eq = stripped.indexOf("=");
    const key = stripped.slice(0, eq).trim();
    const value = unquote(stripped.slice(eq + 1));
    if (current && key === "name" && value) current.name = value;
    if (!current && inModels && key === "default") configuredDefault = value;
  }
  flush();

  return {
    default: configuredDefault && seen.has(configuredDefault) ? configuredDefault : STATIC_GROK_MODELS.default,
    options,
  };
}

/** grok's announcement that its background catalog fetch landed (live, grok 1.0.70): the session's model list changed. */
export const GROK_MODELS_UPDATE = "_x.ai/models/update";
/** grok's model list cache in its home: only looked at (stat, never opened) for the model_pin record's cacheAtSpawn. */
const GROK_MODELS_CACHE = "models_cache.json";
/** How long one refused pin of a model grok has not listed yet waits for that announcement: grok's next two background tries after a
 *  failed startup fetch (about 5 s each, 5 s then 10 s apart). */
export const grokModelsWaitMs = (): number => boundedEnvMs(process.env.MURAGE_GROK_MODELS_WAIT_MS, 25_000);
export const GROK_MODELS_WAIT_TITLE = "Loading Grok's model list";

// Each line puts the next step inside the 160-character turn error (ERROR_MESSAGE_MAX): the model id is shown to at most 24 characters,
// and the engine's reason goes last, where a cut costs least.
const shownModel = (model: string): string => (model.length > 24 ? `${model.slice(0, 23)}…` : model);
export const grokModelsTimeoutLine = (model: string): string =>
  `Grok's model list had not loaded yet, so this chat could not switch to ${shownModel(model)}. Retry in a moment, or pick another Grok model.`;
export const grokModelUnlistedLine = (model: string): string =>
  `Grok's model list for this account does not include ${shownModel(model)}. Choose another Grok model in this bot's settings.`;
export const grokModelErrorLine = (model: string, reason: string): string =>
  `Grok could not switch to ${shownModel(model)}. Try again or pick another Grok model in this bot's settings; if it repeats, update Grok. (${reason})`;

/** A JSON-RPC refusal of set_model (an Error the core built from the engine's answer, with its numeric code and method);
 *  a request timeout is a plain Error with no code and never counts. */
const isSetModelRefusal = (error: unknown): boolean => {
  const e = error as { code?: unknown; acpMethod?: unknown } | null;
  return typeof e?.code === "number" && e.code === -32602 && e.acpMethod === "session/set_model";
};

/** Whether the scope held grok's model list cache when this turn's grok was spawned (spawnArgs runs just before the spawn,
 *  on the turn's own env object): the fact the kill criterion's warm-cache threshold reads from the model_pin record. */
const cacheAtSpawn = new WeakMap<Record<string, string | undefined>, boolean>();
function noteCacheAtSpawn(env: Record<string, string | undefined> | undefined): void {
  if (!env?.GROK_HOME) return;
  let held = false;
  // followed: a later login generation holds the cache as a carried link to an earlier generation's file, which grok reads
  try { held = statSync(join(env.GROK_HOME, GROK_MODELS_CACHE)).isFile(); } catch { held = false; }
  cacheAtSpawn.set(env, held);
}

/** -m on argv is necessary but not sufficient: session/new still starts on [models].default, so the pick is pinned over the wire, same
 *  as Hermes/Droid. When the session already reports the picked model (a resumed session, or a new one that started on it), no set_model
 *  is sent: grok rebuilds its harness on that call, which can drop the MCP catalog it just confirmed (adapted from OpenMausBot afbc78c5c).
 *
 *  Pin the chosen model exactly; never another one. A refusal (-32602) of a model the session did NOT advertise, on a session
 *  that advertised a list, means grok's startup catalog fetch had not landed (a fresh grok process on a slow network): wait
 *  once, bounded, for grok's own `_x.ai/models/update`, then pin once more. Decided from the error code and the advertised
 *  list only (no file is read on this path). Anything else fails the turn at once with a next step. */
export async function configureGrokSession(ctx: AcpSessionContext): Promise<void> {
  const { request, sessionId, turn, currentModelId } = ctx;
  const model = turn.model;
  if (!model || currentModelId === model) return;
  const held = ctx.env ? cacheAtSpawn.get(ctx.env) : undefined;
  const record = (outcome: "ok" | "repinned" | "timeout" | "unlisted" | "error" | "aborted", waitedMs = 0) =>
    ctx.recordModelPin?.({ outcome, waitedMs, ...(held !== undefined ? { cacheAtSpawn: held } : {}) });
  const reason = (error: unknown) => (error as Error)?.message ?? String(error);
  const pin = () => NotModelRequest("ACP catalog probe or session configuration; no session/prompt is submitted", request("session/set_model", { sessionId, modelId: model }));
  const stopped = () => Boolean(ctx.cancelled?.());
  const aborted = (waitedMs = 0): Error => {
    record("aborted", waitedMs);
    return new Error("The turn was stopped before Grok's model list loaded.");
  };
  if (stopped()) throw aborted();
  try {
    await pin();
    record("ok");
    return;
  } catch (first) {
    if (stopped()) throw aborted();
    const advertised = ctx.sessionModels.some((option) => option.modelId === model);
    if (!isSetModelRefusal(first) || !ctx.sessionModels.length || advertised || !ctx.awaitModelsUpdate) {
      record("error");
      throw new Error(grokModelErrorLine(model, reason(first)));
    }
  }
  const startedAt = Date.now();
  const update = await ctx.awaitModelsUpdate(grokModelsWaitMs(), GROK_MODELS_WAIT_TITLE);
  const waitedMs = Date.now() - startedAt;
  // No await between this check and the second pin's write: a stop that landed anywhere in the wait is seen here.
  if (update === "aborted" || stopped()) throw aborted(waitedMs);
  if (update === null) { record("timeout", waitedMs); throw new Error(grokModelsTimeoutLine(model)); }
  // ids null: the announcement came in a shape Murage cannot list; grok's own answer to one more pin decides
  if (update.ids && !update.ids.includes(model)) { record("unlisted", waitedMs); throw new Error(grokModelUnlistedLine(model)); }
  try {
    await pin();
  } catch (second) {
    if (stopped()) throw aborted(waitedMs);
    record("error", waitedMs);
    throw new Error(grokModelErrorLine(model, reason(second)));
  }
  record("repinned", waitedMs);
}

function suggestGrokSlug(host: string, model: string, taken: Set<string>): string {
  let base = `${host}-${model}`.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  if (!base || !/^[a-z]/.test(base)) base = `m-${base || "model"}`;
  let slug = base;
  let n = 2;
  while (taken.has(slug)) {
    slug = `${base}-${n}`;
    n += 1;
  }
  return slug;
}

function quoteToml(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Write a [model.slug] block so `grok -m` can reach the injected host. */
export function ensureGrokInjectSlug(
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const inject = decodeInjectId(modelId);
  if (!inject) return modelId;
  const host = localHost(inject.host);
  if (!host) return modelId;

  const path = join(grokHome(env), "config.toml");
  const home = env.HOME || env.USERPROFILE || homedir();
  const text = readTomlConfigForEdit(path, home) ?? "";

  const taken = new Set<string>(STATIC_GROK_MODELS.options.map((option) => option.id));
  const entries = localEntries(path);
  const body = [
    `model = ${quoteToml(inject.model)}`,
    `base_url = ${quoteToml(host.baseUrl)}`,
    `name = ${quoteToml(`${inject.model} (${host.label})`)}`,
    `api_backend = "chat_completions"`,
    `api_key = ${quoteToml(hostApiKey(host, env))}`,
  ].join("\n");
  for (const table of localTables(text)) {
    if (!table.name.startsWith("model.")) continue;
    const id = table.name.slice("model.".length);
    taken.add(id);
    if (table.block.endsWith(`\n${body}`) && entries.owns(host.id, table.name, table.block)) {
      keepNativeConfigPrivate(path);
      return id;
    }
  }

  const slug = suggestGrokSlug(inject.host, inject.model, taken);
  const heading = /[^a-z0-9_-]/i.test(slug) ? `[model."${slug}"]` : `[model.${slug}]`;
  const block = `${heading}\n${body}\n`;
  const next = text && !text.endsWith("\n") ? `${text}\n\n${block}` : `${text}${text ? "\n" : ""}${block}`;
  writeNativeConfigPrivate(path, next, home);
  entries.record(host.id, `model.${slug}`, block.trimEnd());
  return slug;
}

/** Spec A3: drop the `[model.*]` blocks Murage wrote for a removed server, known by the slug Murage gave them (suggestGrokSlug). */
export function removeGrokLocalHost(
  host: LocalHost,
  env: Record<string, string | undefined> = process.env,
): "removed" | "absent" {
  const path = join(grokHome(env), "config.toml");
  const text = readTomlConfigForEdit(path, env.HOME || env.USERPROFILE || homedir());
  if (text === null) return "absent";
  const entries = localEntries(path);
  const removed = localTables(text).filter(t => entries.owns(host.id, t.name, t.block));
  if (!removed.length) return "absent";
  writeNativeConfigPrivate(path, withoutTables(text, removed), env.HOME || env.USERPROFILE || homedir());
  entries.forget(removed.map(t => t.name));
  return "removed";
}

/**
 * A Murage bot must load only Murage's own MCP mounts, never the owner's
 * personal setup. Found live (2026-10-10, Sean's Sable on grok 1.0.50): each
 * turn mounted 20 servers / 278 tools, 16 of them the owner's own (imported
 * from ~/.claude.json and ~/.claude/plugins), plus ~/.claude/CLAUDE.md in the
 * prompt and the owner's Claude plugin hooks. Same principles as the Claude
 * engine's design B (claude.ts claudeIsolation): Murage's servers stay, the
 * owner's personal MCP, hooks, plugins, skills and instructions are off for
 * this process only, the grok.com login is untouched, chat is never blocked.
 *
 * 1. Compat cells (docs 05-configuration.md "Harness compatibility",
 *    26-config-reference.md `compat.*`): grok imports the owner's Claude Code
 *    and Cursor setup (~/.claude.json MCP, ~/.claude/settings.json hooks,
 *    ~/.claude/CLAUDE.md, skills, rules, agents; ~/.cursor likewise), each
 *    behind a cell that resolves env > config.toml > default on. Same 18 cells
 *    as Fuigo (the same shell under another brand, fuigo.ts
 *    FUIGO_EXTERNAL_MCP_GATES). An explicit value already in the environment
 *    wins, so an owner who wants an import can set it to 1.
 * 2. Memory: `--no-memory` (outranks env, docs 13-memory.md) plus a
 *    `GROK_MEMORY=0` default; Murage owns persistent memory.
 * 3. Plugins: Claude Code plugins (~/.claude/plugins, enabled in
 *    ~/.claude/settings.json) and grok's own user plugins load with their MCP
 *    servers, hooks and skills, and NO cell, env or overlay turns them off
 *    (the GROK_CONFIG overlay allowlist drops `plugins`; verified on the rig).
 *    `--plugin-dir` is the highest-priority plugin scope and a same-named
 *    plugin shadows lower scopes (docs 09-plugins.md "Where Grok looks for
 *    plugins"), so each personal plugin is shadowed by an empty Murage stub of
 *    the same name. `--no-leader` keeps it a local agent (`--plugin-dir` is
 *    ignored by a shared leader, which would also carry the owner's setup).
 *
 * Rig (Hetzner, grok 1.0.0 / 1.0.6 / 1.0.20 / 1.0.35 / 1.0.45-1.0.50,
 * synthetic owner home with 8 ~/.claude.json servers, a Cursor server, a
 * Claude plugin with 2 MCP servers + hooks + a skill, CLAUDE.md, rules,
 * skills, hooks): the cells and `--no-leader`/`--plugin-dir` are accepted from
 * 1.0.0 up, but the stub shadows the personal plugin only from 1.0.50
 * (GROK_PLUGIN_SHADOW_MIN). 1.0.50 before = 15 servers / 349 tools / 5 hooks
 * fired / 5 personal markers in the prompt; after = Murage's 3 servers + the
 * native config.toml server below, 1 (native) hook.
 *
 * 4. grok's NATIVE personal config in ~/.grok (config.toml [mcp_servers] and
 *    hooks, AGENTS.md, rules/, skills/, hooks/, plugins/): a scoped GROK_HOME
 *    from 1.0.50 (grok-scope.ts). On Windows, GROK_AUTH_PATH names the owner's
 *    login. On Mac and Linux, Grok refreshes through the scoped auth.json link.
 *    Below 1.0.50 (or an unreadable version) the bot's turn is rejected with an
 *    update notice.
 */
export const GROK_EXTERNAL_COMPAT_GATES = [
  "GROK_CLAUDE_SKILLS_ENABLED", "GROK_CLAUDE_RULES_ENABLED", "GROK_CLAUDE_AGENTS_ENABLED",
  "GROK_CLAUDE_MCPS_ENABLED", "GROK_CLAUDE_HOOKS_ENABLED", "GROK_CLAUDE_SESSIONS_ENABLED",
  "GROK_CURSOR_SKILLS_ENABLED", "GROK_CURSOR_RULES_ENABLED", "GROK_CURSOR_AGENTS_ENABLED",
  "GROK_CURSOR_MCPS_ENABLED", "GROK_CURSOR_HOOKS_ENABLED", "GROK_CURSOR_SESSIONS_ENABLED",
  "GROK_CODEX_SKILLS_ENABLED", "GROK_CODEX_RULES_ENABLED", "GROK_CODEX_AGENTS_ENABLED",
  "GROK_CODEX_MCPS_ENABLED", "GROK_CODEX_HOOKS_ENABLED", "GROK_CODEX_SESSIONS_ENABLED",
] as const;

/** In grok 1.0.62 and 1.0.70 (binary strings); the same switch as Fuigo's. */
export const GROK_ASK_CLOCK = "GROK_ASK_USER_QUESTION_TIMEOUT_ENABLED";

export function isolateGrokFromPersonalSetup(env: Record<string, string | undefined>): void {
  const present = new Set(Object.keys(env).map((name) => name.toUpperCase()));
  for (const name of GROK_EXTERNAL_COMPAT_GATES) if (!present.has(name)) env[name] = "0";
  // Hooks never follow the owner's opt-in: personal hooks must not run in a bot turn (hook-gates.ts).
  forceHookGatesOff(env, "GROK");
  // Murage owns memory. --no-memory on argv already outranks GROK_MEMORY
  // (docs 13-memory.md); the env default covers a build that drops the flag.
  if (!present.has("GROK_MEMORY")) env.GROK_MEMORY = "0";
  // Grok's own 30 minute limit on a question off, whatever the owner's env says: the owner's answer or Stop ends the card.
  pinGrokAskClockOff(env);
}

function pinGrokAskClockOff(env: Record<string, string | undefined>): void {
  for (const name of Object.keys(env)) if (name.toUpperCase() === GROK_ASK_CLOCK) delete env[name];
  env[GROK_ASK_CLOCK] = "false";
}

const PLUGIN_NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const MAX_SHADOWED_PLUGINS = 256;

function readJson(path: string): unknown {
  try { return registerBusyloopPayloadSite("read", JSON.parse(readText(path))); } catch { return null; }
}

function manifestName(dir: string): string | null {
  for (const sub of [".grok-plugin", ".claude-plugin"]) {
    const name = (readJson(join(dir, sub, "plugin.json")) as { name?: unknown } | null)?.name;
    if (typeof name === "string") return name;
  }
  return null;
}

/** `[plugins] enabled = [...]` in grok's own config.toml (names or `<scope>/<hash>/<name>` ids). */
function grokEnabledPluginIds(text: string): string[] {
  const table = /^\s*\[plugins\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(text)?.[1] ?? "";
  const list = /^\s*enabled\s*=\s*\[([\s\S]*?)\]/m.exec(table)?.[1] ?? "";
  return [...list.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
}

/** Names of every plugin of the owner's that grok would load into a bot's
 *  session: Claude Code plugins (enabled or installed, plus loose ones under
 *  ~/.claude/plugins) and grok's own user plugins. Read only; any unreadable
 *  source contributes nothing. */
export function grokPersonalPluginNames(env: Record<string, string | undefined>): string[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  const claude = join(home, ".claude");
  const names = new Set<string>();
  const add = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const name = raw.split("@")[0]!.split("/").pop()!;
    if (PLUGIN_NAME.test(name)) names.add(name);
  };
  for (const file of ["settings.json", "settings.local.json"]) {
    const enabled = (readJson(join(claude, file)) as { enabledPlugins?: unknown } | null)?.enabledPlugins;
    if (enabled && typeof enabled === "object" && !Array.isArray(enabled)) for (const id of Object.keys(enabled)) add(id);
  }
  const installed = (readJson(join(claude, "plugins", "installed_plugins.json")) as { plugins?: unknown } | null)?.plugins;
  if (installed && typeof installed === "object" && !Array.isArray(installed)) {
    for (const [id, entries] of Object.entries(installed as Record<string, unknown>)) {
      add(id);
      if (Array.isArray(entries)) for (const entry of entries) {
        const path = (entry as { installPath?: unknown } | null)?.installPath;
        if (typeof path === "string") add(manifestName(path));
      }
    }
  }
  const pluginDirs: string[] = [join(claude, "plugins"), join(grokHome(env), "plugins")];
  for (const root of pluginDirs) {
    let entries: string[] = [];
    try { entries = listDir(root); } catch { entries = []; }
    for (const entry of entries) {
      const name = manifestName(join(root, entry));
      if (name) add(name);
    }
  }
  try { for (const id of grokEnabledPluginIds(readText(join(grokHome(env), "config.toml")))) add(id); } catch { /* no config */ }
  return [...names].sort().slice(0, MAX_SHADOWED_PLUGINS);
}

let stubRoot: string | null = null;
const removeStubRoot = () => { if (stubRoot) try { rmSync(stubRoot, { recursive: true, force: true }); } catch { /* best effort */ } };
/** An empty plugin of this name, Murage's own, in a 0700 folder made for this
 *  process and removed when the server exits. */
function grokPluginStub(name: string): string {
  if (!stubRoot || !existsSync(stubRoot)) {
    stubRoot = mkdtempSync(join(tmpdir(), "murage-grok-isolation-"));
    atProcessExit(removeStubRoot);
  }
  const dir = join(stubRoot, name);
  const manifest = join(dir, ".grok-plugin", "plugin.json");
  if (!pathExists(manifest)) {
    mkdirSync(join(dir, ".grok-plugin"), { recursive: true });
    writeFileSync(manifest, JSON.stringify({ name, version: "0.0.0", description: "Murage: the owner's personal plugin of this name is off for bot turns." }));
  }
  return dir;
}

/** First grok whose `--plugin-dir` shadows a same-named personal plugin (rig:
 *  1.0.45-1.0.49 accept the flag but still load the owner's plugin). */
export const GROK_PLUGIN_SHADOW_MIN = [1, 0, 50] as const;

function semver(text: string | undefined): [number, number, number] | null {
  const m = /(?:^|[^\d.])(\d+)\.(\d+)\.(\d+)/.exec(text ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
const atLeast = (v: readonly number[], min: readonly number[]) => v[0]! !== min[0]! ? v[0]! > min[0]! : v[1]! !== min[1]! ? v[1]! > min[1]! : v[2]! >= min[2]!;

/** The first grok proven to send session/request_permission for every shell command, edit and write under the
 *  scoped config's `[permission] ask` rules (grok-scope.ts GROK_ASK_RULES), its own read-only commands included
 *  (live, grok 1.0.62 on the Linux gate box). At Ask a grok below it, or one whose version cannot be read, is refused
 *  before it runs (ASK_STOP_GROK_OLD_NOTE): it could run echo, touch or mkdir with no card. Auto and Full access run. */
export const GROK_ASK_HOLD_MIN = [1, 0, 62] as const;

/** This grok runs bots at every level. */
export function grokRunsBots(cliVersion: string | null | undefined): boolean {
  const version = semver(cliVersion ?? undefined);
  return Boolean(version && atLeast(version, GROK_ASK_HOLD_MIN));
}

/** Throws the Ask refusal for a grok that cannot be held at Ask (GROK_ASK_HOLD_MIN). */
export function requireGrokAskHold(askLevel: boolean | undefined, cliVersion: string | undefined): void {
  if (askLevel && !grokRunsBots(cliVersion)) throw new AskStopRefusal(ASK_STOP_GROK_OLD_NOTE);
}

/** `--no-leader` (every 1.x) and `--plugin-dir <stub>` per personal plugin
 *  (1.0.50+, where it shadows). A CLI whose version is unknown or below 1.0.0
 *  gets neither: fail open, the turn runs rather than meet a flag it rejects. */
export function grokIsolationArgs(env: Record<string, string | undefined>, cliVersion: string | undefined): string[] {
  const version = semver(cliVersion);
  if (!version || version[0] < 1) return [];
  if (!atLeast(version, GROK_PLUGIN_SHADOW_MIN)) return ["--no-leader"];
  try {
    // Worked out once per owner setup: re-read only when a file it read changed.
    const key = JSON.stringify([env.HOME || env.USERPROFILE || homedir(), grokHome(env), version]);
    return memoDeps("grok-isolation-args", key, () => ["--no-leader", ...grokPersonalPluginNames(env).flatMap((name) => ["--plugin-dir", grokPluginStub(name)])]);
  } catch (error) {
    // Fails closed: without the shadows the owner's personal plugins would load into the bot, so the turn is rejected.
    throw engineFolderUnavailable("Grok", error);
  }
}

/** The GROK_CONFIG half of applyFluxMemory, exported so the Cloud launcher's drift test runs the real code. */
export function applyGrokFluxMemory(env: Record<string, string | undefined>, headers: Record<string, string>): void {
  env.GROK_CONFIG = fuigoConfigOverlay(headers, env.GROK_CONFIG);
}

/** The ACP auth method ids that bind the grok.com subscription login, in order of preference. */
const GROK_LOGIN_METHODS = ["cached_token", "grok.com"] as const;

const support: AcpSupport = {
  driverKind: "grokAgent",
  // The map handed to the engine skips a value equal to Murage's own env, so the pin is set on it too.
  scrubHandedEnv: (map) => pinGrokAskClockOff(map),
  // U05: model hosts (base_url) live in the Grok home config; none is xAI.
  fluxReach: (env) => engineReach(env, { configFiles: [join(grokHome(env), "config.toml")], compiledDefault: "https://api.x.ai/v1" }),
  displayName: "Grok",
  asksBeforeReads: true,
  // The same shell as Fuigo: a bare reject_once ends the prompt as `cancelled`
  // (10-29: a 15-minute card timeout ended a live image turn as "Stopped by
  // you"). grok 1.0.70 carries the same `followup_message` permission decision
  // (`FollowupMessage`, telemetry `decision = followup`), so a deny keeps the turn.
  rejectNeedsFollowup: true,
  // A cut MCP result is saved in this session's own `mcp/` folder; reading it
  // back is the bot reading its own output (server/own-tool-results.ts).
  toolResultDirs: ({ env, cwd, sessionId }) => fuigoToolResultDirs(grokHome(env), sessionFolders(cwd), sessionId),
  // Real grok 1.0.67 turn (grok-4.7, 2026-10-28): an inline ACP image block was
  // read back word for word, and the same prompt without it was not. initialize
  // also advertises promptCapabilities.image; this is the answer before that probe.
  images: true,
  // Grok Build is the code Fuigo is built from: an allow-always answer would leave a standing grant in the
  // engine that answers later requests without Murage, Ask-level turns on the same home included. Every
  // level, Full access included, answers with a one-time allow (or cancels when none is offered).
  allowOnceOnly: true,
  // Grok Build's own names for the Fuigo contract, proven on a real 1.0.67 turn:
  // `_x.ai/interject` mid-turn answered `{ result: { status: "queued" } }`, echoed
  // `_x.ai/session/interjection` with the same interjectionId, and the reply
  // followed it. `_fuigo/interject` is method-not-found there.
  interjection: {
    method: "_x.ai/interject",
    echoes: ["_x.ai/session/interjection"],
    queueChanged: ["_x.ai/queue/changed"],
  },
  models: STATIC_GROK_MODELS,
  resolveModels: (env) => mergeLocalInject(readGrokModelCatalog(env), env),
  // Grok's accepted levels vary by model and the CLI validates lazily — a
  // rejected level only logs and falls back. Offer the intersection shared
  // by every model in this driver's picker; notably, grok-4.5 rejects xhigh.
  effortLevels: ["low", "medium", "high"],
  defaultCli: "grok",
  catalogArgs: (env, version) => {
    scopeGrokHome(env, version);
    return ["--permission-mode", "default", "--no-memory", "agent", ...grokIsolationArgs(env, version), "stdio"];
  },
  nativeSource: "grok.acp",
  // Grok Build stamps `_meta["x.ai/tool"]` (namespace grok_build) where Fuigo
  // stamps `fuigo/tool` (fuigo_build): the same CanonicalToolMeta in both
  // binaries (grok 1.0.62, fuigo 1.0.31). Without this every Grok ask was
  // unstamped kind "other", so Murage's own tools could not be proven and
  // held a card at Auto.
  toolStamp: { key: "x.ai/tool", namespaces: { grok_build: "fuigo_build", grok_build_concise: "fuigo_build_concise", grok_build_hashline: "fuigo_build_hashline" } },
  loginNote: "Grok CLI is not signed in: run `grok login` in a terminal",

  install: {
    command: {
      darwin: "curl -fsSL https://x.ai/cli/install.sh | bash",
      linux: "curl -fsSL https://x.ai/cli/install.sh | bash",
      win32: "irm https://x.ai/cli/install.ps1 | iex",
    },
    native: grokNativeTarget(process.platform, process.arch) !== null,
    docsUrl: "https://x.ai/cli",
    signInCommand: "grok login",
  },

  // Write the [model.slug] block with the instance HOME/GROK_HOME, then pass
  // the slug on argv. spawnArgs must not call ensureGrokInjectSlug itself —
  // that helper defaults to process.env and would miss the instance override.
  resolveTurnModel: (model, env) => (model ? ensureGrokInjectSlug(model, env) : model),

  // --permission-mode is a global grok flag. -m and --reasoning-effort are
  // agent flags: Grok 1.0.6 only applies them when they sit AFTER `agent`
  // and BEFORE `stdio` (`grok agent -m slug stdio`). Putting -m first is
  // accepted as a TUI option and then ignored, so ACP session/new keeps
  // [models].default (grok-4.6) and oMLX never sees a request.
  // Grok Build is the code Fuigo is built from (crates/codegen/xai-grok-shell
  // session/acp_session_impl/mcp_init.rs, in the 1.0.50 binary): it too answers
  // session/new before its MCP servers are connected, then announces them, and
  // answers the same per-server list. The same gate as Fuigo, under x.ai names.
  mcpReadyNotification: "_x.ai/mcp_initialized",
  mcpProgressNotification: "_x.ai/mcp/init_progress",
  mcpListMethod: "_x.ai/mcp/list",
  modelsUpdateNotification: GROK_MODELS_UPDATE,

  spawnArgs: (_config, turn, ctx) => {
    // Fails closed at Ask on a grok its ask rules are not proven on (GROK_ASK_HOLD_MIN).
    requireGrokAskHold((turn.permissionNow?.() ?? turn).askLevel, ctx?.cliVersion);
    noteCacheAtSpawn(ctx?.env);
    return [
      "--permission-mode",
      // `default` at every level, never bypassPermissions: under bypass grok never asks, so neither the
      // scoped config's `[permission] ask` rules (grok-scope.ts GROK_ASK_RULES) nor Murage's guard see a call.
      // `default` still runs grok's own read-only shell commands unasked; the ask rules send every shell
      // command, edit and write to Murage, which answers a fullAuto turn's asks itself (core.ts, one-time
      // allow only, see allowOnceOnly). Explicit, so a mode the owner set for their own terminal cannot apply.
      "default",
      // Murage owns persistent memory (same flag Fuigo and the headless reflection argv pass).
      "--no-memory",
      ...(turn.integrations?.agents && !(turn.permissionNow?.() ?? turn).noLimits ? ["--deny", "WebFetch"] : []),
      // outsider-turn.ts: the ask rules cover shell and edits only, so its own reads and searches are off on such a turn
      ...(notOwnersTurn(turn) ? ["--deny", "Read", "--deny", "Grep"] : []),
      "agent",
      // The owner's personal plugins off for this process (see grokIsolationArgs).
      ...grokIsolationArgs(ctx?.env ?? process.env, ctx?.cliVersion),
      ...(turn.model ? ["-m", turn.model] : []),
      // long form on purpose: `--effort` is documented as an alias, and an
      // alias is the part a CLI is free to rename
      ...(turn.effort ? ["--reasoning-effort", turn.effort] : []),
      "stdio",
    ];
  },
  spawnNeedsCliVersion: true,
  scopeVersionRequired: true,

  configureSession: configureGrokSession,

  /** Flux Memory headers: Grok Build shares Fuigo's shell, so the inline `GROK_CONFIG` overlay
   *  (xai-grok-shell config GROK_CONFIG_ENV) carries `[models].extra_headers` the same way. */
  applyFluxMemory: (env, { decision }) => applyGrokFluxMemory(env, decision.headers),
  // The CLI owns its own grok.com login; a leaked API key silently flips
  // billing from the subscription to pay-as-you-go.
  // grok's native personal config (~/.grok MCP servers, hooks, skills, rules,
  // AGENTS.md, plugins): a scoped GROK_HOME on a proven version (grok-scope.ts).
  // After resolveTurnModel, so a local-model slug is written to the real config
  // first and arrives in the scoped copy.
  scopeKind: "grok",
  applyMountEnv: (env, { cliVersion, botId }) => scopeGrokHome(env, cliVersion, botId),
  scopeRoot: (env) => env.GROK_HOME,
  transformEnv: (env) => {
    isolateGrokFromPersonalSetup(env);
    delete env.XAI_API_KEY;
    delete env.GROK_CODE_XAI_API_KEY;
    delete env.GROK_API_KEY;
    delete env.MURAGE_GROK_PROVIDER_API_KEY;
    delete env.GROK_MODELS_BASE_URL;
    delete env.GROK_MODELS_LIST_URL;
  },

  // Bind the grok.com subscription login. No API-key fallback by design —
  // an unauthenticated CLI is a user action, not something to paper over.
  // Older CLIs name that login "cached_token"; current ones name it "grok.com".
  pickAuthMethod: (methods) => GROK_LOGIN_METHODS.find((id) => methods.some((m) => m.id === id)) ?? null,
  authFailure: "fail",
  accountRoot: { name: "GROK_HOME", of: grokHome },
  authUnknownIsUnverified: true,
  isAuthenticated(env) {
    const login = grokLogin(env);
    return login === undefined ? undefined : !!login;
  },

  // `--append-system-prompt`/`--rules` are accepted by the CLI but do NOT
  // reach the agent-stdio system prompt (verified against 1.0.0), so the
  // persona is prepended codex-style.
  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
  // PIP reflection: a dedicated headless spawn; the credential is the copied auth.json of the parent Grok home.
  textOnlyTurn: (turn, config) => headlessTextOnlyTurn(turn, { engine: "grok", cli: config.cli, tmpBase: join(DATA_DIR, "pip-tmp"), parentGrokHome: grokHome(process.env) }),
};

/** The support table, for the per-engine Flux reach tests (U05). */
export const grokAcpSupport = support;
export const GrokAgentDriver = createAcpDriver(support);
