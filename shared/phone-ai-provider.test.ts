import { describe, expect, it } from "vitest";
import { ENGINE_LABEL } from "../server/conversation-deletion.ts";
import { deepseekDestinationAnswer } from "../server/drivers/acp/deepseek-destination.ts";
import { GrokDriver } from "../server/drivers/grok.ts";
import { MinimaxDriver } from "../server/drivers/minimax.ts";
import { OpenAICompatDriver } from "../server/drivers/openai-compat.ts";
import { BUILT_IN_LOCAL_HOST_IDS } from "./local-models.ts";
import { aiProviderName, phoneLocalPick } from "./phone-ai-provider.ts";

const local = { id: "unknown", name: "a local or added model" };
const FIXED: Record<string, string> = {
  claude: "Anthropic", claudeAgent: "Anthropic", codex: "OpenAI", geminiAgent: "Google", antigravityAgent: "Google",
  grokAgent: "xAI", kimiAgent: "Moonshot AI", qwenAgent: "Alibaba Cloud", cursorAgent: "Cursor", droidAgent: "Factory", copilotAgent: "GitHub",
  museCode: "Meta", deepseekAgent: "DeepSeek",
  commandCodeAgent: "Command Code", kiroAgent: "Amazon Web Services", devinAgent: "Cognition",
};
const ROUTERS = ["fuigoAgent", "piAgent", "opencodeGo", "hermesAgent", "openclawAgent", "clineAgent", "ompAgent", "customAcp"];

describe("aiProviderName", () => {
  it("only Fuigo can use a confirmed Flux phone receiver", () => {
    const report = { model: "flux-auto", nativeProvider: "flux" as const };
    expect.soft(aiProviderName("fuigoAgent", report)).toEqual({ id: "flux",
      name: "Flux Router, then the AI company behind the model. One yes covers all such companies and bots on Flux, now and later." });
    expect(aiProviderName("fuigoAgent", { model: report.model }).id).toBe("unknown");
    expect(aiProviderName("fuigoAgent", { ...report, localPick: true })).toEqual(local);
    for (const kind of Object.keys(ENGINE_LABEL).filter(kind => kind !== "fuigoAgent")) {
      expect.soft(aiProviderName(kind, report), kind).toEqual(aiProviderName(kind, { model: report.model }));
    }
  });
  it("covers every engine kind the app labels", () => {
    for (const kind of Object.keys(ENGINE_LABEL)) expect(kind in FIXED || ROUTERS.includes(kind), kind).toBe(true);
  });
  it("a fixed-vendor engine names its company for ordinary models", () => {
    for (const [kind, name] of Object.entries(FIXED)) {
      // soft per engine, so a build that names none of them fails at every engine's row, not only the first (H129a)
      expect.soft(aiProviderName(kind).name, kind).toBe(name);
      expect.soft(aiProviderName(kind, { model: "deepseek-chat" }).name, kind).toBe(name);
    }
    expect(aiProviderName("claude")).toEqual({ id: "anthropic", name: "Anthropic" });
    expect(aiProviderName("grokAgent", { model: "claude-sonnet-4" }).name).toBe("xAI");
  });
  it("DeepSeek disclosure matches the native destination and rejects another provider", async () => {
    const config = JSON.stringify([
      { name: "@deepseek-ai/dsh-llm-deepseek-api-key", config: { baseURL: "https://api.deepseek.com/anthropic" } },
      { name: "@deepseek-ai/dsh-acp", config: { provider: "deepseek-official", model: "deepseek-v4-flash" } },
    ]);
    const destination = await deepseekDestinationAnswer(config, { env: {}, cwd: "/fixture" });
    expect(destination).toMatchObject({ provider: "deepseek-official", urls: ["https://api.deepseek.com/anthropic"] });
    expect(destination.forModel?.('["another-provider","deepseek-v4-flash"]')).toEqual({ unknown: "deepseek-config" });
    expect(aiProviderName("deepseekAgent")).toEqual({ id: "deepseek", name: "DeepSeek" });
    expect(aiProviderName("deepseekAgent", { model: "claude-sonnet-4" }))
      .toEqual({ id: "deepseek", name: "DeepSeek" });
  });
  it("a router names the model's maker", () => {
    expect(aiProviderName("fuigoAgent", { model: "claude-sonnet-4" }).name).toBe("Anthropic");
    expect(aiProviderName("fuigoAgent", { model: "openrouter/deepseek-chat" }).name).toBe("DeepSeek");
    expect(aiProviderName("piAgent", { model: "GPT-5" }).name).toBe("OpenAI");
    expect(aiProviderName("hermesAgent", { model: "meta/llama-3" }).name).toBe("Meta");
    expect(aiProviderName("clineAgent", { model: "zai/glm-4.6" }).name).toBe("Zhipu AI");
    expect(aiProviderName("customAcp", { model: "codestral-latest" }).name).toBe("Mistral AI");
    expect(aiProviderName("opencodeGo", { model: "o3-mini" }).name).toBe("OpenAI");
    expect(aiProviderName("ompAgent", { model: "anthropic/claude-sonnet-4" }).name).toBe("Anthropic");
  });
  it.each([
    ["claude", "claude-sonnet-4", "anthropic"],
    ["codex", "gpt-5", "openai"],
    ["geminiAgent", "gemini-pro", "google"],
  ])("keeps the fixed and routed consent ids for %s", (driver, model, id) => {
    expect(aiProviderName(driver).id).toBe(id);
    expect(aiProviderName("fuigoAgent", { model }).id).toBe(id);
  });
  it("keeps the existing maker rules for prefixed models and aliases", () => {
    for (const model of ["openrouter::GPT-5", "flux::claude-sonnet-4", "murage-local-ollama-gpt-5-12345678"]) {
      expect.soft(aiProviderName("fuigoAgent", { model })).toEqual({ id: "unknown", name: "another AI service" });
    }
    expect(aiProviderName("piAgent", { model: "openrouter::meta/llama-3" }).id).toBe("meta");
  });
  it.each([
    ["droidAgent", "custom:LMStudio-Qwen-0", "claude-opus-5-6", "factory"],
    ["codex", "private::gpt-5", "openai::gpt-5", "openai"],
    ["deepseekAgent", "private/deepseek-chat", "deepseek-official/deepseek-chat", "deepseek"],
    ["deepseekAgent", '["private","deepseek-chat"]', '["deepseek-official","deepseek-chat"]', "deepseek"],
    ["kimiAgent", "ollama/qwen3", "kimi-code/k3", "moonshot"],
    ["opencodeGo", "lmstudio/qwen3", "openrouter/qwen/qwen3", "alibaba"],
    ["piAgent", "srv_abcdefgh/org/gpt-5", "openai/gpt-5", "openai"],
    ["ompAgent", "lmstudio/qwen3", "anthropic/claude-sonnet-4", "anthropic"],
    ["fuigoAgent", "ollama/org/gpt-5", "chatgpt/gpt-5", "openai"],
    ["hermesAgent", "custom:desk:org/qwen3", "openrouter:qwen/qwen3", "alibaba"],
    ["hermesAgent", "lmstudio:org/qwen3", "meta/llama-3", "meta"],
    ["customAcp", "vllm/qwen3", "zai/glm-4.6", "zhipu"],
    ["clineAgent", "ollama/qwen3", "zai/glm-4.6", "zhipu"],
  ])("%s distinguishes %s from %s", (kind, model, ordinary, id) => {
    expect.soft(aiProviderName(kind, { model })).toEqual(local);
    expect(aiProviderName(kind, { model: ordinary }).id).toBe(id);
  });
  it.each([
    ["droidAgent", "gpt-private", "claude-opus-5-6", "factory"],
    ["claudeAgent", "private", "claude-sonnet-4", "anthropic"],
    ["grokAgent", "private", "grok-4.7", "xai"],
    ["kimiAgent", "private", "kimi-code/k3", "moonshot"],
    ["opencodeGo", "desk/qwen3", "openrouter/qwen3", "alibaba"],
  ])("%s remembers a custom catalog default after a rename, but only for that selection", (kind, model, ordinary, id) => {
    const models = { default: model, options: [{ id: model, custom: true }, { id: ordinary }] };
    const pick = (selected: string) => phoneLocalPick(kind, selected, models);
    expect.soft(aiProviderName(kind, { model: ordinary, localPick: pick("") })).toEqual(local);
    expect(aiProviderName(kind, { model: ordinary, localPick: pick(ordinary) }).id).toBe(id);
  });
  it("recognizes a local provider before a maker on every engine", () => {
    for (const kind of [...Object.keys(FIXED), ...ROUTERS]) {
      expect.soft(aiProviderName(kind, { model: "lmstudio/qwen3" }), kind).toEqual(local);
    }
    const model = "murage-local-ollama-gpt-5-12345678";
    const localPick = phoneLocalPick("fuigoAgent", model, { default: "", options: [] });
    expect.soft(aiProviderName("fuigoAgent", { model: "gpt-5", localPick })).toEqual(local);
  });
  it("keeps ordinary custom-pane and hosted rows", () => {
    for (const [kind, model] of [["cursorAgent", "gpt-5"], ["hermesAgent", "openrouter:qwen/qwen3"],
      ["ompAgent", "openai/gpt-5"], ["piAgent", "openai/gpt-5"], ["customAcp", "codestral-latest"],
      ["museCode", "muse"], ["qwenAgent", "flux-auto"], ["codex", "flux::flux-auto"]]) {
      const models = { default: model, options: [{ id: model, custom: true }] };
      expect.soft(phoneLocalPick(kind, model, models), kind).toBe(false);
    }
  });
  it("asks again for every built-in host, including cloud tags and maker-like names", () => {
    for (const host of BUILT_IN_LOCAL_HOST_IDS) {
      expect.soft(aiProviderName("fuigoAgent", { model: `${host}::org/gpt-oss` }), host).toEqual(local);
    }
    expect(aiProviderName("fuigoAgent", { model: "ollama::qwen:cloud" })).toEqual(local);
  });
  it("asks again for local picks on fixed engines, including Codex after it drops the host", () => {
    expect.soft(aiProviderName("codex", { model: "lmstudio::org/gpt-oss" })).toEqual(local);
    expect.soft(aiProviderName("codex", { model: "org/gpt-oss", localPick: true })).toEqual(local);
    expect.soft(aiProviderName("qwenAgent", { model: "srv_abcdefgh::qwen" })).toEqual(local);
    expect(aiProviderName("fuigoAgent", { model: "murage-local-ollama-gpt-5-12345678", localPick: true })).toEqual(local);
    expect(aiProviderName("codex", { model: "org/gpt-oss" }).id).toBe("openai");
  });
  it("asks again for both routes on one added server, even without a picker prefix", async () => {
    for (const driver of [OpenAICompatDriver, GrokDriver, MinimaxDriver]) {
      const input = { instanceId: "fixture", displayName: undefined, enabled: true, environment: {} };
      const standard = await driver.create({ ...input, config: { ...driver.defaultConfig(), apiKeyEnv: "FIXTURE_UNUSED" } });
      expect.soft(standard.customEndpoint).toBe(false);
      await standard.dispose();
      for (const [host, path] of [["srv_abcdefgh", "team-a"], ["srv_abcdefgh2", "team-b"]]) {
        const config = { url: `https://gpu.example/${path}/v1`, apiKeyEnv: "FIXTURE_UNUSED" };
        const instance = await driver.create({ ...input, config });
        expect.soft(aiProviderName("fuigoAgent", { model: `${host}::org/llama-3` })).toEqual(local);
        expect.soft(aiProviderName(instance.driverKind, { model: "org/llama-3", localPick: instance.customEndpoint })).toEqual(local);
        await instance.dispose();
      }
    }
  });
  it("a custom address overrides both the fixed company and the model maker", () => {
    for (const driver of [...Object.keys(FIXED), ...ROUTERS]) {
      expect.soft(aiProviderName(driver, { model: "deepseek-chat", endpointHost: "api.example.com:8080" }), driver).toEqual(local);
    }
    expect(aiProviderName("somethingNew", { endpointHost: "api.example.com" })).toEqual(local);
  });
  it("with no model and no host the name is neutral", () => {
    for (const kind of [...ROUTERS, "somethingNew"]) {
      expect(aiProviderName(kind)).toEqual({ id: "unknown", name: "another AI service" });
    }
    expect(aiProviderName("fuigoAgent", { model: " ", endpointHost: "  " }).id).toBe("unknown");
  });
  it("never returns Ferrox Labs; bounds id and name; no em dash", () => {
    for (const kind of [...Object.keys(ENGINE_LABEL), "x"]) {
      const r = aiProviderName(kind, { model: "ferrox-1" });
      expect(r.name).not.toMatch(/ferrox/i);
      expect(r.name).not.toMatch(/—/);
    }
    const r = aiProviderName("x", { endpointHost: "a".repeat(300) + ".com" });
    expect(r.id.length).toBeLessThanOrEqual(64);
    expect(r.name.length).toBeLessThanOrEqual(120);
  });
});
