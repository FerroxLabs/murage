// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pictures on an own OpenAI key when a model has ended (dates in shared/model-shutdowns.ts): the list, the default, a named model and a saved choice. None of them moves to another price by itself.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImageGenerationService, imageModelsForBots } from "./image-generation.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const on = (day: string) => vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${day}T12:00:00Z`) });
let fixture: VerificationServer | undefined;
afterEach(async () => { vi.useRealTimers(); await fixture?.close(); fixture = undefined; });

function images() {
  const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: [{ b64_json: PNG }] })));
  const service = new ImageGenerationService({ resolveConnection: () => ({ id: "openai", provider: "openai", apiKey: "fixture", revision: "r1" }), connectionIds: () => ["openai"], fetch: fetcher });
  const reserve = vi.fn(async (_details: { model: string }) => ({ finish: async () => {} }));
  const make = (model?: string) => service.generate({ connectionId: "openai", prompt: "A hill", ...(model ? { model } : {}) }, { assertActive: () => {}, reserve, publish: async () => ({ id: "a" }), operationId: "op-1" });
  return { service, fetcher, reserve, make, sent: () => JSON.parse(String(fetcher.mock.calls.at(-1)![1]!.body)).model as string };
}

describe("Flux ends flux-image-fast on 2027-01-04", () => {
  const flux = () => {
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => new Response(JSON.stringify(init?.method === "POST" ? { data: [{ b64_json: PNG }] } : { data: [{ id: "flux-image" }, { id: "flux-image-fast" }] })));
    const service = new ImageGenerationService({ resolveConnection: () => ({ id: "flux", provider: "flux", apiKey: "fixture", revision: "r1" }), connectionIds: () => ["flux"], fetch: fetcher });
    const reserve = vi.fn(async (_details: { model: string }) => ({ finish: async () => {} }));
    const make = () => service.generate({ connectionId: "flux", prompt: "A hill", model: "flux-image-fast" }, { assertActive: () => {}, reserve, publish: async () => ({ id: "a" }), operationId: "op-1" });
    return { service, reserve, make, sent: () => JSON.parse(String(fetcher.mock.calls.at(-1)![1]!.body)).model as string };
  };
  it.each([["2027-01-03", "flux-image-fast"], ["2027-01-04", "flux-image"]])("on %s a request that names it is made with %s, and the card and result say so", async (day, model) => {
    on(day);
    const f = flux(), result = await f.make();
    expect(f.sent()).toBe(model);
    expect(f.reserve.mock.calls[0]![0].model).toBe(model);
    expect(result.metadata.model).toBe(model);
  });
  it("no bot is offered it any more, and it leaves the list on its last day", async () => {
    on("2026-12-29");
    const before = await flux().service.getCatalog("flux", { offered: true });
    expect(imageModelsForBots(before).map(row => (row as { id: string }).id)).not.toContain("flux-image-fast");
    expect(before.models.find(row => row.id === "flux-image-fast")).toMatchObject({ ending: true });
    on("2027-01-04");
    expect((await flux().service.getCatalog("flux")).models.map(row => row.id)).not.toContain("flux-image-fast");
  });
  it("a live Flux list that still names it, or another name for it, brings neither back", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ contract: 1, kind: "image-catalogue", data: [{ id: "flux-image-fast", aliases: ["flux-image-quick"], operations: ["generate"], maxPromptChars: 2000 }, { id: "flux-image", operations: ["generate"], maxPromptChars: 32000 }] })));
    const list = async (day: string) => { on(day); return (await new ImageGenerationService({ resolveConnection: () => ({ id: "flux", provider: "flux", apiKey: "fixture", revision: day }), connectionIds: () => ["flux"], fetch: fetcher, fluxCatalogue: true }).getCatalog("flux")).models.filter(row => ["flux-image-fast", "flux-image-quick"].includes(row.id)); };
    expect((await list("2026-12-29")).map(row => [row.id, row.ending])).toEqual([["flux-image-fast", true], ["flux-image-quick", true]]);
    expect(await list("2027-01-04")).toEqual([]);
  });
  const before = "Flux ends FLUX.2 (fast) on 4 January 2027. From then on, pictures use GPT Image 2.5 Flare high (flux-image). It costs more per picture.";
  const after = "Flux has ended FLUX.2 (fast). Pictures now use GPT Image 2.5 Flare high (flux-image). It costs more per picture.";
  const settings = "/api/images/settings";
  const inbox = "/api/inbox?view=decisions";
  async function call(method: string, path: string, body?: unknown) {
    const { url } = fixture!.info;
    const secret = (await (await fetch(url + "/api/desktop-secret")).json() as { secret: string }).secret;
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, body: body ? JSON.stringify(body) : undefined });
    expect(response.status).toBe(200);
    return response.json() as Promise<{ imagePrice?: { line?: string }; modelNotice?: string }>;
  }
  async function boot(day: string, model?: string, language = "en") {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
      const dir = process.env.MURAGE_DATA_DIR, saved = dir + '/config.json', shift = Date.parse('${day}T00:00:00Z') - Date.now(), now = Date.now;
      Date.now = () => now() + shift;
      process.env.MURAGE_SYSTEM_LANGUAGE = "en-GB";
      process.env.TZ = "America/Los_Angeles";
      const config = JSON.parse(readFileSync(saved, 'utf8'));
      if (!config.imageGen) writeFileSync(saved, JSON.stringify({ ...config, language: ${JSON.stringify(language)}, flux: { apiKey: 'sk-flux-' + 'x'.repeat(32) }, imageGen: { enabled: true, connectionId: 'flux', model: ${JSON.stringify(model)}, dailyProbe: true } }));
      const interval = globalThis.setInterval;
      globalThis.setInterval = (run, ms, ...rest) => interval(run, String(run).includes('runScheduledImageProbe') ? 200 : ms, ...rest);
      const live = globalThis.fetch;
      globalThis.fetch = async (input, init) => { const url = String(input instanceof Request ? input.url : input);
        if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) return live(input, init);
        if (init?.method === 'POST' && url.includes('/images/')) { appendFileSync(dir + '/image-models.txt', JSON.parse(String(init.body)).model + '\\n'); return new Response(JSON.stringify({ data: [{ b64_json: '${PNG}' }] }), { headers: { 'content-type': 'application/json' } }); }
        return new Response(JSON.stringify({ data: [{ id: 'flux-image' }, { id: 'flux-image-fast' }, { id: 'flux-image-gpt25' }] }), { headers: { 'content-type': 'application/json' } }); };
    ` });
  }
  it.each([
    ["2027-01-03", "flux-image-fast", before],
    ["2027-01-04", "flux-image", after],
    ["2027-01-05", "flux-image", after],
  ])("on %s the saved choice makes its picture with %s and explains the price in Settings and Needs you", async (day, model, line) => {
    await boot(day, "flux-image-fast");
    const notice = { model: "flux-image-fast", line };
    expect.soft(await call("GET", inbox)).toMatchObject({ decisions: 0, imagePrice: notice });
    const modelNotice = line + " You can choose another model here.";
    expect.soft(await call("GET", settings)).toMatchObject({ selected: { connectionId: "flux", model }, modelNotice });
    const file = join(fixture!.info.dataDir, "image-models.txt");
    await expect.poll(() => existsSync(file) ? readFileSync(file, "utf8").trim() : "", { timeout: 15_000 }).toBe(model);
    expect.soft(await call("POST", settings, { enabled: true })).toMatchObject({ enabled: true, modelNotice });
    expect.soft((await call("GET", inbox)).imagePrice).toEqual(notice);
    expect((await call("POST", settings, { connectionId: "flux", model: "flux-image-gpt25" })).modelNotice).toBeUndefined();
    expect((await call("GET", inbox)).imagePrice).toBeUndefined();
  }, 120_000);
  it("uses the app language for the same calendar day in Worth a look and Images", async () => {
    await boot("2027-01-03", "flux-image-fast", "de");
    const line = "Flux stellt FLUX.2 (fast) am 4. Januar 2027 ein. Ab dann werden Bilder mit GPT Image 2.5 Flare high (flux-image) erstellt. Das kostet mehr pro Bild.";
    expect.soft((await call("GET", inbox)).imagePrice?.line).toBe(line);
    expect((await call("GET", settings)).modelNotice).toBe(line + " Du kannst hier ein anderes Modell wählen.");
  });
  it("routes a saved flux-image-flux to the model Settings and Worth a look name on the change day", async () => {
    await boot("2027-01-04", "flux-image-flux");
    const line = after.replace("FLUX.2 (fast)", "flux-image-flux");
    expect.soft(await call("GET", settings)).toMatchObject({ selected: { model: "flux-image" }, modelNotice: line + " You can choose another model here." });
    expect((await call("GET", inbox)).imagePrice).toEqual({ model: "flux-image-flux", line });
    const file = join(fixture!.info.dataDir, "image-models.txt");
    await expect.poll(() => existsSync(file) ? readFileSync(file, "utf8").trim() : "", { timeout: 15_000 }).toBe("flux-image");
  });
  it("keeps flux-image-flux out of new choices even when Flux lists it as the default", async () => {
    on("2027-01-03");
    const data = ["flux-image-flux", "flux-image"].map(id => ({ id, operations: ["generate"], maxPromptChars: 2000 }));
    const service = new ImageGenerationService({ resolveConnection: () => ({ id: "flux", provider: "flux", apiKey: "fixture", revision: "r1" }), connectionIds: () => ["flux"], fluxCatalogue: true,
      fetch: async () => Response.json({ contract: 1, kind: "image-catalogue", default_model: "flux-image-flux", data }) });
    const catalog = await service.getCatalog("flux");
    expect.soft(catalog.defaultModel).toBe("flux-image");
    expect.soft(catalog.models.find(row => row.id === "flux-image-flux")).toMatchObject({ ending: true });
    expect.soft(imageModelsForBots(catalog).map(row => (row as { id: string }).id)).not.toContain("flux-image-flux");
    on("2027-01-04");
    expect((await service.getCatalog("flux")).models.map(row => row.id)).not.toContain("flux-image-flux");
  });
  it.each([undefined, "flux-image"])("no price notice with saved model %s", async model => {
    await boot("2027-01-04", model);
    expect((await call("GET", inbox)).imagePrice).toBeUndefined();
    expect((await call("GET", settings)).modelNotice).toBeUndefined();
  });
  it("only seeing the price clears it across restart, without changing Settings", async () => {
    await boot("2027-01-05", "flux-image-fast");
    await call("GET", inbox);
    await fixture!.restart();
    expect((await call("GET", inbox)).imagePrice?.line).toBe(after);
    await call("POST", settings, { imagePriceSeen: "flux-image-fast" });
    await fixture!.restart();
    expect((await call("GET", inbox)).imagePrice?.line).toBeUndefined();
    expect(await call("GET", settings)).toMatchObject({ selected: { model: "flux-image" }, modelNotice: after + " You can choose another model here." });
  });
});

describe("pictures on an own OpenAI key", () => {
  it.skipIf(process.platform === "win32")("booted before 2027-02-10: Settings tells the owner of a saved gpt-image-2 the day, the successor and its price, and the choice stays", async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      import { readFileSync, writeFileSync } from 'node:fs';
      const saved = process.env.MURAGE_DATA_DIR + '/config.json', shift = Date.parse('2026-12-30T12:00:00Z') - Date.now(), now = Date.now;
      Date.now = () => now() + shift;
      writeFileSync(saved, JSON.stringify({ ...JSON.parse(readFileSync(saved, 'utf8')), imageGen: { enabled: true, connectionId: 'openai', model: 'gpt-image-2' } }));
    ` });
    const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
    const call = async (method: string, path: string, body?: unknown) => (await fetch(`${fixture!.info.url}${path}`, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, body: body ? JSON.stringify(body) : undefined })).json() as Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    await call("PATCH", "/api/config?secretStorage=external", { imageGen: { key: "fixture-image-key" } });
    const line = "OpenAI ends gpt-image-2 on 2027-02-10. Choose its successor gpt-image-2.6-flare here before then; it costs more at low quality and less at medium and high.";
    expect(await call("GET", "/api/images/settings")).toMatchObject({ selected: { connectionId: "openai", model: "gpt-image-2" }, modelNotice: line });
    expect((await call("POST", "/api/images/settings", { connectionId: "openai", model: "gpt-image-2.6-flare" })).modelNotice).toBeUndefined();
  }, 120_000);
  it.skipIf(process.platform === "win32")("booted before 2027-02-10: a saved Flux GPT Image 2 name is told the day too, and the choice stays", async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      import { readFileSync, writeFileSync } from 'node:fs';
      const saved = process.env.MURAGE_DATA_DIR + '/config.json', shift = Date.parse('2026-12-30T12:00:00Z') - Date.now(), now = Date.now;
      Date.now = () => now() + shift;
      writeFileSync(saved, JSON.stringify({ ...JSON.parse(readFileSync(saved, 'utf8')), flux: { apiKey: 'sk-flux-' + 'x'.repeat(32) }, imageGen: { enabled: true, connectionId: 'flux', model: 'flux-image-gpt2' } }));
      const live = globalThis.fetch;
      globalThis.fetch = async (input, init) => { const url = String(input instanceof Request ? input.url : input);
        if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) return live(input, init);
        return new Response(JSON.stringify({ data: [{ id: 'flux-image' }] }), { headers: { 'content-type': 'application/json' } }); };
    ` });
    const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
    const settings = await (await fetch(`${fixture.info.url}/api/images/settings`, { headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret } })).json();
    expect(settings).toMatchObject({ selected: { connectionId: "flux", model: "flux-image-gpt2" }, modelNotice: "OpenAI ends the model behind GPT Image 2 on 2027-02-10. Choose another model here; its price may differ." });
  }, 120_000);
  it("from 2027-02-10 the refusal of gpt-image-2 says what its successor costs, and nothing is sent", async () => {
    on("2027-02-10");
    const f = images();
    await expect(f.make("gpt-image-2")).rejects.toThrow("OpenAI has ended gpt-image-2, so nothing was sent: choose its successor gpt-image-2.6-flare in Settings → Web, images and built-in tools to go on; it costs more at low quality and less at medium and high.");
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("the list offers no ended model, offers both current ones, and the default is one that lasts", async () => {
    on("2026-12-25");
    const catalog = await images().service.getCatalog("openai");
    const ids = catalog.models.map(model => model.id);
    for (const gone of ["gpt-image-1", "gpt-image-1-mini", "gpt-image-1.5"]) expect.soft(ids).not.toContain(gone);
    expect.soft(ids).toEqual(expect.arrayContaining(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]));
    expect.soft(catalog.defaultModel).toBe("gpt-image-2.6-flare");
  });
  it.each([["gpt-image-1", "its price may differ"], ["gpt-image-1-mini", "it costs more"], ["gpt-image-1.5", "its price may differ"]])("a request that names %s is not moved to another model: one sentence names the successor and says %s", async (gone, price) => {
    on("2026-12-25");
    const f = images();
    await expect(f.make(gone)).rejects.toThrow(`OpenAI has ended ${gone}, so nothing was sent: choose its successor gpt-image-2.6-flare in Settings → Web, images and built-in tools to go on; ${price}.`);
    expect(f.reserve).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("gpt-image-2 works through its last day, then asks", async () => {
    on("2027-02-09");
    const before = images(); await before.make("gpt-image-2");
    expect(before.sent()).toBe("gpt-image-2");
    on("2027-02-10");
    const after = images();
    await expect(after.make("gpt-image-2")).rejects.toThrow("OpenAI has ended gpt-image-2");
    expect(after.fetcher).not.toHaveBeenCalled();
    expect((await after.service.getCatalog("openai")).models.map(model => model.id)).not.toContain("gpt-image-2");
  });
  it("OpenRouter still lists gpt-image-1-mini: it keeps working there, under its own name", async () => {
    on("2026-12-25");
    const id = "openai/gpt-image-1-mini", quality = { type: "enum", values: ["low", "medium", "high"] }, output_format = { type: "enum", values: ["png"] };
    const fetcher = vi.fn<typeof fetch>(async (input) => new Response(JSON.stringify(String(input).endsWith("/images/models") ? { data: [{ id, name: "Mini", architecture: { output_modalities: ["image"] }, supported_parameters: { quality, output_format } }] }
      : String(input).endsWith("/endpoints") ? { endpoints: [{ provider_tag: "openai", supported_parameters: { quality, output_format } }] } : { data: [{ b64_json: PNG }] })));
    const service = new ImageGenerationService({ resolveConnection: () => ({ id: "openrouter", provider: "openrouter", apiKey: "fixture", revision: "r1" }), connectionIds: () => ["openrouter"], fetch: fetcher });
    await service.generate({ connectionId: "openrouter", prompt: "A hill", model: id }, { assertActive: () => {}, reserve: async () => ({ finish: async () => {} }), publish: async () => ({ id: "a" }), operationId: "op-1" });
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]!.body)).model).toBe(id);
  });
  it.skipIf(process.platform === "win32")("booted: a saved gpt-image-1-mini is asked about once; until then no bot, no daily check and no switch in Settings uses the dearer model", async () => {
    const LINE = "OpenAI has ended gpt-image-1-mini, so nothing was sent: choose its successor gpt-image-2.6-flare in Settings → Web, images and built-in tools to go on; it costs more.";
    fixture = await launchVerificationServer(process.env, undefined, {
      env: { FAKE_CLAUDE_MODE: "hang" }, dumpLog: true,
      // The saved picture setting of a 1.0.26 home is in config.json before the server reads it. The hourly daily-check timer runs every 200 ms here; every request to OpenAI is written down and answered with a picture.
      instrumentationSource: `
        import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
        const saved = process.env.MURAGE_DATA_DIR + '/config.json';
        writeFileSync(saved, JSON.stringify({ ...JSON.parse(readFileSync(saved, 'utf8')), imageGen: { enabled: true, connectionId: 'openai', model: 'gpt-image-1-mini', dailyProbe: true } }));
        const interval = globalThis.setInterval;
        globalThis.setInterval = (run, ms, ...rest) => interval(run, String(run).includes('runScheduledImageProbe') ? 200 : ms, ...rest);
        const live = globalThis.fetch;
        globalThis.fetch = async (input, init) => { const url = String(input instanceof Request ? input.url : input);
          if (!url.startsWith('https://')) return live(input, init);
          if (url.startsWith('https://api.openai.com/v1/images')) appendFileSync(process.env.MURAGE_DATA_DIR + '/image-models.txt', JSON.parse(String(init.body)).model + '\\n');
          return new Response(JSON.stringify({ data: [{ b64_json: '${PNG}' }] }), { headers: { 'content-type': 'application/json' } }); };
      ` });
    const sent = () => { const file = join(fixture!.info.dataDir, "image-models.txt"); return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []; };
    const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
    const desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = desktop) => { const answer = await fetch(`${fixture!.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined }); return { status: answer.status, body: await answer.json() as any }; }; // eslint-disable-line @typescript-eslint/no-explicit-any
    await call("PATCH", "/api/config?secretStorage=external", { imageGen: { key: "fixture-image-key" } });
    expect((await call("GET", "/api/images/settings")).body).toMatchObject({ enabled: true, selected: null, catalogError: LINE });
    expect(await call("POST", "/api/images/settings", { enabled: true })).toMatchObject({ status: 400, body: { error: LINE } });
    const model = (await call("GET", "/api/instances")).body.instances.find((engine: { instanceId: string }) => engine.instanceId === "verification").models.options[0].id;
    const bot = (await call("POST", "/api/bots", { name: "Painter", modelSelection: { instanceId: "verification", model } })).body.bot;
    await call("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    expect((await call("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "paint __fixture_hold_authority__" })).status).toBe(202);
    let token = "";
    await expect.poll(() => { const dump = existsSync(fixture!.fixtureDumpLogPath) ? readFileSync(fixture!.fixtureDumpLogPath, "utf8").split("\n").find(row => row.includes("paint __fixture")) : undefined; if (dump) token = withTurnSecrets(JSON.parse(dump)).mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN ?? ""; return Boolean(token); }, { timeout: 45_000 }).toBe(true);
    const asked = await call("POST", "/api/internal/generate-image", { requestId: "r1", prompt: "a hill" }, { authorization: `Bearer ${token}` });
    expect(asked.status, JSON.stringify(asked.body)).toBeGreaterThanOrEqual(400);
    expect(asked.body.error).toContain(LINE);
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(sent()).toEqual([]);
    // The owner chooses once: from then on it is used, the daily check included, and nothing asks again.
    expect((await call("POST", "/api/images/settings", { connectionId: "openai", model: "gpt-image-2.6-flare" })).body).toMatchObject({ enabled: true, selected: { connectionId: "openai", model: "gpt-image-2.6-flare" } });
    expect((await call("GET", "/api/images/settings")).body.catalogError).toBeUndefined();
    await expect.poll(sent, { timeout: 15_000 }).toEqual(["gpt-image-2.6-flare"]);
  }, 120_000);
});
