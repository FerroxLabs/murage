// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { LOCAL_HOSTS } from "../../server/drivers/local-inject.ts";
import { launchVerificationServer } from "../../scripts/control-murage.ts";
import { LOCAL_MODELS_ROUTES as routes } from "../../shared/local-models.ts";
import { pickerModels } from "./provider-model-picker.ts";
import "./settings-copy.ts";
import { routeState } from "./route-state.ts";
import { fakeLlamaCompletion, fakeLlamaToolStream } from "../e2e/fake-llama-completion.ts";

const model = "local-chat";
async function listen(id = model) {
  const prompts: string[] = [];
  let reads = 0;
  let shown = true;
  let answer: Promise<void> | undefined;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}");
    const send = (value: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    const call = { id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } };
    switch (req.url) {
      case "/props": return send({ default_generation_settings: { n_ctx: 65536 }, total_slots: 1 });
      case "/health": return send({ status: "ok" });
      case "/api/tags": return send({ models: [{ name: id }] });
      case "/v1/models": reads++; return send({ data: shown ? [{ id, object: "model", owned_by: "llamacpp" }] : [] });
      case "/v1/model": prompts.push(raw); await answer; return send({ answer: "Local answer" });
      case "/v1/chat/completions":
        if (body.messages.some((m: { role: string }) => m.role === "tool"))
          return send(fakeLlamaCompletion({ role: "assistant", content: "17°C and light rain." }, "stop", id));
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          for (const chunk of fakeLlamaToolStream(call, id)) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          return res.end("data: [DONE]\n\n");
        }
        return send(fakeLlamaCompletion({ role: "assistant", content: null, tool_calls: [call] }, "tool_calls", id, { prompt_tokens: 7800 }));
      default: res.writeHead(404).end();
    }
  });
  const start = (port: number) => new Promise<void>(resolve => server.listen(port, "127.0.0.1", resolve));
  await start(0);
  const port = (server.address() as AddressInfo).port;
  const stop = () => { server.close(); server.closeAllConnections(); };
  onTestFinished(stop);
  return {
    address: `127.0.0.1:${port}`, prompts, stop, resume: () => start(port), reads: () => reads,
    show: (value: boolean) => { shown = value; },
    hold: () => { let release!: () => void; answer = new Promise(resolve => { release = resolve; }); return release; },
  };
}

// The ACP fixture sends its prompt to the port in Fuigo's selected local entry.
const cli = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
if (process.argv[2] === "models") {
  if (!process.env.FUIGO_API_KEY) writeFileSync(new URL("unexpected", import.meta.url), "");
  console.log("Default model: flux-auto\\nAvailable models:\\n  * flux-auto (default)");
  process.exit(0);
}
const pick = process.argv[process.argv.indexOf("-m") + 1];
if (pick?.startsWith("murage-local-")) {
  const config = readFileSync(join(process.env.FUIGO_HOME || join(process.env.HOME, ".fuigo"), "config.toml"), "utf8");
  const entry = config.split('[model."' + pick + '"]')[1].split('[')[0];
  const base = new URL(JSON.parse(entry.match(/^base_url = (.*)$/m)[1]));
  if (base.hostname !== "127.0.0.1") throw Error("unexpected model address");
  const port = join(process.env.FUIGO_HOME || process.env.HOME, "port");
  writeFileSync(port, base.port);
  process.env.FAKE_ENGINE_MODEL_PORT_FILE = port;
  const request = fetch;
  globalThis.fetch = async (...args) => {
    const response = await request(...args);
    process.env.FAKE_ACP_MENTION_REPLY = (await response.clone().json()).answer;
    return response;
  };
  process.env.FAKE_ACP_MENTION_MARKER = "local question";
}
await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-acp-cli.ts")).href)});
`;

async function desktop(flux = false, ollama?: string) {
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    Object.assign(process.env, { VITEST: "true", MURAGE_PROBE_LOCAL_INJECT: "1" });
    const dir = process.env.MURAGE_DATA_DIR, file = join(dir, "stand-in.mjs");
    writeFileSync(file, "#!" + process.execPath + "\\n" + ${JSON.stringify(cli)}, {mode:0o755});
    const config = { instances: { fuigo: { driver: "fuigoAgent", displayName: "Fuigo", config: { cli: file },
      environment: { FAKE_ACP_MCP_READY: "1", FAKE_ACP_TEXT_ONLY: "1" } } } };
    if (${flux}) config.flux = { apiKey: ["sk", "flux", "fixture", "only"].join("-") };
    writeFileSync(join(dir, "config.json"), JSON.stringify(config));
    const request = fetch;
    const ollama = ${JSON.stringify(ollama)};
    const ports = new Set(${JSON.stringify(LOCAL_HOSTS.map(host => new URL(host.baseUrl).port))});
    globalThis.fetch = async (input, init) => {
      const url = new URL(input.url ?? input);
      if (ollama && url.port === "11434") return request("http://" + ollama + url.pathname, init);
      if (ports.has(url.port)) throw new TypeError("no other local servers");
      if (!url.hostname.endsWith("fluxrouter.ai")) return request(input, init);
      if (!config.flux) writeFileSync(join(dir, "unexpected"), "");
      if (url.pathname.endsWith("/models")) return Response.json({data:[{id:"flux-auto",name:"Auto"}]});
      if (url.pathname.endsWith("/key/info")) return Response.json({info:{blocked:false}});
      return new Response(null, {status:404});
    };
  ` });
  onTestFinished(() => fixture.close());
  const { url, dataDir } = fixture.info;
  const desktopSecret = async () => (await (await fetch(url + "/api/desktop-secret")).json() as { secret: string }).secret;
  let secret = await desktopSecret();
  const restart = async () => { await fixture.restart(); secret = await desktopSecret(); };
  const api = async (path: string, method = "GET", data?: unknown) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, body: JSON.stringify(data) });
    expect(response.ok, path + " " + response.status).toBe(true);
    return await response.json() as any;
  };
  const engine = async (query = "") => (await api("/api/instances" + query)).instances.find((row: any) => row.instanceId === "fuigo");
  const initial = await engine();
  expect(initial.snapshot).toMatchObject({ state: "available", authenticated: flux });
  expect(pickerModels(initial, []).some(row => !!row.localServer)).toBe(!!ollama);
  const add = async (address: string) => (await api(routes.servers, "POST", { address, kind: "llamacpp" })).server;
  return { api, engine, add, restart, unexpected: () => existsSync(join(dataDir, "unexpected")) };
}

it.each([false, true])("Use with a bot sends through the tested server and receives its answer (Flux %s)", async flux => {
  const local = await listen();
  const { api, engine, add, unexpected } = await desktop(flux);
  const server = await add(local.address);
  const listed = (await api(routes.list)).servers.find((row: any) => row.id === server.id);
  const id = listed.models[0].id;
  const tested = await api(routes.test(server.id), "POST", { model });
  expect(tested.test.outcome).toBe("tools-work");
  const opened = await engine("?opened=1");
  const pick = pickerModels(opened, []).find(row => row.selection.model === id);
  expect(pick?.selection).toEqual({ instanceId: "fuigo", model: id });
  expect(pick?.localTools).toBe("pass");
  expect(opened.snapshot.authenticated).toBe(flux);
  if (flux) expect(opened.models.default).toBe("flux-auto");
  else expect(routeState(null, opened).state).toBe("ready");
  const bot = (await api("/api/bots")).bots[0];
  if (!flux) expect(bot.modelSelection).toMatchObject(pick!.selection);
  await api(`/api/bots/${bot.id}/tasks/${bot.threadId}`, "PATCH", { modelSelection: pick!.selection });
  const release = local.hold();
  try {
    await api(`/api/bots/${bot.id}/messages`, "POST", { threadId: bot.threadId, text: "local question" });
    await expect.poll(() => local.prompts.some(prompt => prompt.includes("local question")), { timeout: 20000 }).toBe(true);
    await api(routes.server(server.id), "PATCH", { name: "Renamed" });
  } finally { release(); }
  await expect.poll(async () => (await api(`/api/threads/${bot.threadId}/messages?limit=30`)).messages
    .filter((m: any) => m.role === "bot").map((m: any) => m.text), { timeout: 20000 }).toContain("Local answer");
  expect(local.prompts.filter(prompt => prompt.includes("local question"))).toHaveLength(1);
  expect(unexpected()).toBe(false);
}, 90000);

it("a successful test updates Engines when the server gained its first model", async () => {
  const local = await listen();
  local.show(false);
  const { api, engine, add } = await desktop();
  const server = await add(local.address);
  expect((await engine()).models.default).toBe("");
  local.show(true);
  await api(routes.list);
  expect((await api(routes.test(server.id), "POST", { model })).test.outcome).toBe("tools-work");
  expect(routeState(null, await engine()).state).toBe("ready");
}, 60000);

it("an added server updates ordinary engine reads without opening the picker", async () => {
  const first = await listen();
  const { engine, add } = await desktop();
  const server = await add(first.address);
  expect((await engine()).models.default).toBe(server.models[0].id);
}, 60000);

it("a moved server replaces its old list on an ordinary read", async () => {
  const first = await listen(), next = await listen("second-chat");
  const { api, engine, add } = await desktop();
  const server = await add(first.address);
  expect((await engine("?fresh=1")).models.default).toBe(server.models[0].id);
  const moved = (await api(routes.server(server.id), "PATCH", { address: next.address })).server;
  expect(pickerModels(await engine(), []).map(row => row.selection.model)).toEqual([moved.models[0].id]);
}, 60000);

it.each(["remove", "stop", "stop and check"])("%s the only server clears its choice for new bots", async action => {
  const local = await listen();
  const { api, engine, add } = await desktop();
  const server = await add(local.address);
  const id = server.models[0].id;
  expect((await engine("?fresh=1")).models.default).toBe(id);
  if (action === "remove") await api(routes.server(server.id), "DELETE");
  else local.stop();
  if (action === "stop and check") expect((await api(routes.list)).servers[0].status).toBe("not-answering");
  const current = await engine(action === "remove" ? "" : "?opened=1");
  expect(pickerModels(current, []).map(row => row.selection.model)).not.toContain(id);
  expect(routeState(null, current).state).not.toBe("ready");
  expect(routeState({ instanceId: "fuigo", model: id }, current).state).not.toBe("ready");
  expect((await api("/api/bots", "POST", { name: "Another bot" })).bot.modelSelection.model).not.toBe(id);
}, 60000);

it("the empty starter bot gets the first local model before Add returns", async () => {
  const local = await listen();
  const { api, add } = await desktop();
  const starter = async () => (await api("/api/bots")).bots[0].modelSelection;
  expect((await starter()).model).toBe("");
  const server = await add(local.address);
  expect(await starter()).toMatchObject({ instanceId: "fuigo", model: server.models[0].id });
}, 60000);

it("a good test from another window supersedes an empty model list", async () => {
  const local = await listen();
  const { api, engine, add } = await desktop();
  const server = await add(local.address);
  local.show(false);
  expect((await api(routes.list)).servers[0].models).toEqual([]);
  local.show(true);
  expect((await api(routes.test(server.id), "POST", { model })).test.outcome).toBe("tools-work");
  expect(pickerModels(await engine(), []).map(row => row.selection.model)).toEqual([server.models[0].id]);
}, 60000);

it("a new bot inherits the Chief's added server before the first check after restart", async () => {
  const local = await listen();
  const { api, add, restart, unexpected } = await desktop();
  const server = await add(local.address);
  const modelSelection = { instanceId: "fuigo", model: server.models[0].id };
  const chief = (await api("/api/bots")).bots[0];
  await api(`/api/bots/${chief.id}`, "PATCH", { chiefOfStaff: true, chiefScope: "workspace", modelSelection });
  const reads = local.reads();
  await restart();
  expect((await api("/api/bots")).bots[0]).toMatchObject({ id: chief.id, chiefScope: "workspace", modelSelection });
  const next = (await api("/api/bots", "POST", { name: "Another bot" })).bot;
  expect(local.reads()).toBe(reads);
  expect(next.modelSelection).toMatchObject(modelSelection);
  expect(unexpected()).toBe(false);
}, 60000);

it("checking Local models follows automatic Ollama through stop and recovery", async () => {
  const local = await listen();
  const { api, engine, unexpected } = await desktop(false, local.address);
  const id = "ollama::" + model;
  const selection = { instanceId: "fuigo", model: id };
  const check = async () => (await api(routes.list)).servers;
  expect(await check()).toMatchObject([{ id: "ollama", source: "detected", status: "running" }]);
  expect(routeState(null, await engine()).state).toBe("ready");
  local.stop();
  const stopped = await check();
  const offline = await engine();
  expect(routeState(null, offline).state).not.toBe("ready");
  expect(routeState(selection, offline).selectable).toBe(false);
  expect(pickerModels(offline, []).map(row => row.selection.model)).not.toContain(id);
  expect((await api("/api/bots", "POST", { name: "Another bot" })).bot.modelSelection.model).not.toBe(id);
  const silent = [{ id: "ollama", source: "detected", status: "not-answering", models: [] }];
  expect(stopped).toMatchObject(silent);
  expect(await check()).toMatchObject(silent);
  await local.resume();
  expect(await check()).toMatchObject([{ id: "ollama", status: "running" }]);
  const online = await engine();
  expect(routeState(null, online).state).toBe("ready");
  expect(pickerModels(online, []).map(row => row.selection)).toContainEqual(selection);
  expect(unexpected()).toBe(false);
}, 60000);
