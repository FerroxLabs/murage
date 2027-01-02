// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { LOCAL_HOSTS } from "../../server/drivers/local-inject.ts";
import { launchVerificationServer } from "../../scripts/control-murage.ts";
import { LOCAL_MODELS_ROUTES as routes } from "../../shared/local-models.ts";
import { installFirstRunCrew } from "./first-run-crew.ts";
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

async function desktop(flux = false, ollama?: string, codex = false, signIn = false) {
  const lifetime = new AbortController();
  const opened = launchVerificationServer(process.env, lifetime.signal, { instrumentationSource: `
    import { existsSync, mkdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    Object.assign(process.env, { VITEST: "true", MURAGE_PROBE_LOCAL_INJECT: "1" });
    const dir = process.env.MURAGE_DATA_DIR, file = join(dir, "stand-in.mjs");
    const firstBoot = !existsSync(file);
    writeFileSync(file, "#!" + process.execPath + "\\n" + ${JSON.stringify(cli)}, {mode:0o755});
    const config = { language: "en", instances: { fuigo: { driver: "fuigoAgent", displayName: "Fuigo", config: { cli: file },
      environment: { FUIGO_HOME: join(dir, "fuigo-home"), FAKE_ACP_MCP_READY: "1", FAKE_ACP_TEXT_ONLY: "1" } } } };
    if (${codex}) {
      config.engineDiscovery = "explicit";
      const account = join(dir, "codex"), codexCli = join(dir, "stand-in-codex.mjs");
      mkdirSync(account, { recursive: true });
      if (firstBoot) {
        const subject = Buffer.from(JSON.stringify({ sub: "example" })).toString("base64url");
        writeFileSync(join(account, "auth.json"), JSON.stringify({ tokens: { account_id: "example", id_token: "." + subject + "." } }));
        writeFileSync(join(dir, "codex-mode"), "ChatGPT");
      }
      writeFileSync(codexCli, "#!" + process.execPath + "\\n" + ${JSON.stringify(`
        import { readFileSync } from "node:fs";
        if (process.argv[2] === "login") {
          console.log("Logged in using " + readFileSync(new URL("codex-mode", import.meta.url), "utf8"));
          process.exit(0);
        }
        await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-codex-app-server.ts")).href)});
      `)}, { mode: 0o755 });
      const claudeCli = join(dir, "stand-in-claude.mjs"), claudeAccount = join(dir, "claude-account");
      writeFileSync(claudeAccount, "fixture@example.invalid");
      writeFileSync(claudeCli, "#!" + process.execPath + "\\n" + ${JSON.stringify("await import(" + JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-claude-cli.ts")).href) + ");")}, { mode: 0o755 });
      config.instances.claude = { driver: "claudeAgent", displayName: "Claude", config: { cli: claudeCli }, environment: { FAKE_CLAUDE_ACCOUNT_FILE: claudeAccount } };
      config.instances.codex = { driver: "codex", displayName: "Codex", config: { cli: codexCli }, environment: { CODEX_HOME: account, FAKE_CODEX_CALL_LOG: join(dir, "codex-calls") } };
    }
    if (${flux}) config.flux = { apiKey: ["sk", "flux", "fixture", "only"].join("-") };
    if (firstBoot) writeFileSync(join(dir, "config.json"), JSON.stringify(config));
    if (${signIn}) {
      const { ModelSignIns } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/model-signin.ts")).href)});
      const records = ModelSignIns.prototype.records;
      let signIns, waiting;
      const push = () => { if (signIns && waiting) { const message = waiting; waiting = undefined; signIns.apply(message); } };
      ModelSignIns.prototype.records = function () { signIns = this; queueMicrotask(push); return records.call(this); };
      process.on("message", message => { if (message?.type === "murage:model-signin") { waiting = message; push(); } });
    }
    const request = fetch;
    const ollama = ${JSON.stringify(ollama)};
    const ports = new Set(${JSON.stringify(LOCAL_HOSTS.map(host => new URL(host.baseUrl).port))});
    globalThis.fetch = async (input, init) => {
      const url = new URL(input.url ?? input);
      if (ollama && url.port === "11434") return request("http://" + ollama + url.pathname, init);
      if (ports.has(url.port)) throw new TypeError("no other local servers");
      if (${signIn} && url.pathname.endsWith("/codex/models")) return Response.json({ models: [{ slug: "gpt-5.5", display_name: "Plan chat", visibility: "list" }] });
      if (!url.hostname.endsWith("fluxrouter.ai")) return request(input, init);
      if (!config.flux) writeFileSync(join(dir, "unexpected"), "");
      if (url.pathname.endsWith("/models")) return Response.json({data:[{id:"flux-auto",name:"Auto"}]});
      if (url.pathname.endsWith("/key/info")) return Response.json({info:{blocked:false}});
      return new Response(null, {status:404});
    };
  ` });
  let restarting: Promise<void> | undefined;
  onTestFinished(async () => {
    lifetime.abort();
    await restarting?.catch(() => undefined);
    await (await opened.catch(() => undefined))?.close();
  });
  const fixture = await opened;
  const { url, dataDir } = fixture.info;
  const desktopSecret = async () => (await (await fetch(url + "/api/desktop-secret", { signal: lifetime.signal })).json() as { secret: string }).secret;
  let secret = await desktopSecret();
  const restart = () => {
    restarting = fixture.restart().then(async () => { secret = await desktopSecret(); });
    return restarting;
  };
  const request = (path: string, method: string, data?: unknown) =>
    fetch(url + path, { method, signal: lifetime.signal, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, body: JSON.stringify(data) });
  const api = async (path: string, method = "GET", data?: unknown) => {
    const response = await request(path, method, data);
    expect(response.ok, path + " " + response.status).toBe(true);
    return await response.json() as any;
  };
  const engine = async (query = "") => (await api("/api/instances" + query)).instances.find((row: any) => row.instanceId === "fuigo");
  const initial = await engine();
  expect(initial.snapshot).toMatchObject({ state: "available", authenticated: flux });
  expect(pickerModels(initial, []).some(row => !!row.localServer)).toBe(!!ollama);
  const add = async (address: string) => (await api(routes.servers, "POST", { address, kind: "llamacpp" })).server;
  /** The ChatGPT account Murage holds itself, as the app's own window hands it over: connected, or its sign-in ran out. */
  const chatGpt = async (state: "connected" | "needs-sign-in") => {
    fixture.child.send({ type: "murage:model-signin", entries: [{ provider: "chatgpt", connectionId: "signin-chatgpt", revision: "r1", accountId: "example", plan: "plus", state,
      ...(state === "connected" ? { accessToken: "fixture-token", expiresAt: Date.now() + 3_600_000 } : {}) }] });
    await expect.poll(async () => (await api("/api/provider-connections")).connections.find((row: any) => row.id === "signin-chatgpt")?.signIn?.state, { timeout: 20000 }).toBe(state);
  };
  return { api, request, engine, add, restart, url, dataDir, chatGpt, unexpected: () => existsSync(join(dataDir, "unexpected")) };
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
  expect((await api(`/api/threads/${bot.threadId}/messages?limit=30`)).messages.find((m: any) => m.text === "Local answer"))
    .toMatchObject({ engine: { instanceId: "fuigo", model: id } });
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

it("a confirmed new-bot model survives restart and leaves existing bots alone", async () => {
  const local = await listen();
  const { api, request, add, restart, url } = await desktop(true);
  const localServer = await add(local.address);
  const before = (await api("/api/bots")).bots[0];
  const selection = { instanceId: "fuigo", model: "flux-fast", connectionId: "legacy-flux" };
  expect(before.modelSelection).not.toMatchObject(selection);
  const config = await api("/api/config", "PATCH", { newBotModel: selection, ...await payerProof(request, selection) }).catch(() => null);
  expect(config?.newBotModel).toEqual(selection);
  const remoteConfig = await fetch(url + "/api/config");
  expect(await remoteConfig.json()).not.toHaveProperty("newBotModel");
  const remoteSave = await fetch(url + "/api/config", {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ newBotModel: null }),
  });
  expect(remoteSave.status).toBe(404);
  await restart();
  expect((await api("/api/bots", "POST", { name: "Fern" })).bot.modelSelection).toMatchObject(selection);
  const explicit = { instanceId: "fuigo", model: localServer.models[0].id };
  expect((await api("/api/bots", "POST", { name: "Juniper", modelSelection: explicit })).bot.modelSelection).toMatchObject(explicit);
  expect((await api("/api/bots", "POST", { name: "Copy", useDefaultModel: false })).bot.modelSelection).not.toMatchObject(selection);
  expect((await api("/api/bots")).bots.find((bot: { id: string }) => bot.id === before.id).modelSelection).toEqual(before.modelSelection);
  const count = (await api("/api/bots")).bots.length;
  await api("/api/instances/fuigo?whenIdle=1", "PATCH", { enabled: false });
  const unavailable = await request("/api/bots", "POST", { name: "Wren" });
  expect(unavailable.status).toBe(409);
  expect(await unavailable.json()).toMatchObject({ code: "new_bot_payer_unavailable" });
  expect((await api("/api/bots")).bots).toHaveLength(count);
  expect((await api("/api/config", "PATCH", { newBotModel: null })).newBotModel).toBeNull();
  expect((await api("/api/bots", "POST", { name: "Lichen" })).bot.modelSelection).not.toMatchObject(selection);
}, 60000);


type DesktopFixture = Awaited<ReturnType<typeof desktop>>;

async function payerProof(request: DesktopFixture["request"], selection: object, botId?: string) {
  const reading = await request("/api/settings/payer/choices", "POST", { selections: [selection], botId });
  if (reading.status === 404) return {}; // The reviewed tip saved the same route without a quote.
  expect(reading.status).toBe(200);
  const { choices } = await reading.json();
  expect(choices[0]?.confirmation).toEqual(expect.any(String));
  return { payerConfirmation: choices[0].confirmation };
}

async function confirmChatGpt(api: DesktopFixture["api"], request: DesktopFixture["request"]) {
  const { instances } = await api("/api/instances?opened=1");
  const codex = instances.find((row: any) => row.instanceId === "codex");
  expect(codex?.snapshot).toMatchObject({ authenticated: true, billing: "subscription" });
  const selection = { instanceId: "codex", model: codex.models.default };
  expect((await api("/api/config", "PATCH", { newBotModel: selection, ...await payerProof(request, selection) })).newBotModel).toEqual(selection);
  return selection;
}

it("asks again after the confirmed ChatGPT CLI changes to an API key before a new bot is made", async () => {
  const { api, request, restart, dataDir } = await desktop(true, undefined, true);
  await confirmChatGpt(api, request);
  const count = (await api("/api/bots")).bots.length;
  writeFileSync(join(dataDir, "codex-mode"), "an API key");
  await restart();
  const { instances } = await api("/api/instances?opened=1");
  expect(instances.find((row: any) => row.instanceId === "codex")?.snapshot.billing).toBe("metered");
  const created = await request("/api/bots", "POST", { name: "Wren" });
  expect(created.status).toBe(409);
  expect(await created.json()).toMatchObject({ code: "new_bot_payer_unavailable" });
  expect((await api("/api/bots")).bots).toHaveLength(count);
}, 60000);

it("hires starter teammates with the confirmed included payer while Flux is connected", async () => {
  const { api, request } = await desktop(true, undefined, true);
  const selection = await confirmChatGpt(api, request);
  const hireBody = { agents: [{ profileId: "starter-solo-business", key: "draft-partner" }] };
  const hire = await api("/api/setup/hire", "POST", hireBody);
  const hired = (await api("/api/bots")).bots.find((row: any) => row.id === hire.hired[0].botId);
  expect(hired?.modelSelection).toMatchObject(selection);
  expect(await api("/api/setup/hire", "POST", hireBody)).toEqual(hire);
}, 60000);


it("refuses the first turn if the confirmed CLI payer changed after birth", async () => {
  const { api, request, restart, dataDir } = await desktop(true, undefined, true);
  await confirmChatGpt(api, request);
  const { bot } = await api("/api/bots", "POST", { name: "Fern" });
  writeFileSync(join(dataDir, "codex-mode"), "an API key");
  await restart();
  await api(`/api/bots/${bot.id}/messages`, "POST", { threadId: bot.threadId, text: "First question" });
  const calls = join(dataDir, "codex-calls");
  const started = () => existsSync(calls) && readFileSync(calls, "utf8").includes("turn/start");
  const payerNotices = async () => {
    const { messages } = await api(`/api/threads/${bot.threadId}/messages?limit=30`);
    return messages.filter((row: any) => row.tool?.name?.includes("The AI account changed."));
  };
  await expect.poll(async () => started() ? "provider started" : (await payerNotices()).length, { timeout: 20000 }).toBe(1);
  expect(started()).toBe(false);
}, 60000);

it("refuses a Claude plan confirmation after the bot's project begins routing elsewhere", async () => {
  const { api, request, dataDir } = await desktop(true, undefined, true);
  const project = join(dataDir, "example-project");
  mkdirSync(join(project, ".claude"), { recursive: true });
  const { bot } = await api("/api/bots", "POST", { name: "Fern" });
  await api(`/api/bots/${bot.id}`, "PATCH", { cwd: project });
  const { instances } = await api("/api/instances?opened=1");
  const claude = instances.find((row: any) => row.instanceId === "claude");
  expect(claude?.snapshot).toMatchObject({ authenticated: true, billing: "subscription" });
  const selection = { instanceId: "claude", model: claude.models.default };
  const confirmation = await payerProof(request, selection, bot.id);
  writeFileSync(join(project, ".claude", "settings.local.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://example.invalid" } }));
  const changed = await request(`/api/bots/${bot.id}`, "PATCH", {
    settingsScope: "defaults", modelSelection: selection, ifEngineRev: bot.engineRev ?? 0, ...confirmation,
  });
  expect(changed.status).toBe(409);
  expect(await changed.json()).toMatchObject({ code: "settings_payer_changed" });
  expect((await api("/api/bots")).bots.find((row: any) => row.id === bot.id).modelSelection).toEqual(bot.modelSelection);
}, 60000);

it("refuses a Flux confirmation if Fuigo's bare model was overridden before save", async () => {
  const { api, request, dataDir } = await desktop(true);
  const selection = { instanceId: "fuigo", model: "flux-auto" };
  const confirmation = await payerProof(request, selection);
  const dir = join(dataDir, "fuigo-home");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.toml"), '[model."flux-auto"]\nbase_url = "https://example.invalid/v1"\n');
  const changed = await request("/api/config", "PATCH", { newBotModel: selection, ...confirmation });
  expect(changed.status).toBe(409);
  expect((await api("/api/config")).newBotModel).toBeNull();
}, 60000);


it("returns a reviewed starter with the confirmed payer and keeps its receipt local", async () => {
  const { api, request } = await desktop(true, undefined, true);
  const modelSelection = await confirmChatGpt(api, request);
  const path = "/api/starter-profiles";
  const crew = { profileId: "starter-personal-home", selection: { agents: ["home-planner"], skills: [], routines: [], instructions: [] } };
  const { archiveSha256, reviewHash } = await api(path, "POST", { ...crew, action: "preview" });
  const { bots: [imported] } = await api(path, "POST", { ...crew, action: "import", archiveSha256, reviewHash });
  expect(imported.modelSelection).toMatchObject(modelSelection);
  expect(Object.hasOwn(imported.modelSelection, "settingsPayer")).toBe(false);
  const { bots } = await api("/api/bots");
  expect(bots.find((bot: { id: string }) => bot.id === imported.id)?.modelSelection).toEqual(modelSelection);
}, 60000);

const codexStarts = (dataDir: string) => {
  const calls = join(dataDir, "codex-calls");
  return existsSync(calls) ? readFileSync(calls, "utf8").split("turn/start").length - 1 : 0;
};
const answers = async (api: DesktopFixture["api"], threadId: string) =>
  (await api(`/api/threads/${threadId}/messages?limit=30`)).messages.filter((row: any) => row.role === "bot" && row.kind === "text").length;
const flux = { instanceId: "fuigo", model: "flux-auto" };

/** A bot with a chat of its own on paid Flux ("Trip plan") and one that follows the bot. */
async function botWithPinnedChat(api: DesktopFixture["api"], modelSelection: object) {
  const { bot } = await api("/api/bots", "POST", { name: "Moss", modelSelection });
  const { task } = await api(`/api/bots/${bot.id}/tasks`, "POST", { title: "Trip plan" });
  await api(`/api/bots/${bot.id}/tasks/${task.threadId}`, "PATCH", { modelSelection: flux });
  await api(`/api/bots/${bot.id}/tasks/${bot.threadId}`, "POST");
  const engineRev = async () => (await api("/api/bots")).bots.find((row: any) => row.id === bot.id).engineRev ?? 0;
  return { id: bot.id as string, follows: bot.threadId as string, pinned: task.threadId as string, engineRev };
}
const quote = async (api: DesktopFixture["api"], botId: string, selection: object) =>
  (await api("/api/settings/payer/choices", "POST", { botId, selections: [selection] })).choices[0];

it("names the chat that stays on Flux before a plan is confirmed, and that chat goes on through Flux alone", async () => {
  const { api, request, dataDir } = await desktop(true, undefined, true);
  const { instances } = await api("/api/instances?opened=1");
  const plan = { instanceId: "codex", model: instances.find((row: any) => row.instanceId === "codex").models.default };
  const moss = await botWithPinnedChat(api, flux);
  const offered = await quote(api, moss.id, plan);
  expect(offered.payer).toBe("subscription");
  expect(offered.chats).toEqual([{ threadId: moss.pinned, title: "Trip plan", selection: flux, payer: "flux" }]);
  const saved = await request(`/api/bots/${moss.id}`, "PATCH", { settingsScope: "defaults", modelSelection: plan, ifEngineRev: await moss.engineRev(), payerConfirmation: offered.confirmation });
  expect(saved.status).toBe(200);
  const now = (await api(`/api/bots/${moss.id}`)).bot;
  expect(now.modelSelection).toEqual(plan);
  expect(now.tasks.find((row: any) => row.threadId === moss.pinned)).toMatchObject({ modelSelection: flux, followsBotModel: false });
  await api(`/api/bots/${moss.id}/messages`, "POST", { threadId: moss.pinned, text: "Where to first?" });
  await expect.poll(() => answers(api, moss.pinned), { timeout: 20000 }).toBeGreaterThan(0);
  expect(codexStarts(dataDir)).toBe(0);
  await api(`/api/bots/${moss.id}/messages`, "POST", { threadId: moss.follows, text: "Good morning" });
  await expect.poll(() => codexStarts(dataDir), { timeout: 20000 }).toBe(1);
}, 60000);

it("asks again when a chat took a model of its own after the account was offered", async () => {
  const { api, request } = await desktop(true, undefined, true);
  const { instances } = await api("/api/instances?opened=1");
  const plan = { instanceId: "codex", model: instances.find((row: any) => row.instanceId === "codex").models.default };
  const moss = await botWithPinnedChat(api, flux);
  const offered = await quote(api, moss.id, plan);
  await api(`/api/bots/${moss.id}/tasks/${moss.follows}`, "PATCH", { modelSelection: flux });
  const saved = await request(`/api/bots/${moss.id}`, "PATCH", { settingsScope: "defaults", modelSelection: plan, ifEngineRev: await moss.engineRev(), payerConfirmation: offered.confirmation });
  expect(saved.status).toBe(409);
  expect(await saved.json()).toMatchObject({ code: "settings_payer_changed" });
  expect((await api(`/api/bots/${moss.id}`)).bot.modelSelection).toMatchObject(flux);
}, 60000);

/** A Flux bot with a chat on the Claude plan ("Trip plan") and one on the ChatGPT account Murage holds, which then has to sign in again ("Budget"). */
async function botWithExpiredChat() {
  const { api, request, chatGpt } = await desktop(true, undefined, true, true);
  await chatGpt("connected");
  await api("/api/provider-connections/signin-chatgpt/refresh", "POST");
  await expect.poll(async () => JSON.stringify(await api("/api/provider-connections/signin-chatgpt/catalog")), { timeout: 20000 }).toContain("gpt-5.5");
  const { instances } = await api("/api/instances?opened=1");
  const claude = { instanceId: "claude", model: instances.find((row: any) => row.instanceId === "claude").models.default };
  const chatgpt = { instanceId: "fuigo", model: "gpt-5.5", connectionId: "signin-chatgpt" };
  const { bot } = await api("/api/bots", "POST", { name: "Moss", modelSelection: flux });
  const chat = async (title: string, modelSelection: object) => {
    const { task } = await api(`/api/bots/${bot.id}/tasks`, "POST", { title });
    await api(`/api/bots/${bot.id}/tasks/${task.threadId}`, "PATCH", { modelSelection });
    return task.threadId as string;
  };
  const trip = await chat("Trip plan", claude), budget = await chat("Budget", chatgpt);
  const named = async (): Promise<any[]> => (await api("/api/settings/payer/choices")).bots.find((row: any) => row.id === bot.id).chats;
  const own = async () => (await api(`/api/bots/${bot.id}`)).bot.tasks.filter((row: any) => !row.followsBotModel).map((row: any) => row.title).sort();
  const switchThem = async (chats: unknown) => {
    const response = await request(`/api/bots/${bot.id}/threads/follow-model`, "POST", { modelSelection: flux, chats });
    return { status: response.status, body: await response.json() as any };
  };
  await chatGpt("needs-sign-in");
  return { api, chatGpt, bot, claude, chatgpt, trip, budget, named, own, switchThem };
}
const byTitle = (a: { title: string }, b: { title: string }) => a.title.localeCompare(b.title);

it("names the chat whose account has to sign in again, and leaves it on that account once it is back", async () => {
  const { api, bot, chatGpt, claude, chatgpt, trip, budget, named, own } = await botWithExpiredChat();
  const expired = [{ threadId: budget, title: "Budget", selection: chatgpt, payer: "unknown" }, { threadId: trip, title: "Trip plan", selection: claude, payer: "subscription" }];
  expect((await named()).sort(byTitle)).toEqual(expired);
  expect((await quote(api, bot.id, claude)).chats.sort(byTitle)).toEqual(expired);
  await chatGpt("connected");
  expect(await own()).toEqual(["Budget", "Trip plan"]);
  expect((await named()).sort(byTitle)).toEqual([{ ...expired[0], payer: "subscription" }, expired[1]]);
}, 60000);

it("Switch them too changes exactly the chats it named, and shows the new list when one was added or changed", async () => {
  const { api, bot, chatGpt, claude, trip, named, own, switchThem } = await botWithExpiredChat();
  const shown = await named();
  await api(`/api/bots/${bot.id}/tasks/${bot.threadId}`, "PATCH", { modelSelection: claude });
  const added = await switchThem(shown);
  expect(added).toMatchObject({ status: 409, body: { code: "chats_changed" } });
  expect(added.body.chats).toHaveLength(3);
  expect(added.body.chats).toEqual(await named());
  await api(`/api/bots/${bot.id}/tasks/${trip}`, "PATCH", { modelSelection: { instanceId: "codex", model: "another-model" } });
  expect(await switchThem(added.body.chats)).toMatchObject({ status: 409, body: { code: "chats_changed" } });
  expect(await switchThem(undefined)).toMatchObject({ status: 409, body: { code: "chats_changed" } });
  expect(await own()).toHaveLength(3);
  expect(await switchThem(await named())).toMatchObject({ status: 200, body: { switched: 3, busy: 0 } });
  await chatGpt("connected");
  expect(await own()).toEqual([]);
  expect(await named()).toEqual([]);
}, 60000);

it("keeps business setup open when the hire is refused, and is done only once the teammates exist", async () => {
  const { api, request, restart, dataDir } = await desktop(true, undefined, true);
  await confirmChatGpt(api, request);
  writeFileSync(join(dataDir, "codex-mode"), "an API key");
  await restart();
  // The window's own request: a refusal is an error with the answer on it (state/store.tsx api).
  const window = async (path: string, init?: { method?: string; body?: string }) => {
    const response = await request(path, init?.method ?? "GET", init?.body ? JSON.parse(init.body) : undefined);
    const body = await response.json();
    if (!response.ok) throw Object.assign(new Error(body.error), { status: response.status, body });
    return body;
  };
  const crew = async () => (await api("/api/bots")).bots.filter((row: any) => row.installedPackage?.id === "starter-solo-business");
  await expect(installFirstRunCrew(window)).rejects.toMatchObject({ body: { code: "new_bot_payer_unavailable" } });
  expect(await crew()).toEqual([]);
  await api("/api/config", "PATCH", { newBotModel: null });
  const { agents } = await installFirstRunCrew(window);
  const hired = await crew();
  expect(hired).toHaveLength(agents.length);
  expect((await installFirstRunCrew(window)).agents).toEqual(agents);
  expect(await crew()).toHaveLength(hired.length);
}, 60000);

it.each(["bot", "chat"] as const)("choosing the same model again in the %s takes the changed account, and ready says what the send does", async place => {
  const { api, request, restart, dataDir } = await desktop(true, undefined, true);
  const plan = await confirmChatGpt(api, request);
  const { bot } = await api("/api/bots", "POST", { name: "Fern" });
  const ready = async () => (await api("/api/settings/payer/choices")).bots.find((row: any) => row.id === bot.id)?.confirmed;
  const signInAs = (sub: string) => {
    const subject = Buffer.from(JSON.stringify({ sub })).toString("base64url");
    writeFileSync(join(dataDir, "codex", "auth.json"), JSON.stringify({ tokens: { account_id: sub, id_token: "." + subject + "." } }));
  };
  const send = (text: string) => api(`/api/bots/${bot.id}/messages`, "POST", { threadId: bot.threadId, text });
  const refused = async () => (await api(`/api/threads/${bot.threadId}/messages?limit=30`)).messages.filter((row: any) => row.tool?.name?.includes("The AI account changed.")).length;
  signInAs("second");
  await send("First question");
  await expect.poll(refused, { timeout: 20000 }).toBe(1);
  const path = `/api/bots/${bot.id}` + (place === "chat" ? `/tasks/${bot.threadId}` : "");
  const choose = () => api(path, "PATCH", { modelSelection: plan, ...(place === "bot" ? { settingsScope: "defaults" } : {}) });
  await choose();
  await send("Second question");
  await expect.poll(async () => codexStarts(dataDir) ? "sent" : await refused() > 1 ? "refused" : "waiting", { timeout: 20000 }).toBe("sent");
  // A chat's own choice is not the bot's: the bot still has to be asked.
  expect(await ready()).toBe(place === "bot");
  await expect.poll(async () => (await api("/api/bots?messages=0")).bots.find((row: any) => row.id === bot.id)?.busy, { timeout: 20000 }).toBe(false);
  // The new choice is bound to its account in turn.
  signInAs("third");
  await restart();
  await send("Third question");
  await expect.poll(refused, { timeout: 20000 }).toBe(2);
  expect(codexStarts(dataDir)).toBe(1);
  expect(await ready()).toBe(false);
}, 90000);

it.each([
  ["bot", "after restart"], ["chat", "after restart"], ["bot", "live"], ["chat", "live"],
] as const)("choosing the same model again in the %s keeps the confirmed account when the current identity is unknown (%s)", async (place, when) => {
  const { api, request, restart, dataDir } = await desktop(true, undefined, true);
  const plan = await confirmChatGpt(api, request);
  const { bot } = await api("/api/bots", "POST", { name: "Fern" });
  writeFileSync(join(dataDir, "codex-mode"), "an API key");
  if (when === "after restart") await restart();
  await api(`/api/bots/${bot.id}` + (place === "chat" ? `/tasks/${bot.threadId}` : ""), "PATCH", { modelSelection: plan, ...(place === "bot" ? { settingsScope: "defaults" } : {}) });
  await api(`/api/bots/${bot.id}/messages`, "POST", { threadId: bot.threadId, text: "First question" });
  const refused = async () => (await api(`/api/threads/${bot.threadId}/messages?limit=30`)).messages.some((row: any) => row.tool?.name?.includes("The AI account changed."));
  await expect.poll(async () => codexStarts(dataDir) ? "sent" : await refused() ? "refused" : "waiting", { timeout: 20000 }).toBe("refused");
  expect((await api("/api/settings/payer/choices")).bots.find((row: any) => row.id === bot.id)?.confirmed).toBe(false);
}, 60000);
