import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { fixtureNativeShim } from "./testing/native-launch-fixture.ts";
import { boundProxyTerminal, spawnBoundProxy } from "./testing/bound-proxy-fixture.ts";
import { createInterface } from "node:readline";
import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { type EngineClient } from "./drivers/headless-browser-proxy.ts";
import { shouldMountLocalComputer } from "./local-routing.ts";
import { dataDirLeasePaths } from "../electron/data-dir-lease.mjs";

// Isolated HTTP server and fake Claude only. The descriptor mounts a fake host
// connection; the fake engine records its configuration and never starts MCP.
//
// Platform admission is explicit and never faked (audit D5). What each host
// actually supports, per server/local-routing.ts:
//   darwin: Auto and explicit Local both mount host control.
//   linux:  explicit Local mounts the supervised Linux driver; Auto mounts it too
//           (flipped by MAIN-RULING n4:13486 B, behind the warning and the one-time card).
//   win32:  Auto mounts host control (flipped by MAIN-RULING n4:13486 B); the explicit
//           Local row is as it was (not run off Windows).
type HostOutcome = "host" | "none";
const HOST_ADMISSION: Partial<Record<NodeJS.Platform, Record<"auto" | "local", HostOutcome>>> = {
  darwin: { auto: "host", local: "host" },
  linux: { auto: "host", local: "host" },
  win32: { auto: "host", local: "none" },
};
const admission = HOST_ADMISSION[process.platform];

const fakeHostSource = `import { createInterface } from 'node:readline';
const rl=createInterface({input:process.stdin});
for await(const line of rl){const rpc=JSON.parse(line);if(rpc.id===undefined)continue;let result;
if(rpc.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'isolated-fake-host',version:'1'}};
else if(rpc.method==='tools/list')result={tools:[{name:'get_screen_size',description:'No computer action',inputSchema:{type:'object',properties:{}}}]};
else if(rpc.method==='tools/call'&&rpc.params.name==='get_screen_size')result={content:[{type:'text',text:'isolated-host-pong'}]};
else if(rpc.method==='tools/call'&&rpc.params.name==='get_cursor_position')result={content:[{type:'text',text:'driver-child:'+process.pid}]};
else result={isError:true,content:[{type:'text',text:'unsupported fixture request'}]};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:rpc.id,result})+String.fromCharCode(10));}`;

let fixture: VerificationServer, model: string, headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
};
const dump = (second: boolean) => {
  try { return withTurnSecrets(JSON.parse(readFileSync(second ? join(fixture.info.dataDir, "second-dump.json") : fixture.fixtureDumpPath, "utf8"))); }
  catch { return null; }
};
const state = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id);
const task = async (bot: any) => (await state(bot.id)).tasks.find((item: any) => item.threadId === bot.threadId);
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];

// MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: drive the actual admitted
// proxy through final ingress; the generic browser client has no spawn binding.
async function boundHostClient(spec: { command: string; args: string[]; env: Record<string, string> }): Promise<EngineClient & { terminal(): unknown }> {
  const child = await spawnBoundProxy("hostComputer", spec.command, spec.args, { env: { ...process.env, ...spec.env } });
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  let serial = 0, ended = false;
  const closed = new Promise<void>(resolve => child.once("close", () => {
    ended = true;
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error("fixture proxy closed")); }
    pending.clear(); resolve();
  }));
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    const rpc = JSON.parse(line), item = pending.get(rpc.id);
    if (!item) return;
    pending.delete(rpc.id); clearTimeout(item.timer);
    rpc.error ? item.reject(new Error("fixture proxy refused")) : item.resolve(rpc.result);
  });
  child.stderr.resume();
  return {
    terminal: () => boundProxyTerminal(child),
    request(method, params) {
      if (ended) return Promise.reject(new Error("fixture proxy closed"));
      return new Promise((resolve, reject) => {
        const id = ++serial, timer = setTimeout(() => { pending.delete(id); reject(new Error("fixture proxy deadline")); }, 5000);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    async close() { child.stdin.end(); await closed; lines.close(); },
  };
}

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: `
    const fs=await import('node:fs');const path=await import('node:path');const net=await import('node:net');const {randomUUID}=await import('node:crypto');
    process.env.MURAGE_USER_DATA=process.env.MURAGE_DATA_DIR;
    const dataDir=fs.realpathSync(process.env.MURAGE_DATA_DIR);
    const hostSource=${JSON.stringify(fakeHostSource)};
    if(process.platform==='linux'){
      // A supervised Linux driver descriptor that passes the real validation:
      // private descriptor, executable fake driver with its file identity,
      // a live private socket and live owner/daemon processes.
      const driverDir=path.join(dataDir,'fake-cua-driver');fs.mkdirSync(driverDir,{mode:0o700});
      const driver=path.join(driverDir,'fake-cua-driver.mjs');
      fs.writeFileSync(driver,'#!'+process.execPath+String.fromCharCode(10)+hostSource);fs.chmodSync(driver,0o755);
      const socketDir=path.join(dataDir,'cua');fs.mkdirSync(socketDir,{mode:0o700});fs.chmodSync(socketDir,0o700);
      const socketPath=path.join(socketDir,'d.sock');
      const daemon=net.createServer(socket=>socket.destroy());
      await new Promise((resolve,reject)=>{daemon.once('error',reject);daemon.listen(socketPath,resolve);});
      daemon.unref();fs.chmodSync(socketPath,0o600);
      const stat=fs.statSync(driver,{bigint:true});
      const fileIdentity=Object.fromEntries(['dev','ino','uid','gid','mode','size','mtimeNs','ctimeNs'].map(key=>[key,String(stat[key])]));
      fs.writeFileSync(path.join(dataDir,'cua-connection.json'),JSON.stringify({schemaVersion:1,mode:'linux-x11-supervised',platform:'linux',session:'x11',enabled:true,status:'ready',ownerPid:process.pid,generation:randomUUID().replace(/-/g,"").slice(0,12),
        driver:{path:driver,version:'0.73.7',source:'path',manifestSchema:'1',fileIdentity},
        daemon:{socketPath,pid:process.pid,contractVersion:'0.9.0',toolsListSchemaVersion:'1',capabilityVersion:'1',mcpProtocolVersion:'2025-06-18'},
        mcp:{command:driver,args:['mcp','--embedded','--socket',socketPath],env:{CUA_DRIVER_EMBEDDED:'1',CUA_DRIVER_HOST_BUNDLE_ID:'com.murage.app',CUA_DRIVER_RS_UPDATE_CHECK:'false',CUA_DRIVER_RS_TELEMETRY_ENABLED:'false'}},
        toolNames:['click','get_window_state','list_apps','type_text','get_screen_size','get_cursor_position'],doctorWarnings:[]}),{mode:0o600});
    }else{
      const driver=path.join(dataDir,'fake-host-driver.mjs');fs.writeFileSync(driver,'#!'+process.execPath+String.fromCharCode(10)+hostSource);fs.chmodSync(driver,0o755);
      fs.writeFileSync(path.join(dataDir,'cua-connection.json'),JSON.stringify({mode:'embedded',status:'ready',generation:'0123456789ab',socketPath:path.join(dataDir,'cua.sock'),mcpCommand:driver,mcpArgs:['mcp'],mcpEnv:{FIXTURE_HOST_SECRET:'synthetic-host-only',CUA_DRIVER_RS_TELEMETRY_ENABLED:'0',CUA_DRIVER_RS_UPDATE_CHECK:'false'}}));
    }
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.second={...cfg.instances.verification,displayName:'Second isolated engine',environment:{FAKE_CLAUDE_DUMP:path.join(process.env.MURAGE_DATA_DIR,'second-dump.json')}};
    fs.writeFileSync(file,JSON.stringify(cfg));process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
  ` });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
}, 30000);
afterAll(async () => {
  try { if (fixture && process.env.MURAGE_CONCURRENCY_DIAGNOSTIC === "1") {
    const evidence = mkdtempSync(join(tmpdir(), "murage-concurrency-diagnostic-"));
    for (const name of ["cua-connection.json", "fake-claude-dump.json", "second-dump.json"]) { try { cpSync(join(fixture.info.dataDir, name), join(evidence, name)); } catch { /* absent on this platform */ } }
    console.info("isolated diagnostic preserved", { evidence, logPath: fixture.info.logPath });
  } } finally { await fixture?.close(); }
});

it("defines host-control admission for this platform and matches the routing policy", () => {
  if (!admission) throw new Error(`No host-control admission is defined for ${process.platform}; add its real supported scenario before running this suite.`);
  for (const destination of ["auto", "local"] as const) {
    expect(shouldMountLocalComputer({ requested: destination === "local" ? "local" : undefined, hostPlatform: process.platform, providerSupportsLocal: true }), destination)
      .toBe(admission[destination] === "host");
  }
});

it.each(["auto", "local"] as const)(`runs distinct %s bots on ${process.platform} with the host control this platform supports and cancels only one`, async (destination) => {
  if (!admission) throw new Error(`No host-control admission is defined for ${process.platform}.`);
  const outcome = admission[destination];
  const bots: any[] = [];
  const clients: Array<EngineClient & { terminal(): unknown }> = [];
  try {
    for (const instanceId of ["verification", "second"]) {
      const created = await api("POST", "/api/bots", { name: `${destination} concurrency ${instanceId}`, modelSelection: { instanceId, model } });
      expect(created.status).toBe(201);
      const bot = created.body.bot; bots.push(bot);
      // Auto bots are pre-confirmed for this computer; the one-time confirmation
      // itself is covered by server/auto-computer-consent-api.test.ts.
      const configured = await api("PATCH", `/api/bots/${bot.id}`, { ...(destination === "local" ? { computer: "local" } : { computer: null, hostComputerConsent: "allowed" }), browser: false, composio: false });
      expect(configured.status).toBe(200);
      expect((await state(bot.id)).computer).toBe(destination === "local" ? "local" : undefined);
    }
    expect(bots[0].id).not.toBe(bots[1].id);


    for (let i = 0; i < bots.length; i++) {
      const bot = bots[i], label = `${destination}-concurrency-${i}`;
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_hold_authority__ ${label}` })).status).toBe(202);
      await expect.poll(async () => {
        if ((JSON.stringify(dump(i === 1)?.prompt) ?? "").includes(label)) return "engine-started";
        const error = (await messages(bot.threadId)).find(message => message.tool?.name?.includes("Another thread is using this computer") || message.tool?.name?.includes("CUA Driver is not ready") || message.tool?.name?.startsWith("error:"));
        if (error) return `rejected: ${error.tool.name}`;
        return "waiting";
      }, { timeout: 10000 }).toBe("engine-started").catch(async error => {
        console.info("isolated dispatch evidence", { destination, platform: process.platform, botIndex: i, messages: (await messages(bot.threadId)).map(message => ({ type: message.type, tool: message.tool?.name })), logPath: fixture.info.logPath });
        throw error;
      });
      if (outcome === "host") expect(dump(i === 1).mcpConfig.mcpServers.computer).toBeTruthy();
      else expect(dump(i === 1).mcpConfig.mcpServers.computer).toBeUndefined();
    }
    const first = dump(false), second = dump(true);
    expect(first.pid).not.toBe(second.pid);
    const workspaces = await Promise.all(bots.map(async bot => (await task(bot)).cwd));
    expect(workspaces[0]).not.toBe(workspaces[1]);
    // the harness works under its lease's canonical data dir (on Windows the
    // long, case-folded spelling of the mkdtemp path)
    for (const cwd of workspaces) expect(cwd).toContain(dataDirLeasePaths(fixture.info.dataDir).canonicalDataDir);
    for (const bot of bots) expect((await task(bot)).busy).toBe(true);
    if (outcome === "host") {
      for (const captured of [first, second]) {
        const mounted = captured.mcpConfig.mcpServers.computer;
        // MAIN RULING INT-CONFLICT-DEFAULT: retain the exact native shim and
        // metered prefix checks alongside the actual supervised proxy below.
        fixtureNativeShim(captured.wireMcpConfig.mcpServers.computer, "computer");
        expect(mounted.args.some((arg: string) => arg.includes("host-computer-proxy"))).toBe(true);
        expect(JSON.stringify(mounted)).not.toContain("fake-host-driver");
        expect(JSON.stringify(mounted)).not.toContain("fake-cua-driver");
        expect(JSON.stringify(mounted)).not.toContain("synthetic-host-only");
        if (process.env.MURAGE_CONCURRENCY_DIAGNOSTIC === "1") {
          const direct = new URL("/api/internal/host-computer", mounted.env.MURAGE_CONTROL_URL);
          direct.searchParams.set("botId", mounted.env.MURAGE_BOT_ID); direct.searchParams.set("threadId", mounted.env.MURAGE_THREAD_ID);
          const response = await fetch(direct, { method: "POST", headers: { authorization: `Bearer ${mounted.env.MURAGE_CONTROL_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name: "get_screen_size", arguments: {} } }) });
          const result = await response.json() as any;
          console.info("isolated host HTTP diagnostic", { status: response.status, redactedToken: /redact/i.test(mounted.env.MURAGE_CONTROL_TOKEN), error: typeof result.error === "string" ? result.error.replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]") : undefined, pong: JSON.stringify(result).includes("isolated-host-pong") });
        }
        const client = await boundHostClient(mounted); clients.push(client);
        await client.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "isolated-test", version: "1" } });
        expect(await client.request("tools/call", { name: "get_screen_size", arguments: {} })).toMatchObject({ content: [{ type: "text", text: "isolated-host-pong" }] });
      }
      // The driver keeps "this window was read" per MCP connection (cua-driver
      // 0.73.7), so each tools/call of one turn must reach the same driver
      // child, and two bots must never share one.
      // One computer action at a time across bots, so the calls run in turn.
      const children: Array<Array<string | undefined>> = [];
      for (const client of clients) {
        const seen: Array<string | undefined> = [];
        for (let call = 0; call < 2; call++) seen.push(JSON.stringify(await client.request("tools/call", { name: "get_cursor_position", arguments: {} })).match(/driver-child:\d+/)?.[0]);
        children.push(seen);
      }
      for (const seen of children) { expect(seen[0]).toMatch(/^driver-child:\d+$/); expect(seen[1]).toBe(seen[0]); }
      expect(children[0]![0]).not.toBe(children[1]![0]);
    }
    expect((await api("POST", `/api/bots/${bots[0].id}/interrupt`, { threadId: bots[0].threadId })).status).toBe(200);
    expect((await task(bots[0])).busy).toBe(false);
    expect((await task(bots[1])).busy).toBe(true);
    expect(() => process.kill(second.pid, 0)).not.toThrow();
    if (outcome === "host") {
      // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: a revoked proxy gives
      // only an authenticated terminal refusal, never an ordinary tool result.
      await expect(clients[0].request("tools/call", { name: "get_screen_size", arguments: {} })).rejects.toThrow();
      expect(clients[0].terminal()).toMatchObject({ error: { code: -32099, data: { terminal: true } } });
      expect(await clients[1].request("tools/call", { name: "get_screen_size", arguments: {} })).toMatchObject({ content: [{ type: "text", text: "isolated-host-pong" }] });
    }
  } finally {
    for (const client of clients) await client.close();
    for (const bot of bots) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  }
}, 30000);

// cua-upgrade-design BROKER-DESIGN.md case 3: an explicit Local turn holds the
// bot's screen claim for the whole turn (server/turn-resources.ts
// computerResourceKeys), so a second thread of the same bot waits for the
// computer while the first is mounted. This pins that admission rule only; Auto
// can still mount two threads (readiness is read again at mount), so the broker
// retires per thread, which host-computer-broker.test.ts and the X11 smoke cover.
it.skipIf(admission?.local !== "host")("a second Local thread of one bot waits for This computer while the first holds it, and gets a new driver connection after the first stops", async () => {
  const created = await api("POST", "/api/bots", { name: "one bot two threads", modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "local", browser: false, composio: false })).status).toBe(200);
  const sibling = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second thread" })).body.task;
  expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${sibling.threadId}`, { modelSelection: { instanceId: "second", model }, autoApprove: false })).status).toBe(200);
  const threads = [bot.threadId as string, sibling.threadId as string];
  const clients: Array<EngineClient & { terminal(): unknown }> = [];
  const mount = async (i: number) => {
    const mounted = dump(i === 1).mcpConfig.mcpServers.computer;
    expect(mounted.env.MURAGE_BOT_ID).toBe(bot.id);
    expect(mounted.env.MURAGE_THREAD_ID).toBe(threads[i]);
    const client = await boundHostClient(mounted); clients.push(client);
    await client.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "isolated-test", version: "1" } });
    return client;
  };
  const whoami = async (client: EngineClient) => JSON.stringify(await client.request("tools/call", { name: "get_cursor_position", arguments: {} })).match(/driver-child:\d+/)?.[0];
  const sentTo = (i: number, label: string) => (JSON.stringify(dump(i === 1)?.prompt) ?? "").includes(label);
  try {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: threads[0], text: "__fixture_hold_authority__ one-bot-thread-0" })).status).toBe(202);
    await expect.poll(() => sentTo(0, "one-bot-thread-0"), { timeout: 20000 }).toBe(true);
    const first = await mount(0);
    const firstChild = await whoami(first);
    expect(firstChild).toMatch(/^driver-child:\d+$/);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: threads[1], text: "__fixture_hold_authority__ one-bot-thread-1" })).status).toBe(202);
    await expect.poll(async () => (await state(bot.id)).tasks.find((item: any) => item.threadId === threads[1])?.waitingFor?.resource, { timeout: 20000 }).toBe("computer");
    // still waiting: its engine never started, and the first thread's read stays on its connection
    expect(sentTo(1, "one-bot-thread-1")).toBe(false);
    expect(await whoami(first)).toBe(firstChild);
    expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: threads[0] })).status).toBe(200);
    await expect.poll(() => sentTo(1, "one-bot-thread-1"), { timeout: 20000 }).toBe(true);
    const second = await mount(1);
    const secondChild = await whoami(second);
    expect(secondChild).toMatch(/^driver-child:\d+$/);
    expect(secondChild).not.toBe(firstChild);
    expect(await whoami(second)).toBe(secondChild);
  } finally {
    for (const client of clients) await client.close();
    for (const thread of threads) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: thread });
  }
}, 90000);
