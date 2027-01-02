import { parse as parseYaml } from "yaml";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { fixtureCredentialFingerprint } from "../testing/fixture-dump.ts";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { applyDroidLocalAuthEnv, DroidAgentDriver, ensureDroidInjectModel, removeDroidLocalHost } from "./acp/droid.ts";
import { ensureGrokInjectSlug, GrokAgentDriver, removeGrokLocalHost } from "./acp/grok.ts";
import { applyKimiLocalModelEnv, ensureKimiInjectAlias, KimiAgentDriver, removeKimiLocalHost } from "./acp/kimi.ts";
import { ensureOpenCodeInjectModel } from "./acp/opencode-go.ts";
import { AntigravityDriver } from "./antigravity.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-acp-cli.ts");
const FAKE_AGY = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-agy-cli.ts");
import { recordEvents } from "../testing/events.ts";
import { ensureHermesInjectProvider, removeHermesLocalHost } from "./acp/hermes.ts";
import { ensureQwenInjectModel, removeQwenLocalHost } from "./acp/qwen.ts";
import { ensurePiInjectModel, removePiLocalHost } from "./pi.ts";
import {
  applyClaudeInject,
  applyOpenAIInject,
  codexLocalProviderArgs,
  decodeInjectId,
  encodeInjectId,
  contextWindowsFromPs,
  loadedIdsFromPayloads,
  localHost,
  LOCAL_HOSTS,
  mergeLocalInject,
  resolveInjectId,
} from "./local-inject.ts";
import { BUILT_IN_LOCAL_HOST_IDS, localPickerModel } from "../../shared/local-models.ts";
import { setLocalNameLookupForTests } from "../local-address-guard.ts";
import { configureLocalServerStore } from "../local-servers.ts";
import { applyFluxSurface } from "../flux-routing.ts";
import { applyProviderRoute } from "../provider-routing.ts";

const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) removeTempDirSync(dir);
});

describe("inject ids", () => {
  it("the renderer's list of built-in host ids is exactly LOCAL_HOSTS", () => {
    // shared/local-models.ts cannot import the server module, so the list is
    // copied there and pinned here: a new host added to one must be added to
    // the other, or the picker will call its orphaned pick a cloud model.
    expect([...BUILT_IN_LOCAL_HOST_IDS].sort()).toEqual(LOCAL_HOSTS.map((host) => host.id).sort());
    for (const host of LOCAL_HOSTS) expect(localPickerModel(encodeInjectId(host.id, "m"))).toEqual({ host: host.id, model: "m" });
    expect(localPickerModel("flux::flux-auto")).toBeNull();
  });
  it("round-trips a host and API id", () => {
    expect(decodeInjectId(encodeInjectId("omlx", "GLM-5.2-fp8"))).toEqual({
      host: "omlx",
      model: "GLM-5.2-fp8",
    });
  });

  it("rejects official cloud slugs", () => {
    expect(decodeInjectId("claude-sonnet-5")).toBeNull();
    expect(decodeInjectId("gpt-5.6-sol")).toBeNull();
  });
});

describe("contextWindowsFromPs", () => {
  it("reads Ollama's per-model context_length from /api/ps, keyed by full and base id", () => {
    const windows = contextWindowsFromPs({
      models: [
        { name: "qwen3:8b", model: "qwen3:8b", context_length: 40960 },
        { name: "llama3.2:1b", model: "llama3.2:1b", context_length: 8192 },
        { name: "llama3.2:70b", model: "llama3.2:70b", context_length: 131072 },
        { name: "no-ctx:1b", model: "no-ctx:1b" },
        { name: "bad:1b", model: "bad:1b", context_length: -1 },
      ],
    });
    expect(windows.get("qwen3:8b")).toBe(40960);
    expect(windows.get("qwen3")).toBe(40960);
    expect(windows.get("llama3.2:1b")).toBe(8192);
    expect(windows.get("llama3.2:70b")).toBe(131072);
    expect(windows.get("llama3.2")).toBe(8192);
    expect(windows.has("no-ctx:1b")).toBe(false);
    expect(windows.has("bad:1b")).toBe(false);
  });
  it("tolerates payloads that are not a ps listing", () => {
    expect(contextWindowsFromPs(null).size).toBe(0);
    expect(contextWindowsFromPs({ data: [] }).size).toBe(0);
  });
});

describe("resolveInjectId", () => {
  it("keeps an already-encoded inject id", () => {
    expect(resolveInjectId("unsloth::orcarouter/Qwen3.8-27B-Uncensored-GGUF", [])).toBe(
      "unsloth::orcarouter/Qwen3.8-27B-Uncensored-GGUF",
    );
  });

  it("maps a leftover API id onto the live host:: row", () => {
    expect(
      resolveInjectId("orcarouter/Qwen3.8-27B-Uncensored-GGUF", [
        {
          id: "unsloth::orcarouter/Qwen3.8-27B-Uncensored-GGUF",
          host: "unsloth",
          model: "orcarouter/Qwen3.8-27B-Uncensored-GGUF",
          label: "orcarouter/Qwen3.8-27B-Uncensored-GGUF · Unsloth",
          server: "Unsloth",
        },
      ]),
    ).toBe("unsloth::orcarouter/Qwen3.8-27B-Uncensored-GGUF");
  });

  it("prefers a loaded host when several serve the same API id", () => {
    expect(
      resolveInjectId("GLM-5.2-fp8", [
        { id: "omlx::GLM-5.2-fp8", host: "omlx", model: "GLM-5.2-fp8", label: "GLM-5.2-fp8 · oMLX", server: "oMLX" },
        { id: "lmstudio::GLM-5.2-fp8", host: "lmstudio", model: "GLM-5.2-fp8", label: "GLM-5.2-fp8 · LM Studio", server: "LM Studio", loaded: true },
      ]),
    ).toBe("lmstudio::GLM-5.2-fp8");
  });
});

describe("loadedIdsFromPayloads", () => {
  const omlx = LOCAL_HOSTS.find((host) => host.id === "omlx")!;
  const ollama = LOCAL_HOSTS.find((host) => host.id === "ollama")!;
  const lmstudio = LOCAL_HOSTS.find((host) => host.id === "lmstudio")!;

  it("uses oMLX /health default_model when no per-model loaded flags exist", () => {
    const loaded = loadedIdsFromPayloads(
      omlx,
      { data: [{ id: "gemma-4-31b-it-bf16" }, { id: "GLM-5.2-fp8" }] },
      { default_model: "gemma-4-31b-it-bf16", engine_pool: { loaded_count: 1 } },
    );
    expect([...loaded]).toEqual(["gemma-4-31b-it-bf16"]);
  });

  it("pins every oMLX /v1/models/status loaded row, not the default_model", () => {
    const loaded = loadedIdsFromPayloads(
      omlx,
      {
        data: [
          { id: "Qwen3.8-27B-Abliterated-MLX-BF16" },
          { id: "gemma-4-31b-it-bf16" },
          { id: "GLM-5.2-fp8" },
        ],
      },
      {
        default_model: "Qwen3.8-27B-Abliterated-MLX-BF16",
        loaded_count: 2,
        models: [
          { id: "Qwen3.8-27B-Abliterated-MLX-BF16", loaded: false },
          { id: "gemma-4-31b-it-bf16", loaded: true },
          { id: "GLM-5.2-fp8", loaded: true },
        ],
      },
    );
    expect([...loaded].sort()).toEqual(["GLM-5.2-fp8", "gemma-4-31b-it-bf16"]);
  });

  it("uses Ollama /api/ps running models", () => {
    const loaded = loadedIdsFromPayloads(
      ollama,
      { data: [{ id: "llama3.2:latest" }, { id: "mistral:latest" }] },
      { models: [{ name: "llama3.2:latest", size: 1 }] },
    );
    expect([...loaded]).toEqual(["llama3.2:latest"]);
  });

  it("pins the catalog id when /api/ps reports a tagged name", () => {
    const loaded = loadedIdsFromPayloads(
      ollama,
      { data: [{ id: "llama3.2" }, { id: "mistral" }] },
      { models: [{ name: "llama3.2:latest", size: 1 }] },
    );
    expect(loaded.has("llama3.2")).toBe(true);
    expect(loaded.has("llama3.2:latest")).toBe(true);
  });

  it("uses LM Studio state=loaded and skips not-loaded", () => {
    const loaded = loadedIdsFromPayloads(
      lmstudio,
      { data: [{ id: "qwen" }, { id: "other" }] },
      { data: [{ id: "qwen", state: "loaded" }, { id: "other", state: "not-loaded" }] },
    );
    expect([...loaded]).toEqual(["qwen"]);
  });

  it("does not pin a default_model that is not in the catalog", () => {
    const loaded = loadedIdsFromPayloads(
      omlx,
      { data: [{ id: "gemma-4-31b-it-bf16" }] },
      { default_model: "someone-elses-model" },
    );
    expect(loaded.size).toBe(0);
  });
});

describe("mergeLocalInject", () => {
  it("marks oMLX /v1/models/status loaded rows, not the default_model", async () => {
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
        return new Response("nope", { status: 500 });
      },
    );
    expect(catalog.options.find((option) => option.id === "omlx::gemma-4-31b-it-bf16")).toMatchObject({
      custom: true,
      loaded: true,
    });
    expect(catalog.options.find((option) => option.id === "omlx::GLM-5.2-fp8")).toMatchObject({
      custom: true,
      loaded: true,
    });
    expect(catalog.options.find((option) => option.id === "omlx::Qwen3.8-27B-Abliterated-MLX-BF16")?.loaded).toBeUndefined();
  });

  it("appends live host models as custom without touching official rows", async () => {
    const catalog = await mergeLocalInject(
      { default: "claude-sonnet-5", options: [{ id: "claude-sonnet-5", label: "Claude Sonnet 5" }] },
      { VITEST: "true", MURAGE_PROBE_LOCAL_INJECT: "1" },
      async (url) => {
        if (String(url).includes(":8080")) {
          return new Response(JSON.stringify({ data: [{ id: "GLM-5.2-fp8" }, { id: "nomic-embed" }] }), { status: 200 });
        }
        return new Response("nope", { status: 500 });
      },
    );
    expect(catalog.options[0]).toEqual({ id: "claude-sonnet-5", label: "Claude Sonnet 5" });
    expect(catalog.options.some((option) => option.id === "omlx::GLM-5.2-fp8" && option.custom)).toBe(true);
    expect(catalog.options.some((option) => option.id.includes("nomic"))).toBe(false);
  });

  it("drops a leftover custom API id that a live inject already covers", async () => {
    const catalog = await mergeLocalInject(
      {
        default: "claude-sonnet-5",
        options: [
          { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
          { id: "orcarouter/Qwen3.8-27B-Uncensored-GGUF", label: "orcarouter/Qwen3.8-27B-Uncensored-GGUF", custom: true },
        ],
      },
      { VITEST: "true", MURAGE_PROBE_LOCAL_INJECT: "1" },
      async (url) => {
        if (String(url).includes(":8888")) {
          return new Response(JSON.stringify({ data: [{ id: "orcarouter/Qwen3.8-27B-Uncensored-GGUF" }] }), { status: 200 });
        }
        return new Response("nope", { status: 500 });
      },
    );
    expect(catalog.options.some((option) => option.id === "orcarouter/Qwen3.8-27B-Uncensored-GGUF")).toBe(false);
    expect(catalog.options.some((option) => option.id === "unsloth::orcarouter/Qwen3.8-27B-Uncensored-GGUF" && option.custom)).toBe(
      true,
    );
  });
});

describe("applyOpenAIInject", () => {
  it("points an OpenAI-compatible CLI at the local host", () => {
    const env: Record<string, string | undefined> = {};
    const applied = applyOpenAIInject(env, "omlx::MiniMax-M3-4bit");
    expect(applied).toEqual({ model: "MiniMax-M3-4bit", injected: true });
    expect(env.OPENAI_BASE_URL).toBe("http://127.0.0.1:8080/v1");
    expect(env.OPENAI_API_KEY).toBe("omlx");
  });
});

describe("applyClaudeInject", () => {
  it("points Claude at the local host instead of Anthropic", () => {
    const env: Record<string, string | undefined> = {};
    const applied = applyClaudeInject(env, "omlx::MiniMax-M3-4bit");
    expect(applied).toEqual({ model: "MiniMax-M3-4bit", injected: true });
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8080");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("omlx");
    expect(env.ANTHROPIC_MODEL).toBe("MiniMax-M3-4bit");
  });
});

describe("codexLocalProviderArgs", () => {
  it("configures custom providers through env keys without putting credentials on argv", async () => {
    const env: Record<string, string | undefined> = { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" };
    const args = await codexLocalProviderArgs(env, "unsloth::local-model");
    const rendered = JSON.stringify(args);
    expect(rendered).toContain("model_providers.unsloth.base_url");
    expect(rendered).toContain("MURAGE_LOCAL_UNSLOTH_API_KEY");
    expect(rendered).not.toContain("unsloth-secret");
    expect(rendered).not.toContain("model_providers.ollama.base_url");
    expect(rendered).not.toContain("model_providers.lmstudio.base_url");
    expect(env.MURAGE_LOCAL_UNSLOTH_API_KEY).toBe("unsloth-secret");
  });
});

describe("ensureGrokInjectSlug", () => {
  it("writes a config block the first time and reuses it after", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-grok-inject-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".grok"), { recursive: true });
    writeFileSync(join(home, ".grok", "config.toml"), "[cli]\nchannel = \"alpha\"\n");
    const first = ensureGrokInjectSlug("omlx::GLM-5.2-fp8", { HOME: home });
    const again = ensureGrokInjectSlug("omlx::GLM-5.2-fp8", { HOME: home });
    expect(first).toBe(again);
    const text = readFileSync(join(home, ".grok", "config.toml"), "utf8");
    expect(text).toContain(`model = "GLM-5.2-fp8"`);
    expect(text).toContain(`base_url = "http://127.0.0.1:8080/v1"`);
  });

  it("writes the resolved Unsloth credential instead of a placeholder", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-grok-unsloth-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".grok"), { recursive: true });
    ensureGrokInjectSlug("unsloth::local-model", {
      HOME: home,
      UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret",
    });
    const text = readFileSync(join(home, ".grok", "config.toml"), "utf8");
    expect(text).toContain(`api_key = "unsloth-secret"`);
  });

  it("puts the resolved oMLX slug after agent on the Grok child argv", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-grok-argv-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".grok"), { recursive: true });
    const dump = join(home, "dump.json");
    const instance = await GrokAgentDriver.create({
      instanceId: "grok-omlx-argv",
      displayName: "Grok",
      environment: { HOME: home, FAKE_ACP_DUMP: dump },
      enabled: true,
      config: { cli: FAKE_ACP, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
        threadId: "t-omlx",
        text: "hi",
        model: "omlx::GLM-5.2-fp8",
      });
      await recorder.until((e) => e.type === "turn.completed");
      const argv = JSON.parse(readFileSync(dump, "utf8")).argv as string[];
      const agent = argv.indexOf("agent");
      const modelFlag = argv.indexOf("-m");
      expect(agent).toBeGreaterThan(-1);
      expect(modelFlag).toBeGreaterThan(agent);
      expect(argv.indexOf("stdio")).toBeGreaterThan(modelFlag);
      expect(argv[modelFlag + 1]).toBe("omlx-glm-5.2-fp8");
      const configCalls = JSON.parse(readFileSync(`${dump}.config.json`, "utf8")) as Array<{
        method: string;
        params: { modelId?: string };
      }>;
      expect(configCalls).toContainEqual({
        method: "session/set_model",
        params: { sessionId: "fake-acp-session", modelId: "omlx-glm-5.2-fp8" },
      });
      expect(readFileSync(join(home, ".grok", "config.toml"), "utf8")).toContain(`model = "GLM-5.2-fp8"`);
    } finally {
      await instance.dispose();
    }
  });
});

describe("ensureKimiInjectAlias", () => {
  it("writes an openai_legacy provider and model alias without touching hooks", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-inject-"));
    scratchDirs.push(home);
    const root = join(home, ".kimi-code");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "config.toml"), "# keep me\n[[hooks]]\nevent = \"Stop\"\n");
    const first = ensureKimiInjectAlias("omlx::GLM-5.2-fp8", { HOME: home });
    const again = ensureKimiInjectAlias("omlx::GLM-5.2-fp8", { HOME: home });
    expect(first).toBe("omlx/GLM-5.2-fp8");
    expect(again).toBe(first);
    const text = readFileSync(join(root, "config.toml"), "utf8");
    expect(text).toContain("[[hooks]]");
    expect(text.match(/\[providers\.omlx\]/g)?.length).toBe(1);
    expect(text).toContain(`base_url = "http://127.0.0.1:8080/v1"`);
    expect(text).toContain(`model = "GLM-5.2-fp8"`);
    expect(text).toContain(`protocol = "openai"`);
    expect(text).toContain(`max_context_size = 262144`);
  });

  // An existing table with no matching write must stay byte-for-byte intact.
  function pickAlongside(home: string) {
    const read = () => readFileSync(join(home, ".kimi-code/config.toml"), "utf8");
    const before = read();
    const pick = () => ensureKimiInjectAlias("omlx::GLM-5.2-fp8", { HOME: home });
    expect(pick()).toBe("omlx-2/GLM-5.2-fp8");
    const after = read();
    expect(pick()).toBe("omlx-2/GLM-5.2-fp8");
    expect(read()).toBe(after);
    const text = after.slice(0, before.length), added = after.slice(before.length);
    expect(text).toBe(before);
    expect(added.match(/^\[models\..+\]$/gm)).toEqual(['[models."omlx-2/GLM-5.2-fp8"]']);
    expect(added).toContain('provider = "omlx-2"');
    expect(added).toContain('model = "GLM-5.2-fp8"');
    expect(added.match(/^protocol = .+$/gm)).toEqual(['protocol = "openai"']);
    expect(added.match(/^max_context_size = .+$/gm)).toEqual(["max_context_size = 262144"]);
    return { text, added };
  }

  it("adds protocol and context size beside the existing alias and leaves user keys", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-patch-"));
    scratchDirs.push(home);
    const root = join(home, ".kimi-code");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "config.toml"),
      [
        "[[hooks]]",
        'event = "Stop"',
        "",
        "[providers.omlx]",
        'type = "openai_legacy"',
        'base_url = "http://127.0.0.1:8080/v1"',
        'api_key = "omlx"',
        "",
        '[models."omlx/GLM-5.2-fp8"]',
        'provider = "omlx"',
        'model = "GLM-5.2-fp8"',
        'display_name = "keep me"',
        "",
      ].join("\n"),
    );
    const { text, added } = pickAlongside(home);
    expect(text).toContain("[[hooks]]");
    expect(text).toContain('display_name = "keep me"');
    expect(text).toContain('provider = "omlx"');
    expect(text).toContain('model = "GLM-5.2-fp8"');
    expect(added.match(/protocol = "openai"/g)?.length).toBe(1);
    expect(added.match(/max_context_size = 262144/g)?.length).toBe(1);
  });

  it("does not overwrite a user's protocol or context size", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-keep-"));
    scratchDirs.push(home);
    const root = join(home, ".kimi-code");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "config.toml"),
      [
        '[models."omlx/GLM-5.2-fp8"]',
        'provider = "omlx"',
        'model = "GLM-5.2-fp8"',
        'protocol = "openai_responses"',
        "max_context_size = 8192",
        "",
      ].join("\n"),
    );
    const { text } = pickAlongside(home);
    expect(text).toContain('protocol = "openai_responses"');
    expect(text).toContain("max_context_size = 8192");
    expect(text).not.toContain('protocol = "openai"');
    expect(text).not.toContain("max_context_size = 262144");
  });

  it("treats a quoted protocol key as already set and does not duplicate it", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-quoted-"));
    scratchDirs.push(home);
    const root = join(home, ".kimi-code");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "config.toml"),
      [
        '[models."omlx/GLM-5.2-fp8"]',
        'provider = "omlx"',
        'model = "GLM-5.2-fp8"',
        '"protocol" = "openai"',
        "",
      ].join("\n"),
    );
    const { text, added } = pickAlongside(home);
    expect(text.match(/protocol/g)?.length).toBe(1);
    expect(added).toContain("max_context_size = 262144");
  });

  it("finds a heading with a trailing comment and does not duplicate its id", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-heading-"));
    scratchDirs.push(home);
    const root = join(home, ".kimi-code");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "config.toml"),
      ['[models."omlx/GLM-5.2-fp8"] # keep', 'provider = "omlx"', 'model = "GLM-5.2-fp8"', ""].join("\n"),
    );
    const { text, added } = pickAlongside(home);
    expect(text.match(/\[models\./g)?.length).toBe(1);
    expect(text).toContain("# keep");
    expect(added).toContain('protocol = "openai"');
  });

  it("does not hide a model table behind an apostrophe in a preceding comment", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-apos-"));
    scratchDirs.push(home);
    const root = join(home, ".kimi-code");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "config.toml"),
      [
        "# user's setting",
        '[models."omlx/GLM-5.2-fp8"]',
        'provider = "omlx"',
        'model = "GLM-5.2-fp8"',
        "",
      ].join("\n"),
    );
    const { text, added } = pickAlongside(home);
    expect(text.match(/\[models\./g)?.length).toBe(1);
    expect(text).toContain("# user's setting");
    expect(added).toContain('protocol = "openai"');
    expect(added).toContain("max_context_size = 262144");
  });

  it("stops a model table before a following array-of-tables heading", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-aot-"));
    scratchDirs.push(home);
    const root = join(home, ".kimi-code");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "config.toml"),
      [
        '[models."omlx/GLM-5.2-fp8"]',
        'provider = "omlx"',
        'model = "GLM-5.2-fp8"',
        "",
        "[[hooks]]",
        'event = "Stop"',
        "",
      ].join("\n"),
    );
    const { text, added } = pickAlongside(home);
    expect(text).not.toContain('protocol = "openai"');
    expect(text).not.toContain("max_context_size = 262144");
    expect(added).toContain('protocol = "openai"');
    expect(added).toContain("max_context_size = 262144");
    expect(text).toMatch(/\[\[hooks\]\]\s*event = "Stop"/);
  });

  it("treats a unicode-escaped model key as the same table as the literal alias", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-unicode-"));
    scratchDirs.push(home);
    const root = join(home, ".kimi-code");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "config.toml"),
      ['[models."omlx/GLM-\\u0035.2-fp8"]', 'provider = "omlx"', 'model = "GLM-5.2-fp8"', ""].join("\n"),
    );
    const { text, added } = pickAlongside(home);
    expect(text.match(/\[models\./g)?.length).toBe(1);
    expect(text).toContain("GLM-\\u0035.2-fp8");
    expect(added).toContain('protocol = "openai"');
    expect(added).toContain("max_context_size = 262144");
  });

  it("does not treat a malformed escape as a canonical alias", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-badesc-"));
    scratchDirs.push(home);
    const root = join(home, ".kimi-code");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "config.toml"),
      ['[models."omlx/GLM-\\q.2-fp8"]', 'provider = "omlx"', 'model = "nope"', ""].join("\n"),
    );
    ensureKimiInjectAlias("omlx::GLM-5.2-fp8", { HOME: home });
    const text = readFileSync(join(root, "config.toml"), "utf8");
    expect(text).toContain("GLM-\\q.2-fp8");
    expect(text).toContain('model = "nope"');
    expect(text.match(/\[models\./g)?.length).toBe(2);
    expect(text).toContain('model = "GLM-5.2-fp8"');
    expect(text).toContain('protocol = "openai"');
  });

  it("treats whitespace around dotted heading keys as the same table", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-dots-"));
    scratchDirs.push(home);
    const root = join(home, ".kimi-code");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "config.toml"),
      ['[models . "omlx/GLM-5.2-fp8"]', 'provider = "omlx"', 'model = "GLM-5.2-fp8"', ""].join("\n"),
    );
    const { text, added } = pickAlongside(home);
    expect(text.match(/\[models/g)?.length).toBe(1);
    expect(added).toContain('protocol = "openai"');
    expect(added).toContain("max_context_size = 262144");
  });

  it("does not treat a triple-quote inside a single-line string as multiline", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-squote-"));
    scratchDirs.push(home);
    const root = join(home, ".kimi-code");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "config.toml"),
      [
        '[models."omlx/GLM-5.2-fp8"]',
        'provider = "omlx"',
        'model = "GLM-5.2-fp8"',
        `note = '"""'`,
        'protocol = "openai"',
        "",
      ].join("\n"),
    );
    const { text, added } = pickAlongside(home);
    expect(text.match(/protocol = "openai"/g)?.length).toBe(1);
    expect(added).toContain("max_context_size = 262144");
  });

  it("does not treat a triple-quote inside a comment as multiline", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-hash-"));
    scratchDirs.push(home);
    const root = join(home, ".kimi-code");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "config.toml"),
      [
        '[models."omlx/GLM-5.2-fp8"]',
        'provider = "omlx"',
        'model = "GLM-5.2-fp8"',
        'note = "x" # """',
        'protocol = "openai"',
        "",
      ].join("\n"),
    );
    const { text, added } = pickAlongside(home);
    expect(text.match(/protocol = "openai"/g)?.length).toBe(1);
    expect(added).toContain("max_context_size = 262144");
  });

  it("does not treat a bracket line inside a multiline string as a table", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-ml-"));
    scratchDirs.push(home);
    const root = join(home, ".kimi-code");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "config.toml"),
      [
        '[models."omlx/GLM-5.2-fp8"]',
        'provider = "omlx"',
        'model = "GLM-5.2-fp8"',
        'notes = """',
        "[providers.evil]",
        'protocol = "skip"',
        '"""',
        "",
      ].join("\n"),
    );
    const { text, added } = pickAlongside(home);
    expect(text).toContain('protocol = "skip"');
    expect(added).toContain('protocol = "openai"');
    const notesOpen = text.indexOf('"""', text.indexOf("notes"));
    const notesClose = text.indexOf('"""', notesOpen + 3);
    const protocolAt = (text + added).indexOf('protocol = "openai"');
    expect(protocolAt).toBeGreaterThan(notesClose);
    expect(added).toContain("[providers.omlx-2]");
    expect(text).toContain("[providers.evil]");
  });

  it("treats USERPROFILE as the same home for credentials and config", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-userprofile-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".kimi-code", "credentials"), { recursive: true });
    // L9 Kimi design, root/shape contract: a held hint needs a nonblank token.
    writeFileSync(join(home, ".kimi-code", "credentials", "kimi-code.json"), JSON.stringify({ access_token: "userprofile-fixture-token" }));
    const instance = await KimiAgentDriver.create({
      instanceId: "kimi-userprofile",
      displayName: "Kimi",
      environment: { HOME: "", USERPROFILE: home },
      enabled: true,
      config: { cli: FAKE_ACP, fullAuto: false },
    });
    try {
      const snap = await instance.snapshot();
      expect(snap.state).toBe("available");
      expect(snap.authenticated).toBe(true);
      expect(ensureKimiInjectAlias("omlx::GLM-5.2-fp8", { HOME: undefined, USERPROFILE: home })).toBe("omlx/GLM-5.2-fp8");
      expect(readFileSync(join(home, ".kimi-code", "config.toml"), "utf8")).toContain("[providers.omlx]");
    } finally {
      await instance.dispose();
    }
  });
});

describe("applyKimiLocalModelEnv", () => {
  it("overlays an OpenAI-compatible default for a local inject pick", () => {
    const env: Record<string, string | undefined> = {};
    applyKimiLocalModelEnv(env, "ollama::ornith:35b-bf16");
    expect(env).toMatchObject({
      KIMI_MODEL_NAME: "ornith:35b-bf16",
      KIMI_MODEL_API_KEY: "ollama",
      KIMI_MODEL_BASE_URL: "http://127.0.0.1:11434/v1",
      KIMI_MODEL_PROVIDER_TYPE: "openai",
    });
  });

  it("leaves subscription slugs and already-resolved aliases alone", () => {
    const env: Record<string, string | undefined> = { KIMI_MODEL_NAME: "keep-me" };
    applyKimiLocalModelEnv(env, "kimi-code/k3");
    applyKimiLocalModelEnv(env, "ollama/ornith:35b-bf16");
    applyKimiLocalModelEnv(env, undefined);
    expect(env.KIMI_MODEL_NAME).toBe("keep-me");
    expect(env.KIMI_MODEL_API_KEY).toBeUndefined();
  });

  it("reads the Unsloth token from the turn env", () => {
    const env: Record<string, string | undefined> = { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" };
    applyKimiLocalModelEnv(env, "unsloth::qwen3-coder");
    expect(env.KIMI_MODEL_API_KEY).toBe("unsloth-secret");
    expect(env.KIMI_MODEL_BASE_URL).toBe("http://127.0.0.1:8888/v1");
  });

  it("puts the overlay on the Kimi child only for a local inject pick", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-kimi-overlay-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".kimi-code"), { recursive: true });
    const dump = join(home, "dump.json");
    const instance = await KimiAgentDriver.create({
      instanceId: "kimi-overlay",
      displayName: "Kimi",
      environment: { HOME: home, FAKE_ACP_DUMP: dump, KIMI_MODEL_NAME: "from-shell" },
      enabled: true,
      config: { cli: FAKE_ACP, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
        threadId: "t-inject",
        text: "hi",
        model: "ollama::ornith:35b-bf16",
      });
      await recorder.until((e) => e.type === "turn.completed");
      const injectDump = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
      expect(injectDump.env).toMatchObject({
        KIMI_MODEL_NAME: "ornith:35b-bf16",
        KIMI_MODEL_API_KEY: fixtureCredentialFingerprint("ollama"),
        KIMI_MODEL_BASE_URL: "http://127.0.0.1:11434/v1",
        KIMI_MODEL_PROVIDER_TYPE: "openai",
      });

      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
        threadId: "t-cloud",
        text: "hi",
        model: "kimi-code/k3",
      });
      await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-cloud");
      const cloudDump = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
      expect(cloudDump.env.KIMI_MODEL_NAME).toBeUndefined();
    } finally {
      await instance.dispose();
    }
  });
});

describe("ensureDroidInjectModel", () => {
  it("upserts a generic-chat-completion BYOK row and reuses it", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-droid-inject-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".factory"), { recursive: true });
    writeFileSync(join(home, ".factory", "settings.json"), JSON.stringify({ hooks: { Stop: [] } }));
    const first = ensureDroidInjectModel("omlx::MiniMax-M3-4bit", { HOME: home });
    const again = ensureDroidInjectModel("omlx::MiniMax-M3-4bit", { HOME: home });
    expect(first).toBe("custom:murage-omlx-MiniMax-M3-4bit");
    expect(again).toBe(first);
    const settings = JSON.parse(readFileSync(join(home, ".factory", "settings.json"), "utf8")) as {
      hooks: unknown;
      customModels: Array<{ id: string; model: string; baseUrl: string; provider: string }>;
    };
    expect(settings.hooks).toEqual({ Stop: [] });
    expect(settings.customModels).toHaveLength(1);
    expect(settings.customModels[0]).toMatchObject({
      id: first,
      model: "MiniMax-M3-4bit",
      baseUrl: "http://127.0.0.1:8080/v1",
      provider: "generic-chat-completion-api",
    });
  });

  it("persists a generated id beside a matching customModels row that has none", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-droid-inject-noid-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".factory"), { recursive: true });
    writeFileSync(
      join(home, ".factory", "settings.json"),
      JSON.stringify({
        customModels: [{ model: "MiniMax-M3-4bit", baseUrl: "http://127.0.0.1:8080/v1", displayName: "local" }],
      }),
    );
    const id = ensureDroidInjectModel("omlx::MiniMax-M3-4bit", { HOME: home });
    const settings = JSON.parse(readFileSync(join(home, ".factory", "settings.json"), "utf8")) as {
      customModels: Array<{ id?: string; model: string }>;
    };
    expect(id).toBe("custom:murage-omlx-MiniMax-M3-4bit");
    expect(settings.customModels).toHaveLength(2);
    expect(settings.customModels[0]).toStrictEqual({ model: "MiniMax-M3-4bit", baseUrl: "http://127.0.0.1:8080/v1", displayName: "local" });
    expect(settings.customModels[1]?.id).toBe(id);
  });
});

describe("applyDroidLocalAuthEnv", () => {
  it("fills a placeholder Factory key only for a local inject pick", () => {
    const env: Record<string, string | undefined> = {};
    applyDroidLocalAuthEnv(env, "ollama::ornith:35b-bf16");
    expect(env.FACTORY_API_KEY).toBe("murage-local");
    applyDroidLocalAuthEnv(env, "ollama::ornith:35b-bf16");
    expect(env.FACTORY_API_KEY).toBe("murage-local");
  });

  it("leaves a real Factory key and cloud slugs alone", () => {
    const kept: Record<string, string | undefined> = { FACTORY_API_KEY: "fk-real" };
    applyDroidLocalAuthEnv(kept, "ollama::ornith:35b-bf16");
    expect(kept.FACTORY_API_KEY).toBe("fk-real");
    const cloud: Record<string, string | undefined> = {};
    applyDroidLocalAuthEnv(cloud, "claude-opus-5");
    applyDroidLocalAuthEnv(cloud, undefined);
    expect(cloud.FACTORY_API_KEY).toBeUndefined();
  });

  it("does not invent a Factory key when a Droid auth file already exists", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-droid-authfile-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".factory"), { recursive: true });
    writeFileSync(join(home, ".factory", "auth.v2.file"), "signed-in");
    const env: Record<string, string | undefined> = { FACTORY_HOME_OVERRIDE: home };
    applyDroidLocalAuthEnv(env, "ollama::ornith:35b-bf16");
    expect(env).toEqual({ FACTORY_HOME_OVERRIDE: home });
  });

  it("puts the placeholder on the Droid child only for a local inject pick", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-droid-overlay-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".factory"), { recursive: true });
    const dump = join(home, "dump.json");
    const instance = await DroidAgentDriver.create({
      instanceId: "droid-overlay",
      displayName: "Droid",
      environment: { HOME: home, FACTORY_HOME_OVERRIDE: home, FAKE_ACP_DUMP: dump, FACTORY_API_KEY: "" },
      enabled: true,
      config: { cli: FAKE_ACP, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
        threadId: "t-inject",
        text: "hi",
        model: "ollama::ornith:35b-bf16",
      });
      await recorder.until((e) => e.type === "turn.completed");
      expect(JSON.parse(readFileSync(dump, "utf8")).env.FACTORY_API_KEY).toBe(fixtureCredentialFingerprint("murage-local"));

      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
        threadId: "t-cloud",
        text: "hi",
        model: "claude-opus-5",
      });
      await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-cloud");
      expect(JSON.parse(readFileSync(dump, "utf8")).env.FACTORY_API_KEY).not.toBe(
        fixtureCredentialFingerprint("murage-local"),
      );
    } finally {
      await instance.dispose();
    }
  });
});

describe("ensureOpenCodeInjectModel", () => {
  it("selects a host provider without changing existing models in opencode.json", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-opencode-inject-"));
    scratchDirs.push(home);
    const dir = join(home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "opencode.json"),
      JSON.stringify({
        provider: {
          omlx: {
            npm: "@ai-sdk/openai-compatible",
            name: "oMLX",
            options: { baseURL: "http://127.0.0.1:8080/v1" },
            models: { "already-there": { name: "Keep me" } },
          },
        },
      }),
    );
    const before = readFileSync(join(dir, "opencode.json"), "utf8");
    const turn = { HOME: home, OPENCODE_CONFIG_CONTENT: "{}" };
    const native = ensureOpenCodeInjectModel("omlx::GLM-5.2-fp8", turn);
    expect(native).toBe("omlx-2/GLM-5.2-fp8");
    expect(readFileSync(join(dir, "opencode.json"), "utf8")).toBe(before);
    const config = JSON.parse(readFileSync(join(dir, "opencode.json"), "utf8")) as {
      provider: { omlx: { models: Record<string, { name: string }>; options: { baseURL: string } } };
    };
    expect(config.provider.omlx.models["already-there"]).toEqual({ name: "Keep me" });
    const selected = JSON.parse(turn.OPENCODE_CONFIG_CONTENT).provider["omlx-2"];
    expect(selected.models["GLM-5.2-fp8"]).toStrictEqual({ name: "GLM-5.2-fp8 (oMLX)" });
    expect(selected.options.baseURL).toBe("http://127.0.0.1:8080/v1");
    expect(config.provider.omlx.options.baseURL).toBe("http://127.0.0.1:8080/v1");
  });

  // 0.1.52 A8 reverses the old "injects into a default object when
  // opencode.json is malformed" behaviour: an existing file Murage cannot
  // parse is refused and keeps its bytes instead of being replaced.
  const openCodeHome = (prefix: string) => {
    const home = mkdtempSync(join(tmpdir(), prefix));
    scratchDirs.push(home);
    const dir = join(home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    return { home, path: join(dir, "opencode.json") };
  };
  const openCodeDisplay = join("~", ".config", "opencode", "opencode.json");

  it("refuses a malformed opencode.json and leaves its bytes unchanged", () => {
    const { home, path } = openCodeHome("murage-opencode-bad-json-");
    writeFileSync(path, "{not-json");
    expect(() => ensureOpenCodeInjectModel("omlx::GLM-5.2-fp8", { HOME: home })).toThrow(
      `${openCodeDisplay} is not valid JSON, so Murage left it unchanged. Fix or move the file, then try again.`,
    );
    expect(readFileSync(path, "utf8")).toBe("{not-json");
  });

  it("refuses a commented opencode.json OpenCode itself accepts instead of stripping its comments", () => {
    const { home, path } = openCodeHome("murage-opencode-jsonc-");
    const commented = '{\n  // my providers\n  "$schema": "https://opencode.ai/config.json",\n  "theme": "dark",\n}\n';
    writeFileSync(path, commented);
    expect(() => ensureOpenCodeInjectModel("omlx::GLM-5.2-fp8", { HOME: home })).toThrow(
      `${openCodeDisplay} has comments or trailing commas Murage can't keep, so it was left unchanged.`,
    );
    expect(readFileSync(path, "utf8")).toBe(commented);
  });

  it("refuses an unreadable opencode.json instead of treating it as missing", () => {
    const { home, path } = openCodeHome("murage-opencode-unreadable-");
    mkdirSync(path);
    expect(() => ensureOpenCodeInjectModel("omlx::GLM-5.2-fp8", { HOME: home })).toThrow("and left it unchanged. Check that it is a file you can read");
    expect(statSync(path).isDirectory()).toBe(true);
  });

  it("refuses a non-object provider entry instead of replacing it", () => {
    const { home, path } = openCodeHome("murage-opencode-bad-provider-");
    const original = JSON.stringify({ provider: ["hand-written"] });
    writeFileSync(path, original);
    expect(() => ensureOpenCodeInjectModel("omlx::GLM-5.2-fp8", { HOME: home })).toThrow(
      'refusing to write: opencode.json "provider" is not an object',
    );
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it("keeps unknown top-level keys and creates an absent file", () => {
    const { home, path } = openCodeHome("murage-opencode-unknown-keys-");
    writeFileSync(path, JSON.stringify({ theme: "dark", futureKey: { keep: true } }, null, 2));
    expect(ensureOpenCodeInjectModel("omlx::GLM-5.2-fp8", { HOME: home })).toBe("omlx/GLM-5.2-fp8");
    const kept = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect(kept).toMatchObject({ theme: "dark", futureKey: { keep: true } });

    const fresh = mkdtempSync(join(tmpdir(), "murage-opencode-absent-"));
    scratchDirs.push(fresh);
    expect(ensureOpenCodeInjectModel("omlx::GLM-5.2-fp8", { HOME: fresh })).toBe("omlx/GLM-5.2-fp8");
    const created = JSON.parse(readFileSync(join(fresh, ".config", "opencode", "opencode.json"), "utf8")) as {
      provider: { omlx: { models: Record<string, unknown> } };
    };
    expect(created.provider.omlx.models["GLM-5.2-fp8"]).toBeTruthy();
  });
});

describe("ensureHermesInjectProvider", () => {
  it("writes a named custom provider and returns the ACP model id", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-hermes-inject-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".hermes"), { recursive: true });
    writeFileSync(join(home, ".hermes", "config.yaml"), "model:\n  provider: auto\n  base_url: https://openrouter.ai/api/v1\n");
    const native = ensureHermesInjectProvider("omlx::gemma-4-31b-it-bf16", { HOME: home });
    expect(native).toBe("custom:omlx:gemma-4-31b-it-bf16");
    const again = ensureHermesInjectProvider("omlx::gemma-4-31b-it-bf16", { HOME: home });
    expect(again).toBe(native);
    const text = readFileSync(join(home, ".hermes", "config.yaml"), "utf8");
    expect(text).toContain("provider: auto");
    expect(text).toContain("https://openrouter.ai/api/v1");
    expect(text.match(/^  omlx:$/gm)?.length).toBe(1);
    expect(text).toContain("base_url: http://127.0.0.1:8080/v1");
    expect(text).toContain("api_key: omlx");
  });

  it("keeps the existing provider at its original level", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-hermes-level-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".hermes"));
    const path = join(home, ".hermes", "config.yaml");
    const original = "providers:\n    omlx:\n        base_url: http://old\n        api_key: personal\n";
    writeFileSync(path, original);
    const selected = ensureHermesInjectProvider("omlx::mock", { HOME: home });
    const parsed = parseYaml(readFileSync(path, "utf8"));
    expect(parsed.providers.omlx).toStrictEqual({ base_url: "http://old", api_key: "personal" });
    expect(selected).toBe("custom:omlx-2:mock");
    expect(parsed.providers["omlx-2"].base_url).toBe("http://127.0.0.1:8080/v1");
    expect(removeHermesLocalHost({ id: "omlx" } as Parameters<typeof removeHermesLocalHost>[0], { HOME: home })).toBe("removed");
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it.each([
    ["an entry of the owner's", "model:\r\n  provider: auto\r\nproviders:\r\n  other:\r\n    base_url: http://other\r\n", ""],
    ["an empty section", "providers:\r\nmodel:\r\n  provider: auto\r\n", ""],
    ["no section", "model:\r\n  provider: auto\r\n", "providers:\r\n"],
  ])("takes its key back out of a file with CRLF line ends and %s", (_name, original, left) => {
    const home = mkdtempSync(join(tmpdir(), "murage-hermes-crlf-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".hermes"));
    const path = join(home, ".hermes", "config.yaml");
    writeFileSync(path, original);
    expect(ensureHermesInjectProvider("omlx::mock", { HOME: home })).toBe("custom:omlx:mock");
    const written = readFileSync(path, "utf8");
    expect(parseYaml(written).providers.omlx).toStrictEqual({ base_url: "http://127.0.0.1:8080/v1", api_key: "omlx" });
    expect(ensureHermesInjectProvider("omlx::mock", { HOME: home })).toBe("custom:omlx:mock");
    expect(removeHermesLocalHost({ id: "omlx" } as Parameters<typeof removeHermesLocalHost>[0], { HOME: home })).toBe("removed");
    expect(readFileSync(path, "utf8")).toBe(original + left);
    expect(written.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
  });

  it("preserves the nested provider block without leaving orphan YAML lines", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-hermes-nested-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".hermes"), { recursive: true });
    writeFileSync(
      join(home, ".hermes", "config.yaml"),
      [
        "providers:",
        "  omlx:",
        "    base_url: http://old",
        "    extras:",
        "      nested: keep-sibling-not-this",
        "    api_key: old",
        "  other:",
        "    base_url: http://other",
        "",
      ].join("\n"),
    );
    const original = readFileSync(join(home, ".hermes", "config.yaml"), "utf8");
    expect(ensureHermesInjectProvider("omlx::gemma-4-31b-it-bf16", { HOME: home })).toBe("custom:omlx-2:gemma-4-31b-it-bf16");
    const text = readFileSync(join(home, ".hermes", "config.yaml"), "utf8");
    expect(text.endsWith(original.slice("providers:\n".length))).toBe(true);
    expect(text).toContain("  other:\n    base_url: http://other");
    expect(text).toContain("base_url: http://127.0.0.1:8080/v1");
    expect(text).toContain("nested: keep-sibling-not-this");
    expect(text).toContain("http://old");
    expect(text.match(/^  omlx:$/gm)?.length).toBe(1);
  });
});

describe("Hermes entries of the same name outside providers", () => {
  const config = ["mcp_servers:", "  omlx:", "    command: my-own-tool", "", "providers:", "  other:", "    base_url: http://other", ""].join("\n");
  const home = () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-hermes-scope-"));
    scratchDirs.push(dir);
    mkdirSync(join(dir, ".hermes"), { recursive: true });
    writeFileSync(join(dir, ".hermes", "config.yaml"), config);
    return { env: { HOME: dir }, read: () => readFileSync(join(dir, ".hermes", "config.yaml"), "utf8") };
  };
  it("adds the local server under providers and keeps the owner's own MCP server", () => {
    const { env, read } = home();
    ensureHermesInjectProvider("omlx::gemma-4-31b-it-bf16", env);
    expect(read()).toContain("mcp_servers:\n  omlx:\n    command: my-own-tool\n");
    expect(read().slice(read().indexOf("providers:"))).toMatch(/^ {2}omlx:\n {4}base_url: /m);
    expect(read()).toContain("  other:\n    base_url: http://other");
  });
  it("removing the local server leaves the owner's own MCP server", () => {
    const { env, read } = home();
    const host = { id: "omlx" } as Parameters<typeof removeHermesLocalHost>[0];
    expect(removeHermesLocalHost(host, env)).toBe("absent");
    expect(read()).toBe(config);
    ensureHermesInjectProvider("omlx::gemma-4-31b-it-bf16", env);
    expect(removeHermesLocalHost(host, env)).toBe("removed");
    expect(read()).toContain("  omlx:\n    command: my-own-tool");
    expect(read()).not.toContain("127.0.0.1");
  });
});

describe("ensureQwenInjectModel", () => {
  it("upserts an OpenAI-compatible provider without dropping existing rows", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-qwen-inject-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".qwen"), { recursive: true });
    writeFileSync(
      join(home, ".qwen", "settings.json"),
      JSON.stringify({
        modelProviders: {
          openai: [{ id: "keep-me", name: "Keep me", baseUrl: "http://127.0.0.1:9/v1", envKey: "KEEP" }],
        },
      }),
    );
    const native = ensureQwenInjectModel("omlx::GLM-5.2-fp8", { HOME: home });
    expect(native).toBe("GLM-5.2-fp8");
    const settings = JSON.parse(readFileSync(join(home, ".qwen", "settings.json"), "utf8")) as {
      env: Record<string, string>;
      modelProviders: { openai: Array<{ id: string }> };
    };
    expect(settings.modelProviders.openai.map((row) => row.id)).toEqual(["keep-me", "GLM-5.2-fp8"]);
    expect(settings.env.MURAGE_QWEN_OMLX_API_KEY).toBe("omlx");
    if (process.platform !== "win32") {
      expect(statSync(join(home, ".qwen", "settings.json")).mode & 0o777).toBe(0o600);
    }
  });

  // 0.1.52 A8 reverses the old "injects into a default object when
  // settings.json is malformed" behaviour: the file keeps its bytes.
  const qwenHome = (prefix: string, contents: string) => {
    const home = mkdtempSync(join(tmpdir(), prefix));
    scratchDirs.push(home);
    mkdirSync(join(home, ".qwen"), { recursive: true });
    const path = join(home, ".qwen", "settings.json");
    writeFileSync(path, contents);
    return { home, path };
  };
  const qwenDisplay = join("~", ".qwen", "settings.json");

  it("refuses a malformed settings.json and leaves its bytes unchanged", () => {
    const { home, path } = qwenHome("murage-qwen-bad-json-", "{not-json");
    expect(() => ensureQwenInjectModel("omlx::GLM-5.2-fp8", { HOME: home })).toThrow(
      `${qwenDisplay} is not valid JSON, so Murage left it unchanged. Fix or move the file, then try again.`,
    );
    expect(readFileSync(path, "utf8")).toBe("{not-json");
  });

  it("refuses a commented settings.json Qwen Code itself accepts instead of stripping its comments", () => {
    const commented = '{\n  // Qwen Code strips comments when it loads this file\n  "security": { "auth": { "selectedType": "qwen-oauth" } }\n}\n';
    const { home, path } = qwenHome("murage-qwen-jsonc-", commented);
    expect(() => ensureQwenInjectModel("omlx::GLM-5.2-fp8", { HOME: home })).toThrow(
      `${qwenDisplay} has comments or trailing commas Murage can't keep, so it was left unchanged.`,
    );
    expect(readFileSync(path, "utf8")).toBe(commented);
  });

  it("refuses a settings.json that is not an object or has an unexpected provider shape", () => {
    const array = qwenHome("murage-qwen-array-", "[]");
    expect(() => ensureQwenInjectModel("omlx::GLM-5.2-fp8", { HOME: array.home })).toThrow(
      `${qwenDisplay} is not a JSON object, so Murage left it unchanged.`,
    );
    expect(readFileSync(array.path, "utf8")).toBe("[]");

    const shaped = JSON.stringify({ modelProviders: { openai: { id: "hand-written" } } });
    const wrong = qwenHome("murage-qwen-shape-", shaped);
    expect(() => ensureQwenInjectModel("omlx::GLM-5.2-fp8", { HOME: wrong.home })).toThrow(
      `${qwenDisplay} has an unexpected "modelProviders.openai" entry, so Murage left it unchanged.`,
    );
    expect(readFileSync(wrong.path, "utf8")).toBe(shaped);
  });

  it("refuses an unreadable settings.json instead of treating it as missing", () => {
    const home = mkdtempSync(join(tmpdir(), "murage-qwen-unreadable-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".qwen", "settings.json"), { recursive: true });
    expect(() => ensureQwenInjectModel("omlx::GLM-5.2-fp8", { HOME: home })).toThrow("and left it unchanged. Check that it is a file you can read");
    expect(statSync(join(home, ".qwen", "settings.json")).isDirectory()).toBe(true);
  });

  it("keeps unknown keys and the user's own env entries through a successful inject", () => {
    const { home, path } = qwenHome(
      "murage-qwen-unknown-keys-",
      JSON.stringify({ security: { auth: { selectedType: "qwen-oauth" } }, env: { MINE: "1" } }),
    );
    expect(ensureQwenInjectModel("omlx::GLM-5.2-fp8", { HOME: home })).toBe("GLM-5.2-fp8");
    const settings = JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
    expect(settings.security).toEqual({ auth: { selectedType: "qwen-oauth" } });
    expect(settings.env).toEqual({ MINE: "1", MURAGE_QWEN_OMLX_API_KEY: "omlx" });
    expect(settings.modelProviders.openai.map((row: { id: string }) => row.id)).toEqual(["GLM-5.2-fp8"]);
  });
});

describe("live Custom lists on every local CLI harness", () => {
  it("refuses a leftover local pick on Antigravity instead of running agy's own model under its name", async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-agy-local-"));
    scratchDirs.push(home);
    const instance = await AntigravityDriver.create({
      instanceId: "agy-local",
      displayName: "Antigravity",
      environment: { HOME: home },
      enabled: true,
      config: { cli: FAKE_AGY, fullAuto: true },
    });
    try {
      const recorder = recordEvents(instance.adapter);
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-agy-local", text: "hi", model: "omlx::GLM-5.2-fp8" });
      await recorder.until((event) => event.type === "turn.completed");
      const error = recorder.events.find((event) => event.type === "runtime.error") as { message?: string } | undefined;
      expect(error?.message).toContain("can't run local models");
      expect(recorder.events.find((event) => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "unsupported_model" });
      recorder.stop();
    } finally {
      await instance.dispose();
    }
  });

  // 0.1.52 spec E3 changes this test's intent: Antigravity has no base-URL or
  // key input, so its local rows never reached the local host. They are now
  // hidden ("no dead ends"); Kimi and Droid keep theirs.
  it("merges probed host models onto Kimi and Droid, and lists none on Antigravity", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      if (String(url).includes(":8080")) {
        return new Response(JSON.stringify({ data: [{ id: "GLM-5.2-fp8" }] }), { status: 200 });
      }
      return new Response("nope", { status: 500 });
    }) as typeof fetch;
    const home = mkdtempSync(join(tmpdir(), "murage-all-inject-"));
    scratchDirs.push(home);
    const environment = { HOME: home, MURAGE_PROBE_LOCAL_INJECT: "1" };
    const instances: Array<Awaited<ReturnType<typeof KimiAgentDriver.create>>> = [];
    try {
      instances.push(
        await KimiAgentDriver.create({
          instanceId: "kimi",
          displayName: "Kimi",
          environment,
          enabled: true,
          config: { cli: FAKE_ACP, fullAuto: false },
        }),
      );
      instances.push(
        await DroidAgentDriver.create({
          instanceId: "droid",
          displayName: "Droid",
          environment,
          enabled: true,
          config: { cli: FAKE_ACP, fullAuto: false },
        }),
      );
      instances.push(
        await AntigravityDriver.create({
          instanceId: "agy",
          displayName: "Antigravity",
          environment,
          enabled: true,
          config: { cli: FAKE_AGY, fullAuto: true },
        }),
      );
      const [kimi, droid, agy] = instances;
      for (const instance of [kimi!, droid!]) {
        expect(instance.models.options.some((option) => option.id === "omlx::GLM-5.2-fp8" && option.custom)).toBe(
          true,
        );
      }
      expect(agy!.models.options.some((option) => option.id.includes("::"))).toBe(false);
    } finally {
      globalThis.fetch = previous;
      for (const instance of instances) await instance.dispose();
    }
  });
});

// codexLocalProviderArgs hands the Codex child a base_url and the key that
// goes with it, and Codex — not Murage — makes the request. So this is the
// last place the address can be checked, and a `local-name` that has started
// resolving to a cloud metadata endpoint has to lose its provider table here.
describe("codexLocalProviderArgs address guard", () => {
  const withStore = async (resolvesTo: string, run: (hostId: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), "murage-codex-guard-"));
    scratchDirs.push(dir);
    const hostId = "srv_guardcase01";
    mkdirSync(join(dir, "local-models"), { recursive: true });
    writeFileSync(
      join(dir, "local-models", "local-servers.json"),
      JSON.stringify({
        servers: [
          {
            id: hostId,
            name: "gpubox",
            kind: "llamacpp",
            apiBase: "http://gpubox:8080/v1",
            apiKey: "sk-guard-secret",
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    );
    configureLocalServerStore(dir);
    setLocalNameLookupForTests(async () => [{ address: resolvesTo, family: resolvesTo.includes(":") ? 6 : 4 }]);
    try {
      await run(hostId);
    } finally {
      setLocalNameLookupForTests(null);
      configureLocalServerStore(null);
    }
  };

  it.each([
    ["169.254.169.254", "IMDS"],
    ["169.254.170.2", "ECS task-role credentials"],
    ["100.100.100.200", "Alibaba Cloud metadata"],
    ["fd00:ec2::254", "AWS IMDS over IPv6"],
    ["93.184.216.34", "any public address"],
  ])("emits no provider table when the name resolves to %s (%s)", async (address) => {
    await withStore(address, async (hostId) => {
      const env: Record<string, string | undefined> = {};
      const args = await codexLocalProviderArgs(env, `${hostId}::qwen3`);
      expect(args).toEqual([]);
      expect(JSON.stringify(env)).not.toContain("sk-guard-secret");
      expect(Object.keys(env)).toEqual([]);
    });
  });

  it("emits the provider table when the name resolves to this network", async () => {
    await withStore("192.168.1.20", async (hostId) => {
      const env: Record<string, string | undefined> = {};
      const args = await codexLocalProviderArgs(env, `${hostId}::qwen3`);
      expect(JSON.stringify(args)).toContain(`model_providers.${hostId}.base_url`);
      expect(JSON.stringify(args)).not.toContain("sk-guard-secret");
      expect(env[`MURAGE_LOCAL_${hostId.toUpperCase()}_API_KEY`]).toBe("sk-guard-secret");
    });
  });
});

// One decider: every `model_providers.<id>` table Codex can be handed gets both
// retry caps when its base_url host is Flux, and only then. The sources below are
// every writer of such a table; a new writer has to be added here.
describe("codex provider tables: retry caps follow the base_url host", () => {
  const CAPS = ["request_max_retries=2", "stream_max_retries=2"];
  const FLUX_URLS = ["https://api.fluxrouter.ai/v1", "https://fluxrouter.ai/v1", "https://eu.api.fluxrouter.ai/v1"];
  const OTHER_URLS = ["https://notfluxrouter.ai/v1", "https://fluxrouter.ai.example.com/v1", "https://example.com/v1", "http://127.0.0.1:8080/v1"];
  const ROUTE = { connectionId: "provider-a", preset: "openai" as const, protocol: "openai" as const, apiKey: "fixture-provider-key", model: "fixture-model", revision: "r1" };

  const tables = (args: string[]) => {
    const out = new Map<string, string[]>();
    for (const value of args.filter((_, i) => args[i - 1] === "-c")) {
      const m = /^model_providers\.([^.=]+)\.(\w+)=(.*)$/.exec(value);
      if (m) out.set(m[1], [...(out.get(m[1]) ?? []), `${m[2]}=${m[3]}`]);
    }
    return [...out].map(([id, keys]) => ({ id, keys, baseUrl: JSON.parse(keys.find((k) => k.startsWith("base_url="))?.slice(9) ?? "null") as string | null }));
  };

  const withServer = async (apiBase: string, run: (hostId: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), "murage-codex-caps-"));
    scratchDirs.push(dir);
    const hostId = "srv_0123456789ab";
    mkdirSync(join(dir, "local-models"), { recursive: true });
    writeFileSync(join(dir, "local-models", "local-servers.json"), JSON.stringify({ servers: [{ id: hostId, name: "fixture", kind: "llamacpp", apiBase, createdAt: 1, updatedAt: 1 }] }));
    configureLocalServerStore(dir);
    try { await run(hostId); } finally { configureLocalServerStore(null); }
  };

  const sources: Array<[string, (baseUrl: string | null) => Promise<string[]>]> = [
    ["built-in Flux tables", async () => applyFluxSurface("codex", {}, "flux::flux-auto", "fixture-flux-key").args],
    ["saved connection", async (baseUrl) => applyProviderRoute("codex", {}, { ...ROUTE, baseUrl: baseUrl! }).args ?? []],
    ["Local models server", async (baseUrl) => {
      let args: string[] = [];
      await withServer(baseUrl!, async (hostId) => { args = await codexLocalProviderArgs({}, `${hostId}::flux-auto`); });
      return args;
    }],
  ];

  it("Local models server pointed at a Flux host: both caps (the reported fixture)", async () => {
    await withServer("https://api.fluxrouter.ai/v1", async (hostId) => {
      const args = await codexLocalProviderArgs({}, `${hostId}::flux-auto`);
      expect(args).toContain(`model_providers.${hostId}.base_url="https://api.fluxrouter.ai/v1"`);
      expect(args).toContain(`model_providers.${hostId}.request_max_retries=2`);
      expect(args).toContain(`model_providers.${hostId}.stream_max_retries=2`);
    });
  });

  it("a non-Flux Local models server keeps the exact three-key table", async () => {
    await withServer("https://example.com/v1", async (hostId) => {
      const args = await codexLocalProviderArgs({}, `${hostId}::m`);
      expect(args).toEqual([
        "-c", `model_providers.${hostId}.name="llama.cpp on fixture"`,
        "-c", `model_providers.${hostId}.base_url="https://example.com/v1"`,
        "-c", `model_providers.${hostId}.env_key="MURAGE_LOCAL_SRV_0123456789AB_API_KEY"`,
      ]);
    });
  });

  it.each(sources.filter(([name]) => name !== "built-in Flux tables"))("%s: every table with a Flux host has both caps, every other none", async (_name, emit) => {
    for (const baseUrl of [...FLUX_URLS, ...OTHER_URLS]) {
      const flux = FLUX_URLS.includes(baseUrl);
      const found = tables(await emit(baseUrl));
      expect(found.length, baseUrl).toBeGreaterThan(0);
      for (const table of found) {
        for (const cap of CAPS) expect(table.keys.includes(cap), `${baseUrl} ${table.id} ${cap}`).toBe(flux);
      }
    }
  });

  it("built-in Flux tables: every table has both caps", async () => {
    const found = tables(await sources[0][1](null));
    expect(found.map((t) => t.id).sort()).toEqual(["flux", "flux-noinject", "flux-off"]);
    for (const table of found) for (const cap of CAPS) expect(table.keys, table.id).toContain(cap);
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();

describe.skipIf(process.platform === "win32")("engine settings files that hold a model server's key", () => {
  const PICK = "unsloth::local-model";
  const KEY = "fixture-server-key";
  const ENGINES = [
    { name: "Grok", file: ".grok/config.toml", owned: '[cli]\nchannel = "alpha"\n', add: ensureGrokInjectSlug, remove: removeGrokLocalHost },
    { name: "Kimi", file: ".kimi-code/config.toml", owned: 'default_model = "kimi"\n', add: ensureKimiInjectAlias, remove: removeKimiLocalHost },
    { name: "Droid", file: ".factory/settings.json", owned: '{"hooks":{"Stop":[]}}', add: ensureDroidInjectModel, remove: removeDroidLocalHost },
  ];
  const mode = (path: string) => statSync(path).mode & 0o777;
  const start = (file: string) => {
    const home = mkdtempSync(join(tmpdir(), "murage-private-config-"));
    scratchDirs.push(home);
    const path = join(home, file);
    mkdirSync(dirname(path), { recursive: true });
    return { path, env: { HOME: home, UNSLOTH_STUDIO_AUTH_TOKEN: KEY } };
  };

  it.each(ENGINES)("$name: a new file is the owner's only", ({ file, add }) => {
    const { path, env } = start(file);
    add(PICK, env);
    expect(readFileSync(path, "utf8")).toContain(KEY);
    expect(mode(path)).toBe(0o600);
  });

  it.each(ENGINES)("$name: an open file is closed to others when the key goes in, and keeps the owner's settings", ({ file, owned, add }) => {
    const { path, env } = start(file);
    writeFileSync(path, owned);
    chmodSync(path, 0o644);
    add(PICK, env);
    expect(readFileSync(path, "utf8")).toContain(KEY);
    expect(readFileSync(path, "utf8")).toMatch(/alpha|kimi|Stop/);
    expect(mode(path)).toBe(0o600);
  });

  it.each(ENGINES)("$name: a file an earlier version left open is closed on the next use, with nothing to write", ({ file, add }) => {
    const { path, env } = start(file);
    add(PICK, env);
    const before = readFileSync(path, "utf8");
    chmodSync(path, 0o644);
    add(PICK, env);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(mode(path)).toBe(0o600);
  });

  it.each(ENGINES)("$name: removing one server closes the file that still holds another's key", ({ file, add, remove }) => {
    const { path, env } = start(file);
    add(PICK, env);
    add("omlx::other-model", env);
    chmodSync(path, 0o644);
    expect(remove(localHost("omlx")!, env)).toBe("removed");
    expect(readFileSync(path, "utf8")).toContain(KEY);
    expect(mode(path)).toBe(0o600);
  });

  it.each(ENGINES)("$name: a linked file stays a link, and the file it points at is closed", ({ file, owned, add }) => {
    const { path, env } = start(file);
    const real = join(env.HOME, "kept-elsewhere");
    writeFileSync(real, owned);
    chmodSync(real, 0o644);
    symlinkSync(real, path);
    add(PICK, env);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toContain(KEY);
    expect(mode(real)).toBe(0o600);
  });

  const HAD = "https://owner.example/v1";
  const ALL = [
    ...ENGINES,
    { name: "Hermes", file: ".hermes/config.yaml", owned: `model:\n  base_url: ${HAD}\n`, add: ensureHermesInjectProvider, remove: removeHermesLocalHost },
    { name: "Qwen", file: ".qwen/settings.json", owned: `{"env":{"MINE":"${HAD}"}}`, add: ensureQwenInjectModel, remove: removeQwenLocalHost },
    { name: "Pi", file: ".pi/agent/models.json", owned: `{"providers":{"mine":{"baseUrl":"${HAD}"}}}`, add: ensurePiInjectModel, remove: removePiLocalHost },
  ];

  // root reads and writes every file, so these two states exist only for an ordinary user
  it.skipIf(process.getuid?.() === 0).each(ALL)("$name: a file that is there but can't be read is not taken for an empty one", ({ file, owned, add, remove }) => {
    const { path, env } = start(file);
    writeFileSync(path, owned);
    chmodSync(path, 0o200);
    for (const change of [() => add(PICK, env), () => remove(localHost("unsloth")!, env)]) {
      expect(change).toThrow(/^Murage could not read .* and left it unchanged\./);
      expect(mode(path)).toBe(0o200);
    }
    chmodSync(path, 0o600);
    expect(readFileSync(path, "utf8")).toBe(owned);
  });

  it.each(ALL)("$name: a folder in the file's place is refused in plain words", ({ file, add }) => {
    const { path, env } = start(file);
    mkdirSync(path);
    expect(() => add(PICK, env)).toThrow(/^Murage could not read .* and left it unchanged\./);
  });

  it.each(ALL)("$name: a file the owner made read-only stays read-only and is not written", ({ file, owned, add, remove }) => {
    const { path, env } = start(file);
    writeFileSync(path, owned);
    chmodSync(path, 0o444);
    expect(() => add(PICK, env)).toThrow(/^Murage may not write to .* and left it unchanged\./);
    expect(readFileSync(path, "utf8")).toBe(owned);
    expect(mode(path)).toBe(0o444);

    chmodSync(path, 0o600);
    add(PICK, env);
    const withEntry = readFileSync(path, "utf8");
    chmodSync(path, 0o444);
    expect(() => remove(localHost("unsloth")!, env)).toThrow(/^Murage may not write to .* and left it unchanged\./);
    expect(readFileSync(path, "utf8")).toBe(withEntry);
    expect(mode(path)).toBe(0o444);
  });

  it.each(ALL.filter(({ name }) => name !== "Qwen" && name !== "Pi"))("$name: a read-only file that already has the entry is used as it is", ({ file, add }) => {
    const { path, env } = start(file);
    const id = add(PICK, env);
    chmodSync(path, 0o444);
    expect(add(PICK, env)).toEqual(id);
    expect(mode(path)).toBe(0o444);
  });
});
