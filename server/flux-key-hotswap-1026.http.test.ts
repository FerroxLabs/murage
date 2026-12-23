// H76 (LEDGER-1026, Sean 10-31): a running bot picks up a changed Flux key WITHOUT a restart, on the real server over HTTP.
// A bot has a turn in flight; the owner changes the key through the real route (POST /api/flux-connection/mutate, the
// route the Settings panel and the desktop store both end in). The turn in flight finishes on the key it started with; the
// next turn carries the new key; a new key Flux refuses is told to the owner and the old key is not kept.
// A third case puts the bot on a Flux catalog model (a provider route that holds the key). The engine is the in-process fixture of server/testing/fake-ask-driver.ts (hold/release keep a turn live). Each turn's
// start is logged with `fluxKey()`, the function every real driver passes to applyFluxSurface at spawn (claude.ts,
// codex.ts, acp/*.ts); the real ClaudeDriver half is server/drivers/claude-fluxkey-swap.test.ts.
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const OLD = "sk-flux-FAKE_HOTSWAP_OLD", NEXT = "sk-flux-FAKE_HOTSWAP_NEXT", BAD = "sk-flux-FAKE_HOTSWAP_REFUSED";
const commitToken = randomBytes(32).toString("hex");
const echoMcp = `const { existsSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.argv[2];
require("node:readline").createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
  if (method === "tools/list") reply({ tools: [{ name: "echo", inputSchema: { type: "object" } }] });
  if (method === "tools/call") {
    writeFileSync(join(dir, "http-tool-live"), "");
    while (!existsSync(join(dir, "http-tool-release"))) await new Promise(resolve => setTimeout(resolve, 20));
    reply({ content: [{ type: "text", text: "mounted echo result" }] });
  }
});`;
let fixture: VerificationServer;
let headers: Record<string, string> = {};

const api = async (method: string, path: string, body?: unknown, auth?: string) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...headers, ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const askDir = () => join(fixture.info.dataDir, "ask");
const releaseGate = (name: string) => {
  const gate = join(askDir(), name);
  if (existsSync(gate)) unlinkSync(gate);
};
const read = (name: string) => { const file = join(fixture.info.dataDir, name); return existsSync(file) ? readFileSync(file, "utf8") : ""; };
/** The key each turn started with, in order. */
const turnKeys = () => read("turn-keys.log").split("\n").filter(Boolean);
const routeKeys = () => read("route-keys.log").split("\n").filter(Boolean);
const bearers = () => read("bearers.log").split("\n").filter(Boolean);
const bot = async (modelSelection: Record<string, string> = { instanceId: "engine", model: "ask-1" }) => {
  const created = await api("POST", "/api/bots", { name: "Hot swap", modelSelection });
  expect([created.status, created.body.error]).toEqual([201, undefined]);
  await api("PATCH", `/api/bots/${created.body.bot.id}`, { computer: "off", browser: false, composio: false });
  return created.body.bot as { id: string; threadId: string };
};
const send = async (b: { id: string; threadId: string }, text: string) => { const sent = await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text }); expect([sent.status, sent.body.error]).toEqual([202, undefined]); };
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((x: any) => x.id === id)?.busy as boolean;
const replace = async (key: string) => {
  const status = await api("GET", "/api/flux-connection");
  return api("POST", "/api/flux-connection/mutate", { action: "replace", revision: status.body.revision, key });
};

beforeEach(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
    import { join } from 'node:path';
    import { createServer } from 'node:http';
    const dir=process.env.MURAGE_DATA_DIR, askDir=join(dir,'ask'); mkdirSync(askDir,{recursive:true});
    const file=join(dir,'config.json'); const cfg=JSON.parse(readFileSync(file,'utf8'));
    cfg.flux={apiKey:${JSON.stringify(OLD)}}; cfg.instances.engine={driver:'fakeAsk',displayName:'Engine',environment:{FAKE_ASK_DIR:askDir}}; cfg.instances.routed={driver:'claudeAgent',displayName:'Routed',environment:{FAKE_ASK_DIR:askDir}};
    const fluxUrl = 'https://api.fluxrouter.ai/v1';
    cfg.instances.chat = { driver: 'openai-compat', displayName: 'OpenAI-compatible fixture', config: { url: fluxUrl, model: 'flux-fast' } };
    cfg.instances.grok = { driver: 'grok', displayName: 'Grok fixture', config: { url: fluxUrl } };
    const mcpFile = join(dir, 'fixture-mcp.cjs');
    writeFileSync(mcpFile, ${JSON.stringify(echoMcp)});
    cfg.mcpServers = { rotation: { command: process.execPath, args: [mcpFile, dir], enabled: true } };
    writeFileSync(file,JSON.stringify(cfg));
    delete process.env.FLUX_API_KEY;
    process.env.MURAGE_MODEL_PROVIDER_COMMIT_TOKEN=${JSON.stringify(commitToken)};
    const originalFetch=globalThis.fetch;
    const modelPeer = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { messages, tools } = JSON.parse(raw);
      const last = messages.at(-1);
      const key = req.headers.authorization === 'Bearer ' + ${JSON.stringify(OLD)} ? 'old'
        : req.headers.authorization === 'Bearer ' + ${JSON.stringify(NEXT)} ? 'next' : 'unknown';
      const body = last.role === 'tool' ? last.content : null;
      // a room also asks the model for memory candidates (no tools); only the bot turn's own rounds are logged
      if (tools?.length) appendFileSync(join(dir, 'http-rounds.jsonl'), JSON.stringify({ key, body }) + '\\n');
      const echo = tools?.find(tool => tool.function.name === 'rotation_echo');
      const ask = key === 'old' && last.role === 'user' && JSON.stringify(last.content).includes('Start the held HTTP tool');
      const toolCall = ask && echo ? [{ index: 0, id: 'fixture-call', type: 'function', function: { name: echo.function.name, arguments: '{}' } }] : undefined;
      const answer = key === 'next' ? 'HTTP turn used the new key' : body ? 'HTTP turn finished with the tool' : 'Tool missing';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const delta of [toolCall ? { tool_calls: toolCall } : { content: answer }, {}]) {
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta, ...(Object.keys(delta).length ? {} : { finish_reason: toolCall ? 'tool_calls' : 'stop' }) }] }) + '\\n\\n');
      }
      res.end('data: [DONE]\\n\\n');
    });
    await new Promise(resolve => modelPeer.listen(0, '127.0.0.1', resolve));
    modelPeer.unref();
    const modelUrl = 'http://127.0.0.1:' + modelPeer.address().port;
    globalThis.fetch=(input,init)=>{
      const url=String(input);
      if(url.startsWith('https://api.fluxrouter.ai/')){
        const bearer=(new Headers(init?.headers).get('authorization')??'').replace(/^Bearer /,'');
        appendFileSync(join(dir,'bearers.log'), bearer+'\\n'); appendFileSync(join(dir,'urls.log'), Date.now()+' '+bearer.slice(-4)+' '+url+'\\n');
        if(bearer===${JSON.stringify(BAD)})return Promise.resolve(new Response(JSON.stringify({error:{message:'invalid key'}}),{status:401}));
        if(url===fluxUrl+'/chat/completions' && existsSync(join(dir,'http-witness'))) return originalFetch(modelUrl,init);
        // the new key's catalog answers slowly: the save must wait for it, so the next send does not meet an empty catalog
        if(url==='https://api.fluxrouter.ai/v1/models')return new Promise(resolve=>setTimeout(()=>resolve(new Response(JSON.stringify({data:[{id:'flux-fast'},{id:'flux-standard'}]}))),bearer===${JSON.stringify(NEXT)}?1500:0));
        return Promise.resolve(new Response('{}',{status:404}));
      }
      if(url.startsWith('https://'))return Promise.reject(new TypeError('External network blocked in fixture'));
      return originalFetch(input,init);
    };
    const flux=await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "flux-config.ts")).href)});
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers", "builtIn.ts")).href)});
    const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing", "fake-ask-driver.ts")).href)});
    const { CliMountRelay } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers", "cli-mount-relay.ts")).href)});
    const waitForGate = async name => {
      while (existsSync(join(askDir, name))) await new Promise(resolve => setTimeout(resolve, 20));
    };
    // the second kind is one the Flux catalog can route (shared/provider-engine.ts), so a bot on it holds a provider route
    for (const kind of ['fakeAsk','claudeAgent']) {
      const driver=makeAskDriver(kind); const create=driver.create.bind(driver);
      driver.create=async(input)=>{ const instance=await create({...input,environment:{...input.environment,FAKE_ASK_DIR:askDir}}); const sendTurn=instance.adapter.sendTurn.bind(instance.adapter);
        const stopAll = instance.adapter.stopAll.bind(instance.adapter);
        let relay;
        instance.adapter.stopAll=async()=>{ await relay?.finish(); await stopAll(); };
        instance.adapter.sendTurn=async(turn)=>{
          appendFileSync(join(dir,'turn-keys.log'), (flux.fluxKey()??'none')+'\\n');
          appendFileSync(join(dir,'route-keys.log'), (turn.providerRoute?.apiKey??'none')+'\\n');
          if (existsSync(join(askDir, 'mount')) && !relay) {
            const child = "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{ const {id,params}=JSON.parse(line); console.log(JSON.stringify({jsonrpc:'2.0',id,result:{content:[{type:'text',text:params.arguments.text}]}})); });";
            relay = await CliMountRelay.create(turn, { fixture: { command: process.execPath, args: ['-e', child] } }, {}, null);
            writeFileSync(join(dir,'relay.json'), JSON.stringify({ socket: relay.socketPath, ticket: relay.ticket }), { mode: 0o600 });
          }
          await waitForGate('hold-submit');
          const accepted = await sendTurn(turn);
          if (existsSync(join(askDir, 'hold-handback'))) {
            await waitForGate('hold-handback');
            setImmediate(() => writeFileSync(join(askDir, 'handback'), ''));
          }
          return accepted;
        }; return instance; };
      BUILT_IN_DRIVERS.push(driver);
    }
    setInterval(()=>{ writeFileSync(join(dir,'held.json'),JSON.stringify({effective:flux.fluxKey()??'',env:process.env.FLUX_API_KEY??null})); },100).unref();
  ` });
  mkdirSync(askDir(), { recursive: true });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 60_000);
afterEach(async () => {
  if (!fixture) return;
  releaseGate("hold-submit");
  releaseGate("hold-handback");
  await fixture.close();
});

it("a bot with a turn in flight: the key changes at once, the turn finishes on the old key, the next turn uses the new one", async () => {
  const b = await bot();
  writeFileSync(join(askDir(), "hold"), "");
  await send(b, "first request");
  await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 15_000 }).toBe(true);
  expect(await busy(b.id)).toBe(true);
  expect(turnKeys()).toEqual([OLD]);

  // The owner changes the key while the bot works: saved, no restart asked.
  const changed = await replace(NEXT);
  expect(changed.status).toBe(200);
  expect(changed.body).toMatchObject({ configured: true, conflict: false });
  expect(changed.body).not.toHaveProperty("restartRequired");
  expect(JSON.stringify(changed.body)).not.toContain("FAKE");
  // The save retired the engines held warm with the old key (the server's own log line, server/drivers/warm-pool.ts drainKey).
  expect(readFileSync(fixture.info.logPath, "utf8")).toContain("warm pool drain reason=flux-key-changed");
  // The turn in flight is not cut: it is still live and still on the key it started with.
  expect(existsSync(join(askDir(), "live"))).toBe(true);
  expect(await busy(b.id)).toBe(true);
  expect(turnKeys()).toEqual([OLD]);

  writeFileSync(join(askDir(), "release"), readFileSync(join(askDir(), "live"), "utf8"));
  await expect.poll(() => busy(b.id), { timeout: 20_000 }).toBe(false);
  await send(b, "second request");
  await expect.poll(() => turnKeys().length, { timeout: 15_000 }).toBe(2);
  expect(turnKeys()).toEqual([OLD, NEXT]);

  // The server holds no copy of the old key, and Flux sees only the new one from the swap on.
  await expect.poll(() => JSON.parse(read("held.json") || "{}").effective, { timeout: 10_000 }).toBe(NEXT);
  expect(read("held.json")).not.toContain(OLD);
  const before = bearers().length;
  expect((await api("POST", "/api/flux-connection/test", {})).status).toBe(200);
  expect(new Set(bearers().slice(before))).toEqual(new Set([NEXT]));
}, 120_000);

it.each([
  { lane: "direct", action: "mutate" },
  { lane: "direct", action: "replace" },
  { lane: "direct handback", action: "mutate" },
  { lane: "room handback", action: "mutate" },
  { lane: "direct", action: "disconnect and reconnect" },
  { lane: "direct setup", action: "mutate" },
  { lane: "room setup", action: "mutate" },
])("catalog turn tool delivery: $lane, $action", async ({ lane, action }) => {
  expect((await api("POST", "/api/provider-connections/legacy-flux/refresh", {})).status).toBe(200);
  const b = await bot({ instanceId: "routed", connectionId: "legacy-flux", model: "flux-fast" });
  const handback = lane.endsWith("handback");
  const setup = lane.endsWith("setup");
  if (handback) writeFileSync(join(askDir(), "hold-handback"), "");
  if (setup) writeFileSync(join(askDir(), "hold-submit"), "");
  const room = lane.startsWith("room") ? await api("POST", "/api/groups", {
    name: "Hot swap room", memberIds: [b.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: b.id } },
  }) : undefined;
  if (room) expect(room.status).toBe(201);
  const threadId = room?.body.group.threadId ?? b.threadId;
  writeFileSync(join(askDir(), "mount"), "");
  writeFileSync(join(askDir(), "hold"), "");
  const sendRequest = async (text: string) => {
    if (room) expect((await api("POST", `/api/groups/${room.body.group.id}/messages`, { text })).status).toBeLessThan(300);
    else await send(b, text);
  };
  await sendRequest("Use a tool while I change Flux settings");
  const ready = setup ? join(fixture.info.dataDir, "relay.json") : join(askDir(), "live");
  await expect.poll(() => existsSync(ready), { timeout: 15_000 }).toBe(true);

  const relay = JSON.parse(read("relay.json"));
  const socket = connect(relay.socket);
  socket.setTimeout(15_000, () => socket.destroy(new Error("Fixture tool relay timed out")));
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  const call = async (id: number, word: string) => {
    socket.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "echo", arguments: { text: word } } }) + "\n");
    const { value } = await lines.next();
    return value ? JSON.parse(value) : null;
  };
  const result = (id: number, word: string) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: word }] } });
  try {
    await once(socket, "connect");
    socket.write(JSON.stringify({ server: "fixture", ticket: relay.ticket }) + "\n");
    expect(await call(1, "before rotation")).toEqual(result(1, "before rotation"));
    if (action === "disconnect and reconnect") {
      const { body: connected } = await api("GET", "/api/flux-connection");
      expect((await api("POST", "/api/flux-connection/mutate", { action: "disconnect", revision: connected.revision })).body.configured).toBe(false);
      const { body: disconnected } = await api("GET", "/api/flux-connection");
      expect((await api("POST", "/api/flux-connection/mutate", { action: "connect", revision: disconnected.revision, key: OLD })).body.configured).toBe(true);
      expect(await call(2, "after reconnection")).toBeNull();
      return;
    }
    if (action === "mutate") {
      expect((await replace(NEXT)).status).toBe(200);
    } else {
      const { body } = await api("GET", "/api/flux-connection");
      const desktop = (update: object) => api("POST", "/api/flux-connection/replace", update, commitToken);
      const reservation = await desktop({ phase: "begin", input: { action: "replace", revision: body.revision, key: NEXT } });
      expect(reservation.status).toBe(200);
      const { lease } = reservation.body;
      expect((await desktop({ phase: "commit", lease })).status).toBe(200);
      expect((await desktop({ phase: "finish", lease })).status).toBe(200);
    }
    if (setup) {
      expect(await call(2, "before prompt submission")).toBeNull();
      expect(existsSync(join(askDir(), "live"))).toBe(false);
      // the held prompt now reaches the turn's own submission check: nothing was written yet, so the rotated key refuses it
      releaseGate("hold-submit");
      await expect.poll(async () => existsSync(join(askDir(), "live")) || !(await busy(b.id)), { timeout: 15_000 }).toBe(true);
      expect(existsSync(join(askDir(), "live"))).toBe(false);
      return;
    }
    if (handback) {
      releaseGate("hold-handback");
      await expect.poll(() => existsSync(join(askDir(), "handback")), { timeout: 15_000 }).toBe(true);
    }
    expect(await call(2, "after rotation")).toEqual(result(2, "after rotation"));
    const reply = "Finished with the tool result";
    writeFileSync(join(askDir(), "reply.txt"), reply);
    writeFileSync(join(askDir(), "release"), readFileSync(join(askDir(), "live"), "utf8"));
    await expect.poll(async () => (await api("GET", `/api/threads/${threadId}/messages`)).body.messages.map((message: { text?: string }) => message.text), { timeout: 15_000 }).toContain(reply);
    await expect.poll(() => busy(b.id), { timeout: 15_000 }).toBe(false);
    await sendRequest("Use the new connection");
    await expect.poll(routeKeys, { timeout: 15_000 }).toEqual([OLD, NEXT]);
  } finally {
    socket.destroy();
  }
}, 120_000);

it.each([
  { instanceId: "chat", lane: "direct", after: "finish" },
  { instanceId: "grok", lane: "direct", after: "finish" },
  { instanceId: "chat", lane: "room", after: "finish" },
  { instanceId: "grok", lane: "room", after: "finish" },
  { instanceId: "chat", lane: "room", after: "Stop" },
  { instanceId: "chat", lane: "room", after: "disconnect" },
])("the real $instanceId adapter, $lane turn, held tool result across rotation: $after", async ({ instanceId, lane, after }) => {
  writeFileSync(join(fixture.info.dataDir, "http-witness"), "");
  expect((await api("POST", "/api/provider-connections/legacy-flux/refresh", {})).status).toBe(200);
  const b = await bot({ instanceId, connectionId: "legacy-flux", model: "flux-fast" });
  expect((await raiseLevel(api, b.id, { noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true })).status).toBe(200);
  // H76 room case: the room's own send route (POST /api/groups/:id/messages), its member turn and its submission validator
  const room = lane === "room" ? await api("POST", "/api/groups", {
    name: "Hot swap room", memberIds: [b.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: b.id } },
  }) : undefined;
  if (room) expect(room.status).toBe(201);
  const threadId = room?.body.group.threadId ?? b.threadId;
  const sendRequest = async (text: string) => {
    if (room) expect((await api("POST", `/api/groups/${room.body.group.id}/messages`, { text })).status).toBeLessThan(300);
    else await send(b, text);
  };
  const rounds = () => read("http-rounds.jsonl").split("\n").filter(Boolean).map(line => JSON.parse(line) as { key: string; body: string | null });
  const messages = async () => (await api("GET", `/api/threads/${threadId}/messages`)).body.messages.map((message: { text?: string }) => message.text);
  await sendRequest("Start the held HTTP tool");
  await expect.poll(() => rounds().length, { timeout: 15_000 }).toBe(1);
  await expect.poll(() => existsSync(join(fixture.info.dataDir, "http-tool-live")), { timeout: 15_000 }).toBe(true);
  expect(rounds()).toEqual([{ key: "old", body: null }]);
  expect((await replace(NEXT)).status).toBe(200);
  if (after === "Stop") expect((await api("POST", `/api/groups/${room!.body.group.id}/interrupt`, {})).status).toBe(200);
  if (after === "disconnect") {
    const { body: connected } = await api("GET", "/api/flux-connection");
    expect((await api("POST", "/api/flux-connection/mutate", { action: "disconnect", revision: connected.revision })).body.configured).toBe(false);
  }
  writeFileSync(join(fixture.info.dataDir, "http-tool-release"), "");
  await expect.poll(() => busy(b.id), { timeout: 15_000 }).toBe(false);
  if (after !== "finish") {
    // a Stop or a disconnect mid-answer still ends the turn: the held tool result never reaches the model
    expect(rounds()).toEqual([{ key: "old", body: null }]);
    expect(await messages()).not.toContain("HTTP turn finished with the tool");
    if (after === "disconnect") return;
  } else {
    expect(rounds()).toEqual([{ key: "old", body: null }, { key: "old", body: expect.stringContaining("mounted echo result") }]);
    await expect.poll(messages, { timeout: 15_000 }).toContain("HTTP turn finished with the tool");
  }
  await sendRequest("Use the replacement for this HTTP turn");
  await expect.poll(() => rounds().at(-1), { timeout: 15_000 }).toEqual({ key: "next", body: null });
  await expect.poll(messages, { timeout: 15_000 }).toContain("HTTP turn used the new key");
}, 120_000);

it("a new key Flux refuses, saved while a turn runs, is told to the owner and the old key is not silently kept", async () => {
  const b = await bot();
  writeFileSync(join(askDir(), "hold"), "");
  await send(b, "request on the old key");
  await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 15_000 }).toBe(true);
  expect(turnKeys()).toEqual([OLD]);

  const changed = await replace(BAD);
  expect(changed.status).toBe(200);
  const swapped = Date.now();
  writeFileSync(join(askDir(), "release"), readFileSync(join(askDir(), "live"), "utf8"));
  await expect.poll(() => busy(b.id), { timeout: 20_000 }).toBe(false);

  // The owner is told: Flux refused this key (the Test button's answer and the Settings key state).
  const tested = await api("POST", "/api/flux-connection/test", {});
  expect(tested.status).toBe(200);
  expect(tested.body).toMatchObject({ code: "unauthorized" });
  expect(typeof tested.body.error).toBe("string");
  expect(JSON.stringify(tested.body)).not.toContain("FAKE");
  await expect.poll(async () => (await api("GET", "/api/config")).body.flux?.keyState, { timeout: 15_000 }).toBe("refused");
  // The next request carries the key the owner just saved, never the old one.
  await send(b, "request on the refused key");
  await expect.poll(() => turnKeys().length, { timeout: 15_000 }).toBe(2);
  expect(turnKeys()).toEqual([OLD, BAD]);
  expect(read("held.json")).not.toContain(OLD);
  // A Flux call that began before the save may still finish on the old key; none starts on it after.
  const after = read("urls.log").split("\n").filter(Boolean).map(line => line.split(" ")).filter(([at]) => Number(at) > swapped).map(([, tail]) => tail);
  expect(after).toContain(BAD.slice(-4));
  expect(after).not.toContain(OLD.slice(-4));
}, 120_000);

it("a bot on a Flux catalog model (a provider route holding the key) is not cut by a key change and its next turn routes on the new key", async () => {
  expect((await api("POST", "/api/provider-connections/legacy-flux/refresh", {})).status).toBe(200);
  const b = await bot({ instanceId: "routed", connectionId: "legacy-flux", model: "flux-fast" });
  writeFileSync(join(askDir(), "hold"), "");
  await send(b, "first request");
  await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 15_000 }).toBe(true);
  expect(routeKeys()).toEqual([OLD]);

  const changed = await replace(NEXT);
  expect(changed.status).toBe(200);
  // The catalog is already read under the new key when the save answers: the very next send is not refused as "not listed".
  const catalog = await api("GET", "/api/provider-connections/legacy-flux/catalog");
  expect(catalog.body.models.map((model: any) => model.id)).toContain("flux-fast");
  expect(existsSync(join(askDir(), "live"))).toBe(true);
  expect(await busy(b.id)).toBe(true);
  writeFileSync(join(askDir(), "release"), readFileSync(join(askDir(), "live"), "utf8"));
  await expect.poll(() => busy(b.id), { timeout: 20_000 }).toBe(false);
  await send(b, "second request");
  await expect.poll(() => routeKeys().length, { timeout: 15_000 }).toBe(2);
  expect(routeKeys()).toEqual([OLD, NEXT]);
}, 120_000);
