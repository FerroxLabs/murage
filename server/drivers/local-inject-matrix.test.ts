import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { bindFixtureAdapter } from "../testing/mcp-admission-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
// Broad inject matrix — every local host × every agent writer, plus the
// model-id dialects those CLIs actually speak. Catches day-one failures
// like Hermes auto-routing to OpenRouter (HTTP 401 Missing Authentication
// header) before a user hits them.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { fixtureCredentialFingerprint } from "../testing/fixture-dump.ts";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DroidAgentDriver, droidInjectId, ensureDroidInjectModel } from "./acp/droid.ts";
import { GrokAgentDriver, ensureGrokInjectSlug } from "./acp/grok.ts";
import { HermesAgentDriver, ensureHermesInjectProvider, hermesAcpModelId } from "./acp/hermes.ts";
import { createAcpDriver } from "./acp/core.ts";
import { ensureKimiInjectAlias, kimiAcpSupport, KimiAgentDriver } from "./acp/kimi.ts";
import { configureLocalServerStore, writeLocalServers } from "../local-servers.ts";
import { FuigoAgentDriver } from "./acp/fuigo.ts";
import { OpenCodeDriver, ensureOpenCodeInjectModel } from "./acp/opencode-go.ts";
import { ensureQwenInjectModel, QwenAgentDriver } from "./acp/qwen.ts";
import { ensurePiInjectModel, PiDriver } from "./pi.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { ClineAgentDriver, CLINE_DEFAULT_MODEL } from "./acp/cline.ts";
import { CommandCodeAgentDriver } from "./acp/command-code.ts";
import { CustomAcpDriver } from "./acp/custom.ts";
import { DevinAgentDriver } from "./acp/devin.ts";
import { KiroAgentDriver } from "./acp/kiro.ts";
import { OmpAgentDriver } from "./acp/omp.ts";
import { HERMES_CONFIG_MODEL_ID } from "./acp/hermes.ts";
import { defaultModel, nativeTurnModel } from "../default-engine.ts";
import type { AnyProviderDriver } from "../contracts.ts";
import { recordEvents } from "../testing/events.ts";
import {
  applyClaudeInject,
  applyOpenAIInject,
  anthropicBaseUrl,
  codexLocalProviderArgs,
  decodeInjectId,
  encodeInjectId,
  hostApiKey,
  injectedApiModel,
  LOCAL_HOSTS,
  localHost,
  mergeLocalInject,
} from "./local-inject.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-acp-cli.ts");

const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) removeTempDirSync(dir);
});

function scratchHome(prefix: string): string {
  const home = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(home);
  return home;
}

const UNIQUE_HOSTS = LOCAL_HOSTS.filter((host, index, all) => all.findIndex((row) => row.baseUrl === host.baseUrl) === index);

/** Model ids we have actually seen on oMLX / Unsloth / Ollama / LM Studio. */
const LIVE_MODEL_IDS = [
  "gemma-4-31b-it-bf16",
  "gemma-4-26B-A4B-it-GGUF",
  "GLM-5.2-fp8",
  "GLM-5.2-mxfp4",
  "MiniMax-M3-4bit",
  "Qwen3.6-35B-A3B-bf16",
  "Qwen3.6-35B-A3B-bf16:qwen3-5-6-n-r-reasoning",
  "Qwen3.8-27B-Abliterated-MLX-BF16",
  "mlx-community/GLM-5.2-mxfp4",
  "unsloth/gemma-4-26B-A4B-it-GGUF",
  "llama3.1:70b",
  "qwen2.5-coder:32b",
  "qwen/qwen3-coder-next",
] as const;

const OFFICIAL_SLUGS = [
  "claude-sonnet-5",
  "claude-opus-5",
  "claude-sonnet-5-5",
  "grok-4.6",
  "grok-4.5",
  "kimi-code/k3",
  "kimi-code/kimi-for-coding",
  "gpt-5.6-sol",
  "opencode-go/minimax-m3",
  "gemini-3.1-pro-high",
  "auto",
] as const;

/** The isolation switches every Qwen turn now carries (qwenIsolationArgs); these tests are about the rest of the argv. */
const withoutQwenIsolation = (argv: string[]): string[] => {
  expect(argv).toContain("--exclude-tools=web_fetch");
  return argv.filter((arg, i) => !arg.startsWith("--allowed-mcp-server-names=") && arg !== "--exclude-tools=skill" && arg !== "--exclude-tools=web_fetch" && !(arg === "-e" && argv[i + 1] === "none") && !(arg === "none" && argv[i - 1] === "-e") && !(arg === "--approval-mode" && argv[i + 1] === "default") && !(arg === "default" && argv[i - 1] === "--approval-mode"));
};

describe("inject id dialect", () => {
  it.each(UNIQUE_HOSTS)("encodes $id as a pickable Custom row", (host) => {
    const id = encodeInjectId(host.id, "gemma-4-31b-it-bf16");
    expect(id).toBe(`${host.id}::gemma-4-31b-it-bf16`);
    expect(decodeInjectId(id)).toEqual({ host: host.id, model: "gemma-4-31b-it-bf16" });
  });

  it.each([...LIVE_MODEL_IDS])("accepts live model id %s", (model) => {
    expect(decodeInjectId(encodeInjectId("omlx", model))).toEqual({ host: "omlx", model });
  });

  it.each([...OFFICIAL_SLUGS])("does not treat official slug %s as an inject", (slug) => {
    expect(decodeInjectId(slug)).toBeNull();
    expect(injectedApiModel(slug)).toBeNull();
    expect(hermesAcpModelId(slug)).toBeNull();
  });

  it("rejects empty, unknown-host, and junk ids", () => {
    expect(decodeInjectId("")).toBeNull();
    expect(decodeInjectId("::gemma-4")).toBeNull();
    expect(decodeInjectId("omlx::")).toBeNull();
    expect(decodeInjectId("notahost::gemma-4-31b-it-bf16")).toBeNull();
    expect(decodeInjectId("omlx::bad id")).toBeNull();
  });
});

describe("host credentials", () => {
  it.each(UNIQUE_HOSTS)("$label has a stable OpenAI-compatible /v1 base", (host) => {
    expect(host.baseUrl.endsWith("/v1")).toBe(true);
    expect(anthropicBaseUrl(host)).toBe(host.baseUrl.replace(/\/v1$/, ""));
  });

  it("uses the declared placeholder key for oMLX / Ollama / EXO / LM Studio", () => {
    expect(hostApiKey(localHost("omlx")!, {})).toBe("omlx");
    expect(hostApiKey(localHost("ollama")!, {})).toBe("ollama");
    expect(hostApiKey(localHost("exo")!, {})).toBe("exo");
    expect(hostApiKey(localHost("lmstudio")!, {})).toBe("lm-studio");
  });

  it("never sends the Unsloth placeholder when a studio token is present", () => {
    const host = localHost("unsloth")!;
    expect(hostApiKey(host, { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" })).toBe("unsloth-secret");
    expect(hostApiKey(host, {})).not.toBe("unsloth-secret");
  });

  it("reads the Unsloth studio key file from HOME", () => {
    const home = scratchHome("murage-unsloth-key-");
    mkdirSync(join(home, ".unsloth", "studio", "auth"), { recursive: true });
    writeFileSync(join(home, ".unsloth", "studio", "auth", "agent_api_key.json"), JSON.stringify({ api_key: "from-file" }));
    expect(hostApiKey(localHost("unsloth")!, { HOME: home })).toBe("from-file");
  });

  it("reads a minted Unsloth Studio token from the servers map", () => {
    const home = scratchHome("murage-unsloth-minted-");
    mkdirSync(join(home, ".unsloth", "studio", "auth"), { recursive: true });
    writeFileSync(
      join(home, ".unsloth", "studio", "auth", "agent_api_key.json"),
      JSON.stringify({
        servers: {
          "http://127.0.0.1:8888": { saved: [], minted: ["sk-unsloth-minted"] },
        },
      }),
    );
    expect(hostApiKey(localHost("unsloth")!, { HOME: home })).toBe("sk-unsloth-minted");
    expect(hostApiKey(localHost("unsloth_api")!, { HOME: home })).toBe("sk-unsloth-minted");
  });

  it("prefers a localhost minted token over a stale top-level api_key", () => {
    const home = scratchHome("murage-unsloth-mixed-");
    mkdirSync(join(home, ".unsloth", "studio", "auth"), { recursive: true });
    writeFileSync(
      join(home, ".unsloth", "studio", "auth", "agent_api_key.json"),
      JSON.stringify({
        api_key: "stale-legacy",
        servers: {
          "http://127.0.0.1:8888": { saved: [], minted: ["sk-unsloth-fresh"] },
        },
      }),
    );
    expect(hostApiKey(localHost("unsloth")!, { HOME: home })).toBe("sk-unsloth-fresh");
  });
});

describe("OpenAI / Anthropic env dialects", () => {
  it.each(UNIQUE_HOSTS)("applyOpenAIInject routes $id without touching official slugs", (host) => {
    const env: Record<string, string | undefined> = { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" };
    const applied = applyOpenAIInject(env, encodeInjectId(host.id, "gemma-4-31b-it-bf16"));
    expect(applied).toEqual({ model: "gemma-4-31b-it-bf16", injected: true });
    expect(env.OPENAI_BASE_URL).toBe(host.baseUrl);
    expect(env.OPENAI_API_KEY).toBe(hostApiKey(host, env));
  });

  it("applyOpenAIInject leaves cloud slugs alone so Hermes cannot auto-openrouter from a leftover key", () => {
    const env: Record<string, string | undefined> = { OPENAI_API_KEY: "sk-or-user" };
    expect(applyOpenAIInject(env, "claude-sonnet-5")).toEqual({ model: "claude-sonnet-5", injected: false });
    expect(env.OPENAI_BASE_URL).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBe("sk-or-user");
  });

  it.each(UNIQUE_HOSTS)("applyClaudeInject strips /v1 for $id (Anthropic-compatible)", (host) => {
    const env: Record<string, string | undefined> = { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" };
    const applied = applyClaudeInject(env, encodeInjectId(host.id, "MiniMax-M3-4bit"));
    expect(applied.injected).toBe(true);
    expect(env.ANTHROPIC_BASE_URL).toBe(anthropicBaseUrl(host));
    expect(env.ANTHROPIC_BASE_URL?.endsWith("/v1")).toBe(false);
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(hostApiKey(host, env));
    expect(env.ANTHROPIC_MODEL).toBe("MiniMax-M3-4bit");
  });
});

describe("Codex provider dialect", () => {
  it("does not emit argv for reserved ollama / lmstudio providers", async () => {
    expect(await codexLocalProviderArgs({}, "ollama::llama3.1:70b")).toEqual([]);
    expect(await codexLocalProviderArgs({}, "lmstudio::qwen2.5-coder:32b")).toEqual([]);
  });

  it.each(["omlx", "exo", "unsloth"] as const)("emits a -c provider for %s without putting the secret on argv", async (hostId) => {
    const env: Record<string, string | undefined> = { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" };
    const args = await codexLocalProviderArgs(env, encodeInjectId(hostId, "gemma-4-31b-it-bf16"));
    const rendered = JSON.stringify(args);
    expect(rendered).toContain(`model_providers.${hostId}.base_url`);
    expect(rendered).not.toContain("unsloth-secret");
  });
});

describe("Grok / Kimi / Droid / OpenCode writers × live ids", () => {
  it.each(["gemma-4-31b-it-bf16", "mlx-community/GLM-5.2-mxfp4", "Qwen3.6-35B-A3B-bf16:qwen3-5-6-n-r-reasoning"] as const)(
    "Grok writes a reusable slug for %s",
    (model) => {
      const home = scratchHome("murage-grok-mx-");
      mkdirSync(join(home, ".grok"), { recursive: true });
      const slug = ensureGrokInjectSlug(encodeInjectId("omlx", model), { HOME: home });
      expect(slug).not.toContain("::");
      const text = readFileSync(join(home, ".grok", "config.toml"), "utf8");
      expect(text).toContain(`model = "${model}"`);
      expect(text).toContain(`base_url = "http://127.0.0.1:8080/v1"`);
    },
  );

  it("Kimi keeps the API id in model= and sanitizes slashes only in the alias", () => {
    const home = scratchHome("murage-kimi-mx-");
    mkdirSync(join(home, ".kimi-code"), { recursive: true });
    const alias = ensureKimiInjectAlias("omlx::qwen/qwen3-coder-next", { HOME: home });
    expect(alias).toBe("omlx/qwen-qwen3-coder-next");
    const text = readFileSync(join(home, ".kimi-code", "config.toml"), "utf8");
    expect(text).toContain(`model = "qwen/qwen3-coder-next"`);
    expect(text).toContain(`type = "openai_legacy"`);
  });

  it.each(UNIQUE_HOSTS)("Droid BYOK row for $id uses generic-chat-completion-api", (host) => {
    const home = scratchHome("murage-droid-mx-");
    mkdirSync(join(home, ".factory"), { recursive: true });
    writeFileSync(join(home, ".factory", "settings.json"), "{}");
    const id = ensureDroidInjectModel(encodeInjectId(host.id, "gemma-4-31b-it-bf16"), {
      HOME: home,
      UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret",
    });
    expect(id).toBe(droidInjectId(host.id, "gemma-4-31b-it-bf16"));
    expect(id.startsWith("custom:murage-")).toBe(true);
    const settings = JSON.parse(readFileSync(join(home, ".factory", "settings.json"), "utf8")) as {
      customModels: Array<{ provider: string; baseUrl: string; apiKey: string; model: string }>;
    };
    expect(settings.customModels[0]).toMatchObject({
      provider: "generic-chat-completion-api",
      baseUrl: host.baseUrl,
      model: "gemma-4-31b-it-bf16",
      apiKey: hostApiKey(host, { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" }),
    });
  });

  it.each(["omlx", "ollama", "lmstudio"] as const)("OpenCode provider/%s model key keeps slashes", (hostId) => {
    const home = scratchHome("murage-oc-mx-");
    const native = ensureOpenCodeInjectModel(encodeInjectId(hostId, "qwen/qwen3-coder-next"), { HOME: home });
    expect(native).toBe(`${hostId}/qwen/qwen3-coder-next`);
    const config = JSON.parse(readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8")) as {
      provider: Record<string, { options: { baseURL: string }; models: Record<string, unknown> }>;
    };
    expect(config.provider[hostId].options.baseURL).toBe(localHost(hostId)!.baseUrl);
    expect(config.provider[hostId].models["qwen/qwen3-coder-next"]).toBeTruthy();
  });
});

describe("Qwen writer × hosts", () => {
  it.each(UNIQUE_HOSTS)("stores $id credentials in settings.env, not in the model row", (host) => {
    const home = scratchHome("murage-qwen-mx-");
    mkdirSync(join(home, ".qwen"), { recursive: true });
    const native = ensureQwenInjectModel(encodeInjectId(host.id, "gemma-4-31b-it-bf16"), {
      HOME: home,
      UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret",
    });
    expect(native).toBe("gemma-4-31b-it-bf16");
    const settings = JSON.parse(readFileSync(join(home, ".qwen", "settings.json"), "utf8")) as {
      env: Record<string, string>;
      modelProviders: { openai: Array<{ id: string; baseUrl: string; envKey: string; apiKey?: string }> };
    };
    const row = settings.modelProviders.openai[0];
    expect(row.id).toBe("gemma-4-31b-it-bf16");
    expect(row.baseUrl).toBe(host.baseUrl);
    expect(row.apiKey).toBeUndefined();
    expect(settings.env[row.envKey]).toBe(hostApiKey(host, { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" }));
  });

  it("leaves official Qwen slugs untouched", () => {
    expect(ensureQwenInjectModel("qwen3-coder-plus", { HOME: scratchHome("murage-qwen-cloud-") })).toBe("qwen3-coder-plus");
  });
});

describe("Hermes writer — OpenRouter 401 class", () => {
  it.each([...LIVE_MODEL_IDS])("ACP model id for %s is custom:host:model, not a bare slug", (model) => {
    expect(hermesAcpModelId(encodeInjectId("omlx", model))).toBe(`custom:omlx:${model}`);
  });

  it.each(UNIQUE_HOSTS)("writes providers.$id without flipping model.provider away from auto", (host) => {
    const home = scratchHome("murage-hermes-mx-");
    mkdirSync(join(home, ".hermes"), { recursive: true });
    writeFileSync(
      join(home, ".hermes", "config.yaml"),
      "model:\n  default: anthropic/claude-opus-4.6\n  provider: auto\n  base_url: https://openrouter.ai/api/v1\n",
    );
    const native = ensureHermesInjectProvider(encodeInjectId(host.id, "gemma-4-31b-it-bf16"), {
      HOME: home,
      UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret",
    });
    expect(native).toBe(`custom:${host.id}:gemma-4-31b-it-bf16`);
    const text = readFileSync(join(home, ".hermes", "config.yaml"), "utf8");
    expect(text).toContain("provider: auto");
    expect(text).toContain("https://openrouter.ai/api/v1");
    expect(text).toContain("anthropic/claude-opus-4.6");
    expect(text).toContain(`  ${host.id}:`);
    expect(text).toContain(`base_url: ${host.baseUrl}`);
    expect(text).toContain(`api_key: ${hostApiKey(host, { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" })}`);
  });

  it("does not rewrite the user's OpenRouter default when the pick is a cloud slug", () => {
    const home = scratchHome("murage-hermes-cloud-");
    mkdirSync(join(home, ".hermes"), { recursive: true });
    const original = "model:\n  provider: auto\n";
    writeFileSync(join(home, ".hermes", "config.yaml"), original);
    expect(ensureHermesInjectProvider("anthropic/claude-opus-4.6", { HOME: home })).toBe("anthropic/claude-opus-4.6");
    expect(readFileSync(join(home, ".hermes", "config.yaml"), "utf8")).toBe(original);
  });

  it("upserts the same host once when two models share oMLX", () => {
    const home = scratchHome("murage-hermes-two-");
    mkdirSync(join(home, ".hermes"), { recursive: true });
    ensureHermesInjectProvider("omlx::gemma-4-31b-it-bf16", { HOME: home });
    ensureHermesInjectProvider("omlx::GLM-5.2-fp8", { HOME: home });
    const text = readFileSync(join(home, ".hermes", "config.yaml"), "utf8");
    expect(text.match(/^  omlx:$/gm)?.length).toBe(1);
  });
});

describe("probe payload dialects", () => {
  const probe = (payload: unknown) =>
    mergeLocalInject(
      { default: "keep", options: [{ id: "keep", label: "Keep" }] },
      { VITEST: "true", MURAGE_PROBE_LOCAL_INJECT: "1" },
      async (url) => {
        if (String(url).includes(":8080")) return new Response(JSON.stringify(payload), { status: 200 });
        return new Response("nope", { status: 500 });
      },
    );

  it("reads OpenAI { data: [{ id }] }", async () => {
    const catalog = await probe({ data: [{ id: "gemma-4-31b-it-bf16" }] });
    expect(catalog.options.some((o) => o.id === "omlx::gemma-4-31b-it-bf16")).toBe(true);
  });

  it("reads { models: [\"id\"] } and { models: [{ name }] }", async () => {
    const asStrings = await probe({ models: ["MiniMax-M3-4bit"] });
    expect(asStrings.options.some((o) => o.id === "omlx::MiniMax-M3-4bit")).toBe(true);
    const asNames = await probe({ models: [{ name: "GLM-5.2-fp8" }] });
    expect(asNames.options.some((o) => o.id === "omlx::GLM-5.2-fp8")).toBe(true);
  });

  it("drops embedding models so they never land in Custom", async () => {
    const catalog = await probe({ data: [{ id: "nomic-embed-text" }, { id: "bge-large" }, { id: "ok-chat" }] });
    expect(catalog.options.some((o) => o.id.includes("embed") || o.id.includes("bge-"))).toBe(false);
    expect(catalog.options.some((o) => o.id === "omlx::ok-chat")).toBe(true);
  });

  it("keeps official rows first", async () => {
    const catalog = await probe({ data: [{ id: "gemma-4-31b-it-bf16" }] });
    expect(catalog.options[0]).toEqual({ id: "keep", label: "Keep" });
  });
});

describe("loaded host probes", () => {
  it("pins every host's actually-loaded models in one Custom list", async () => {
    const catalog = await mergeLocalInject(
      { default: "keep", options: [{ id: "keep", label: "Keep" }] },
      { VITEST: "true", MURAGE_PROBE_LOCAL_INJECT: "1" },
      async (url) => {
        const href = String(url);
        if (href.includes("/v1/models/status")) {
          return new Response(
            JSON.stringify({
              default_model: "Qwen3.8-27B-Abliterated-MLX-BF16",
              models: [
                { id: "Qwen3.8-27B-Abliterated-MLX-BF16", loaded: false },
                { id: "gemma-4-31b-it-bf16", loaded: true },
                { id: "GLM-5.2-fp8", loaded: true },
              ],
            }),
            { status: 200 },
          );
        }
        if (href.includes(":8080/v1/models")) {
          return new Response(
            JSON.stringify({
              data: [
                { id: "Qwen3.8-27B-Abliterated-MLX-BF16" },
                { id: "gemma-4-31b-it-bf16" },
                { id: "GLM-5.2-fp8" },
              ],
            }),
            { status: 200 },
          );
        }
        if (href.includes(":11434/v1/models")) {
          return new Response(JSON.stringify({ data: [{ id: "llama3.2:latest" }, { id: "mistral:latest" }] }), {
            status: 200,
          });
        }
        if (href.includes(":11434/api/ps")) {
          return new Response(JSON.stringify({ models: [{ name: "llama3.2:latest" }] }), { status: 200 });
        }
        if (href.includes(":1234/v1/models")) {
          return new Response(JSON.stringify({ data: [{ id: "qwen" }, { id: "other" }] }), { status: 200 });
        }
        if (href.includes(":1234/api/v0/models")) {
          return new Response(
            JSON.stringify({ data: [{ id: "qwen", state: "loaded" }, { id: "other", state: "not-loaded" }] }),
            { status: 200 },
          );
        }
        return new Response("nope", { status: 500 });
      },
    );
    expect(catalog.options.find((o) => o.id === "omlx::gemma-4-31b-it-bf16")?.loaded).toBe(true);
    expect(catalog.options.find((o) => o.id === "omlx::GLM-5.2-fp8")?.loaded).toBe(true);
    expect(catalog.options.find((o) => o.id === "omlx::Qwen3.8-27B-Abliterated-MLX-BF16")?.loaded).toBeUndefined();
    expect(catalog.options.find((o) => o.id === "ollama::llama3.2:latest")?.loaded).toBe(true);
    expect(catalog.options.find((o) => o.id === "ollama::mistral:latest")?.loaded).toBeUndefined();
    expect(catalog.options.find((o) => o.id === "lmstudio::qwen")?.loaded).toBe(true);
    expect(catalog.options.find((o) => o.id === "lmstudio::other")?.loaded).toBeUndefined();
  });
});

describe("Qwen / Hermes ACP turns", () => {
  it("Qwen argv is --acp --auth-type openai -m <api-id>, never the encoded picker id", async () => {
    // 0.1.52 LOCAL-MODELS E2: a local turn selects the openai auth type and
    // points OPENAI_* at the local host, because qwen 0.15.6 refuses
    // session/new with "Authentication required" when no auth type is
    // selected (live proof in docs/plans/0152-LOCAL-MODELS-PROOF.md; the same
    // rationale as server/drivers/acp/qwen.test.ts). Never the Flux URL or key.
    const home = scratchHome("murage-qwen-turn-");
    const dump = join(home, "env.json");
    const instance = await QwenAgentDriver.create({
      instanceId: "qwen",
      displayName: "Qwen",
      environment: { HOME: home, FAKE_ACP_DUMP: dump, FAKE_ACP_VERSION: "qwen-code 0.15.6", OPENAI_API_KEY: "sk-flux-should-not-leak" },
      enabled: true,
      config: { cli: FAKE_ACP, fullAuto: true },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-qwen", text: "hi", model: "omlx::gemma-4-31b-it-bf16" });
      await recorder.until((e) => e.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; env: Record<string, string> };
      expect(withoutQwenIsolation(seen.argv)).toEqual(["--acp", "--auth-type", "openai", "-m", "gemma-4-31b-it-bf16"]);
      expect(seen.env.OPENAI_BASE_URL).toBe("http://127.0.0.1:8080/v1");
      expect(seen.env.OPENAI_BASE_URL).not.toContain("fluxrouter");
      expect(seen.env.OPENAI_API_KEY).toBe(fixtureCredentialFingerprint("omlx"));
      expect(Object.values(seen.env)).not.toContain(fixtureCredentialFingerprint("sk-flux-should-not-leak"));
    } finally {
      await instance.dispose();
    }
  });

  it.each(["omlx", "omlx-2"])("Hermes ACP does not inherit OPENAI_API_KEY and set_model uses custom:%s:…", async provider => {
    const home = scratchHome("murage-hermes-turn-");
    mkdirSync(join(home, ".hermes"), { recursive: true });
    writeFileSync(
      join(home, ".hermes", "config.yaml"),
      "model:\n  provider: auto\n  base_url: https://openrouter.ai/api/v1\n",
    );
    const original = "  omlx:\n    base_url: http://127.0.0.1:9123/v1\n    api_key: personal\n";
    if (provider === "omlx-2") writeFileSync(join(home, ".hermes", "config.yaml"), "providers:\n" + original, { flag: "a" });
    const dump = join(home, "env.json");
    const instance = await HermesAgentDriver.create({
      instanceId: "hermes",
      displayName: "Hermes",
      environment: {
        HOME: home,
        FAKE_ACP_DUMP: dump,
        OPENAI_API_KEY: "8989",
        OPENROUTER_API_KEY: "sk-or-should-not-leak",
      },
      enabled: true,
      config: { cli: FAKE_ACP, fullAuto: true },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-hermes", text: "hi", model: "omlx::gemma-4-31b-it-bf16" });
      await recorder.until((e) => e.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; env: Record<string, string> };
      // every Hermes spawn names its profile (62184a14f): a bare `hermes acp` runs the sticky active profile
      expect(seen.argv).toEqual(["-p", "default", "acp"]);
      expect(seen.env.OPENAI_API_KEY).toBeUndefined();
      expect(seen.env.OPENROUTER_API_KEY).toBeUndefined();
      const configCalls = JSON.parse(readFileSync(`${dump}.config.json`, "utf8")) as Array<{
        method: string;
        params: { modelId?: string };
      }>;
      expect(configCalls).toContainEqual({
        method: "session/set_model",
        params: { sessionId: "fake-acp-session", modelId: `custom:${provider}:gemma-4-31b-it-bf16` },
      });
      const yaml = readFileSync(join(home, ".hermes", "config.yaml"), "utf8");
      expect(yaml).toContain("provider: auto");
      expect(yaml).toContain(`  ${provider}:\n    base_url: http://127.0.0.1:8080/v1`);
      if (provider === "omlx-2") expect(yaml).toContain(original);
    } finally {
      await instance.dispose();
    }
  });
});

describe.each([
  ["Droid", DroidAgentDriver], ["Qwen", QwenAgentDriver], ["OpenCode", OpenCodeDriver],
  ["Hermes", HermesAgentDriver], ["Kimi", KimiAgentDriver], ["Grok", GrokAgentDriver], ["Fuigo", FuigoAgentDriver],
] as const)("selection at startup on %s", (name, driver) => {
  it.each(["removed", "team::model", "team/model", "refused", "accepted", "default", ...(name === "Droid" ? ["other-model"] : [])])("%s", async scenario => {
    const home = scratchHome("model-start-");
    mkdirSync(join(home, ".grok"));
    const gate = join(home, "start");
    const dump = join(home, "rpc");
    const id = "srv_abcdef012345";
    const removed = scenario === "removed";
    const bare = scenario === "default";
    const shouldSend = bare || scenario === "accepted";
    if (shouldSend) writeFileSync(gate, "");
    if (name === "Fuigo" && bare) {
      mkdirSync(join(home, ".fuigo"));
      writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
    }
    const model = bare ? undefined : encodeInjectId(removed ? id : "omlx", scenario);
    configureLocalServerStore(join(home, "data"));
    if (removed) writeLocalServers([{ id, name: "Fixture", kind: "llamacpp", apiBase: "http://127.0.0.1:9123/v1", createdAt: 1, updatedAt: 1 }]);
    const instance = await driver.create({
      instanceId: name.toLowerCase(), displayName: name, enabled: true,
      environment: {
        HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: home, FUIGO_HOME: join(home, ".fuigo"),
        FAKE_ACP_DUMP: dump, FAKE_ACP_RPC_LOG: dump + ".methods",
        ...(removed ? { FAKE_ACP_SESSION_NEW_GATE: gate } : {}),
        ...(name === "Qwen" ? { FAKE_ACP_VERSION: "qwen-code 0.15.6" } : {}),
        ...(name === "Grok" ? { FAKE_ACP_VERSION: "grok 1.0.70" } : {}),
        ...(name === "OpenCode" ? { FAKE_ACP_MODELS: `other/default,${removed ? id : "omlx"}/${scenario}`, FAKE_ACP_VERSION: "1.19.6" } : {}),
        ...(shouldSend ? { FAKE_ACP_MODE: "gated-result:text", FAKE_ACP_PROMPT_GATE: gate } : {}),
        ...(!removed && !shouldSend ? { FAKE_ACP_MODE: scenario === "other-model" ? scenario : "set-model-invalid-params", FAKE_ACP_MODEL_STICKS: "1",
          ...(name === "Kimi" || name === "Qwen" ? { FAKE_ACP_SESSION_MODELS: "other" } : {}) } : {}),
      },
      config: { cli: FAKE_ACP, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    let done;
    try {
      const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "pick", text: "hi", model });
      if (removed) {
        await vi.waitFor(() => expect(existsSync(gate + ".waiting")).toBe(true), { timeout: 5000 });
        writeLocalServers([]);
        writeFileSync(gate, "");
      }
      await sent;
      done = await recorder.until(e => e.type === "turn.completed");
    } finally {
      configureLocalServerStore(null);
      await instance.dispose();
    }
    const methods = readFileSync(dump + ".methods", "utf8").trim().split("\n").map(line => JSON.parse(line).method as string);
    expect(methods.filter(m => m === "session/prompt")).toHaveLength(shouldSend ? 1 : 0);
    expect(done, recorder.events.find(e => e.type === "runtime.error")?.message).toMatchObject({ ok: shouldSend });
    if (name === "Hermes" && scenario === "team::model") {
      expect(JSON.parse(readFileSync(dump + ".setmodel.json", "utf8"))).toEqual(["custom:omlx:team::model"]);
    }
    if (!shouldSend) {
      const error = recorder.events.find(e => e.type === "runtime.error");
      expect(error).toMatchObject({ message: expect.stringContaining(scenario) });
    }
  });
});

describe.each(["Claude", "Codex", "Qwen"] as const)("the Flux key with a local pick on %s", name => {
  const fluxSecret = "sk-flux-test-key";
  // Codex keeps the bare id for a provider of its own.
  const ollama = `${name === "Codex" ? "local_ollama" : "ollama"}::flux-auto`;
  const own = name === "Codex" ? "flux::flux-auto" : "flux-auto";
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    [ollama, true], [ollama, false],
    ["vllm::flux/flux-auto", true], ["vllm::flux/flux-auto", false],
    [own, true],
  ] as const)("%s, Flux connected %s", async (model, connected) => {
    const home = scratchHome("flux-local-");
    const dump = join(home, "dump.json");
    vi.stubEnv("FLUX_API_KEY", connected ? fluxSecret : "");
    const common = { instanceId: "flux-local", displayName: name, enabled: true };
    const environment = { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"),
      FAKE_CLAUDE_DUMP: dump, FAKE_CODEX_DUMP: dump, FAKE_ACP_DUMP: dump, FAKE_ACP_VERSION: "qwen-code 0.15.6" };
    mkdirSync(environment.CODEX_HOME);
    const fake = (file: string) => join(dirname(FAKE_ACP), file);
    const instance = name === "Claude"
      ? await ClaudeDriver.create({ ...common, environment, config: { cli: fake("fake-claude-cli.ts"), permissionMode: "acceptEdits" } })
      : name === "Codex"
        ? await CodexDriver.create({ ...common, environment, config: { cli: fake("fake-codex-app-server.ts"), fullAuto: false } })
        : await QwenAgentDriver.create({ ...common, environment, config: { cli: FAKE_ACP, fullAuto: false } });
    bindFixtureAdapter(instance.adapter);
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "flux-local", text: "hi", model,
        warmIdentity: { botId: "b", audience: "owner", decidedOwner: true } });
      expect(await recorder.until(e => e.type === "turn.completed"), JSON.stringify(recorder.events.filter(e => e.type === "runtime.error"))).toMatchObject({ ok: true });
    } finally {
      recorder.stop();
      await instance.dispose();
    }
    const { argv, env, calls } = JSON.parse(readFileSync(dump, "utf8")) as {
      argv: string[]; env: Record<string, string>; calls?: { method: string; params: { modelProvider?: string } }[] };
    const provider = calls?.find(call => call.method === "thread/start")?.params.modelProvider;
    const address = name === "Claude" ? env.ANTHROPIC_BASE_URL : name === "Qwen" ? env.OPENAI_BASE_URL
      : JSON.parse(argv.find(arg => arg.startsWith(`model_providers.${provider}.base_url=`))!.split("=").slice(1).join("="));
    const holders = Object.keys(env).filter(key => env[key] === fixtureCredentialFingerprint(fluxSecret));
    const pick = decodeInjectId(model);
    if (!pick) {
      expect(String(address)).toMatch(/^https:\/\/api\.fluxrouter\.ai\//);
      expect(holders).not.toEqual([]);
      return;
    }
    const host = localHost(pick.host)!;
    expect(address).toBe(name === "Claude" ? anthropicBaseUrl(host) : host.baseUrl);
    expect(holders).toEqual([]);
    if (name === "Claude") expect(env.ANTHROPIC_AUTH_TOKEN).toBe(fixtureCredentialFingerprint(hostApiKey(host)));
    if (name === "Qwen") expect(env.OPENAI_API_KEY).toBe(fixtureCredentialFingerprint(hostApiKey(host)));
  });
});

// The id a bot is born with and server/index.ts hands to the driver: never a model that could not be set.
const DEFAULT_ENTRIES: readonly [string, AnyProviderDriver, string?, Record<string, string>?][] = [
  ["Cline account", ClineAgentDriver, CLINE_DEFAULT_MODEL, { FAKE_ACP_AUTH_METHODS: "cline" }],
  ["Cline account with a saved model", ClineAgentDriver, CLINE_DEFAULT_MODEL, { FAKE_ACP_AUTH_METHODS: "cline" }],
  ["Hermes", HermesAgentDriver, HERMES_CONFIG_MODEL_ID, { FAKE_ACP_MODE: "gated-result:text" }],
  ["Command Code", CommandCodeAgentDriver, "agent-default"],
  ["Kiro", KiroAgentDriver, "agent-default", { KIRO_API_KEY: "fixture", FAKE_ACP_AUTOPILOT: "1" }],
  ["OMP", OmpAgentDriver, "agent-default"],
  ["Devin", DevinAgentDriver, "agent-default", { FAKE_ACP_DEVIN_MODE: "accept" }],
  ["Custom", CustomAcpDriver, "agent-default"],
  ["Droid", DroidAgentDriver], ["Kimi", KimiAgentDriver],
  ["Grok", GrokAgentDriver, undefined, { FAKE_ACP_VERSION: "grok 1.0.70" }],
  ["OpenCode", OpenCodeDriver, undefined, { FAKE_ACP_MODELS: "fixture/one,fixture/two", FAKE_ACP_VERSION: "1.19.6" }],
];
it.each(DEFAULT_ENTRIES)("the default entry of %s answers", async (name, driver, entry, extra) => {
  const home = scratchHome("default-entry-");
  const dump = join(home, "rpc");
  for (const dir of [".grok", ".hermes"]) mkdirSync(join(home, dir));
  writeFileSync(join(home, ".hermes", ".env"), "OPENROUTER_API_KEY=fixture\n");
  const saved = name.endsWith("saved model") ? "saved-model" : undefined;
  const providers = join(home, "providers.json");
  writeFileSync(providers, JSON.stringify({ version: 1, lastUsedProvider: "cline",
    providers: { cline: { settings: { provider: "cline", ...(saved ? { model: saved } : {}), auth: { accessToken: "fixture" } } } } }));
  const instance = await driver.create({
    instanceId: "default-entry", displayName: name, enabled: true,
    environment: { HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: home, CLINE_PROVIDER_SETTINGS_PATH: providers,
      FAKE_ACP_DUMP: dump, FAKE_ACP_RPC_LOG: dump + ".methods", FAKE_ACP_PROMPT_GATE: providers, FAKE_ACP_MODELS: "fixture/one,fixture/two", ...extra },
    config: { cli: FAKE_ACP, fullAuto: false },
  });
  const recorder = recordEvents(instance.adapter);
  try {
    if (!defaultModel(instance)) await instance.refreshModels!();
    const model = nativeTurnModel(instance, defaultModel(instance));
    if (entry) expect(model).toBe(entry);
    expect(model).not.toBe("");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "default-entry", text: "hi", model });
    const done = await recorder.until(e => e.type === "turn.completed");
    expect(done, JSON.stringify(recorder.events.filter(e => e.type === "runtime.error"))).toMatchObject({ ok: true });
  } finally {
    recorder.stop();
    await instance.dispose();
  }
  const methods = readFileSync(dump + ".methods", "utf8").trim().split("\n").map(line => JSON.parse(line).method as string);
  expect(methods.filter(method => method === "session/prompt")).toHaveLength(1);
  if (entry) {
    const pinned = existsSync(dump + ".setmodel.json") ? JSON.parse(readFileSync(dump + ".setmodel.json", "utf8")) : [];
    expect(pinned).toEqual(saved ? [saved] : []);
  }
});

describe("a chosen model the engine runs without a settings row", () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const providerRoute = { connectionId: "fixture", revision: "1", preset: "openai", protocol: "openai",
    baseUrl: "https://models.example.test/v1", apiKey: "fixture", model: "team/model" } as const;
  const run = async (model: string, extra: Record<string, string>, turns: number, route?: Omit<typeof providerRoute, "model"> & { model: string }, driver: AnyProviderDriver = QwenAgentDriver) => {
    const home = scratchHome("launch-choice-");
    const dump = join(home, "rpc");
    const instance = await driver.create({
      instanceId: "launch-choice", displayName: "Launch choice", enabled: true,
      environment: { HOME: home, USERPROFILE: home, FAKE_ACP_DUMP: dump, FAKE_ACP_RPC_LOG: dump + ".methods", FAKE_ACP_VERSION: "0.15.6", ...extra },
      config: { cli: FAKE_ACP, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    const cwd = fixtureBotFolder();
    const done = [];
    let resumeCursor: string | undefined;
    try {
      for (let n = 0; n < turns; n++) {
        const turnId = (await instance.adapter.sendTurn({ cwd, threadId: "launch-choice", text: "hi", model,
          ...(route ? { providerRoute: route } : {}), ...(resumeCursor ? { resumeCursor } : {}) })).turnId;
        done.push(await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId));
        const started = recorder.events.find(e => e.type === "session.started" && e.turnId === turnId);
        if (started?.type === "session.started") resumeCursor = started.sessionId ?? undefined;
      }
    } finally {
      recorder.stop();
      await instance.dispose();
    }
    const methods = readFileSync(dump + ".methods", "utf8").trim().split("\n").map(line => JSON.parse(line).method as string);
    return { done, errors: recorder.events.filter(e => e.type === "runtime.error"), argv: JSON.parse(readFileSync(dump, "utf8")).argv as string[],
      prompts: methods.filter(method => method === "session/prompt").length, loads: methods.filter(method => method === "session/load").length,
      set: existsSync(dump + ".setmodel.json") ? JSON.parse(readFileSync(dump + ".setmodel.json", "utf8")) as string[] : [] };
  };

  it.each([
    ["Flux", "flux-auto", undefined, "flux-auto", "0.34.0"],
    ["Flux with 0.10.0", "flux-auto", undefined, "flux-auto", "0.10.0"],
    ["a model connection", "team/model", providerRoute, "team/model", "0.34.0"],
    ["a local server", "omlx::team/model", undefined, "team/model", "0.34.0"],
  ] as const)("Qwen answers two messages on %s", async (_name, model, route, wire, version) => {
    vi.stubEnv("FLUX_API_KEY", "sk-flux-test-key");
    const seen = await run(model, { FAKE_ACP_VERSION: version }, 2, route);
    expect(seen.done, JSON.stringify(seen.errors)).toMatchObject([{ ok: true }, { ok: true }]);
    expect(seen.prompts).toBe(2);
    expect(seen.loads).toBe(1);
    expect(seen.argv.slice(seen.argv.indexOf("-m"))).toEqual(["-m", wire]);
  });

  it("Qwen sends nothing when it reports another model than the Flux choice", async () => {
    vi.stubEnv("FLUX_API_KEY", "sk-flux-test-key");
    const seen = await run("flux-auto", { FAKE_ACP_SESSION_MODELS: "$runtime|openai|other/flux-auto(openai)" }, 1);
    expect(seen.prompts).toBe(0);
    expect(seen.set).toEqual(["flux-auto"]);
    expect(seen.errors[0]).toMatchObject({ errorKind: "model_unavailable", nothingSent: true, message: expect.stringContaining("flux-auto") });
  });

  it.each(["deepseek-chat", "anthropic/claude-sonnet-4.5"])("Hermes answers %s on a model connection without a model switch", async model => {
    const seen = await run(model, { FAKE_ACP_VERSION: "Hermes Agent v0.22.2 (2026.9.24)", FAKE_ACP_MODE: "gated-result:text", FAKE_ACP_PROMPT_GATE: FAKE_ACP }, 1, { ...providerRoute, model }, HermesAgentDriver);
    expect(seen.done, JSON.stringify(seen.errors)).toMatchObject([{ ok: true }]);
    expect(seen.prompts).toBe(1);
    expect(seen.set).toEqual([]);
  });

  it.each([["answers on a saved server", true], ["sends nothing when it names another model", false]] as const)("Kimi on a Cloud home %s", async (_name, ok) => {
    // The Cloud launcher cannot run here: the role is off for the spawn alone, and the child gets the fixture's own folders.
    const home = scratchHome("cloud-kimi-");
    const role = (on: boolean) => vi.stubEnv("MURAGE_CLOUD_ROLE", on ? "home" : "");
    const fixture = { HOME: home, KIMI_CODE_HOME: join(home, ".kimi-code"), TMPDIR: home, PATH: process.env.PATH,
      FAKE_ACP_DUMP: join(home, "rpc"), FAKE_ACP_RPC_LOG: join(home, "rpc.methods"), ...(ok ? {} : { FAKE_ACP_MODE: "other-model" }) };
    const driver = createAcpDriver({ ...kimiAcpSupport,
      transformEnv: (env, config) => { kimiAcpSupport.transformEnv!(env, config); Object.assign(env, fixture); },
      finishTurnEnv: () => { role(false); },
      spawnArgs: (...args) => { role(true); const argv = kimiAcpSupport.spawnArgs(...args); role(false); return argv; },
      configureSession: ctx => { role(true); return kimiAcpSupport.configureSession!(ctx); },
    });
    const instance = await driver.create({ instanceId: "cloud-kimi", displayName: "Kimi", enabled: true, environment: {}, config: { cli: FAKE_ACP, fullAuto: false } });
    const recorder = recordEvents(instance.adapter);
    role(true);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "cloud-kimi", text: "hi", model: "omlx::team/model",
        warmIdentity: { botId: "b", audience: "owner", decidedOwner: true } });
      expect(await recorder.until(e => e.type === "turn.completed"), JSON.stringify(recorder.events.filter(e => e.type === "runtime.error"))).toMatchObject({ ok });
    } finally {
      role(false);
      recorder.stop();
      await instance.dispose();
    }
    expect(readFileSync(fixture.FAKE_ACP_RPC_LOG, "utf8").match(/"session\/prompt"/g) ?? []).toHaveLength(ok ? 1 : 0);
    expect(JSON.parse(readFileSync(fixture.FAKE_ACP_DUMP, "utf8")).argv).toEqual(["acp"]);
    const pinned = fixture.FAKE_ACP_DUMP + ".setmodel.json";
    expect(existsSync(pinned) ? JSON.parse(readFileSync(pinned, "utf8")) : []).toEqual(["__kimi_env_model__"]);
  });
});

it.each([["Qwen", QwenAgentDriver, "qwen-fixture"], ["Kimi", KimiAgentDriver, "kimi-code/k3"]] as const)("a refused %s model is named", async (name, driver, model) => {
  const home = scratchHome("refused-");
  const dump = join(home, "rpc");
  const instance = await driver.create({
    instanceId: "refused", displayName: name, enabled: true,
    environment: { HOME: home, FAKE_ACP_DUMP: dump, FAKE_ACP_RPC_LOG: dump + ".methods", FAKE_ACP_SESSION_MODELS: "other",
      FAKE_ACP_SET_MODEL_ERROR: JSON.stringify({ code: -32603, message: "Internal error" }), ...(name === "Qwen" ? { FAKE_ACP_VERSION: "qwen-code 0.15.6" } : {}) },
    config: { cli: FAKE_ACP, fullAuto: false },
  });
  const recorder = recordEvents(instance.adapter);
  try {
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "refused", text: "hi", model });
    await recorder.until(e => e.type === "turn.completed");
  } finally {
    recorder.stop();
    await instance.dispose();
  }
  expect(readFileSync(dump + ".methods", "utf8")).not.toContain("session/prompt");
  expect(recorder.events.find(e => e.type === "runtime.error")).toMatchObject({
    errorKind: "model_unavailable", nothingSent: true, message: `${model}: unavailable\nInternal error` });
});

it("Kimi catalog after refresh keeps the owner's choices", async () => {
  const home = scratchHome("catalog-");
  const dir = join(home, ".kimi-code");
  mkdirSync(dir);
  writeFileSync(join(dir, "config.toml"), '[providers.omlx]\ntype = "custom"\n[models."omlx-3/manual"]\nmodel = "manual"\n');
  const alias = ensureKimiInjectAlias("omlx::model", { HOME: home });
  expect(alias).toBe("omlx-2/model");
  const instance = await KimiAgentDriver.create({ instanceId: "kimi", displayName: "Kimi", enabled: true,
    environment: { HOME: home }, config: { cli: FAKE_ACP, fullAuto: false } });
  try {
    await instance.refreshModels!();
    const ids = instance.models.options.map(option => option.id);
    expect(ids).toContain("omlx-3/manual");
    expect(ids).not.toContain(alias);
  } finally { await instance.dispose(); }
});

describe("room turns must pass the picker model", () => {
  it("Qwen without a model never injects — the room used to do this", async () => {
    const home = scratchHome("murage-qwen-noroom-");
    const dump = join(home, "env.json");
    const instance = await QwenAgentDriver.create({
      instanceId: "qwen",
      displayName: "Qwen",
      environment: { HOME: home, FAKE_ACP_DUMP: dump, FAKE_ACP_VERSION: "qwen-code 0.15.6" },
      enabled: true,
      config: { cli: FAKE_ACP, fullAuto: true },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-qwen-bare", text: "hi" });
      await recorder.until((e) => e.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[] };
      expect(withoutQwenIsolation(seen.argv)).toEqual(["--acp"]);
    } finally {
      await instance.dispose();
    }
  });

  it("Hermes without a model never session/set_model — that is the OpenRouter 401", async () => {
    const home = scratchHome("murage-hermes-noroom-");
    mkdirSync(join(home, ".hermes"), { recursive: true });
    const dump = join(home, "env.json");
    const instance = await HermesAgentDriver.create({
      instanceId: "hermes",
      displayName: "Hermes",
      environment: { HOME: home, FAKE_ACP_DUMP: dump },
      enabled: true,
      config: { cli: FAKE_ACP, fullAuto: true },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-hermes-bare", text: "hi" });
      await recorder.until((e) => e.type === "turn.completed");
      let configCalls: Array<{ method: string }> = [];
      try {
        configCalls = JSON.parse(readFileSync(`${dump}.config.json`, "utf8")) as Array<{ method: string }>;
      } catch {
        // no session/set_model → the dump file is never written
      }
      expect(configCalls.some((call) => call.method === "session/set_model")).toBe(false);
    } finally {
      await instance.dispose();
    }
  });
});

describe("Pi writer × hosts", () => {
  it.each(UNIQUE_HOSTS)("stores $id in ~/.pi/agent/models.json as openai-completions", (host) => {
    const home = scratchHome("murage-pi-mx-");
    const split = ensurePiInjectModel(encodeInjectId(host.id, "gemma-4-31b-it-bf16"), {
      HOME: home,
      UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret",
    });
    expect(split).toEqual({ provider: host.id, modelId: "gemma-4-31b-it-bf16" });
    const written = JSON.parse(readFileSync(join(home, ".pi", "agent", "models.json"), "utf8")) as {
      providers: Record<
        string,
        { baseUrl: string; api: string; apiKey: string; models: Array<{ id: string }> }
      >;
    };
    const row = written.providers[host.id];
    expect(row.baseUrl).toBe(host.baseUrl);
    expect(row.api).toBe("openai-completions");
    expect(row.apiKey).toBe(hostApiKey(host, { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" }));
    expect(row.models.map((m) => m.id)).toEqual(["gemma-4-31b-it-bf16"]);
  });

  it("leaves official pi slugs untouched", () => {
    expect(ensurePiInjectModel("ollama-cloud/glm-5.2", { HOME: scratchHome("murage-pi-cloud-") })).toEqual({
      provider: "ollama-cloud",
      modelId: "glm-5.2",
    });
  });
});

describe("Cloud vs Local catalog access", () => {
  it("Qwen, Hermes, and pi advertise access=custom", () => {
    expect(QwenAgentDriver.metadata.access).toBe("custom");
    expect(HermesAgentDriver.metadata.access).toBe("custom");
    expect(PiDriver.metadata.access).toBe("custom");
  });

  it("Kimi and Droid stay Cloud (subscription catalog + Custom)", () => {
    expect(KimiAgentDriver.metadata.access ?? "subscription").toBe("subscription");
    expect(DroidAgentDriver.metadata.access ?? "subscription").toBe("subscription");
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
