import { createHash } from "node:crypto";
import { NotModelRequest } from "../../shared/engine-transport.ts";
import { registerBusyloopPayloadSite, fluxRouteFor } from "../../shared/flux-route.ts";
import { inspectFluxResponse } from "./flux-busyloop-readers.ts";
import { versionAtLeast } from "./codex-hook.ts";
import { probeFolder } from "../probe-folder.ts";
// Codex model catalog — official ChatGPT rows stay in the main picker;
// everything the user already wired in ~/.codex (providers, profiles,
// cached catalogs, live /v1/models) is tagged `custom` so ModelPicker
// can hide it behind Custom. `codex app-server` thread/start takes
// `model` + `modelProvider` separately; picker ids encode both.
import { oneShots } from "../engine-one-shots.ts";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

import type { ModelCatalog } from "../contracts.ts";
import { mergeFluxCatalog } from "../flux-surface.ts";
import { cliVersionReader, cliVersionUnanswered, execCli, killCliTree, spawnCli } from "../procs.ts";
import "./codex-scope-spec.ts"; // registers how a scope this process did not build is rebuilt
import { currentScopeHome, scopedCliHomeRoot, withScopeRetry } from "./scoped-cli-home.ts";
import { mergeLocalInject } from "./local-inject.ts";

export const STATIC_CODEX_MODELS: ModelCatalog = {
  default: "gpt-6.2-sol",
  options: [
    // gpt-6.3-astra, gpt-6.2-sol, gpt-6.2-astra: listed (visibility "list", in this
    // priority order) by the Codex 0.177.3 bundled catalog (`codex debug models
    // --bundled`); 6.3 Astra and 6.2 Sol are on developers.openai.com/api/docs/models
    // (2026-12-23). 6.2 Sol and 6.2 Astra first ship in 0.169.1 (the support floor);
    // 6.2 Sol is the default at the same price as 6.1 Sol. 6.3 Astra first ships in
    // 0.177.3, so an older engine's fallback leaves it out (readCodexModelCatalog).
    { id: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
    { id: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
    // gpt-6-astra: OpenAI's id, from developers.openai.com/api/docs/models and
    // the Sep 3 2026 changelog entry. Listed first because it is the newest;
    // NOT the default because it is rolling out through the Trusted Access
    // Program and most keys cannot run it yet -- a default that 404s is worse
    // than one that is merely a version behind.
    { id: "gpt-6-astra", label: "GPT-6 Astra" },
    // Verified in the Codex 0.162.1 and public 0.167.0 catalogs.
    // Desktop installs Codex separately; a live CLI catalog remains authoritative.
    { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
    // https://developers.openai.com/codex/models/ publishes this exact CLI id.
    { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
    // gpt-6-sol / gpt-6-luna: released 2026-09-22 (ids per models.dev). Same
    // reasoning as Astra for not defaulting to them on release day.
    { id: "gpt-6-sol", label: "GPT-6 Sol" },
    { id: "gpt-6-luna", label: "GPT-6 Luna" },
    { id: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
    { id: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
    { id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
    { id: "gpt-5.5", label: "GPT-5.5" },
    { id: "gpt-5.4", label: "GPT-5.4" },
    { id: "gpt-5.4-mini", label: "GPT-5.4 Mini" },
    { id: "gpt-5.3-codex-spark", label: "GPT-5.3 Codex Spark" },
  ],
};

/** First listed by the Codex 0.177.3 catalog; above the 0.169.1 floor, so a fallback checks for it. */
const CODEX_ASTRA_6_3 = "gpt-6.3-astra";

/** Built-in ChatGPT / OpenAI provider id. Official picker rows force this
 *  so a user's local `model_provider = "omlx"` does not swallow GPT-5.6. */
export const OFFICIAL_CODEX_PROVIDER = "openai";

/** Must equal codex.ts's DRIVER_KIND — this module cannot import it without a
 *  cycle (codex.ts imports this file), so codex-catalog.test.ts pins the two
 *  together instead. Naming the engine is what unlocks the Flux gate below. */
const CODEX_DRIVER_KIND = "codex";

const SEP = "::";
const MODEL_ID = /^[\w][\w./:+-]*$/;
const PROVIDER_ID = /^[a-z][a-z0-9_-]*$/i;

export function encodeCodexSelection(provider: string, model: string): string {
  return `${provider}${SEP}${model}`;
}

export function decodeCodexSelection(id: string | null | undefined): {
  model: string | null;
  modelProvider: string | null;
} {
  if (!id) return { model: null, modelProvider: null };
  const sep = id.indexOf(SEP);
  if (sep > 0) {
    return { model: id.slice(sep + SEP.length), modelProvider: id.slice(0, sep) };
  }
  // Every official app-server picker row has a bare id. Custom providers are
  // always provider-qualified above, so a newly released cloud model must not
  // silently fall through to the user's configured local provider.
  return { model: id, modelProvider: MODEL_ID.test(id) ? OFFICIAL_CODEX_PROVIDER : null };
}

interface CodexAppServerModel {
  id?: unknown;
  displayName?: unknown;
  hidden?: unknown;
  isDefault?: unknown;
}

/** Ask the installed Codex CLI for the ChatGPT model catalog it can actually
 * use. This is the authoritative subscription catalog and changes more often
 * than Murage releases, so consume every page instead of hard-coding the
 * current set forever. */
export function readCodexAppServerModelCatalog(
  cli: string,
  env: Record<string, string | undefined>,
  timeoutMs = 8_000,
): Promise<ModelCatalog | null> {
  // An environment that names one of Murage's Codex scopes launches on that scope's CURRENT login generation, never an older path.
  // A scope that cannot be resolved (contention is retried within the bound; anything else) gives NO catalog: the inherited path,
  // which may hold a login the owner has since replaced or signed out of, is never launched with.
  // Cloud home: the ChatGPT catalog belongs to a bot's own sign-in and the launcher runs no engine for
  // a request that names no bot, so the home keeps the official fallback list.
  if (process.env.MURAGE_CLOUD_ROLE === "home") return Promise.resolve(null);
  const named = env.CODEX_HOME && env.CODEX_HOME.startsWith(scopedCliHomeRoot("codex")) ? env.CODEX_HOME : null;
  // A background run of the engine: a conversation deletion pauses these (engine-one-shots.ts); a stopped listing is simply empty.
  if (!named) return oneShots.run("codex", undefined, (signal) => spawnCatalog(cli, env, timeoutMs, signal));
  return withScopeRetry(() => currentScopeHome("codex", named), "Codex").then(
    (current) => (current ? oneShots.run("codex", undefined, (signal) => spawnCatalog(cli, { ...env, CODEX_HOME: current }, timeoutMs, signal)) : null),
    () => null,
  );
}

function spawnCatalog(
  cli: string,
  launchEnv: Record<string, string | undefined>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ModelCatalog | null> {
  return new Promise((resolve) => {
    const child = spawnCli(cli, ["app-server"], {
      cwd: probeFolder(),
      env: launchEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let settled = false;
    let buffer = "";
    let nextId = 1;
    const models: CodexAppServerModel[] = [];
    const cursors = new Set<string>();
    const pending = new Map<number, "initialize" | "models">();

    const finish = (catalog: ModelCatalog | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onStop);
      killCliTree(child);
      resolve(catalog);
    };
    function onStop(): void { finish(null); }
    const request = (method: string, params: unknown, kind: "initialize" | "models") => {
      const id = nextId++;
      pending.set(id, kind);
      try {
        NotModelRequest("Codex initialization or model/list catalog query; no inference request", child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`));
      } catch {
        finish(null);
      }
    };
    const requestModels = (cursor: string | null) => {
      NotModelRequest("Codex initialization or model/list catalog query; no inference request", request("model/list", { cursor, limit: 100 }, "models"));
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    if (signal?.aborted) onStop(); else signal?.addEventListener("abort", onStop, { once: true });
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let message: any;
        try {
          message = registerBusyloopPayloadSite("read", JSON.parse(line));
        } catch {
          continue;
        }
        const kind = pending.get(message.id);
        if (!kind) continue;
        pending.delete(message.id);
        if (message.error) {
          finish(null);
          return;
        }
        if (kind === "initialize") {
          try {
            NotModelRequest("Codex initialization or model/list catalog query; no inference request", child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n`));
          } catch {
            finish(null);
            return;
          }
          requestModels(null);
          continue;
        }

        const page = message.result;
        if (Array.isArray(page?.data)) models.push(...page.data);
        const cursor = typeof page?.nextCursor === "string" && page.nextCursor ? page.nextCursor : null;
        if (cursor && !cursors.has(cursor)) {
          cursors.add(cursor);
          requestModels(cursor);
          continue;
        }

        const options: ModelCatalog["options"] = [];
        const seen = new Set<string>();
        let defaultModel: string | null = null;
        for (const row of models) {
          if (row.hidden === true || typeof row.id !== "string" || !MODEL_ID.test(row.id) || seen.has(row.id)) continue;
          seen.add(row.id);
          options.push({
            id: row.id,
            label: typeof row.displayName === "string" && row.displayName.trim() ? row.displayName : row.id,
          });
          if (row.isDefault === true) defaultModel = row.id;
        }
        if (!options.length) {
          finish(null);
          return;
        }
        finish({
          default: defaultModel && seen.has(defaultModel) ? defaultModel : options[0].id,
          options,
        });
      }
    });
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    NotModelRequest("Codex initialization or model/list catalog query; no inference request", request("initialize", { clientInfo: { name: "murage", version: "1" } }, "initialize"));
  });
}

export function codexHome(env: Record<string, string | undefined>): string {
  // A relative CODEX_HOME would resolve against whatever folder the server
  // happens to run in, and read sign-in state from there. Use it only when absolute.
  if (env.CODEX_HOME && isAbsolute(env.CODEX_HOME)) return env.CODEX_HOME;
  return join(env.HOME || env.USERPROFILE || homedir(), ".codex");
}

/** A one-way mark of the ChatGPT account `codex login` saved here. Absent when the file does not name one (a keyring, a key), and when
 * the owner's settings send OpenAI's own provider to another address: the account then does not say who answers. */
export function codexSignInMark(env: Record<string, string | undefined>): string | undefined {
  const home = codexHome(env);
  if (/^\s*["']?(?:openai_base_url|chatgpt_base_url)["']?\s*=|^\s*\[\s*model_providers\s*\.\s*["']?openai["']?\s*\]/m.test(readText(join(home, "config.toml")) ?? "")) return undefined;
  try {
    const { tokens } = registerBusyloopPayloadSite("read", JSON.parse(readText(join(home, "auth.json")) ?? "null"));
    const { sub } = registerBusyloopPayloadSite("read", JSON.parse(Buffer.from(tokens.id_token.split(".")[1], "base64url").toString("utf8")));
    return tokens.account_id && sub ? createHash("sha256").update(JSON.stringify([tokens.account_id, sub])).digest("hex") : undefined;
  } catch { return undefined; }
}

function unquote(raw: string): string {
  let value = raw.trim();
  const hash = value.indexOf(" #");
  if (hash !== -1 && !(value.startsWith('"') || value.startsWith("'"))) {
    value = value.slice(0, hash).trim();
  }
  if (value.length >= 2) {
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote)) {
      return value.slice(1, -1).replace(/\\"/g, '"');
    }
  }
  return value;
}

interface CodexProvider {
  id: string;
  name?: string;
  baseUrl?: string;
  envKey?: string;
}

interface CodexToml {
  model?: string;
  modelProvider?: string;
  providers: CodexProvider[];
}

function parseCodexToml(text: string): CodexToml {
  const result: CodexToml = { providers: [] };
  const byId = new Map<string, CodexProvider>();
  let section: "root" | "other" | CodexProvider = "root";

  const providerFor = (id: string): CodexProvider => {
    let provider = byId.get(id);
    if (!provider) {
      provider = { id };
      byId.set(id, provider);
      result.providers.push(provider);
    }
    return provider;
  };

  for (const line of text.split(/\r?\n/)) {
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("#")) continue;
    if (stripped.startsWith("[") && stripped.endsWith("]")) {
      const inner = stripped.slice(1, -1);
      const match = /^model_providers\.(.+)$/.exec(inner);
      if (match) {
        let id = match[1];
        if (id.startsWith('"') && id.endsWith('"')) id = id.slice(1, -1);
        section = PROVIDER_ID.test(id) ? providerFor(id) : "other";
      } else {
        section = "other";
      }
      continue;
    }
    const eq = stripped.indexOf("=");
    if (eq < 0) continue;
    const key = stripped.slice(0, eq).trim();
    const value = unquote(stripped.slice(eq + 1));
    if (!value) continue;
    if (section === "root") {
      if (key === "model") result.model = value;
      if (key === "model_provider") result.modelProvider = value;
      continue;
    }
    if (section === "other") continue;
    if (key === "name") section.name = value;
    if (key === "base_url") section.baseUrl = value;
    if (key === "env_key") section.envKey = value;
  }
  return result;
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Show the variable name only. The provider response may quote the credential. */
export function codexProviderKeyLine(env: NodeJS.ProcessEnv, provider: string): string {
  const config = readText(join(codexHome(env), "config.toml"));
  const key = config && parseCodexToml(config).providers.find(row => row.id === provider)?.envKey;
  const variable = key && /^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(key) ? ` (${key})` : "";
  return `Check the ${provider} API key${variable} in Codex.`;
}

function listDir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function providerName(provider: string, known: Map<string, CodexProvider>): string {
  return known.get(provider)?.name || provider;
}

function niceLabel(model: string, provider: string, known: Map<string, CodexProvider>, named: Map<string, string>): string {
  const encoded = encodeCodexSelection(provider, model);
  if (named.has(encoded)) return named.get(encoded)!;
  const host = providerName(provider, known);
  return host === provider ? model : `${model} (${host})`;
}

function collectCatalogNames(home: string): Map<string, string> {
  const named = new Map<string, string>();
  for (const file of listDir(join(home, "model-catalogs"))) {
    if (!file.endsWith(".json")) continue;
    const provider = basename(file, ".json").replace(/-models$/, "");
    if (!PROVIDER_ID.test(provider)) continue;
    const raw = readText(join(home, "model-catalogs", file));
    if (!raw) continue;
    let parsed: unknown;
    try {
      parsed = registerBusyloopPayloadSite("read", JSON.parse(raw));
    } catch {
      continue;
    }
    const records = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { models?: unknown }).models)
        ? (parsed as { models: unknown[] }).models
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { data?: unknown }).data)
          ? (parsed as { data: unknown[] }).data
          : [];
    for (const record of records) {
      if (!record || typeof record !== "object") continue;
      const row = record as { slug?: unknown; id?: unknown; display_name?: unknown; name?: unknown };
      const slug = typeof row.slug === "string" ? row.slug : typeof row.id === "string" ? row.id : "";
      if (!MODEL_ID.test(slug)) continue;
      const label = typeof row.display_name === "string" ? row.display_name : typeof row.name === "string" ? row.name : "";
      if (label) named.set(encodeCodexSelection(provider, slug), label);
    }
  }
  return named;
}

function idsFromModelsPayload(payload: unknown): string[] {
  const records = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && Array.isArray((payload as { data?: unknown }).data)
      ? (payload as { data: unknown[] }).data
      : payload && typeof payload === "object" && Array.isArray((payload as { models?: unknown }).models)
        ? (payload as { models: unknown[] }).models
        : [];
  return records.flatMap((record) => {
    if (typeof record === "string") return MODEL_ID.test(record) ? [record] : [];
    if (!record || typeof record !== "object") return [];
    const id = (record as { id?: unknown; slug?: unknown }).id ?? (record as { slug?: unknown }).slug;
    return typeof id === "string" && MODEL_ID.test(id) ? [id] : [];
  });
}

async function probeProviderModels(
  provider: CodexProvider,
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch,
): Promise<string[]> {
  if (!provider.baseUrl) return [];
  const url = `${provider.baseUrl.replace(/\/$/, "")}/models`;
  const headers: Record<string, string> = {};
  if (provider.envKey && env[provider.envKey]) {
    headers.Authorization = `Bearer ${env[provider.envKey]}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1000);
  timer.unref?.();
  try {
    const response = await fetchImpl(fluxRouteFor(url).requestUrl, { signal: controller.signal, headers });
    const fluxResponse = await inspectFluxResponse(response, fluxRouteFor(url).routed, controller.signal, true);
    if (!response.ok || (fluxResponse.decision && fluxResponse.decision.action !== "PASS")) return [];
    return idsFromModelsPayload(fluxResponse.rawBody !== undefined ? registerBusyloopPayloadSite("read", JSON.parse(fluxResponse.rawBody)) : await registerBusyloopPayloadSite("read", response.json()));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export class CodexCatalogUnavailable extends Error {
  readonly setupAction?: "repair";
  readonly version?: string;
  constructor(message: string, setupAction?: "repair", version?: string) {
    super(message);
    this.setupAction = setupAction;
    this.version = version;
  }
}

export class CodexVersionUnverified extends CodexCatalogUnavailable {
  constructor() { super("Murage could not check Codex just now. Try again."); }
}

export class CodexCatalogUpdateRequired extends CodexCatalogUnavailable {
  constructor(version: string) { super("Update Codex to 0.169.1 or newer: model support could not be established from the installed engine.", undefined, version); }
}

/** Local slugs Codex already knows, plus the authoritative visible CLI rows. */
export async function readCodexModelCatalog(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  cli?: string,
  officialFallback?: ModelCatalog,
): Promise<ModelCatalog> {
  let official = cli ? await readCodexAppServerModelCatalog(cli, env) : null;
  if (!official && !officialFallback && cli) {
    // The pinned cloud binary establishes this support floor. A successful live
    // list or a previously qualified catalog needs no static fallback assumption.
    const read = cliVersionReader("codex");
    const probe = await new Promise<ReturnType<typeof read>>((resolve, reject) => {
      execCli(cli, ["--version"], { timeout: 8000, env }, (error, stdout) => {
        if (cliVersionUnanswered(error, stdout)) reject(new CodexVersionUnverified());
        else resolve(read(error, stdout));
      });
    });
    if ("reason" in probe) throw new CodexCatalogUnavailable(probe.reason, probe.setupAction);
    const { version } = probe;
    if (!versionAtLeast(version, [0, 0, 0])) throw new CodexCatalogUnavailable("Murage could not check this version. Update Codex to a supported version.", "repair");
    if (!versionAtLeast(version, [0, 169, 1])) throw new CodexCatalogUpdateRequired(version);
    if (!versionAtLeast(version, [0, 177, 3])) official = { ...STATIC_CODEX_MODELS, options: STATIC_CODEX_MODELS.options.filter(option => option.id !== CODEX_ASTRA_6_3) };
  }
  official ??= officialFallback ?? STATIC_CODEX_MODELS;
  const home = codexHome(env);
  const mainText = readText(join(home, "config.toml"));
  // Flux rows are gated per engine and are emitted `flux::flux-auto` style —
  // a bare `flux-auto` would decode straight back to OFFICIAL_CODEX_PROVIDER
  // above and be posted to api.openai.com.
  // Local rows only after a Local models test proved /v1/responses (spec E3).
  if (!mainText) return mergeFluxCatalog(await mergeLocalInject(official, env, fetchImpl, { driver: "codex" }), CODEX_DRIVER_KIND);

  const main = parseCodexToml(mainText);
  const known = new Map(main.providers.map((provider) => [provider.id, provider]));
  const named = collectCatalogNames(home);
  const extras: Array<{ provider: string; model: string }> = [];

  const remember = (provider: string | undefined, model: string | undefined) => {
    if (!provider || !model) return;
    if (!PROVIDER_ID.test(provider) || !MODEL_ID.test(model)) return;
    // A local provider may expose the same slug as an official OpenAI model.
    // Keep that provider-qualified row; otherwise selecting the configured
    // default would decode the bare slug back to the OpenAI provider.
    // Official rows already listed or retained below as the saved choice stay bare.
    if (
      provider === OFFICIAL_CODEX_PROVIDER &&
      (official.options.some((option) => option.id === model) ||
        ((!main.modelProvider || main.modelProvider === OFFICIAL_CODEX_PROVIDER) && main.model === model))
    ) return;
    extras.push({ provider, model });
  };

  remember(main.modelProvider, main.model);

  for (const file of listDir(home)) {
    if (!file.endsWith(".config.toml")) continue;
    const profile = parseCodexToml(readText(join(home, file)) ?? "");
    for (const provider of profile.providers) {
      if (!known.has(provider.id)) known.set(provider.id, provider);
    }
    remember(profile.modelProvider ?? main.modelProvider, profile.model);
  }

  for (const [encoded, _label] of named) {
    const decoded = decodeCodexSelection(encoded);
    if (decoded.model && decoded.modelProvider) remember(decoded.modelProvider, decoded.model);
  }

  const live = await Promise.all(
    [...known.values()].map(async (provider) => {
      const ids = await probeProviderModels(provider, env, fetchImpl);
      return ids.map((model) => ({ provider: provider.id, model }));
    }),
  );
  for (const row of live.flat()) remember(row.provider, row.model);

  const options = official.options.map((option) => ({ ...option }));
  // A saved official choice remains selectable even when model/list omits it.
  const savedOfficial = (!main.modelProvider || main.modelProvider === OFFICIAL_CODEX_PROVIDER) && main.model && MODEL_ID.test(main.model)
    ? STATIC_CODEX_MODELS.options.find(option => option.id === main.model) ?? { id: main.model, label: main.model }
    : undefined;
  if (savedOfficial && !options.some(option => option.id === savedOfficial.id)) options.push({ ...savedOfficial });
  const seen = new Set(options.map((option) => option.id));
  for (const extra of extras) {
    const id = encodeCodexSelection(extra.provider, extra.model);
    if (seen.has(id)) continue;
    seen.add(id);
    options.push({
      id,
      label: niceLabel(extra.model, extra.provider, known, named),
      custom: true,
    });
  }

  const configured = main.model && main.modelProvider
    ? main.modelProvider === OFFICIAL_CODEX_PROVIDER &&
      options.some((option) => option.id === main.model)
      ? main.model
      : encodeCodexSelection(main.modelProvider, main.model)
    : main.model && seen.has(main.model)
      ? main.model
      : null;

  return mergeFluxCatalog(
    await mergeLocalInject(
      {
        default: configured && seen.has(configured) ? configured : official.default,
        options,
      },
      env,
      fetchImpl,
      { driver: "codex" },
    ),
    CODEX_DRIVER_KIND,
  );
}
