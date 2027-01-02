import { ensureFuigoAgentId, fuigoChildHome } from "./fuigo-agent-id.ts";
import { applyFuigoNoLimitsHome, FUIGO_HOST_TITLE_PIN } from "./fuigo-no-limits.ts";
import { loginFileThere } from "../../engine-account-env.ts";
import { fuigoSignInFor } from "../../fuigo-sign-in-model.ts";
import { discoverAcpModels } from "./custom-model-catalog.ts";
import { filterGrokConfigToml } from "./grok-scope.ts";
import { readText } from "../isolation-cache.ts";
import { fileHead } from "../../io-written.ts";
import { chainDirs } from "../../folder-trust.ts";
import { isolatedFuigoConfigurationHome } from "../../folder-trust-seed.ts";
import { probeFolder } from "../../probe-folder.ts";
import { NotModelRequest } from "../../../shared/engine-transport.ts";
import { acpRefusal } from "../flux-busyloop-readers.ts";
// Fuigo — Ferrox Labs' own engine, `fuigo agent stdio` over ACP.
//
// THE ONE THING THAT MAKES THIS DRIVER DIFFERENT FROM EVERY OTHER FLUX PATH.
// Fuigo is a NATIVE FluxRouter client. It does not have to be dragged onto
// Flux the way qwen/kimi/droid do with an OPENAI_BASE_URL overlay:
//   fuigo-shell/src/agent/config.rs:62
//     FUIGO_API_BASE_URL_DEFAULT = "https://api.fluxrouter.ai/v1"
//   fuigo-shell/src/agent/key_discovery.rs:60-70
//     provider table leads with { id: "fluxrouter", env_vars:
//     ["FUIGO_API_KEY", "FUIGO_CODE_API_KEY", "FLUX_API_KEY"], … }
// so `applyFluxSurface` is deliberately NOT called here. Handing the child a
// single `FUIGO_API_KEY` plus Fuigo's own base names (FUIGO_FLUX_BASE_ENV,
// so a staging image reaches the staging router) is the whole of the
// routing, and OPENAI_BASE_URL / OPENAI_MODEL would be a lie in the env that
// a routing badge would repeat.
//
// Proven live against the staged 1.0.2 binary on 2026-09-03, on a temp HOME
// with no ~/.fuigo at all and FUIGO_API_KEY as the only credential in the
// env: initialize → session/new → session/prompt returned a real answer off
// api.fluxrouter.ai (`_meta.modelId: "flux-auto"`, 11894 in / 59 out).
//
// ARGV ORDER IS A TRAP, AND FUIGO INHERITS IT FROM GROK BUILD. `-m` placed
// before the `agent` subcommand is silently ACCEPTED and then IGNORED — see
// the note on `spawnArgs`, which carries the live transcript.
import { createHash } from "node:crypto";
import { writeFileSync } from "../../counted-fs.ts";
import { registerBusyloopPayloadSite } from "../../../shared/flux-route.ts";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";

import type { ModelCatalog, ModelRefreshOptions, ProviderErrorCode, SendTurnInput } from "../../contracts.ts";
import { resolveFuigoCli } from "../../env-path.ts";
import { botFolderOrThrow } from "../../bot-folder.ts";
import { DATA_DIR, deleteEnvNames } from "../../config.ts";
import { writeFileAtomic } from "../../atomic.ts";
import { headlessTextOnlyTurn } from "../headless-text-only.ts";
import { fluxKey } from "../../flux-config.ts";
import { fuigoConfigOverlay, fuigoHostTitleOverlay, isFluxUrl } from "../../flux-memory-headers.ts";
import { envValueOf } from "../../engine-env.ts";
import { catalogFetchAllowed, fluxKeyRefused, noteCatalogResult } from "../../flux-key-health.ts";
import { isFluxKeyShape } from "../../../electron/provider-connections.mjs";
import { FLUX_TIERS, fluxModelId, mergeFluxCatalog } from "../../flux-surface.ts";
import { FLUX_FREE_PLAN_MODELS, fluxKeyMayCall, fluxKeyMayCallFresh } from "../../flux-key-models.ts";
import { FLUX_PINNED_MODELS, isRetiredFluxModel, isShippedFluxModel } from "../../../shared/flux-models.ts";
import { FLUX_REFUSAL_LINES, NOT_ON_PLAN_LINE } from "../../../shared/flux-refusal-copy.ts";
import { FLUX_AUTO_MODEL, FLUX_OPENAI_BASE } from "../../flux-routing.ts";
import { execCli } from "../../procs.ts";
import { acpKnownErrorData, createAcpDriver, type AcpConfig, type AcpSupport } from "./core.ts";
import { fuigoToolResultDirs, sessionFolders } from "../../own-tool-results.ts";
import {
  cachedLocalTestFor,
  decodeInjectId,
  hostApiKey,
  localEntries,
  localContextWindow,
  localHost,
  mergeLocalInject,
  type LocalHost,
} from "../local-inject.ts";
import { quoteToml, readTomlConfigForEdit, localTables, withoutTables } from "./kimi.ts";
import { readTomlFuigoEntries, readTomlFuigoModel, readTomlFuigoOverlay } from "../../engine-setup-readers/toml.ts";
import { versionAtLeast } from "../codex-hook.ts";
import { forceHookGatesOff } from "./hook-gates.ts";
import { applyFuigoPolicyEnv, checkFuigoPolicyAck, ensureFuigoPolicy, fuigoPolicyErrorText, fuigoPolicyFailure, fuigoPolicyFromEnv, fuigoPolicyMeta, pinFuigoPolicyEnv } from "./fuigo-policy.ts";
import { COMPILED_FLUX, engineReach } from "../../flux-engine-reach.ts";

/** CONTRACT with the wiring in flux-routing.ts / builtIn.ts / the picker's
 *  defaultSelection. Renaming this renames the engine everywhere. */
export const DRIVER_KIND = "fuigoAgent";

/**
 * The credential names Fuigo itself reads, in its own precedence order
 * (key_discovery.rs:60-70). `FUIGO_API_KEY` is the one this driver writes;
 * the other two are listed so an AMBIENT copy of somebody else's key cannot
 * outrank the workspace key we just injected.
 */
const FUIGO_KEY_ENV = ["FUIGO_API_KEY", "FUIGO_CODE_API_KEY", "FLUX_API_KEY"] as const;

function isFuigoKeyName(name: string, platform: NodeJS.Platform): boolean {
  // Windows env names are case-insensitive: `Fuigo_Api_Key` IS FUIGO_API_KEY
  // to the child, so a case-sensitive delete left it riding next to ours.
  return platform === "win32"
    ? FUIGO_KEY_ENV.some((key) => key === name.toUpperCase())
    : (FUIGO_KEY_ENV as readonly string[]).includes(name);
}

/**
 * Put exactly one credential in front of Fuigo, and only a Flux key.
 *
 * Fuigo sends whatever `FUIGO_API_KEY` holds to api.fluxrouter.ai, unchecked
 * (fuigo-shell auth_method.rs read_fuigo_api_key_env), and an EMPTY value
 * still counts as set and goes out as `Bearer ` with nothing after it. On
 * 2026-10-01 Flux saw a base URL, a short non-sk value, an empty bearer and
 * another provider's key arrive that way. So:
 *   - with Murage's Flux key: every casing of every Fuigo key name goes, and
 *     the key is set under FUIGO_API_KEY;
 *   - without one: a user's own ambient value survives only if it is shaped
 *     like a Flux key. Anything else would be sent to Flux and refused.
 * A `fuigo login` (auth.json) install is not touched here.
 */
export function scrubFuigoCredentialEnv(
  env: Record<string, string | undefined>,
  key: string | null,
  platform: NodeJS.Platform = process.platform,
): void {
  if (key) {
    deleteEnvNames(env, FUIGO_KEY_ENV, platform);
    env.FUIGO_API_KEY = key;
    return;
  }
  for (const name of Object.keys(env)) {
    if (isFuigoKeyName(name, platform) && !isFluxKeyShape(env[name] ?? "")) delete env[name];
  }
}

/**
 * The base names Fuigo reads for its built-in FluxRouter provider (fuigo-shell
 * agent/config.rs; the compiled default is https://api.fluxrouter.ai/v1).
 * Murage names the base on every turn that carries its Flux key, from
 * FLUX_OPENAI_BASE (flux-routing.ts), so the engine talks to the same router
 * as the rest of the server. A staging image rewrites that constant to
 * api-staging.fluxrouter.ai in source (deploy/cloud-home/build-image.sh) but
 * cannot rewrite the Fuigo binary: without these names a staging home's Fuigo
 * dialled the prod host, the egress proxy refused it at DNS, and the turn
 * hung while Fuigo retried in silence. A model-connection route sets both
 * names again for its own endpoint (provider-routing.ts applyProviderRoute,
 * after this), and the Cloud launcher checks the value against the image's
 * fuigoAgent egress host.
 */
/** Fuigo's announcement that its background model catalog fetch landed (fuigo 1.0.50): the session's model list changed. */
export const FUIGO_MODELS_UPDATE = "_fuigo/models/update";
/** How long a turn waits for the picked model to be listed (MAIN-RULING H99 SAFE SEQUENCE (5): 20 s; fuigo 1.0.51 announces a list that loads at all within about 10 s of start, a slow Flux list later). */
export const FUIGO_MODELS_WAIT_MS = 20_000;
export const FUIGO_MODELS_WAIT_TITLE = "Loading Fuigo's model list";
// Selectable rows in Fuigo 1.0.53's default_models.json before a Flux catalog arrives.
const FUIGO_BUILTIN_MODEL_IDS = new Set([FLUX_AUTO_MODEL, "claude-opus", "gpt-5", "gemini-pro"]);

export const FUIGO_FLUX_BASE_ENV = ["FUIGO_API_BASE_URL", "FUIGO_MODELS_BASE_URL"] as const;

/** Point Fuigo's FluxRouter provider at FLUX_OPENAI_BASE (in place), every casing of the names replaced. */
export function pointFuigoAtFlux(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): void {
  deleteEnvNames(env, FUIGO_FLUX_BASE_ENV, platform);
  for (const name of FUIGO_FLUX_BASE_ENV) env[name] = FLUX_OPENAI_BASE;
}

/**
 * Provider key names Fuigo reads for itself, other than its own three
 * (fuigo-secrets child_env.rs `provider_key_env_vars`, 1.0.32). From 1.0.32
 * the engine asks every provider whose key it finds in its env for that
 * provider's model list, once a day at startup, with no switch to turn it off
 * (fuigo-shell auth/key_models.rs `refresh_stale`), and lists what each key
 * reaches as extra model rows. A Murage turn runs on Murage's Flux key
 * (FUIGO_API_KEY), a model connection's MURAGE_PROVIDER_API_KEY or a local
 * server's MURAGE_LOCAL_*_API_KEY, never on one of these, so none of them
 * reaches the engine: the only provider the engine talks to is the one the
 * owner picked, and the picker shows exactly that provider's models.
 * 1.0.31 never read most of these; withholding them changes nothing there.
 */
export const FUIGO_WITHHELD_PROVIDER_ENV = [
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY", "GROK_API_KEY",
  "GROQ_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "MISTRAL_API_KEY",
  "ANTHROPIC_AUTH_TOKEN", "LC_ANTHROPIC_AUTH_TOKEN",
] as const;

/** 1.0.32's daily ChatGPT and Grok subscription model refresh (fuigo-shell
 *  auth/subscription/catalog.rs `spawn_startup_refresh`): any non-empty value
 *  other than "0" turns it off. Murage owns the catalog it shows, so a bot
 *  turn never starts one. Unknown to 1.0.31, which ignores it. */
export const FUIGO_MODEL_REFRESH_OFF = { FUIGO_DISABLE_MODEL_REFRESH: "1" } as const;

/**
 * Fuigo's own subagents off for every bot turn, whatever the owner's env says.
 * A subagent definition (`.fuigo/agents/*.md` or `.claude/agents/*.md` in the
 * workspace, or `~/.fuigo/agents`) may name its own `permissionMode`, and on
 * the `agent stdio` path the parent's `--permission-mode default` is not
 * handed down (fuigo-pager acp/mod.rs; agent/config.rs
 * `resolve_subagent_permission_mode` keeps the child's mode under `default`).
 * From 1.0.32 a child in `acceptEdits` approves workspace edits itself, and
 * one in `bypassPermissions` approves everything, so its calls never reach
 * Murage as a permission request. Murage delegates through its own teammates,
 * so the bot keeps every approval Murage shows. Read by 1.0.31 too.
 */
export const FUIGO_SUBAGENTS_OFF = { FUIGO_SUBAGENTS: "0" } as const;

/**
 * The other ways 1.0.32 starts an agent of its own, which FUIGO_SUBAGENTS=0
 * does not reach (traced by Fuigo's maintainers in 1.0.32): a workflow run, a
 * background scheduler loop and a goal run each spawn `general-purpose`, and a
 * workspace `.fuigo/agents/general-purpose.md` in a trusted folder replaces
 * that definition, `permissionMode: bypassPermissions` included. All three
 * stay off for every bot turn, so no agent runs outside Murage's approvals.
 */
export const FUIGO_AGENT_SPAWNS_OFF = { FUIGO_WORKFLOWS: "0", FUIGO_SCHEDULER_BACKGROUND_LOOPS: "0", FUIGO_GOAL: "0" } as const;

/** H96 ADDITION 2: Fuigo's tool that messages a running sub-agent is removed. The env beats the owner's Fuigo config file;
 *  Murage never uses the tool. The Cloud launcher pins the same value (ENGINE_ENV_PIN fuigoAgent). */
export const FUIGO_ACTIVE_AGENT_MESSAGES_OFF = { FUIGO_ACTIVE_AGENT_MESSAGES: "0" } as const;

/** Fuigo 1.0.53 lets sessions that share a Fuigo home list and message each other (peer messaging) and see each other on a
 *  dashboard (registry). Every bot on a desktop shares the owner's home, so both are forced off: no bot sees or reaches
 *  another bot or the owner's own terminal. An owner's "1" does not win. */
export const FUIGO_SESSION_SHARING_OFF = { FUIGO_PEER_MESSAGING: "0", FUIGO_DASHBOARD_REGISTRY: "0" } as const;

/** Every name Murage pins on a Fuigo bot turn's env, last, over any inherited value. */
/** Fuigo's own 30 minute limit on ask_user_question off: the owner's answer or Stop ends a question card, and Murage's
 *  note ends one on a turn nobody is at. Read in fuigo-shell toolset.rs at 1.0.32 and 1.0.37: env outranks user and
 *  managed config. Without it the tool returns unanswered at 30 minutes and the card sits open under a moved-on turn. */
export const FUIGO_ASK_CLOCK_OFF = { FUIGO_ASK_USER_QUESTION_TIMEOUT_ENABLED: "false" } as const;

/** Fuigo 1.0.38 runs `<cwd>/.envrc` at session start in a trusted folder, before any tool call reaches Murage's
 *  approvals, and takes its exports into the session env (fuigo-workspace src/envrc.rs). A timeout of 0 means
 *  ".envrc is not evaluated" (envrc.rs:17, :171-172), so a bot's write to that file never runs as engine code. Pinned
 *  over any value the owner's shell sets: a non-zero one left in place would turn evaluation back on. */
export const FUIGO_ENVRC_OFF = { FUIGO_ENVRC_TIMEOUT_SECS: "0" } as const;

/** Fuigo's request retries and connect limit, fixed for every bot turn so an unreachable Router ends in a bounded time
 *  (FUIGO-NO-SILENT-HANG). fuigo-sampler retry.rs reads FUIGO_MAX_RETRIES, shared_http.rs FUIGO_CONNECT_TIMEOUT_SECS.
 *  Fuigo can restart the whole set of attempts after a transient failure. Keep the sampler's single round.
 *  The Cloud launcher pins the same values (deploy/cloud-home/murage-turn-launch.py ENGINE_ENV_PIN fuigoAgent). */
export const FUIGO_RETRY_PINS = { FUIGO_MAX_RETRIES: "3", FUIGO_CONNECT_TIMEOUT_SECS: "15", FUIGO_TURN_TRANSIENT_RETRY: "false" } as const;

/** Fuigo's per-attempt compaction wall clock, fixed at Fuigo's own default (fuigo-shell resolve/compaction.rs:100 at
 *  1.0.32 and 1.0.38: env FUIGO_COMPACTION_WALL_CLOCK_SECS, then the remote setting, then 300; 0 disables it). Pinned so
 *  neither a remote setting nor an owner's shell (0, 900) moves it past Murage's 20 minute compaction deadline
 *  (fuigo-silence.ts). The Cloud launcher pins the same value (ENGINE_ENV_PIN fuigoAgent). */
export const FUIGO_COMPACTION_PINS = { FUIGO_COMPACTION_WALL_CLOCK_SECS: "300" } as const;

/** Fuigo's idle compaction off. Fuigo 1.0.53 summarizes a session over 200,000 tokens after 5 idle minutes, two model calls
 *  billed to the owner (measured on stdio at 297 s; 1.0.52 makes none). Murage keeps a process up to 15 minutes between
 *  turns and closes it on the frame the summary sends (core.ts idleLine), so the paid summary would be thrown away.
 *  Compaction during a turn is unchanged. Desktop only: a Cloud turn's process ends with the turn. */
export const FUIGO_IDLE_COMPACTION_OFF = { FUIGO_IDLE_COMPACTION: "0" } as const;

/** No telemetry: Fuigo's own telemetry and error reporting stay off on every bot turn, whatever the owner's shell exports.
 *  Fuigo 1.0.50 reads FUIGO_TELEMETRY_ENABLED and turns both off for any NON-EMPTY DISABLE_TELEMETRY or
 *  DISABLE_ERROR_REPORTING (an empty one leaves them on), so each is pinned to a non-empty value. */
export const FUIGO_TELEMETRY_OFF = { FUIGO_TELEMETRY_ENABLED: "false", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" } as const;

/** H96: Fuigo's own turn summary off. After every successful turn Fuigo makes a second full-context model call to write a
 *  recap for its own dashboard (fuigo-shell turn_summary.rs, request id `fuigo-turn-summary-`), plus a title refresh
 *  around turns 3 and 6 (`fuigo-title-refresh-`), all billed to the owner. Murage reads neither (core.ts
 *  TRAILING_FRAME_UPDATES / METADATA_FRAME_UPDATES only let the frames through a parked process). The host supplies the
 *  first-prompt title. FUIGO_TURN_SUMMARY switches the recap off (read by 1.0.20 through 1.0.51), FUIGO_TITLE_REFRESH
 *  the title refresh (MAIN-RULING H96 22:05Z). A default, not a pin: an owner who sets a name on the engine's environment
 *  keeps it. The Cloud launcher pins the same value (ENGINE_ENV_PIN fuigoAgent), where it always wins. */
export const FUIGO_TURN_SUMMARY_OFF = { FUIGO_TURN_SUMMARY: "0", FUIGO_TITLE_REFRESH: "0" } as const;

/** H132: Fuigo's own picture tools off (image_gen, image_edit; FUIGO_VIDEO_GEN covers image_to_video and
 *  reference_to_video), so pictures go through Murage's own generate_image with its card and Images setting. The four
 *  definitions are 7251 bytes of every model request. Read by 1.0.50 and 1.0.51. A default, not a pin: an owner who sets
 *  a name on the engine's environment keeps it, and such a call asks below No limits (auto-approve.ts). */
export const FUIGO_PICTURE_TOOLS_OFF = { FUIGO_IMAGE_GEN: "0", FUIGO_IMAGE_EDIT: "0", FUIGO_VIDEO_GEN: "0" } as const;

/** Each name is defaulted on its own: an owner who sets one keeps it, the others still default to 0. FUIGO_TITLE_REFRESH is
 *  Fuigo 1.0.50's own switch for the early-session title refresh (features.title_refresh), separate from the recap. */
export function defaultFuigoOff(env: Record<string, string | undefined>, values: Record<string, string>, platform: NodeJS.Platform = process.platform): void {
  for (const [key, value] of Object.entries(values)) {
    const set = Object.keys(env).some((name) => env[name] !== undefined && (platform === "win32" ? name.toUpperCase() === key : name === key));
    if (!set) env[key] = value;
  }
}
export function defaultFuigoTurnSummaryOff(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): void {
  defaultFuigoOff(env, FUIGO_TURN_SUMMARY_OFF, platform);
}

export const FUIGO_TURN_PINS = { ...FUIGO_MODEL_REFRESH_OFF, ...FUIGO_SUBAGENTS_OFF, ...FUIGO_AGENT_SPAWNS_OFF, ...FUIGO_ACTIVE_AGENT_MESSAGES_OFF, ...FUIGO_SESSION_SHARING_OFF, ...FUIGO_ASK_CLOCK_OFF, ...FUIGO_ENVRC_OFF, ...FUIGO_RETRY_PINS, ...FUIGO_COMPACTION_PINS, ...FUIGO_IDLE_COMPACTION_OFF, ...FUIGO_TELEMETRY_OFF } as const;

/** Fuigo parks a turn on an uncharged 401 and waits for a credential to heal itself (fuigo-shell flags.rs, env "0" forces
 *  it off; sampler_turn.rs park eligibility). With Murage's Flux key on the turn nothing heals while the turn waits, so
 *  the park only holds the chat silent: it is off. A `fuigo login` (auth.json) turn keeps it, since a sign-in can renew. */
export const FUIGO_PARK_ENV = "FUIGO_UNCHARGED_401_PARK";

/** The park pin for a turn that presents `key` (presentedFuigoKey of the child env): "0" with a Flux key, else nothing. */
export function fuigoParkPin(key: string | null): Record<string, string> {
  return key ? { [FUIGO_PARK_ENV]: "0" } : {};
}

/** Every casing of the park name goes, then the pin for `key` is set: no inherited value is ever left in place. */
export function applyFuigoParkPin(env: Record<string, string | undefined>, key: string | null, platform: NodeJS.Platform = process.platform): void {
  deleteEnvNames(env, [FUIGO_PARK_ENV], platform);
  Object.assign(env, fuigoParkPin(key));
}

/**
 * Names a Fuigo bot turn never inherits, in any casing. `FUIGO_AGENT` starts
 * the session as a named agent, which a workspace `.fuigo/agents/<name>.md`
 * defines with its own permissionMode. `FUIGO_WORKSPACE_REWIND_GIT` turns on
 * Fuigo's own git calls for workspace rewind, which run unhardened in the
 * owner's folder. Murage sets neither; an owner's shell value is dropped
 * rather than pinned empty, so no reading of "" can turn either on.
 */
export const FUIGO_UNSET_ENV = ["FUIGO_AGENT", "FUIGO_WORKSPACE_REWIND_GIT"] as const;

/** Withhold every other provider's key and the names above, switch the startup
 *  model refresh and every agent Fuigo starts on its own off (in place). */
export function withholdFuigoProviderEnv(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): void {
  deleteEnvNames(env, FUIGO_WITHHELD_PROVIDER_ENV, platform);
  deleteEnvNames(env, FUIGO_UNSET_ENV, platform);
  deleteEnvNames(env, Object.keys(FUIGO_TURN_PINS), platform);
  deleteEnvNames(env, Object.keys(FUIGO_SESSION_SHARING_OFF), "win32"); // any casing, on every platform
  Object.assign(env, FUIGO_TURN_PINS);
}

/**
 * The same rule for the owner's captured shell map the engine is handed
 * (core.ts handedEngineEnv). That map can hold names this process never had
 * (a Finder launch), so the child-env strip above never saw them. Every other
 * provider's key goes, the refresh stays off, and a Fuigo key name survives
 * only with the exact value the credential scrub left in the child env: the
 * decision `scrubFuigoCredentialEnv` made is the one the engine sees.
 */
export function scrubFuigoHandedEnv(
  map: Record<string, string | undefined>,
  child: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): void {
  withholdFuigoProviderEnv(map, platform);
  for (const name of Object.keys(map)) {
    if (!isFuigoKeyName(name, platform)) continue;
    const kept = Object.entries(child).find(([childName]) => (platform === "win32" ? childName.toUpperCase() === name.toUpperCase() : childName === name));
    if (!kept || kept[1] !== map[name]) delete map[name];
  }
  // The child's own key reaches the engine through the map too: a key equal to this process's value is not a driver
  // name (core.ts driverNames), so without this an owner map with a different or no key would hand the engine none.
  for (const [name, value] of Object.entries(child)) {
    if (!isFuigoKeyName(name, platform) || typeof value !== "string") continue;
    deleteEnvNames(map, [name], platform);
    map[name] = value;
  }
  // after the key mirror, from the child's finished env: the map and the child carry the same park decision
  applyFuigoParkPin(map, presentedFuigoKey(child, platform), platform);
  // FUIGO-SCOPE: the launch policy the engine sees is the child's, never an owner shell's (any spelling)
  pinFuigoPolicyEnv(map, child, platform);
}

/** FUIGO-SCOPE: every turn launches under Murage's policy (fuigo-policy.ts), scoped, routed and native alike. A Cloud
 *  home's launcher keeps its own env allowlist and file view, so it is not given a desktop path here: it writes the
 *  same ask list into the turn's read-only Fuigo config instead (murage-turn-launch.py FUIGO_ASK, 1.0.18). */
export function applyFuigoTurnPolicy(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): void {
  if (process.env.MURAGE_CLOUD_ROLE === "home") return;
  applyFuigoPolicyEnv(env, ensureFuigoPolicy(), platform);
}

/** The Flux key the child will present, after the scrub, or null. */
export function presentedFuigoKey(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform = process.platform): string | null {
  for (const wanted of FUIGO_KEY_ENV) {
    for (const [name, value] of Object.entries(env)) {
      if (isFuigoKeyName(name, platform) && name.toUpperCase() === wanted && value && isFluxKeyShape(value)) return value.trim();
    }
  }
  return null;
}

function fuigoModelOption(id: string) {
  return id === "flux-pinned-gpt-5" || id === "gpt-5" ? { id, label: id, contextWindow: 272_000 } : { id, label: id };
}

/**
 * The catalog Fuigo always offers — the four Flux tiers, built FROM `FLUX_TIERS` so
 * there is exactly one place their ids and labels are spelled, then every
 * pinned model Murage ships (shared/flux-models.ts). H145: this is the floor of
 * the picker on every plan, never narrowed by a live answer; `resolveModels`
 * only adds the rows `fuigo models` lists beyond it.
 */
export const STATIC_FUIGO_MODELS: ModelCatalog = {
  default: FLUX_TIERS[0]!.id,
  options: [
    ...FLUX_TIERS.map((tier) => ({ id: tier.id, label: tier.label })),
    ...FLUX_PINNED_MODELS.map(fuigoModelOption),
  ],
};

/** Fuigo's own home. `FUIGO_HOME` is honoured by the shipped binary — proven
 *  live: with `FUIGO_HOME=<dir>` set, 1.0.2 wrote config.toml/sessions/logs
 *  into that dir and left `$HOME` completely untouched. A driver that only
 *  looked at HOME would report "not signed in" for a scoped install. */
function fuigoHome(env: Record<string, string | undefined>): string {
  if (env.FUIGO_HOME) return env.FUIGO_HOME;
  return join(env.HOME || env.USERPROFILE || homedir(), ".fuigo");
}

function fuigoLoginFile(env: Record<string, string | undefined>) {
  return loginFileThere(env.FUIGO_AUTH_PATH || join(fuigoHome(env), "auth.json"));
}

function fuigoHasFluxCredential(env: NodeJS.ProcessEnv): boolean {
  if (presentedFuigoKey(env)) return true;
  try {
    const login = registerBusyloopPayloadSite("read", JSON.parse(readText(env.FUIGO_AUTH_PATH || join(fuigoHome(env), "auth.json"))))?.["fuigo::api_key"];
    return login?.auth_mode === "api_key" && typeof login.key === "string" && isFluxKeyShape(login.key);
  } catch { return false; }
}

/**
 * Make the SHIPPED engine spawnable, without taking it away from a user who
 * installed their own.
 *
 * `AcpSupport` has no hook for "which binary" — `createAcpDriver` freezes
 * `defaultCli` into `decodeAcpConfig` at module load (core.ts:157-163) and
 * `spawnArgs` only returns arguments — so the resolved path cannot be handed
 * to the spawn directly. The env is the lever that IS available, and it is
 * the same lever `augmentedPath()` already pulls for every other engine: the
 * core assigns `env.PATH = augmentedPath()` (core.ts:196) and libuv resolves
 * a bare command name against the PATH in the env it is given. That is not an
 * assumption — it is the load-bearing premise of env-path.ts itself, whose
 * whole reason to exist is that a GUI-launched Electron process inherits a
 * minimal PATH and every engine here is nonetheless found in `~/.local/bin`,
 * `~/.grok/bin` and friends.
 *
 * `resolveFuigoCli` (env-path.ts:394) makes the precedence decision, not this
 * function: it checks the augmented PATH FIRST and only falls back to
 * `MURAGE_FUIGO_DIR`. So `source === "bundled"` means "there is no fuigo on
 * PATH", and only then is the shipped directory prepended. A user's own
 * `fuigo` keeps winning, which is the documented intent — the app agreeing
 * with the user's terminal.
 *
 * It THROWS when neither answers, and that is caught here on purpose. This
 * runs on the catalog refresh and the snapshot as well as the turn, and the
 * snapshot classifies the failed probe (including a declared bundle repair)
 * without a rejected `create()` downgrading the whole instance to a shadow.
 */
export function reachBundledFuigo(env: Record<string, string | undefined>): void {
  let resolved;
  try {
    resolved = resolveFuigoCli(env as NodeJS.ProcessEnv);
  } catch {
    return; // snapshot retains the declared bundle's resolution diagnostic
  }
  // Windows: a PATH copy is launched by its absolute path (fuigoLaunchFile), so npm's `fuigo.cmd` shim earlier on PATH
  // never wins, and its folder is not put in front of the child's PATH: whatever else sits beside that fuigo.exe (a
  // user's npm prefix, ~/.fuigo/bin) never shadows the commands the engine itself runs.
  if (resolved.source !== "bundled") return;
  const folder = dirname(resolved.command);
  if ((env.PATH ?? "").split(delimiter)[0] === folder) return;
  env.PATH = [folder, env.PATH].filter(Boolean).join(delimiter);
}

/**
 * The file a Fuigo turn, its `--version` probe and its `fuigo models` call run.
 *
 * Windows: exactly the fuigo.exe resolveFuigoCli chose and version-checked. The bare name would be looked up again with
 * PATHEXT, which tries `.COM` before `.EXE` (and a custom PATHEXT may put `.CMD` first), so a fuigo.com or fuigo.cmd beside
 * that exe would start instead of it. A custom `cli` is the user's own and runs as configured. When resolveFuigoCli finds
 * nothing (no fuigo.exe on PATH and no bundle), the bare name is kept, so an npm-only install still reaches its shim and a
 * missing engine is the spawn's own ENOENT. macOS and Linux keep the bare name: reachBundledFuigo's PATH already finds the
 * chosen file there, and there is no PATHEXT.
 */
export function fuigoLaunchFile(env: Record<string, string | undefined>, config: Pick<AcpConfig, "cli">): string {
  if (process.platform !== "win32" || config.cli !== "fuigo") return config.cli;
  try {
    return resolveFuigoCli(env as NodeJS.ProcessEnv).command;
  } catch {
    return config.cli;
  }
}

/**
 * Model ids `fuigo models` lists that cannot run a coding turn.
 *
 * Fuigo's catalog is FluxRouter's whole catalog, image and speech models
 * included (`flux-image-nano-banana-pro`, `flux-voice-fast`, `gpt-image-med`,
 * `nano-banana-pro-4k`). Selecting one in the engine picker would spawn a
 * turn that cannot answer, so they are dropped at the source rather than
 * left for the user to discover. Prefix-matched, not an exhaustive id list:
 * Flux adds image rows faster than this file can be edited.
 */
const NON_CHAT_PREFIXES = ["flux-image-", "flux-voice-", "gpt-image-", "nano-banana"] as const;

function isChatModel(id: string): boolean {
  return !NON_CHAT_PREFIXES.some((prefix) => id.startsWith(prefix));
}

/**
 * Parse `fuigo models` stdout.
 *
 * The shape, verbatim from 1.0.2:
 *
 *     You are using FUIGO_API_KEY.
 *
 *     Default model: flux-auto
 *
 *     Available models:
 *       * flux-auto (default)
 *       - claude-opus-5
 *
 * An UNAUTHENTICATED install prints "You are not authenticated." and then a
 * four-row placeholder (`flux-auto`, `claude-opus`, `gpt-5`, `gemini-pro`)
 * whose last three ids do NOT appear in the real catalog. Offering those
 * would be offering models the CLI will reject, so that banner is treated as
 * "no catalog" and the parse returns nothing — which `resolveModels` turns
 * into the static fallback.
 */
export function parseFuigoModels(stdout: string): ModelCatalog {
  if (/^\s*You are not authenticated\.?\s*$/m.test(stdout)) return { default: "", options: [] };
  let fallbackDefault = "";
  let taggedDefault = "";
  const options: ModelCatalog["options"] = [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const header = /^\s*Default model:\s*(\S+)\s*$/.exec(line);
    if (header) {
      fallbackDefault = header[1]!;
      continue;
    }
    const row = /^\s*[-*]\s+(\S+)(\s+\(default\))?\s*$/.exec(line);
    if (!row) continue;
    const id = row[1]!;
    if (row[2]) taggedDefault = id;
    if (!isChatModel(id) || seen.has(id)) continue;
    seen.add(id);
    options.push(fuigoModelOption(id));
  }
  if (!options.length) return { default: "", options: [] };
  // The `(default)` tag wins over the header line only because it is proof
  // the id survived the non-chat filter above; a `Default model:` naming an
  // image model would otherwise select a row that is not in the list.
  const preferred = [taggedDefault, fallbackDefault].find((id) => id && seen.has(id));
  return { default: preferred ?? options[0]!.id, options };
}

/**
 * Ask the very binary this instance spawns for its catalog.
 *
 * `config.cli`, never the bare name: an instance may be pointed at a custom
 * path, and answering from whatever `fuigo` happens to be on PATH would show
 * a catalog the spawn never uses. `env` is the instance child env, so the
 * `FUIGO_API_KEY` `transformEnv` just injected is present — without it the
 * CLI answers with the unauthenticated placeholder above.
 *
 * Timeout is deliberate and short. This runs inside `create()` (core.ts:220),
 * so every second here is a second the engine list is missing in the UI; the
 * live call measured 1.1-1.5s against api.fluxrouter.ai, warm or cold (there
 * is no local cache short-circuit — `~/.fuigo/models_cache.json` exists but
 * 1.0.2 still makes the round trip). A refusal is not an error: core keeps
 * the last usable catalog when this returns no options.
 */
function fetchFuigoModels(
  env: Record<string, string | undefined>,
  config: AcpConfig,
): Promise<{ catalog: ModelCatalog; text: string }> {
  ensureFuigoAgentId(fuigoChildHome(env, probeFolder())); // execCli runs it there
  return new Promise((resolve) => {
    execCli(fuigoLaunchFile(env, config), ["models"], { timeout: 10_000, env }, (err, stdout, stderr) => {
      const text = `${err?.message ?? ""}\n${stderr ?? ""}\n${stdout ?? ""}`;
      resolve({ catalog: err ? { default: "", options: [] } : parseFuigoModels(stdout), text });
    });
  });
}

/**
 * What Fuigo's own ChatGPT and Grok sign-ins offer while Flux refuses the key, so a sign-in added meanwhile is listed at once. Fuigo is asked
 * without the key and without a `fuigo login`, so Flux is sent nothing (measured on 1.0.53 and 1.0.54). Only rows with a provider in front
 * count, and no default: Murage's own list and its default stand.
 */
async function ownSignInModels(env: Record<string, string | undefined>, config: AcpConfig): Promise<ModelCatalog | undefined> {
  const home = fuigoHome(env);
  if (!existsSync(join(home, "subscriptions"))) return { default: "", options: [] };
  const isolated = isolatedFuigoConfigurationHome({ sourceHome: null });
  try {
    const keyless = { ...env };
    deleteEnvNames(keyless, [...FUIGO_KEY_ENV, "FUIGO_AUTH_PATH"]);
    keyless.FUIGO_AUTH_PATH = join(isolated.home, "auth.json");
    if (lstatSync(keyless.FUIGO_AUTH_PATH, { throwIfNoEntry: false })) return { default: "", options: [] };
    const { catalog, text } = await fetchFuigoModels(keyless, config);
    if (!catalog.options.length && !/^\s*You are not authenticated\.?\s*$/m.test(text)) return undefined;
    return { default: "", options: catalog.options.filter((option) => option.id.includes("/")) };
  } finally { isolated.release(); }
}

/**
 * The live catalog, asked for only when it can be answered.
 *
 * Each `fuigo models` run is a GET /v1/api-key and a GET /v1/models at Flux.
 * So it runs only with a Flux key in the child env (an unkeyed run is a
 * request with no key, or with whatever a `fuigo login` file holds), and not
 * again for a key Flux refused or one that keeps failing
 * (flux-key-health.ts). A login-only install keeps the static tiers.
 */
async function liveFuigoModels(
  env: Record<string, string | undefined>,
  config: AcpConfig,
  key: string | null,
  options: ModelRefreshOptions,
): Promise<ModelCatalog | undefined> {
  if (!key || !catalogFetchAllowed(key, Date.now(), options)) return undefined;
  const { catalog } = await fetchFuigoModels(env, config);
  // Only "ok" or "failed": Fuigo answers a refused key with its bundled models
  // and exit 0, so a refusal cannot be read here. It comes from Murage's own
  // Flux catalog call (flux-key-health.ts).
  noteCatalogResult(key, catalog.options.length ? "ok" : "failed");
  return catalog.options.length ? catalog : undefined;
}

/** Fuigo's own ChatGPT and xAI plan sign-ins. Fuigo uses one only from the home it runs in, so a No limits chat, which starts in a private
 *  home, cannot run these yet (fuigo-shell subscription storage refuses a linked store). */
const PLAN_SIGN_IN_MODEL = /^(?:chatgpt|xai)\//;

/** What decides which models a home offers, and nothing else of the owner's: no tool server or hook starts for a listing. The provider
 *  keys' lists are read where they are, and `signIns` adds the plan sign-ins the same way (Fuigo refuses to write through that link). */
function fillFuigoListingHome(sourceHome: string, home: string, signIns: boolean): void {
  let text = "";
  try { text = readText(join(sourceHome, "config.toml")); } catch { /* an empty owner config is valid */ }
  const others = new Set([...text.matchAll(/^\s*\[{0,2}\s*["']?([\w-]+)/gm)].map(match => match[1]!).filter(name => !["model", "models", "model_providers", "auth_provider"].includes(name)));
  writeFileAtomic(join(home, "config.toml"), `${filterGrokConfigToml(text, others)}\n${FUIGO_HOST_TITLE_PIN}`, { mode: 0o600 });
  for (const name of signIns ? ["provider-keys", "subscriptions"] : ["provider-keys"])
    if (existsSync(join(sourceHome, name))) symlinkSync(join(sourceHome, name), join(home, name), process.platform === "win32" ? "junction" : "dir");
}

/**
 * Does a session offer this model? `fuigo models` answers for the owner's own Fuigo home, saved default and plan sign-ins included, but a
 * session decides by the home it starts in, and a No limits turn starts in a private one that holds no plan sign-in (fuigo-no-limits.ts).
 * So a session is asked, in a private home of its own, with the owner's plan sign-ins (`signIns`) or without. No prompt is sent and
 * nothing is written in the owner's home. Undefined: no session answered.
 */
async function sessionOffers(id: string, env: Record<string, string | undefined>, config: AcpConfig, signIns: boolean): Promise<boolean | undefined> {
  let release = () => {};
  try {
    const sourceHome = fuigoHome(env);
    const isolated = isolatedFuigoConfigurationHome({ sourceHome });
    release = isolated.release;
    fillFuigoListingHome(sourceHome, isolated.home, signIns);
    const probe = { ...env, FUIGO_HOME: isolated.home, ...(isolated.login && !env.FUIGO_AUTH_PATH ? { FUIGO_AUTH_PATH: isolated.login } : {}) };
    ensureFuigoAgentId(isolated.home, fuigoChildHome(env, probeFolder()));
    const offered = await discoverAcpModels(probe, fuigoLaunchFile(env, config), ["--no-memory", "agent", "--no-leader", "stdio"], { variants: false, maxModels: 4096, posixHostPower: false });
    return offered.options.some((option) => option.id === id);
  } catch {
    return undefined;
  } finally {
    release();
  }
}

/** The last list each Fuigo home answered with. No answer (a refused key is not asked about again, a failed run is waited out) says nothing
 *  about the plan and provider sign-ins that home holds, so their rows stay; the Flux connection carries the mark. */
const lastLive = new Map<string, ModelCatalog>();

async function resolveModels(
  env: Record<string, string | undefined>,
  config: AcpConfig,
  options: ModelRefreshOptions = {},
): Promise<ModelCatalog> {
  const key = presentedFuigoKey(env);
  const refused = !!key && fluxKeyRefused(key);
  const answer = refused ? await ownSignInModels(env, config) : await liveFuigoModels(env, config, key, options);
  const home = fuigoHome(env);
  const previous = key ? lastLive.get(home) : undefined;
  let live = answer ?? previous ?? { default: "", options: [] };
  // Flux Router's ids are bare and this list was asked for with a Flux key. A default with a provider in front (`chatgpt/…`) runs on another
  // sign-in, so Murage picks it by itself only where a session offers it; elsewhere it picks Flux Auto, which the key pays for.
  let noLimitsDefault = live.noLimitsDefault;
  if (answer && live.default.includes("/")) {
    const [own, noLimits] = await Promise.all([sessionOffers(live.default, env, config, true),
      PLAN_SIGN_IN_MODEL.test(live.default) ? false : sessionOffers(live.default, env, config, false)]);
    if (own === false) live.default = STATIC_FUIGO_MODELS.default;
    else if (!noLimits) noLimitsDefault = STATIC_FUIGO_MODELS.default;
  }
  if (previous && (answer || !existsSync(join(home, "subscriptions")))) {
    // Replace the plan rows without losing unrelated results to a plan-only or partial answer.
    const options = [...(answer?.options ?? [])];
    const seen = new Set(options.map(row => row.id));
    for (const row of previous.options) {
      if (!seen.has(row.id) && !fuigoSignInFor(row.id, home)) options.push(row);
    }
    if (refused && answer) {
      // A keyless listing refreshes sign-ins without moving the models the picker already showed.
      const order = new Map(previous.options.map((row, index) => [row.id, index]));
      options.sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size));
    }
    const keepDefault = options.some(row => row.id === previous.default);
    live = { options, default: keepDefault ? previous.default : answer?.default ?? "" };
    if (keepDefault) noLimitsDefault = previous.noLimitsDefault;
  }
  if (answer || previous) lastLive.set(home, { ...live, ...(noLimitsDefault ? { noLimitsDefault } : {}) });
  // H145: the live answer only adds rows. A free, failed, partial or stale `fuigo models` never hides a tier or a pin; Flux
  // itself refuses a model the plan does not include, and that refusal is one plain line (shared/flux-refusal-copy.ts).
  const known = new Set(live.options.map((option) => option.id));
  const catalog: ModelCatalog = {
    default: live.default || STATIC_FUIGO_MODELS.default,
    options: [...live.options, ...STATIC_FUIGO_MODELS.options.filter((option) => !known.has(option.id))],
  };
  // Through `mergeFluxCatalog` on purpose, and this is the whole reason the
  // shell-out is safe to combine with the Flux tables. `fuigo models` prints
  // the tier ids BARE (`flux-auto`) and the pinned ids bare too, which is
  // exactly the id shape the rest of this app already routes. The merge is
  // therefore a normalisation, not a second list: it lifts the four tiers out
  // of `own`, rebuilds them at the top with the app's canonical labels
  // ("Flux Auto"), sorts `flux-pinned-*` to the end, and — via `filterFluxRows`
  // sharing the same gate at registry.describe() — guarantees the picker
  // cannot show a Flux row on an unkeyed install. Skipping it would produce
  // two differently-labelled copies of the same four tiers.
  //
  // No `env` argument, deliberately, exactly as qwen.ts:117 calls it: the
  // authoritative key lives in config/`process.env`, and the child env handed
  // to this function has had `FLUX_API_KEY` deleted by the strip
  // (core.ts:204-205). Passing it would gate the catalog on a variable that is
  // guaranteed absent and drop every Flux row on a keyed install.
  // Local models sit alongside the cloud catalog (spec E1): live rows from the
  // detected and user-added servers are appended after the Flux tiers, which
  // keep leading the list and keep the default.
  const otherService = namesSentElsewhere(env);
  return { ...mergeFluxCatalog(await mergeLocalInject(catalog, env, fetch, { driver: DRIVER_KIND }), DRIVER_KIND), ...(noLimitsDefault ? { noLimitsDefault } : {}), ...(otherService ? { otherService } : {}) };
}

/** Prefix of every `[model.*]` table Murage owns in Fuigo's config. */
const FUIGO_LOCAL_PREFIX = "murage-local-";

/** Stable, bare-safe table name for one server+model. The digest keeps two
 *  model ids that sanitize to the same text apart. */
export function fuigoLocalSlug(host: LocalHost, model: string): string {
  const readable = model
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80) || "model";
  const digest = createHash("sha256").update(`${host.id} ${model}`).digest("hex").slice(0, 8);
  return `${FUIGO_LOCAL_PREFIX}${host.id}-${readable}-${digest}`;
}

/** Env var the child reads the server key from — the key never lands in the file. */
export function fuigoLocalKeyEnv(host: LocalHost): string {
  return `MURAGE_LOCAL_${host.id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
}

/** Chat completions unless the Local models test showed only another surface
 *  works (fuigo-sampling-types ApiBackend: chat_completions|responses|messages). */
function fuigoApiBackend(host: LocalHost, model: string): "chat_completions" | "responses" | "messages" {
  const test = cachedLocalTestFor(host.id, model);
  if (!test || test.surfaces.chat) return "chat_completions";
  if (test.surfaces.responses) return "responses";
  if (test.surfaces.messages) return "messages";
  return "chat_completions";
}

/**
 * Spec E1: write a `[model."murage-local-…"]` entry (model, base_url, name,
 * env_key, api_backend, context_window when known) into the config.toml under
 * Fuigo's home (FUIGO_HOME, else ~/.fuigo) and hand back that name for `-m`.
 * Fuigo reads base_url / env_key / api_backend straight off a `[model.*]`
 * override (fuigo-shell config.rs ConfigModelOverride; README "Custom Models"),
 * so no `[model_providers]` table and no default change is needed — Flux
 * routing stays exactly as it was. Idempotent: an identical table is not
 * rewritten; a changed one is replaced in place of the old one.
 *
 * The server key goes into the child env under `env_key`, never into the file.
 * A config.toml Murage cannot read is refused, not overwritten (0.1.52 A8).
 */
export function ensureFuigoLocalModel(modelId: string, env: Record<string, string | undefined> = process.env): string {
  const inject = decodeInjectId(modelId);
  if (!inject) return modelId;
  const host = localHost(inject.host);
  if (!host) return modelId;
  const dir = fuigoHome(env);
  const path = join(dir, "config.toml");
  const text = readTomlConfigForEdit(path, env.HOME || env.USERPROFILE || homedir()) ?? "";
  const tables = localTables(text), entries = localEntries(path);
  const base = fuigoLocalSlug(host, inject.model);
  const keyEnv = fuigoLocalKeyEnv(host);
  const window = localContextWindow(host.id, inject.model);
  const body = [
    `model = ${quoteToml(inject.model)}`,
    `base_url = ${quoteToml(host.baseUrl)}`,
    `name = ${quoteToml(`${inject.model} (${host.label})`)}`,
    `env_key = ${quoteToml(keyEnv)}`,
    `api_backend = "${fuigoApiBackend(host, inject.model)}"`,
    ...(window ? [`context_window = ${window}`] : []),
    "",
  ].join("\n");
  const blockFor = (id: string) => `[model.${quoteToml(id)}]\n${body}`;
  let slug = base;
  let existing = tables.find(t => t.name === `model.${slug}`);
  // The launch home can contain an exact copy. It needs no write and grants no right to remove it.
  for (let n = 2; existing && existing.block !== blockFor(slug).trimEnd() && !entries.owns(host.id, existing.name, existing.block); n++) {
    slug = `${base}-${n}`;
    existing = tables.find(t => t.name === `model.${slug}`);
  }
  const block = blockFor(slug);
  if (existing?.block !== block.trimEnd()) {
    const without = existing ? withoutTables(text, [existing]) : text;
    const prefix = without && !without.endsWith("\n") ? `${without}\n\n` : without ? `${without}\n` : "";
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFuigoConfig(path, `${prefix}${block}`);
    entries.record(host.id, `model.${slug}`, block.trimEnd());
  }
  env[keyEnv] = hostApiKey(host, env);
  // Fuigo reads the table once, at its start. A kept process is taken again only while its environment is the same, so the address
  // stands there too: after an edit the next turn starts a new one instead of going to the old address.
  env[keyEnv.replace(/_API_KEY$/, "_ADDRESS")] = host.baseUrl;
  return slug;
}

/** The engine runs in the bot's folder and reads a relative FUIGO_HOME or HOME from there, not from Murage's. */
function configuredFuigoModel(pick: string, env: Record<string, string | undefined>, turn: { cwd?: string }, phone = false) {
  const home = (phone && process.platform === "win32" && envValueOf(env, "USERPROFILE")) || envValueOf(env, "HOME") || envValueOf(env, "USERPROFILE") || homedir();
  const configDir = resolve(botFolderOrThrow(turn), envValueOf(env, "FUIGO_HOME") || join(home, ".fuigo"));
  const text = readTomlConfigForEdit(join(configDir, "config.toml"), home) ?? "";
  return { ...readTomlFuigoModel(text, pick), configDir };
}

/** Whether an organization's settings beside or above config.toml name a model or an endpoint. Fuigo merges managed_config.toml under it and
 *  requirements.toml over it, from its home and from /etc/fuigo. Throws on one that cannot be read. */
function policyNamesModel(configDir: string, phone?: ReadonlyMap<string, unknown>): boolean {
  return [configDir, "/etc/fuigo"].some((dir) => ["managed_config.toml", "requirements.toml"].some((name) => {
    let text: string;
    try { text = readFileSync(join(dir, name), "utf8"); }
    catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false; throw error; }
    return namesModel(readTomlFuigoOverlay(text), phone);
  }));
}

function otherRole(roles: unknown, entries: ReadonlyMap<string, unknown>): boolean {
  if (roles === undefined) return false;
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) return true;
  // Murage carries Flux usage and memory headers under models.extra_headers.
  return Object.entries(roles).some(([role, id]) => role !== "extra_headers"
    && (typeof id !== "string" || !isShippedFluxModel(id) || entries.has(id)));
}

const namesModel = ({ names, roles }: { names: string[]; roles: unknown }, phone?: ReadonlyMap<string, unknown>) =>
  names.includes("model") || names.includes("endpoints") || (!!phone && (names.includes("model_providers") || otherRole(roles, phone)));

/** Check the selected model, or any model or endpoint for Flux Auto, in both Fuigo overlays. Throws on one that cannot be read. */
function overlayNamesModel(env: Record<string, string | undefined>, turn: { cwd?: string }, pick?: string, phone?: ReadonlyMap<string, unknown>): boolean {
  const namedJson = (text: string) => {
    const config = registerBusyloopPayloadSite("read", JSON.parse(text));
    return pick ? Object.hasOwn(config.model ?? {}, pick) : namesModel({ names: Object.keys(config), roles: config.models }, phone);
  };
  const inline = envValueOf(env, "FUIGO_CONFIG")?.trim();
  if (inline && namedJson(inline)) return true;
  const file = envValueOf(env, "FUIGO_CONFIG_PATH")?.trim();
  if (!file) return false;
  const text = readFileSync(resolve(botFolderOrThrow(turn), file), "utf8");
  if (/\.json$/i.test(file)) return namedJson(text);
  return pick ? readTomlFuigoModel(text, pick).overridden : namesModel(readTomlFuigoOverlay(text), phone);
}

function nativeFuigoFile(file: string): boolean {
  if (!isAbsolute(file) || /\.(cmd|bat)$/i.test(file) || !statSync(file).isFile()) return false;
  const head = fileHead(file, 4).toString("hex");
  if (process.platform === "win32") return head.startsWith("4d5a");
  if (process.platform === "darwin") return ["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"].includes(head);
  return head === "7f454c46";
}

/** A catalog URL or another model's address does not establish where this pick runs. */
function usesFuigoDefault(env: Record<string, string | undefined>, pick: string, turn: { cwd?: string }, phone?: { file: string; home?: string }): boolean {
  try {
    if (phone) {
      if (envValueOf(env, "FUIGO_HOME") !== phone.home || !nativeFuigoFile(phone.file)) return false;
      if (["FUIGO_MANAGED_CONFIG", "FUIGO_MANAGED_CONFIG_URL", "FUIGO_CLI_BASE_URL", "FUIGO_GATEWAY_URL", "FUIGO_WORKSPACE_HOME"]
        .some(name => envValueOf(env, name) !== undefined)) return false;
      // resolve() would collapse a link followed by ".." before the OS follows the link.
      if (["HOME", "USERPROFILE", "FUIGO_CONFIG_PATH"].some(name => envValueOf(env, name)?.trim().split(/[\\/]/).includes(".."))) return false;
    }
    const { overridden, baseUrl, configDir, otherRoutes, roles, entries } = configuredFuigoModel(pick, env, turn, !!phone);
    const phoneEntries = phone ? entries : undefined;
    if (overridden || overlayNamesModel(env, turn, undefined, phoneEntries) || policyNamesModel(configDir, phoneEntries)) return false;
    const api = envValueOf(env, "FUIGO_API_BASE_URL");
    if (!phone) return isFluxUrl(api?.trim() || FLUX_OPENAI_BASE) && (baseUrl === undefined || isFluxUrl(baseUrl));
    const exact = (url: string | null | undefined) => url === undefined || url === FLUX_OPENAI_BASE;
    return !otherRoutes && !otherRole(roles, entries) && exact(api) && exact(baseUrl) && exact(envValueOf(env, "FUIGO_MODELS_BASE_URL"))
      && envValueOf(env, "FUIGO_MODELS_LIST_URL") === undefined
      && !chainDirs(botFolderOrThrow(turn)).some(dir => statSync(join(dir, ".fuigo", "config.toml"), { throwIfNoEntry: false }));
  } catch { return false; }
}

/** Which names do not simply go to Flux Router on the key Murage hands over (ModelCatalog.otherService). An entry of the owner's own can
 *  name a host, a provider or a key in several ways, so any entry counts; a file named per bot folder, or one that cannot be read, counts
 *  for every name. */
function namesSentElsewhere(env: Record<string, string | undefined>): ModelCatalog["otherService"] {
  try {
    const home = envValueOf(env, "HOME") || envValueOf(env, "USERPROFILE") || homedir();
    const dir = envValueOf(env, "FUIGO_HOME") || join(home, ".fuigo");
    if (!isAbsolute(dir) || !isAbsolute(envValueOf(env, "FUIGO_CONFIG_PATH")?.trim() || dir) || overlayNamesModel(env, { cwd: home })) return "all";
    const { names, baseUrl } = readTomlFuigoEntries(readTomlConfigForEdit(join(dir, "config.toml"), home) ?? "");
    const host = envValueOf(env, "FUIGO_API_BASE_URL")?.trim() || baseUrl;
    if (host !== undefined && !isFluxUrl(host)) return "all";
    const own = names.filter((name) => !name.startsWith(FUIGO_LOCAL_PREFIX));
    return own.length ? own : undefined;
  } catch {
    return "all";
  }
}

/** An instant choice may use only the built-in Flux Auto route, never an owner or policy override. */
export function fuigoAutoOnFlux(env: NodeJS.ProcessEnv, cwd?: string, model: string = FLUX_AUTO_MODEL): boolean {
  try {
    // A default-only switch has no launch folder. Relative overrides cannot be verified there.
    if (!cwd) {
      const other = namesSentElsewhere(env);
      if (other === "all" || other?.includes(model)) return false;
      cwd = homedir();
    }
    const { overridden, baseUrl, configDir } = configuredFuigoModel(model, env, { cwd });
    const host = envValueOf(env, "FUIGO_API_BASE_URL")?.trim() || baseUrl;
    return !overridden && !overlayNamesModel(env, { cwd }) && !policyNamesModel(configDir)
      && (host === undefined || (!!host && new URL(host).origin === new URL(FLUX_OPENAI_BASE).origin));
  } catch { return false; }
}

/** A connection's private home, or the built-in Flux route: neither with an owner's or a policy's model entry over it. */
function fuigoOnRoute(env: Record<string, string | undefined>, cwd: string, turn: Pick<SendTurnInput, "model" | "providerRoute">): boolean {
  if (!turn.providerRoute) return Boolean(decodeInjectId(turn.model)) || fuigoAutoOnFlux(env, cwd, turn.model);
  if (process.env.MURAGE_CLOUD_ROLE === "home") return true; // the launcher renders the whole home
  try { return !overlayNamesModel(env, { cwd }) && !policyNamesModel(envValueOf(env, "FUIGO_HOME")!); } catch { return false; }
}

/** Match the wire id from the pick's explicit Fuigo model entry. */
function confirmsModel(pick: string, ran: string, env: Record<string, string | undefined> | undefined, turn: { cwd?: string }): boolean {
  if (pick === FLUX_AUTO_MODEL || !env) return ran === pick;
  try {
    const configured = configuredFuigoModel(pick, env, turn);
    if ((configured.model ?? pick) === ran) return true;
    // Only the direct plan reply omits the provider prefix. Explicit model entries keep their wire id.
    return !configured.overridden && PLAN_SIGN_IN_MODEL.test(pick) && ran !== "" && !ran.includes("/")
      && pick.slice(pick.indexOf("/") + 1) === ran && !overlayNamesModel(env, turn, pick);
  } catch {
    return false;
  }
}

/** Spec A3: drop every `[model."murage-local-<server>-…"]` table for a removed server. */
export function removeFuigoLocalHost(
  host: LocalHost,
  env: Record<string, string | undefined> = process.env,
): "removed" | "absent" {
  const path = join(fuigoHome(env), "config.toml");
  const text = readTomlConfigForEdit(path, env.HOME || env.USERPROFILE || homedir());
  if (text === null) return "absent";
  const entries = localEntries(path);
  const removed = localTables(text).filter(t => entries.owns(host.id, t.name, t.block));
  if (!removed.length) return "absent";
  writeFuigoConfig(path, withoutTables(text, removed));
  entries.forget(removed.map(t => t.name));
  return "removed";
}

/** FUIGO2BOT r2: config.toml under Fuigo's home is read by every Fuigo bot's engine as it starts (and by the owner's own
 *  Fuigo), so a rewrite is never seen half done: written beside it and renamed over it, onto a link's target so a
 *  dotfiles link stays a link. Windows refuses that rename while another process holds the file (after atomic.ts's
 *  retries); then the file is accepted if it already holds the text, else written in place as before 1.0.21, so a
 *  second bot's turn never fails on it. */
function writeFuigoConfig(path: string, text: string): void {
  let target = path, mode = 0o600;
  // An existing file keeps its own mode, as the in-place write kept it; a new one is the owner's only.
  try { target = realpathSync(path); mode = statSync(target).mode & 0o777; } catch { /* missing: created here */ }
  try { writeFileAtomic(target, text, { mode }); }
  catch (error) {
    const { code, syscall } = error as NodeJS.ErrnoException;
    if (syscall !== "rename" || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
    let now: string | null = null;
    try { now = readFileSync(target, "utf8"); } catch { now = null; }
    if (now !== text) writeFileSync(target, text, { mode: 0o600 });
  }
}

/**
 * A Murage bot must load ONLY Murage's own MCP mounts (agents, memory,
 * composio, browser, computer), never the owner's global Claude Code or
 * Cursor servers. Found from a real turn: the engine mounted ~21 servers,
 * 5 of them Murage's, the rest imported from the owner's machine; most failed
 * their handshake, one crash-looped on every turn, and the core held the
 * first prompt for the full MCP_READY_WAIT_MS (15 s) waiting on them.
 *
 * MECHANISM (fuigo-shell util/config/mcp.rs, verified on the 1.0.18 binary
 * with a poisoned HOME): the engine reads `$HOME/.claude.json` and
 * `$HOME/.cursor/mcp.json` through `fuigo_dirs::home_dir()` and merges them
 * under its own `config.toml` servers, each source behind a compat cell
 * (`compat.claude.mcps`, `compat.cursor.mcps`). A cell resolves env first,
 * so `FUIGO_CLAUDE_MCPS_ENABLED=0` / `FUIGO_CURSOR_MCPS_ENABLED=0` drops the
 * import for this process only, without moving HOME (which would take the
 * bot's git, ssh and toolchain config away) and without touching the owner's
 * ~/.fuigo, so sign-in and Murage's own `mcpServers` are unaffected.
 *
 * The same env-first cells exist for skills, rules, agents, hooks and sessions
 * (fuigo-tools types/compat.rs COMPAT_CELLS), so all 19 cells are closed together:
 * the owner's Claude Code, Cursor and Codex (~/.codex) surfaces plus the shared
 * ~/.agents skills directory. The env value takes precedence over config.toml.
 *
 * An explicit value already in the environment wins, so an owner who WANTS
 * the import can set the variable to 1 on the engine's environment.
 *
 * NOT covered here, by design of the engine: Claude Code PLUGINS
 * (`~/.claude/plugins`, installed_plugins.json) are discovered outside the
 * compat cells and their `[plugins] auto_discover` switch is config.toml-only
 * (the FUIGO_CONFIG overlay allowlist drops `plugins`), so no env can turn it
 * off without relocating HOME or FUIGO_HOME. That needs an engine change.
 */
export const FUIGO_EXTERNAL_MCP_GATES = [
  "FUIGO_CLAUDE_SKILLS_ENABLED", "FUIGO_CLAUDE_RULES_ENABLED", "FUIGO_CLAUDE_AGENTS_ENABLED",
  "FUIGO_CLAUDE_MCPS_ENABLED", "FUIGO_CLAUDE_HOOKS_ENABLED", "FUIGO_CLAUDE_SESSIONS_ENABLED",
  "FUIGO_CURSOR_SKILLS_ENABLED", "FUIGO_CURSOR_RULES_ENABLED", "FUIGO_CURSOR_AGENTS_ENABLED",
  "FUIGO_CURSOR_MCPS_ENABLED", "FUIGO_CURSOR_HOOKS_ENABLED", "FUIGO_CURSOR_SESSIONS_ENABLED",
  "FUIGO_CODEX_SKILLS_ENABLED", "FUIGO_CODEX_RULES_ENABLED", "FUIGO_CODEX_AGENTS_ENABLED",
  "FUIGO_CODEX_MCPS_ENABLED", "FUIGO_CODEX_HOOKS_ENABLED", "FUIGO_CODEX_SESSIONS_ENABLED",
  "FUIGO_AGENTS_SKILLS_ENABLED",
] as const;

export function isolateFuigoFromExternalMcp(env: Record<string, string | undefined>): void {
  const present = new Set(Object.keys(env).map((name) => name.toUpperCase()));
  for (const name of FUIGO_EXTERNAL_MCP_GATES) {
    if (!present.has(name)) env[name] = "0";
  }
  // Hooks are the exception to the opt-in rule above: the owner's hooks never run in a bot turn, even when
  // the owner set the gate to 1 (Fuigo 1.0.32 runs them on every run, headless included). See hook-gates.ts.
  // KNOWN GAP (1.0.7): Fuigo's own ~/.fuigo/hooks has no env gate; HOME/USERPROFILE/FUIGO_HOME stay the
  // owner's on desktop turns (native login, sessions, tool-result dirs, the bot's git/ssh) until the
  // Fuigo 1.0.34 managed-hooks-only switch lands.
  forceHookGatesOff(env, "FUIGO");
}

/** Folder trust generation (FUIGO-TRUST-V2): 1 only for a parsed version below
 *  1.0.35, where Murage decides before the spawn and passes `--trust`. Unknown
 *  or unparseable is 2: the engine is the judge, and Murage grants nothing ahead of it. */
export function fuigoFolderTrustGeneration(version: string | undefined): 1 | 2 {
  return /\d+\.\d+\.\d+/.test(version ?? "") && !versionAtLeast(version, [1, 0, 35]) ? 1 : 2;
}

/** FUIGO-TRUST V2 primary route. The version gate below keeps the plain reject
 * for engines that cannot accept a process-only grant. The core never emits a
 * durable grant for rule 3b and never pools a process that received this reply. */
export const FUIGO_PROCESS_TRUST_REPLY = true;

/** The version rule behind the switch: Fuigo 1.0.38 takes `duration: "process"`;
 * 1.0.37 denies unknown fields, so an older or unread version never gets it. */
export function fuigoFolderTrustProcessReplyAt(version: string | undefined, on: boolean): boolean {
  return on && /\d+\.\d+\.\d+/.test(version ?? "") && versionAtLeast(version, [1, 0, 38]);
}

export function fuigoFolderTrustProcessReply(version: string | undefined): boolean {
  return fuigoFolderTrustProcessReplyAt(version, FUIGO_PROCESS_TRUST_REPLY);
}

const MCP_START_TIMEOUT_MS = 30_000;
const support: AcpSupport = {
  driverKind: DRIVER_KIND,
  launchOnRoute: fuigoOnRoute,
  presentedFuigoKey: (env, routed) => {
    if (!routed) return presentedFuigoKey(env);
    const key = env.MURAGE_PROVIDER_API_KEY;
    return key && isFluxKeyShape(key) ? key.trim() : null;
  },
  // U05 (GrokBuild H1): Fuigo's compiled default host IS Flux Router (config.rs FUIGO_API_BASE_URL_DEFAULT), so a
  // turn reaches Flux unless FUIGO_API_BASE_URL names another host, whatever the model is called.
  fluxReach: (env) => engineReach(env, { hostEnv: ["FUIGO_API_BASE_URL"], configFiles: [join(fuigoHome(env), "config.toml")], compiledDefault: COMPILED_FLUX }),
  phoneUsesFlux: (env, pick, turn, launch) => !!launch && isShippedFluxModel(pick) && usesFuigoDefault(env, pick, turn, launch),
  displayName: "Fuigo",
  asksBeforeReads: true,
  // A bare reject_once ends the prompt: a deny carries a follow-up note instead.
  rejectNeedsFollowup: true,
  // A cut MCP result is saved in this session's own `mcp/` folder; reading it
  // back is the bot reading its own output (server/own-tool-results.ts).
  toolResultDirs: ({ env, cwd, sessionId }) => fuigoToolResultDirs(fuigoHome(env), sessionFolders(cwd), sessionId),

  // Bundled 1.0.13 accepts inline ACP images despite omitting the handshake
  // flag. Murage resolves authorized bytes; the transport fixture pins them.
  images: true,
  imagesFlagUnset: true,

  // `_fuigo/interject` answers `{ status: "queued" }` and echoes `_fuigo/session/interjection`.
  interjection: {
    method: "_fuigo/interject",
    echoes: ["_fuigo/session/interjection", "fuigo/session/interjection"],
    queueChanged: ["_fuigo/queue/changed", "fuigo/queue/changed"],
  },

  applyMountEnv: (env, { botId, noLimits }) => {
    if (noLimits && process.env.MURAGE_CLOUD_ROLE !== "home") applyFuigoNoLimitsHome(env, botId);
  },
  models: STATIC_FUIGO_MODELS,
  catalogChangeCheck(env) {
    const folder = join(fuigoHome(env), "subscriptions");
    const paths = [folder, join(folder, "chatgpt.json"), join(folder, "xai.json")];
    const revision = () => {
      try { return paths.map(path => lstatSync(path, { throwIfNoEntry: false, bigint: true })?.ctimeNs).join(":"); }
      catch { return "unavailable"; }
    };
    const listed = revision();
    return () => revision() !== listed;
  },
  resolveModels,
  // A local pick (`host::model`) becomes Murage's own `[model.*]` entry and
  // `-m` names that entry (spec E1). Settled here, not in applyTurnEnv,
  // because argv is built from this return value; the env key is set on the
  // same child env object the spawn uses. Every other id is passed through.
  resolveTurnModel: (model, env) => (model ? ensureFuigoLocalModel(model, env) : model),

  // `-m <model>` in argv is NOT applied to a session opened with
  // `session/load`: a loaded session keeps the model it had. The engine's own
  // answer is `session/set_model` with the same id `-m` carried, sent after
  // session/load (and normally after session/new). `turn.model` here is the
  // post-resolveTurnModel id, i.e. exactly what spawnArgs passed to `-m`.
  // Any failure fails the turn: running the previous model while the picker
  // shows the new one is worse than an error. No pick, nothing sent.
  //
  // H99 SAFE SEQUENCE (MAIN-RULING :23941, measured on the published 1.0.51): a cold engine home (an Automatic launch's
  // private home, a first sign-in, a fresh process on session/load) has no model catalog until the engine's own fetch lands and
  // it sends `_fuigo/models/update`. Until then set_model answers -32602, and neither `-m` nor the session answer's
  // currentModelId says what runs: the prompt runs on flux-auto. As each session opens:
  //   (2) wait until the pick is listed, in the session answer or an announcement (bounded, one chip, Stop ends it);
  //   (3) always set_model, also when the session answer already names the pick;
  //   (4) prompt only when set_model succeeded AND its answer's `_meta.model` is the pick. Success alone proves nothing.
  // Never listed in time, refused, or answered with another model: today's message, nothing is sent. flux-auto, the model a
  // cold home runs anyway, waits for nothing (a cold refusal of it is the engine not knowing its list yet).
  // A `[model.<pick>]` entry can answer with its configured wire id (1.0.51 W17, W18 and the bundled smoke).
  // MAIN :24296 still requires a successful flux-auto pin to answer with flux-auto.
  async configureSession({ request, sessionId, turn, sessionModels, keptLaunchModel, currentModelId = keptLaunchModel, awaitModelsUpdate, cancelled, env, fluxRouted, firstPrompt, requireModelConfirmation }) {
    if (!turn.model) return;
    const pick = turn.model;
    const coldFlux = !requireModelConfirmation && pick === FLUX_AUTO_MODEL && currentModelId === pick &&
      (turn.providerRoute ? turn.providerRoute.preset === "flux" && isFluxKeyShape(turn.providerRoute.apiKey) : Boolean(env && fuigoHasFluxCredential(env)));
    const refused = (e: unknown) => {
      const detail = (e instanceof Error ? e.message : String(e)).replaceAll("\u2014", ", ");
      return new Error(
        `Fuigo could not switch to the model "${turn.providerRoute?.model ?? pick}" for this conversation (${detail}). ` +
          `The turn was not sent, so no other model answered. Try again, or pick a different model.`,
      );
    };
    const stopped = () => new Error("The turn was stopped before Fuigo's model list loaded.");
    if (cancelled?.()) throw stopped();
    // On a fresh Flux Auto session with only the bundled rows, set_model can change the wire model to flux-standard.
    // A kept session can continue on its own answer under the same default-route checks.
    if (coldFlux && (firstPrompt?.() || keptLaunchModel === pick) && !turn.providerRoute && fluxRouted && env
      && sessionModels.every(({ modelId }) => modelId !== undefined && FUIGO_BUILTIN_MODEL_IDS.has(modelId))
      && usesFuigoDefault(env, pick, turn)) return { launchModel: pick };
    const listed = sessionModels.some((m) => m.modelId === pick);
    if (!listed && pick !== FLUX_AUTO_MODEL && awaitModelsUpdate) {
      const update = await awaitModelsUpdate(FUIGO_MODELS_WAIT_MS, FUIGO_MODELS_WAIT_TITLE, (u) => u.ids?.includes(pick) === true);
      if (update === "aborted" || cancelled?.()) throw stopped();
      // A Flux tier stays selectable on every plan (planpick H145): at the bound the engine answers for it, and only its own
      // confirmation below lets the prompt go. So does a saved pin Flux is retiring: Flux may still serve what its list has dropped.
      // Any other pick the list never offered: today's message, nothing sent.
      if (update === null && !(fluxRouted && isRetiredFluxModel(pick)) && !FLUX_TIERS.some((tier) => tier.id === pick)) throw refused(new Error(`Fuigo's model list did not offer it within ${FUIGO_MODELS_WAIT_MS / 1000} s`));
    }
    if (cancelled?.()) throw stopped();
    let answer: { _meta?: { model?: unknown } } | null | undefined;
    try {
      answer = await NotModelRequest("ACP catalog probe or session configuration; no session/prompt is submitted", request("session/set_model", { sessionId, modelId: pick }));
    } catch (e) {
      if (cancelled?.()) throw stopped();
      const err = e as { code?: unknown } | null;
      // An empty catalog alone says nothing about the launch model. Only the session's own answer can name it.
      if (coldFlux && sessionModels.length === 0 && err?.code === -32602) return { launchModel: pick };
      const rpc = e as { code?: unknown; data?: unknown } | null;
      const detail = (e instanceof Error ? e.message : String(e)).replaceAll("\u2014", ", ");
      const endedError = () => Object.assign(new Error(FLUX_REFUSAL_LINES.modelRetired), { data: { upstream: { http_status: 410, code: "model_retired" }, message: FLUX_REFUSAL_LINES.modelRetired } });
      // Keep Flux's refusal on both switch attempts. Another provider's refusal is only a failed switch.
      const checkRefusal = (error: unknown) => {
        if (!fluxRouted) return;
        const r = error as { code?: unknown; data?: unknown } | null;
        const reason = acpRefusal(registerBusyloopPayloadSite("classify", acpKnownErrorData(r?.data)), r?.code, error instanceof Error ? error.message : String(error))?.reason;
        if (reason === "planLocked") throw error;
        if (reason === "modelRetired") throw endedError();
      };
      checkRefusal(e);
      const model = fluxModelId(pick);
      // Older Fuigo relays a plan refusal as -32602 for a paid model without the router's 402. A cold engine (its session answer
      // listed no models yet) also answers -32602 for any model it has not loaded, so the plan line needs the account's own record
      // to leave the model out (its fetched Flux catalog, or a recent Flux refusal), or else a warm engine that did not list it.
      // A record that lists the model, or a cold engine with no record, is the switch error below: never a false plan refusal.
      // Right after an upgrade the fetched catalog is still the free plan's, so before the plan line the key's catalog is fetched once
      // more (bounded wait); a fresh record that lists the model sends set_model once more, and only its confirmed answer (below)
      // lets the turn go on.
      const key = env?.FUIGO_API_KEY;
      const record = model && key ? fluxKeyMayCall(key, model) : "unknown";
      const engineLeftOut = sessionModels.length > 0 && !sessionModels.some(option => option.modelId === pick);
      const planLine = (r: typeof record) => r === "no" || (r === "unknown" && engineLeftOut);
      let failure: unknown = e;
      if (fluxRouted && rpc?.code === -32602 && model && isShippedFluxModel(model)
        && !FLUX_FREE_PLAN_MODELS.includes(model) && (isRetiredFluxModel(model) || !/\bunknown model\b/i.test(detail)) && planLine(record)) {
        const fresh = key ? await fluxKeyMayCallFresh(key, model) : record;
        if (cancelled?.()) throw stopped();
        if (planLine(fresh)) {
          // A retiring pin that Flux's list has dropped and the engine will not take has ended: choose another model, not a plan refusal.
          if (isRetiredFluxModel(model)) throw endedError();
          throw Object.assign(new Error(NOT_ON_PLAN_LINE), { data: { upstream: { http_status: 402, code: "premium_locked" }, message: NOT_ON_PLAN_LINE } });
        }
        if (fresh === "yes") {
          try {
            answer = await NotModelRequest("ACP catalog probe or session configuration; no session/prompt is submitted", request("session/set_model", { sessionId, modelId: pick }));
            failure = undefined;
          } catch (again) {
            if (cancelled?.()) throw stopped();
            checkRefusal(again);
            failure = again;
          }
        }
      }
      if (failure !== undefined) throw refused(failure);
    }
    if (cancelled?.()) throw stopped();
    const ran = answer?._meta?.model;
    const routeModel = turn.providerRoute?.model;
    const confirmed = typeof ran === "string" && (routeModel !== undefined
      ? ran === routeModel
      : confirmsModel(pick, ran, env, turn));
    if (!confirmed) {
      throw refused(new Error(`Fuigo answered with the model "${typeof ran === "string" ? ran : "none"}"`));
    }
    return ran;
  },

  // Fuigo's own enum: None | Minimal | Low | Medium | High | Xhigh | Max
  // (fuigo-sampling-types/src/types.rs:750-759). Murage's EFFORT_LEVELS
  // (contracts.ts:34) has no "minimal", so this is the full intersection.
  // Validation is LAZY, exactly like grok: `--reasoning-effort` is a plain
  // String that `parse_canonical_effort_token` (types.rs:832) turns into
  // `None` on an unknown token, which silently drops the override rather
  // than failing the launch — so an id that is not on this list is a bug
  // nothing will report.
  effortLevels: ["none", "low", "medium", "high", "xhigh", "max"],

  defaultCli: "fuigo",
  launchExecutable: fuigoLaunchFile,
  versionFailure: (env, config, detail) => {
    // A custom CLI owns its own installation; bundle repair cannot fix it.
    if (config.cli !== "fuigo" || !env.MURAGE_FUIGO_DIR?.trim()) return;
    const repair = "Repair or reinstall Murage's bundled Fuigo engine. Node/npm is not required.";
    try {
      const resolved = resolveFuigoCli(env);
      if (resolved.source === "bundled") return { reason: `Bundled Fuigo at ${resolved.command} ${detail}. ${repair}`, setupAction: "repair" };
    } catch (error) {
      // resolveFuigoCli's messages contain only our checked resource path.
      return { reason: `${error instanceof Error ? error.message : "Bundled Fuigo is unavailable"}. ${repair}`, setupAction: "repair" };
    }
  },
  nativeSource: "fuigo.acp",
  // GH22: Fuigo waits 30 s for a handed MCP server to start, then runs the turn without it (1.0.48, real binary: its gate
  // reason `timeout-30s`, and session/new waits for a starting server meanwhile). Murage's wrapper let the owner's slow
  // server (100 tools) go at 10 s, the bound sized for the Claude CLI's 15 s, so the engine's discovery found none.
  mcpStartTimeoutMs: MCP_START_TIMEOUT_MS,
  loginNote: "Fuigo has no credential: add a Flux Router key in App Settings, or run `fuigo login` in a terminal",

  // Murage SHIPS this engine (scripts/prepare-fuigo.mjs stages it into
  // Resources and MURAGE_FUIGO_DIR points at it), so this block only matters
  // on a development checkout with nothing staged. npm is the only published
  // route: the `fuigo` entry point is a Node launcher whose postinstall
  // decompresses the real executable into ~/.fuigo/bin, which augmentedPath()
  // already scans (env-path.ts:38).
  install: {
    command: {
      darwin: "npm install -g fuigo",
      linux: "npm install -g fuigo",
      win32: "npm install -g fuigo",
    },
    needsNode: true,
    nodeMinimum: "20",
    // The npm package page, because it is the only URL that provably exists:
    // the registry serves `fuigo@1.0.4` with NO `homepage` and no
    // `repository`, and the Fuigo repo's own README still carries Grok
    // Build's x.ai links from before the fork. Pointing at an invented
    // fuigo.ai would be worse than pointing at npm. Replace this the day
    // Ferrox Labs publishes a docs site.
    docsUrl: "https://www.npmjs.com/package/fuigo",
    signInCommand: "fuigo login",
  },

  /**
   * ARGV ORDER. Two families of flag, and putting one in the other's place
   * fails SILENTLY — this is the Grok Build bug, inherited intact by the
   * fork. Proven against the staged 1.0.2 binary, same prompt, same HOME:
   *
   *   fuigo -m claude-haiku-4-5 agent stdio
   *     → init.modelState.currentModelId = flux-auto
   *     → session/new  currentModelId    = flux-auto
   *     → prompt result _meta.modelId    = flux-auto      ← IGNORED
   *
   *   fuigo agent -m claude-haiku-4-5 stdio
   *     → init.modelState.currentModelId = claude-haiku-4-5
   *     → session/new  currentModelId    = claude-haiku-4-5
   *     → prompt result _meta.modelId    = claude-haiku-4-5 ← honoured
   *
   * So `-m` and `--reasoning-effort` MUST sit after `agent` and before
   * `stdio`. `--permission-mode` is the other way round: it is a top-level
   * option that main.rs:2132 threads into the agent path by hand
   * (`run_agent_command(agent_args, args.permission_mode_flag.clone(), …)`),
   * and it is NOT accepted after `agent`. The combined form below was run
   * live and honoured the model.
   *
   * `--permission-mode default` ALWAYS, at every level, never
   * bypassPermissions: under bypass Fuigo never asks, so its ask rules and
   * Murage's guard never see a call. Murage's ACP core answers
   * `session/request_permission` itself, fail-closed, and answers a fullAuto
   * turn's asks at once (one-time allow only, allowOnceOnly). Explicit rather
   * than omitted, so a `[permissions] mode` a user set in ~/.fuigo/config.toml
   * for their own terminal cannot silently auto-approve calls inside Murage.
   *
   * Long form `--reasoning-effort` on purpose, same as grok: `--effort` is
   * declared as a `visible_alias` (fuigo-pager/src/app/cli.rs:273) and an
   * alias is the part a CLI is free to rename.
   */
  spawnArgs: (_config, turn, ctx) => {
    const env = ctx?.env;
    // The final launch env includes the owner's shell overlay and Murage's Flux headers.
    // Fuigo gives an inline overlay precedence over a file, so leave a configured file in charge.
    if (env && process.env.MURAGE_CLOUD_ROLE !== "home" && versionAtLeast(ctx?.cliVersion, [1, 0, 53])
      && !envValueOf(env, "FUIGO_CONFIG_PATH")?.trim()) {
      const overlay = fuigoHostTitleOverlay(envValueOf(env, "FUIGO_CONFIG"));
      deleteEnvNames(env, ["FUIGO_CONFIG"]);
      env.FUIGO_CONFIG = overlay;
    }
    return [
      "--permission-mode",
      "default",
      // Folder trust (1.0.13, FUIGOTRUST1): `--trust` is a top-level flag like
      // --permission-mode (fuigo-pager/src/app/cli.rs `trust`, hidden alias
      // `--trust-folder`) that grants the PROCESS CWD — the same folder the
      // session/new below names — and persists the grant in the user's own
      // ~/.fuigo/trusted_folders.toml, so standalone Fuigo agrees with what
      // the person told Murage. It is passed ONLY when Murage's own record
      // says the human trusted this folder (the card, or the folder picker);
      // never from a config default, never in Auto mode on its own. Without
      // it the engine keeps the folder's instructions, MCP servers, skills and
      // hooks out, and the core's answer to its `fuigo/folder_trust/request`
      // repeats the same decision.
      ...(ctx?.folderTrusted ? ["--trust"] : []),
      // Murage owns persistent memory. Override ambient Fuigo config without
      // changing the user's standalone memory policy or touching their store.
      "--no-memory",
      "agent",
      // `[cli] use_leader = true` in the user's own ~/.fuigo/config.toml makes
      // `fuigo agent` ATTACH to a running leader on ~/.fuigo/leader.sock instead
      // of starting its own. That leader's permission mode, model and credential
      // are whatever started it — reopening by a different door the exact hole
      // the explicit --permission-mode above exists to close, and billing the
      // turn to an identity that is not the FUIGO_API_KEY we just injected.
      // Unconditional and free: Murage always wants its own backend.
      "--no-leader",
      ...(turn.model ? ["-m", turn.model] : []),
      ...(turn.effort ? ["--reasoning-effort", turn.effort] : []),
      "stdio",
    ];
  },

  /** Fuigo 1.0.13 gates repo-local sources per folder; the core decides
   *  trust before the spawn from Murage's record or a card (see `spawnArgs`
   *  and core.ts FUIGOTRUST1). */
  folderTrust: true,
  /** From 1.0.35 the engine itself asks and names the key (FUIGO-TRUST-V2). */
  folderTrustGeneration: fuigoFolderTrustGeneration,
  folderTrustProcessReply: fuigoFolderTrustProcessReply,
  /** The generation decides the spawn, the advert and the primer's folder line. */
  spawnNeedsCliVersion: true,

  /** Fuigo answers session/new before the `mcpServers` are connected
   *  and emit `_fuigo/mcp_initialized {sessionId, mcpToolCount, elapsedMs}`
   *  once every server (the user's imported ones too) has settled. The core
   *  holds the first prompt for it, bounded (core.ts MCP_READY_WAIT_MS). */
  mcpReadyNotification: "_fuigo/mcp_initialized",
  modelsUpdateNotification: FUIGO_MODELS_UPDATE,
  mcpProgressNotification: "_fuigo/mcp/init_progress",
  /** Per-server status (fuigo-shell extensions/mcp.rs `fuigo/mcp/list`, sent
   *  with the ACP `_` prefix): read before the prompt for Murage's required servers. */
  mcpListMethod: "_fuigo/mcp/list",
  /** Fuigo 1.0.47 holds a changed disk server until the owner approves it; list entries carry `held`, `heldReason` and
   *  `heldDigest`, and this ext request (snake_case params) clears one. */
  mcpToggleMethod: "_fuigo/mcp/toggle",
  /** Older Fuigo versions register all lists together. Newer ones can already show an answered server as ready
   *  while a sibling is silent. Only a tools/list reply on this relay proves that another server answered. */
  mcpWaitOver: (states, relay, starting, mayGo, waitedMs) => {
    const asked = (state: string) => starting.filter(name => relay.mountToolsAsked(name) === state);
    const silent = asked("waiting"), answered = asked("answered");
    if (!silent.length || silent.length + answered.length + asked("failed").length < starting.length || !silent.every(mayGo)) return;
    // With usable tools a shorter owner wait leaves slow servers connected through Fuigo's own start window.
    if (!answered.length && (waitedMs < MCP_START_TIMEOUT_MS
      || !Array.from(states).some(([name, status]) => status === "ready" && relay.mountToolsAsked(name) === "answered"))) return;
    if (!silent.every(name => relay.retireSettledMount(name, states.get(name)!))) return;
    for (const name of answered) states.set(name, "ready");
  },
  /** Fuigo 1.0.47 sends an outside-workspace destructive change to the client as `session/request_permission` in every mode
   *  only to a client that says it can ask; without it the engine denies silently (Generic client). */
  clientCapabilitiesMeta: { "fuigo/permissionPrompts": true, "fuigo/hostOwnsScreen": true },

  /** One process per thread between turns (upstream #1575, core.ts pool
   *  notes). Safe here because `load_session` on a session already resident
   *  in the process re-applies the `mcpServers` it is handed, restarting only
   *  the servers whose config changed (fuigo-shell mvp_agent/session_setup.rs
   *  `UpdateMcpServers`), and announces them again with
   *  `_fuigo/mcp_initialized`; so the per-turn capability tokens reach a
   *  reused process. `_meta.noReplay` skips re-sending the transcript. */
  pooledSessions: true,

  /**
   * `transformEnv`, NOT `applyTurnEnv` — and that is the opposite of every
   * other Flux-routed driver in this tree, on purpose.
   *
   * qwen/kimi/droid use `applyTurnEnv` (core.ts:323) because their OPENAI_*
   * overlay is a PER-TURN decision: it must appear on a Flux turn and vanish
   * on a native one, and it must not be visible to the catalog refresh or the
   * snapshot, which share `transformEnv` (core.ts:213). Fuigo has no such
   * split. Its credential is not a routing overlay, it is the CLI's identity:
   * the same key is correct for every model, and the two spawns that ONLY see
   * `transformEnv` are exactly the two that break without it —
   *   • `fuigo models` (resolveModels, via core.ts:220) answers with a
   *     four-row unauthenticated placeholder when the key is absent, and
   *   • `isAuthenticated` (snapshot, core.ts:751) would report a working
   *     install as signed out.
   * Putting this in `applyTurnEnv` would leave both of those unkeyed.
   *
   * THE KEY COMES FROM `fluxKey()`, NEVER OFF `env`. `FLUX_API_KEY` is a
   * workspace credential (config.ts:551) that the core's allowlist loop
   * (core.ts:204-205) has already deleted from this object by the time this
   * runs. `fluxKey()` reads config/`process.env` instead (flux-config.ts:16).
   *
   * `credentialEnv` IS DELIBERATELY EMPTY, and the reasoning here differs
   * from qwen's only in the details. Allowlisting `FLUX_API_KEY` would leave
   * the RAW workspace key in the child under its workspace name, inherited by
   * every process fuigo spawns — its plugins, its MCP servers, its shell
   * tools. The brief's hypothesis was that the catalog spawn needs the
   * allowlist to see a key at all; it does not, because `transformEnv` runs
   * for the catalog spawn too and hands it `FUIGO_API_KEY`. So the child gets
   * the value under exactly one harness-owned name and nothing more.
   *
   * NO KEY ⇒ NO WRITE. An install signed in with `fuigo login`
   * (~/.fuigo/auth.json) or carrying the user's own ambient Flux-shaped
   * `FUIGO_API_KEY` is a working install, and half-writing an env over it
   * would break it. An ambient value that is not a Flux key is removed
   * (`scrubFuigoCredentialEnv`): Fuigo would only send it to Flux.
   * Same "degrade to native rather than 401" rule `applyFluxSurface` follows
   * (flux-routing.ts:334).
   */
  /**
   * Flux Memory headers (PROPOSAL-v2 5.4). Fuigo has no FUIGO_EXTRA_HEADERS
   * and needs none: its config loader merges an inline `FUIGO_CONFIG` JSON
   * overlay, the overlay allowlist keeps the whole `[models]` table, and
   * `[models].extra_headers` is a global default folded into every model
   * (fuigo-shell agent/config.rs apply_global_extra_headers; the sampler
   * applies them verbatim to the request, fuigo-sampler client.rs). Set per
   * turn, after the route is settled, so it lands in the pooled-process
   * contract digest. A Flux-shaped FUIGO_API_KEY is the only credential, so
   * the headers go to Flux and nowhere else.
   */
  // A bare cloud-model id still goes out on the Flux key Fuigo was handed, so it takes the memory opt-outs
  // like a flux-* pick. A local `host::model` pick talks to the user's own server and never reaches Flux.
  requestBaseUrl: (model) => !decodeInjectId(model) ? "https://api.fluxrouter.ai/v1" : undefined,
  applyFluxMemory: (env, { decision }) => {
    env.FUIGO_CONFIG = fuigoConfigOverlay(decision.headers, env.FUIGO_CONFIG);
  },
  transformEnv: (env) => {
    reachBundledFuigo(env);
    // Page reads use Murage web_read and its saved-document continuation.
    env.FUIGO_WEB_FETCH = "0";
    isolateFuigoFromExternalMcp(env);
    // Ambient siblings go first: `FUIGO_CODE_API_KEY` is read by the same
    // provider row (key_discovery.rs:60-70) and a stale one in the user's
    // shell would put the child on an account the app never chose.
    // `FLUX_API_KEY` is already gone via the strip; deleting it again is free
    // and keeps this correct if a caller ever lands before the strip.
    // `fluxKey()` is null for anything not shaped like a Flux key.
    const key = fluxKey();
    scrubFuigoCredentialEnv(env, key);
    // On Murage's Flux key the engine is told which router to call, never
    // left on its compiled prod default (see FUIGO_FLUX_BASE_ENV).
    // Cloud home only: a desktop keeps whatever base the user or the route set.
    if (key && process.env.MURAGE_CLOUD_ROLE === "home") pointFuigoAtFlux(env);
    // 1.0.32: no other provider's key, no startup model refresh, no agent Fuigo starts on its own.
    withholdFuigoProviderEnv(env);
    // H96: no second, owner-billed model call after each turn unless the owner set the switch on this engine.
    defaultFuigoTurnSummaryOff(env);
    // H132: no picture made by Fuigo's own tools; Murage's generate_image makes it, with its card. No deny rule here: the
    // FUIGO_CONFIG overlay drops the whole permission table, and Murage writes no managed or owner file on the owner's
    // computer. An owner who switches one back on gets Murage's card below No limits (auto-approve.ts ENGINE_PICTURE_TOOLS).
    defaultFuigoOff(env, FUIGO_PICTURE_TOOLS_OFF);
    applyFuigoParkPin(env, presentedFuigoKey(env));
  },
  // Without an address of its own for the model list, Fuigo 1.0.53 offers its compiled rows while Flux cannot be read, and then
  // runs a reopened chat, or a set_model, on flux-standard instead of flux-auto. With one the list stays empty and flux-auto runs.
  // The owner's own addresses and model entries are left as they are.
  applyTurnEnv: (env, { requestedModel, cwd }) => {
    if (requestedModel !== FLUX_AUTO_MODEL || envValueOf(env, "FUIGO_MODELS_BASE_URL") || envValueOf(env, "FUIGO_MODELS_LIST_URL")) return;
    const flux = envValueOf(env, "FUIGO_API_BASE_URL")?.trim() || FLUX_OPENAI_BASE;
    if (!isFluxUrl(flux)) return;
    try {
      const { overridden, endpoints, configDir } = configuredFuigoModel(FLUX_AUTO_MODEL, env, { cwd });
      if (!overridden && !endpoints && !overlayNamesModel(env, { cwd }) && !policyNamesModel(configDir)) env.FUIGO_MODELS_BASE_URL = flux;
    } catch { /* an owner's configuration that cannot be read stays in charge */ }
  },
  // a provider route replaces the Flux key after transformEnv: the park follows the key the turn finally presents
  finishTurnEnv: (env) => {
    applyFuigoParkPin(env, presentedFuigoKey(env));
    applyFuigoTurnPolicy(env);
  },
  // FUIGO-SCOPE: the policy pair rides every session/new and session/load (Fuigo keeps no stored fallback), and an
  // answer with no matching ack stops the turn before the prompt: an engine that ignored the policy would run reads
  // and shell commands unasked.
  sessionMeta: (env) => {
    const policy = fuigoPolicyFromEnv(env);
    return policy ? fuigoPolicyMeta(policy) : undefined;
  },
  checkSession: (result, env) => {
    const policy = fuigoPolicyFromEnv(env);
    if (policy) checkFuigoPolicyAck(result, policy);
  },
  exitNote: (stderr) => fuigoPolicyErrorText(stderr),
  policyFailure: (error) => fuigoPolicyFailure(error),
  scrubHandedEnv: (map, child) => scrubFuigoHandedEnv(map, child),

  /**
   * Bind the API-key method when the agent advertises it.
   *
   * Live, 1.0.2: WITH a key, `initialize` answers
   *   authMethods: [{ id: "fuigo.api_key", description: "FUIGO_API_KEY or
   *                   api_key/env_key in config.toml" }]
   *   _meta.defaultAuthMethodId: "fuigo.api_key"
   * and `authenticate {methodId:"fuigo.api_key"}` returns `{}`.
   * WITHOUT a key, `authMethods` is EMPTY and both `authenticate` and
   * `session/new` fail -32000 "Authentication required".
   *
   * The fallback to `methods[0]` is not padding. `fuigo login` writes an OIDC
   * credential to ~/.fuigo/auth.json, and this driver cannot test what method
   * id that install advertises without signing in as the user. Hard-coding
   * only `fuigo.api_key` and pairing it with `authFailure: "fail"` would kill
   * every turn on a working login install; taking whatever is offered cannot.
   */
  pickAuthMethod: (methods) => {
    const ids = methods.map((method) => method.id).filter((id): id is string => Boolean(id));
    return ids.find((id) => id === "fuigo.api_key") ?? ids[0] ?? null;
  },

  /**
   * "continue", with `requireAuthenticationBeforeSpawn` doing the real gating
   * below. "fail" here would abort the turn whenever `pickAuthMethod` came
   * back null — which is precisely the unverifiable `fuigo login` case above.
   * When there really is no credential, fuigo's own `session/new` refuses
   * with a better message than this file could write, and `classifyError`
   * turns it into a setup prompt rather than a retry.
   */
  authFailure: "continue",

  /**
   * Both halves matter, and the file check alone is the bug the brief warned
   * about: on a fresh machine with a Flux key and no `fuigo login`, there is
   * no ~/.fuigo/auth.json at all and a file-only check reports "not signed
   * in" for the exact user Murage is built for. Proven live — a temp HOME
   * with no ~/.fuigo ran a full turn on `FUIGO_API_KEY` alone.
   *
   * `env` has already been through `transformEnv`, so the injected
   * `FUIGO_API_KEY` is visible here; the other two names cover a user's own
   * ambient credential on an install where Murage has no key of its own.
   */
  authUnknownIsUnverified: true,
  isAuthenticated: (env) => {
    if (FUIGO_KEY_ENV.some((name) => (env[name] ?? "").trim())) return true;
    return fuigoLoginFile(env) === false ? false : undefined;
  },
  mayRunUnauthenticated: env => fuigoLoginFile(env) === true,

  /** Refuse before spawning when neither a key nor a login exists — a 165MB
   *  binary start, a network round trip and a -32000 are a slow way to say
   *  "sign in". `loginNote` names both fixes. */
  requireAuthenticationBeforeSpawn: true,

  /** -32000 "Authentication required" is what fuigo returns from
   *  `authenticate` AND from `session/new` on an uncredentialed install
   *  (verified live). Classifying it marks the runtime error `setup: true`
   *  (core.ts:729-733) so the UI offers sign-in instead of a retry that is
   *  guaranteed to fail identically. */
  classifyError: (error): ProviderErrorCode | undefined => {
    const message = error instanceof Error ? error.message : String(error);
    if (/authentication required/i.test(message)) return "invalid_credentials";
    return undefined;
  },

  /** `--rules` and `--system-prompt-override` are TOP-LEVEL TUI flags — they
   *  are not on `fuigo agent --help` at all — so there is no argv route to
   *  the agent-stdio system prompt. The persona is prepended, codex/grok
   *  style. Same text the core default produces; stated here so the reason it
   *  is not a flag stays with the code. */
  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
  /** Fuigo cuts a prompt over 25,000 bytes to its head and tail and tells
   *  the model to read the rest from a file under ~/.fuigo/sessions, outside
   *  the bot's folder (fuigo-shell prompt_build.rs). The persona rides in the
   *  same text block, so a long routine instruction reached the bot cut off,
   *  and a No limits bot went reading session files to find the rest
   *  (0.1.60 Windows pass D6). `verbatim` sends Murage's bytes as they are. */
  promptMeta: { verbatim: true },
  // Fuigo 1.0.32: set_mode resolves any mode id through the workspace's .fuigo/agents/<id>.md first
  // (session_mode.rs, discovery.rs), and an allow-always answer leaves a Bash grant in the engine
  // that answers later requests without Murage (manager mod.rs). Neither is ever sent.
  noSessionModes: true,
  allowOnceOnly: true,
  // PIP reflection: a dedicated headless spawn (never the ACP stdio path), credential = the Flux key.
  textOnlyExecutable: config => config.cli === "fuigo" ? resolveFuigoCli(process.env).command : config.cli,
  textOnlyTurn: (turn, config) => {
    let cli = config.cli;
    if (cli === "fuigo") { try { cli = resolveFuigoCli(process.env).command; } catch { /* the spawn reports a missing binary */ } }
    const key = fluxKey();
    return headlessTextOnlyTurn(turn, { engine: "fuigo", cli, tmpBase: join(DATA_DIR, "pip-tmp"), ...(key ? { fluxKey: key } : {}) });
  },
};

/** The support table, for the per-engine Flux reach tests (U05). */
export const fuigoAcpSupport = support;
export const FuigoAgentDriver = createAcpDriver(support);

/** The env the Fuigo child is spawned with (support.transformEnv), for tests that pin the Cloud-home base pin by behaviour. */
export function fuigoTransformEnv(env: Record<string, string | undefined>): void { support.transformEnv?.(env, {} as AcpConfig); }
