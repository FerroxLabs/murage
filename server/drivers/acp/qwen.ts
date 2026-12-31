import { registerBusyloopPayloadSite } from "../../../shared/flux-route.ts";
import { isReadOnly } from "../../read-only-start.ts";
// Qwen Code — Alibaba's `qwen --acp` CLI. Custom-only in Murage:
// the official pane has no Qwen Cloud catalog; live local hosts land in
// Custom and are written into ~/.qwen/settings.json modelProviders.
//
// FLUX ROUTING IS ENV-ONLY, AND NOTHING BELOW MAY WRITE THE KEY TO DISK.
// `ensureQwenInjectModel` upserts the provider key in PLAINTEXT into
// ~/.qwen/settings.json (the `env[keyName]` entry and the final
// `writeFileSync` in ensureQwenInjectModel)
// with no rollback — it survives turning Flux off, uninstalling the bot, and
// changing the model. That is Kimi finding B
// (docs/plans/flux-router-integration.md), and it is why a Flux id short-
// circuits `resolveTurnModel` below instead of falling through to the writer.
import { writeFileSync } from "../../counted-fs.ts";
import { loginFileThere } from "../../engine-account-env.ts";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ModelCatalog } from "../../contracts.ts";
import { createHash } from "node:crypto";
import { DATA_DIR } from "../../config.ts";
import { fluxKey } from "../../flux-config.ts";
import { isFluxUrl, qwenSettingsJson } from "../../flux-memory-headers.ts";
import { applyFluxSurface, isFluxModel } from "../../flux-routing.ts";
import { mergeFluxCatalog } from "../../flux-surface.ts";
import { decodeInjectId, hostApiKey, localEntries, localHost, mergeLocalInject, type LocalHost } from "../local-inject.ts";
import { displayConfigPath, isPlainObject, NativeConfigRefusal, readNativeJsonConfig, writeNativeConfigPrivate } from "../native-config-file.ts";
import { engineUpdateRequired } from "../scoped-cli-home.ts";
import { confirmLaunchModel, createAcpDriver, type AcpSessionContext, type AcpSupport } from "./core.ts";
import { engineReach } from "../../flux-engine-reach.ts";

const EMPTY: ModelCatalog = { default: "", options: [] };

function qwenHome(env: Record<string, string | undefined>): string {
  return join(env.HOME || env.USERPROFILE || homedir(), ".qwen");
}

function envKeyFor(hostId: string): string {
  return `MURAGE_QWEN_${hostId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
}

/** Upsert an OpenAI-compatible provider row so `qwen -m` can reach the host.
 *
 * An existing settings.json that cannot be read, is not a plain JSON object
 * (Qwen Code also accepts comments there, which a rewrite would delete), or
 * holds an unexpected `env` / `modelProviders` shape is REFUSED: this throws a
 * NativeConfigRefusal with repair guidance before anything is written, so the
 * file keeps its bytes and the turn fails before the CLI is spawned (0.1.52
 * A8). An absent file is created. */
export function ensureQwenInjectModel(
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const inject = decodeInjectId(modelId);
  if (!inject) return modelId;
  const host = localHost(inject.host);
  if (!host) return modelId;

  const home = env.HOME || env.USERPROFILE || homedir();
  const dir = qwenHome(env);
  const path = join(dir, "settings.json");
  const settings: Record<string, unknown> = readNativeJsonConfig(path, home)?.value ?? {};
  const refuse = (field: string) => new NativeConfigRefusal(displayConfigPath(path, home), "unexpected-shape", field);
  if (settings.env !== undefined && !isPlainObject(settings.env)) throw refuse("env");
  if (settings.modelProviders !== undefined && !isPlainObject(settings.modelProviders)) throw refuse("modelProviders");
  const providers: Record<string, unknown> = { ...(settings.modelProviders as Record<string, unknown> | undefined) };
  if (providers.openai !== undefined && !Array.isArray(providers.openai)) throw refuse("modelProviders.openai");

  const keyName = envKeyFor(inject.host);
  const key = hostApiKey(host, env);
  const entries = localEntries(path);
  const vars = isPlainObject(settings.env) ? settings.env : {};
  const rows: unknown[] = Array.isArray(providers.openai) ? providers.openai : [];
  const group = rows.filter(row => isPlainObject(row) && row.envKey === keyName);
  const occupied = Object.hasOwn(vars, keyName) || group.length > 0;
  if ((occupied && !entries.owns(host.id, keyName, [vars[keyName], group]))
      || rows.some(row => isPlainObject(row) && row.id === inject.model && row.envKey !== keyName)) {
    // Qwen's id is the wire model. Its system layer can select this address for the child alone.
    if (isReadOnly() || env === process.env) throw refuse("modelProviders.openai");
    writeQwenSystemSettings(env, undefined, { host, model: inject.model });
    return inject.model;
  }
  const openai = rows.filter(row => !(isPlainObject(row) && row.envKey === keyName && row.baseUrl !== host.baseUrl));
  if (!openai.some(row => isPlainObject(row) && row.id === inject.model)) {
    openai.push({ id: inject.model, name: `${inject.model} (${host.label})`, baseUrl: host.baseUrl, envKey: keyName });
  }
  settings.env = { ...vars, [keyName]: key };
  settings.modelProviders = { ...providers, openai };
  mkdirSync(dir, { recursive: true });
  writeNativeConfigPrivate(path, `${JSON.stringify(settings, null, 2)}\n`, home);
  entries.record(host.id, keyName, [key, openai.filter(row => isPlainObject(row) && row.envKey === keyName)]);
  return inject.model;
}

/** Spec A3: drop the provider row and key Murage wrote for a removed server. */
export function removeQwenLocalHost(
  host: LocalHost,
  env: Record<string, string | undefined> = process.env,
): "removed" | "absent" {
  const home = env.HOME || env.USERPROFILE || homedir();
  const path = join(qwenHome(env), "settings.json");
  const existing = readNativeJsonConfig(path, home);
  if (!existing) return "absent";
  const settings: Record<string, unknown> = { ...existing.value };
  const keyName = envKeyFor(host.id);
  const entries = localEntries(path);
  if (!isPlainObject(settings.env) || !isPlainObject(settings.modelProviders) || !Array.isArray(settings.modelProviders.openai)) return "absent";
  const rows: unknown[] = settings.modelProviders.openai;
  const group = rows.filter(row => isPlainObject(row) && row.envKey === keyName);
  if (!entries.owns(host.id, keyName, [settings.env[keyName], group])) return "absent";
  delete settings.env[keyName];
  settings.modelProviders.openai = rows.filter(row => !group.includes(row));
  writeNativeConfigPrivate(path, `${JSON.stringify(settings, null, 2)}\n`, home);
  entries.forget([keyName]);
  return "removed";
}

const DRIVER_KIND = "qwenAgent";

/** First Qwen Code that has `--acp` as well as the three switches below (0.5.x
 *  still spoke `--experimental-acp`; rig-checked 0.1.0 / 0.5.0 / 0.10.0 / 0.15.6). */
export const QWEN_ISOLATION_MIN = [0, 10, 0] as const;

/**
 * Switches that keep the owner's personal setup out of a bot turn, rig-proved on
 * qwen 0.15.6 against a heavy ~/.qwen (2 personal MCP servers, an extension with
 * its own server and context, a skill, hooks, QWEN.md):
 *   --allowed-mcp-server-names=<n>  one per server Murage mounts this turn; with none,
 *                                   a name nothing matches, because an empty list means all
 *   -e none                         no extensions (their servers and context)
 *   --exclude-tools=skill           no personal skills in the prompt
 * Hooks are off in the system settings file (qwenSettingsJson). Not covered: the
 * owner's global ~/.qwen/QWEN.md. The two levers that drop it (rig, qwen 0.25.0)
 * would break the login: `--bare` / QWEN_CODE_SIMPLE=1 makes ACP `authenticate`
 * fail (`rename ... -> ''`), and a scoped QWEN_HOME would fork oauth_creds.json,
 * which Qwen refreshes by temp file + rename over the path (cacheQwenCredentials),
 * replacing a link instead of writing through it. The repeated
 * `=` form is deliberate: `--allowed-mcp-server-names a b` took only `a`.
 * A CLI whose version is unknown (the probe is retried once) or older than the first one with
 * the switches is rejected: the turn does not start and the owner is told to update Qwen.
 */
export function qwenIsolationArgs(serverNames: readonly string[] | undefined, cliVersion: string | undefined, noLimits = false): string[] {
  requireQwenIsolationVersion(cliVersion);
  const names = serverNames?.length ? serverNames : ["murage-no-servers"];
  // Qwen's ask mode, whatever its own default or the owner's setting: in its
  // "auto" mode Qwen's own classifier approves a shell command or a computer
  // click without asking Murage (qwen 0.25.3 ran them at Ask with no card), so
  // Murage's access level never applied.
  return [...names.map((name) => `--allowed-mcp-server-names=${name}`), "-e", "none", "--exclude-tools=skill", ...(noLimits ? [] : ["--exclude-tools=web_fetch"]), "--approval-mode", "default"];
}

/** Throws the update-required error for a Qwen that is unknown or older than QWEN_ISOLATION_MIN. Also run when the turn's env is
 *  prepared, so the rejection reaches the owner as a structured error before anything is spawned. */
export function requireQwenIsolationVersion(cliVersion: string | undefined): void {
  const m = /(?:^|[^\d.])(\d+)\.(\d+)\.(\d+)/.exec(cliVersion ?? "");
  const v = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  const ok = v !== null && (v[0]! !== QWEN_ISOLATION_MIN[0] ? v[0]! > QWEN_ISOLATION_MIN[0] : v[1]! >= QWEN_ISOLATION_MIN[1]);
  // Fails closed: without the switches the owner's MCP servers, extensions and skills would load into the bot.
  if (!ok) throw engineUpdateRequired("Qwen", cliVersion?.trim() || undefined, QWEN_ISOLATION_MIN);
}

/**
 * Will this turn actually be routed at Flux?
 *
 * This has to mirror `applyFluxSurface`'s own gate exactly — Flux surface for
 * this engine (constant for qwen), a Flux model id, and a non-empty key — and
 * it exists because `spawnArgs` (core.ts:330) is handed only the turn, never
 * the env, so it cannot see the `applied` flag `applyTurnEnv` got back one
 * line earlier at core.ts:323. Deriving both from the same predicate is what
 * keeps argv and env from disagreeing: `--auth-type openai` on a turn whose
 * OPENAI_* vars were never written forces qwen onto a provider it has no
 * credentials for, which is strictly worse than the native fallback.
 */
function fluxRouted(model: string | null | undefined): boolean {
  return isFluxModel(model) && fluxKey() !== null;
}

/**
 * The local server a `host::model` pick addresses, or undefined for anything
 * else. Decided from the PICKER id, never the resolved one: `resolveTurnModel`
 * hands qwen the bare alias for `-m`, and a bare alias no longer says where it
 * came from.
 */
function localRouted(requestedModel: string | null | undefined): { host: LocalHost; model: string } | undefined {
  const inject = decodeInjectId(requestedModel);
  if (!inject) return undefined;
  const host = localHost(inject.host);
  return host ? { host, model: inject.model } : undefined;
}

async function resolveModels(env: Record<string, string | undefined>): Promise<ModelCatalog> {
  const catalog = await mergeLocalInject(EMPTY, env);
  // Qwen has no official catalog, so its default is whatever came first. Flux
  // rows are added after that is settled: they lead the list, but they only
  // become the default when there is nothing else at all.
  return mergeFluxCatalog({ default: catalog.options[0]?.id ?? "", options: catalog.options }, DRIVER_KIND);
}

/** U05: where Qwen sends model requests: OPENAI_BASE_URL, then its own settings, then its compiled default. */
function qwenFluxReach(env: Record<string, string | undefined>): import("../../flux-engine-reach.ts").FluxReach {
  return engineReach(env, { hostEnv: ["OPENAI_BASE_URL"], configFiles: [join(qwenHome(env), "settings.json"), join(qwenHome(env), ".env")], compiledDefault: "https://portal.qwen.ai/v1" });
}

/** Qwen runs the model it was started with (`-m`), a resumed chat included, and reports it as `loc/m(openai)`, or as
 *  `$runtime|openai|flux-auto(openai)` when no settings row names it. Its set_model finds rows only: it refuses a Flux
 *  or connection model the same process is answering with. So a report that names the pick, or no report (0.10.0 on
 *  session/load), leaves the launch choice standing; any other report is set, and refused when Qwen refuses it.
 *  Measured on the real CLI: 0.10.0, 0.15.6, 0.25.3, 0.34.0. */
async function confirmQwenModel(ctx: AcpSessionContext) {
  const { turn: { model }, currentModelId } = ctx;
  const running = /^(?:\$runtime\|[^|]+\|)?(.+)\([\w-]+\)$/.exec(currentModelId ?? "")?.[1];
  if (model && (currentModelId === undefined || currentModelId === model || running === model)) return { launchModel: model };
  await confirmLaunchModel(ctx);
}

const support: AcpSupport = {
  driverKind: DRIVER_KIND,
  // U05: OPENAI_BASE_URL, else modelProviders / .env in ~/.qwen, else Qwen's own OAuth backend.
  fluxReach: (env) => qwenFluxReach(env),
  displayName: "Qwen",
  asksBeforeReads: true,
  // Qwen starts each server handed at session/new (it is allowed by name,
  // qwenIsolationArgs, rig 0.15.6), with no readiness signal.
  mcpListedWait: true,
  access: "custom",
  models: EMPTY,
  resolveModels,
  // A Flux id must never reach `ensureQwenInjectModel` — see the file header.
  // `decodeInjectId` already returns null for `flux-*` so the writer would
  // early-return and touch nothing, but the guard is explicit rather
  // than a property of another module: a settings.json write is unrecoverable.
  //
  // The id is also settled HERE and not in `applyTurnEnv`, because argv is
  // built from this return value (core.ts:330 → spawnArgs) one step before
  // applyTurnEnv runs (core.ts:323), and applyTurnEnv cannot change argv.
  // Returning the bare alias is correct: `qwen -m <id>` does NOT require a
  // ~/.qwen modelProviders row — see the note on `applyTurnEnv`.
  configureSession: confirmQwenModel,
  resolveTurnModel: (model, env) => {
    if (isFluxModel(model)) return model;
    return model ? ensureQwenInjectModel(model, env) : model;
  },
  defaultCli: "qwen",
  nativeSource: "qwen.acp",
  loginNote: "Qwen needs sign-in.",
  install: {
    command: {
      darwin: "curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash",
      linux: "curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash",
      win32: "irm https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 | iex",
    },
    signInCommand: "qwen",
    docsUrl: "https://qwenlm.github.io/qwen-code-docs/en/users/overview/",
  },
  // `--auth-type openai` is required, not belt-and-braces. qwen picks its auth
  // type as `argv.authType || settings.security.auth.selectedType ||
  // getAuthTypeFromEnv()` (qwen-code 0.15.6 cli.js, packages/cli/src/config),
  // so a saved `selectedType` OUTRANKS the OPENAI_* env we just wrote. On an
  // install signed in with Qwen OAuth, a Flux turn without this flag dies with
  // "Qwen OAuth credentials expired" and never reaches api.fluxrouter.ai —
  // reproduced live against a real `qwen --acp` on 2026-09-01. Only for a Flux
  // turn: a native turn must keep obeying the user's own saved auth type.
  //
  // A LOCAL turn needs the same flag, for the same reason, and the live proof
  // is what showed it (0.1.52 LOCAL-MODELS E2, docs/plans/0152-LOCAL-MODELS-
  // PROOF.md): with the modelProviders row written and nothing else, qwen
  // 0.15.6 refuses `session/new` with "Authentication required: Use Qwen Code
  // CLI to authenticate first." — `ensureAuthenticated` demands a selected
  // auth type, and a fresh install has none. On an install signed in with
  // Qwen OAuth the saved type would win instead and the turn would go to the
  // cloud under a local model's name. The picker id (`ctx.requestedModel`) is
  // what still says the pick was local, so it is the gate, not `turn.model`.
  spawnArgs: (_config, turn, ctx) => [
    "--acp",
    // The owner's personal MCP servers, extensions and skills stay out of the bot turn.
    ...qwenIsolationArgs(ctx?.mcpServerNames, ctx?.cliVersion, (turn.permissionNow?.() ?? turn).noLimits === true),
    // A model-connection turn (a pasted key or a ChatGPT/Grok plan sign-in)
    // needs it for the same reason: the route's OPENAI_* env must win over a
    // saved Qwen OAuth selectedType, or the turn goes to Qwen's cloud.
    ...(fluxRouted(turn.model) || localRouted(ctx?.requestedModel) || turn.providerRoute ? ["--auth-type", "openai"] : []),
    ...(turn.model ? ["-m", turn.model] : []),
  ],
  spawnNeedsCliVersion: true,
  versionRequired: true,
  applyMountEnv: (_env, { cliVersion }) => requireQwenIsolationVersion(cliVersion),
  /**
   * Point the child at Flux's OpenAI chat-completions surface (spec §4.3).
   *
   * `applyTurnEnv`, not `transformEnv`: transformEnv (core.ts:213) is shared by
   * catalog refresh (core.ts:220) and snapshot, which must not see a per-turn
   * overlay, and it runs before the turn model is known. This hook runs at
   * core.ts:323 — after the routing strip (core.ts:212) and after the model is
   * resolved — so it can decide native-vs-Flux per turn and re-write the very
   * vars the strip removed. Same shape kimi (kimi.ts:540) and droid
   * (droid.ts:254) already use.
   *
   * The key comes from `fluxKey()` (config/`process.env`) and never off `env`:
   * `FLUX_API_KEY` is a workspace credential (config.ts:551) that the core's
   * allowlist loop (core.ts:204-205) has already deleted from this object.
   * That is also why `"FLUX_API_KEY"` is deliberately absent from a
   * `credentialEnv` allowlist here — granting it would put the raw workspace
   * key in every qwen child, including catalog and snapshot spawns.
   *
   * `applyFluxSurface` writes OPENAI_BASE_URL / OPENAI_API_KEY / OPENAI_MODEL.
   * All three are load-bearing on qwen, OPENAI_MODEL included: qwen infers the
   * OpenAI auth type only when all three are present, so dropping it fails the
   * turn with "No auth type is selected" (verified live, qwen 0.15.6).
   *
   * RESOLVED (the spec's §4.3 open question): `-m <model>` is resolved against
   * OPENAI_BASE_URL, NOT against ~/.qwen modelProviders. In qwen's
   * `resolveCliGenerationConfig`, `argv.model` is taken verbatim as the model
   * id and modelProviders is only an OPTIONAL overlay looked up by
   * `providers.find(p => p.id === resolvedModel)`; with no matching row the
   * baseUrl/apiKey layers fall through to OPENAI_BASE_URL / OPENAI_API_KEY.
   * Proven live: `qwen --acp -m flux-auto` on a HOME with no ~/.qwen at all,
   * env-only, returned a real answer from Flux. So no settings.json row is
   * needed and none is written.
   */
  applyTurnEnv: (env, { requestedModel }) => {
    // The whole picker id decides: `ollama::flux-auto` is a local model, and its bare name no longer says so.
    if (applyFluxSurface(DRIVER_KIND, env, requestedModel, fluxKey()).applied) return;
    // A local pick: the same three vars, pointed at the local server. The
    // modelProviders row `ensureQwenInjectModel` wrote carries baseUrl and key
    // for `-m <alias>` already; these are what let `--auth-type openai` pass
    // qwen's `refreshAuth` on an install that has never signed in anywhere,
    // and they are set AFTER the core's strip (core.ts:212), so an ambient
    // OPENAI_BASE_URL from the parent shell can never outrank the pick.
    const local = localRouted(requestedModel);
    if (!local) return;
    env.OPENAI_BASE_URL = local.host.baseUrl;
    env.OPENAI_API_KEY = hostApiKey(local.host, env);
    env.OPENAI_MODEL = local.model;
  },
  /**
   * Flux Memory headers. Qwen reads `model.generationConfig.customHeaders` from
   * settings and sends them on every API request (docs: configuration/settings.md,
   * `customHeaders`). Settings layers deep-merge with the SYSTEM layer last
   * (cli.js mergeSettings), and `QWEN_CODE_SYSTEM_SETTINGS_PATH` names that
   * layer, so a one-purpose file under Murage's own data dir outranks the
   * user's settings without touching them. The file is content-addressed, so
   * a change of headers is a change of path and of the process contract.
   */
  applyFluxMemory: (env, { decision, model }) => {
    // A flux-* pick with no key runs on Qwen's own login: not a Flux request (applyTurnEnv already
    // pointed the system settings at the memory-off file). A Qwen whose own settings name Flux (or
    // cannot be read) reaches Flux without the env, so the headers ride there too (fail closed).
    if (!isFluxUrl(env.OPENAI_BASE_URL) && qwenFluxReach(env) === "elsewhere") return;
    writeQwenSystemSettings(env, decision.headers, localRouted(model));
  },
  // Qwen's own managed auto-memory is off in every bot session (a named provider route included):
  // what a bot remembers is Murage's to fence. A Flux turn's headers replace this file, same switch.
  transformEnv: (env) => writeQwenSystemSettings(env),
  pickAuthMethod: () => null,
  authFailure: "continue",
  /** F2 — "authenticated: true" was asserted here unconditionally, so a machine
   *  with no credential of any kind reported qwen as signed in. Nothing backed
   *  the claim: the only thing detection had proved was that `qwen --version`
   *  answered, which is `state`, not sign-in. A user took the word "signed in"
   *  at face value, picked qwen, and the first turn failed.
   *
   *  What is checked is the one durable fact that means "this machine has a
   *  qwen login": the OAuth credential `qwen` writes when you sign in, under
   *  `$HOME/.qwen`. Deliberately nothing else:
   *    - `OPENAI_API_KEY` cannot be read here at all — `transformEnv`
   *      (stripForeignProviderKeys) has already removed it from this env by the
   *      time the snapshot runs, and it is re-supplied per turn by
   *      `applyTurnEnv` above.
   *    - a local model pick supplies its own key at turn time, so it is a fact
   *      about that pick, not about qwen.
   *    - a Flux key says this APP can reach a router, never that this machine
   *      has a qwen login; counting it would be the same over-claim in a new
   *      costume.
   *
   *  `authFailure: "continue"` is unchanged and qwen has no
   *  `requireAuthenticationBeforeSpawn`, so this is a truthfulness change only:
   *  nothing new is refused, and a user whose qwen works keeps working. */
  isAuthenticated: (env) => loginFileThere(join(qwenHome(env), "oauth_creds.json")),
  authUnknownIsUnverified: true,
  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

/** A one-purpose, content-addressed settings file in the system layer (outranks the user's settings,
 *  which are left untouched). Always carries memory off; carries the Flux Memory headers when given. */
function writeQwenSystemSettings(env: Record<string, string | undefined>, headers?: Record<string, string>, local?: { host: LocalHost; model: string }): void {
  if (isReadOnly()) return;
  const settings = qwenSettingsJson(headers);
  const text = local ? JSON.stringify({ ...registerBusyloopPayloadSite("read", JSON.parse(settings)), modelProviders: { openai: [
    { id: local.model, baseUrl: local.host.baseUrl, envKey: "OPENAI_API_KEY" },
  ] } }) : settings;
  const dir = join(DATA_DIR, "native", "flux-memory");
  const file = join(dir, `qwen-${createHash("sha256").update(text).digest("hex").slice(0, 16)}.json`);
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, text, { mode: 0o600 });
  }
  env.QWEN_CODE_SYSTEM_SETTINGS_PATH = file;
}

export const qwenAcpSupport = support;
export const QwenAgentDriver = createAcpDriver(support);
