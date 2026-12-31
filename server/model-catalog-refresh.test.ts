import { afterEach, expect, it, vi } from "vitest";
import { startModelCatalogRefresh, MODEL_CATALOG_REFRESH_MS } from "./model-catalog-refresh.ts";
afterEach(() => vi.useRealTimers());
it("checks due metadata on startup and while open, without overlapping refreshes", async () => {
  vi.useFakeTimers(); let finish!: () => void;
  const refresh = vi.fn((_signal: AbortSignal) => new Promise<void>(resolve => { finish = resolve; }));
  const stop = startModelCatalogRefresh(refresh); await Promise.resolve();
  expect(refresh).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(MODEL_CATALOG_REFRESH_MS); expect(refresh).toHaveBeenCalledOnce();
  finish(); await vi.advanceTimersByTimeAsync(60_000); expect(refresh).toHaveBeenCalledTimes(2);
  const stopped = stop(); expect(refresh.mock.calls[1][0].aborted).toBe(true);
  finish(); await stopped; await vi.advanceTimersByTimeAsync(MODEL_CATALOG_REFRESH_MS);
  expect(refresh).toHaveBeenCalledTimes(2);
});
it("drains a failed discovery and keeps future scheduled checks available", async () => {
  vi.useFakeTimers(); const refresh = vi.fn(async () => { throw new Error("catalog offline"); });
  const stop = startModelCatalogRefresh(refresh);
  await vi.advanceTimersByTimeAsync(60_000); expect(refresh).toHaveBeenCalledTimes(2);
  await stop();
});

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const drivers = ["claudeAgent", "customAcp", "geminiAgent", "grokAgent", "kimiAgent", "droidAgent", "clineAgent"];
function catalogCli(home: string) {
  const cli = join(home, "models.mjs");
  writeFileSync(cli, `import { createInterface } from "node:readline";
import { existsSync, readFileSync, appendFileSync } from "node:fs";
const file = name => new URL(name, import.meta.url);
if (process.argv.includes("--version")) { console.log("2.1.358"); process.exit(); }
if (process.argv.includes("auth")) { console.log('{"loggedIn":true}'); process.exit(); }
const ids = JSON.parse(readFileSync(file("models.json"), "utf8"));
for await (const line of createInterface({input:process.stdin})) {
  const msg = JSON.parse(line);
  const op = msg.type === "control_request" ? msg.request.subtype : msg.method || msg.type;
  appendFileSync(file("requests"), (op || "unexpected") + "\\n");
  if(op==="initialize" && existsSync(file("hold"))) {
    while (!existsSync(file("release"))) await new Promise(resolve => setTimeout(resolve, 10));
  }
  if(op==="get_available_models"){
    console.log(JSON.stringify({type:"response",command:op,success:true,data:{models:ids.map(id=>({provider:"fixture",id,name:id}))}}));
  } else if(op==="model/list"){
    console.log(JSON.stringify({id:msg.id,result:{data:ids.map(id=>({id,displayName:id,isDefault:true}))}}));
  } else if (msg.type === "control_request") {
    const models = ids.map(value=>({value,displayName:"New Claude"}));
    console.log(JSON.stringify({type:"control_response",response:{subtype:"success",request_id:msg.request_id,response:{models}}}));
  } else {
    const availableModels = ids.map(modelId=>({modelId,name:"New model"}));
    const result = op === "initialize" ? {protocolVersion:1} : {sessionId:"session",models:{currentModelId:ids[0],availableModels}};
    console.log(JSON.stringify({jsonrpc:"2.0",id:msg.id,result}));
  }
}`);
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)}`;
}

it.each(drivers)("discovers %s on startup and by hand without a turn, keeps the floor and default across partial and empty lists", async driver => {
  const home = mkdtempSync(join(tmpdir(), "model-check-"));
  const registry = new ProviderRegistry(BUILT_IN_DRIVERS);
  const cli = catalogCli(home);
  const offer = (...ids: string[]) => writeFileSync(join(home, "models.json"), JSON.stringify(ids));
  try {
    offer("claude-future-one", "sonnet", "gemini-3.8-flash");
    await registry.load({ fixture: { driver, config: { cli }, environment: { HOME: home } } });
    const instance = registry.get("fixture")!;
    const original = instance.models;
    await registry.refreshModelCatalogs();
    const ids = () => instance.models.options.map(row => row.id);
    expect(ids()).toContain("claude-future-one");
    if (driver === "claudeAgent") expect(ids()).toContain("sonnet");
    if (driver === "geminiAgent") expect(instance.models.options.find(row => row.id === original.default)?.label).toBe("Gemini 3.8 Flash");
    offer("claude-future-two", "claude-3-opus-20240229");
    const [row] = await registry.describe();
    expect(row.models.options.map(option => option.id)).toContain("claude-future-two");
    expect(row.models.options.map(option => option.id)).not.toContain("claude-3-opus-20240229");
    expect(ids()).toContain("claude-future-one");
    offer();
    await registry.refreshModelCatalogs(false);
    expect(ids()).toEqual(expect.arrayContaining([...original.options.map(option => option.id), "claude-future-one", "claude-future-two"]));
    expect(instance.models.default).toBe(original.default);
    const requests = readFileSync(join(home, "requests"), "utf8").trim().split("\n");
    expect(requests.filter(op => op === "initialize")).toHaveLength(3);
    expect(requests.every(op => ["initialize", "session/new", "session/set_model"].includes(op))).toBe(true);
  } finally { await registry.disposeAll(); removeTempDirSync(home); }
});

it("spreads home startup checks without adding another timer", async () => {
  vi.useFakeTimers();
  vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  const refresh = vi.fn(async () => {});
  const stop = startModelCatalogRefresh(refresh);
  try {
    await vi.advanceTimersByTimeAsync(59_999);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(refresh).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
  } finally { await stop(); random.mockRestore(); vi.unstubAllEnvs(); }
});

it.each(["codex", "piAgent"])("a partial %s answer adds choices without changing the engine default", async driver => {
  const home = mkdtempSync(join(tmpdir(), "model-list-"));
  const registry = new ProviderRegistry(BUILT_IN_DRIVERS);
  const cli = catalogCli(home);
  const prefix = driver === "codex" ? "" : "fixture/";
  try {
    writeFileSync(join(home, "models.json"), '["first-choice"]');
    await registry.load({ fixture: { driver, config: { cli }, environment: { HOME: home } } });
    const instance = registry.get("fixture")!;
    expect(instance.models.default).toBe(prefix+"first-choice");
    writeFileSync(join(home, "models.json"), '["another-choice"]');
    await registry.refreshModelCatalogs(false);
    expect(instance.models.options.map(row => row.id)).toEqual(expect.arrayContaining([prefix+"first-choice", prefix+"another-choice"]));
    expect(instance.models.default).toBe(prefix+"first-choice");
  } finally { await registry.disposeAll(); removeTempDirSync(home); }
});

it("a compatible connection keeps earlier models on a partial reply", async () => {
  const { OpenAICompatDriver } = await import("./drivers/openai-compat.ts");
  let id = "first-choice";
  vi.stubGlobal("fetch", async (url: string) => String(url).startsWith("https://fixture.invalid/")
    ? Response.json({data:[{id}]}) : new Response(null, {status:404}));
  try {
    const instance = await OpenAICompatDriver.create({ instanceId: "compatible", displayName: "Compatible", enabled: true,
      config: { url: "https://fixture.invalid/v1", apiKeyEnv: "FIXTURE" }, environment: { FIXTURE: "fixture" } });
    try {
      await instance.refreshModels!();
      const original = instance.models.default;
      id = "another-choice";
      await instance.refreshModels!();
      expect(instance.models.options.map(row => row.id)).toEqual(expect.arrayContaining(["first-choice","another-choice"]));
      expect(instance.models.default).toBe(original);
    } finally { await instance.dispose(); }
  } finally { vi.unstubAllGlobals(); }
});

it("catalog repair restores a rotating full ACP list after restart", async () => {
  const home = mkdtempSync(join(tmpdir(), "rotation-"));
  const registry = new ProviderRegistry(BUILT_IN_DRIVERS);
  const config = { fixture: { driver: "customAcp", config: { cli: catalogCli(home) }, environment: { HOME: home } } };
  try {
    await registry.load(config);
    for (const prefix of ["first", "second"]) {
      writeFileSync(join(home, "models.json"), JSON.stringify(Array.from({ length: 128 }, (_, i) => prefix + i)));
      await registry.refreshModelCatalogs(false);
      expect(registry.get("fixture")!.models.options.some(row => row.id === prefix + 127)).toBe(true);
    }
    await registry.load(config);
    const ids = registry.get("fixture")!.models.options.map(row => row.id);
    expect(ids).toEqual(expect.arrayContaining(["agent-default", "second0", "second127"]));
    expect(ids.length).toBeLessThanOrEqual(129);
  } finally { await registry.disposeAll(); removeTempDirSync(home); }
});

it("catalog repair asks an empty OMP only once until due", async () => {
  const home = mkdtempSync(join(tmpdir(), "empty-"));
  let now = 1000;
  const registry = new ProviderRegistry(BUILT_IN_DRIVERS, () => now);
  try {
    writeFileSync(join(home, "models.json"), "[]");
    await registry.load({ fixture: { driver: "ompAgent", config: { cli: catalogCli(home) }, environment: { HOME: home } } });
    await registry.refreshModelCatalogs();
    now += 60_000;
    await registry.refreshModelCatalogs();
    const probes = () => readFileSync(join(home, "requests"), "utf8").match(/initialize/g)?.length;
    expect(probes()).toBe(1);
    now += MODEL_CATALOG_REFRESH_MS;
    await registry.refreshModelCatalogs();
    expect(probes()).toBe(2);
  } finally { await registry.disposeAll(); removeTempDirSync(home); }
});

it("catalog repair hydrates while custom ACP discovery is held", async () => {
  const home = mkdtempSync(join(tmpdir(), "held-"));
  const registry = new ProviderRegistry(BUILT_IN_DRIVERS);
  try {
    writeFileSync(join(home, "models.json"), '["future"]');
    writeFileSync(join(home, "hold"), "");
    await registry.load({ fixture: { driver: "customAcp", config: { cli: catalogCli(home) }, environment: { HOME: home } } });
    const check = registry.refreshModelCatalogs();
    await vi.waitFor(() => expect(existsSync(join(home, "requests"))).toBe(true));
    const read = registry.describe({ catalogs: "due" });
    const first = await Promise.race([read.then(() => "list"), new Promise(resolve => setTimeout(() => resolve("blocked"), 1000))]);
    writeFileSync(join(home, "release"), "");
    await Promise.all([check, read]);
    expect(first).toBe("list");
    expect(registry.get("fixture")!.models.options.some(row => row.id === "future")).toBe(true);
  } finally { writeFileSync(join(home, "release"), ""); await registry.disposeAll(); removeTempDirSync(home); }
});
