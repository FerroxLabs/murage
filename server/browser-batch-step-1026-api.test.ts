// 1.0.26 q1026-browserbatch (board :16068, MAIN-NOTE ops-fleetaudit :16084). Owners: fix + witness = q1026-browserlaunch; ruling = MAIN.
// A Full access bot's model sends open + get_title in one batch. get_title's own permission ask is answered automatically while
// open is still running. That ask used to hand the browser back as if the owner were asked: open's result was fenced off and
// get_title was refused "The previous browser step is still finishing" (browser_draining) until open ended. Only a card the
// owner is actually shown hands the browser back (approval-attention ask()); an automatic answer leaves both steps running.
// Real path: booted server, the turn's own mounted browser MCP server spawned as the engine spawns it (both steps in ONE write,
// as a batch arrives), POST /api/internal/unified-browser, and the ask sent on the turn's own permission broker (as the engine
// sends it) -> request.opened -> decision -> auto-approved:full-access. Only the native relay is a stub, so open can be held in
// flight. On the pre-fix base open answers "This turn can no longer use the browser." W2 delivers the two steps to the route at
// once, as the mac-fresh server log shows they arrived: on base get_title is refused browser_draining. The control row keeps the
// human-card hand-back.
import { brokerPathAccepted, brokerPathFromArgv } from "./permission-pipe.ts";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { spawnBoundProxy } from "./testing/bound-proxy-fixture.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { turnSecret } from "./turn-credential.ts";

let fixture: VerificationServer, headers: Record<string, string>, model: string;
const sockets: Socket[] = [];
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    process.env.MURAGE_AGENT_BROWSER_PATH = process.execPath;
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8')); cfg.features = { browser: true };
    fs.writeFileSync(file, JSON.stringify(cfg));
    const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      if (url.endsWith('/browser-native-relay.ts')) return { format: 'module', shortCircuit: true, source: \`
        import {existsSync, writeFileSync} from 'node:fs'; import {join} from 'node:path';
        export function createNativeBrowser() { return {
          request: async (method, params) => {
            const gate = join(process.env.MURAGE_DATA_DIR, 'open-hold');
            if (params?.name === 'agent_browser_open' && existsSync(gate)) {
              writeFileSync(gate + '.entered', '');
              while (existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10));
            }
            return method === 'tools/list' ? {tools: ['agent_browser_open', 'agent_browser_get_title'].map(name => ({name, inputSchema: {type: 'object', properties: {}}}))}
              : {content: [{type: 'text', text: params?.name === 'agent_browser_get_title' ? 'Fixture Domain' : 'opened'}]};
          },
          protected: async () => false, resetStream() {}, input() {}, command: async () => '', connect: async () => 'fixture-stream', close: async () => {},
        }; }
      \` };
      if (url.endsWith('/browser-engine.ts')) {
        // No native executable runs in this fixture; only its spec is constructed.
        const source = fs.readFileSync(new URL(url), 'utf8').replace('if (browserHostRequiresSandboxBypass({', 'if (false && browserHostRequiresSandboxBypass({');
        const start = source.indexOf('export async function verifyAgentBrowserBinary(');
        const end = source.indexOf('export async function ensureChrome(', start);
        if (start < 0 || end < 0) throw new Error('fixture anchor changed');
        return { format: 'module-typescript', shortCircuit: true, source: source.slice(0, start) + 'export async function verifyAgentBrowserBinary() {}\\n' + source.slice(end) };
      }
      return next(url, context);
    } });
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
}, 120_000);
afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await fixture?.close();
});

async function fullAccessBot(name: string) {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: true, composio: false, autoReview: "off" })).status, "setup: browser on").toBe(200);
  expect((await raiseLevel(api, bot.id, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true })).status, "setup: Full access").toBe(200);
  return bot;
}
/** A held turn of the bot, with the browser and permission broker it mounted. */
async function turn(botId: string, threadId: string, label: string) {
  expect((await api("POST", `/api/bots/${botId}/messages`, { threadId, text: `__fixture_hold_authority__ ${label} Open https://fixture.test/` })).status).toBe(202);
  let dump: any;
  await expect.poll(() => { try { dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); return JSON.stringify(dump.prompt).includes(label); } catch { return false; } }, { timeout: 20_000 }).toBe(true);
  const browser = Object.values(dump.mcpConfig.mcpServers).find((m: any) => m.env?.MURAGE_CONTROL_URL && m.args?.some((a: string) => a.includes("unified-browser"))) as any;
  expect(browser, "setup: the turn mounted the browser").toBeTruthy();
  const broker = brokerPathFromArgv(dump.mcpConfig.mcpServers.muragebox.args[1]);
  expect(brokerPathAccepted(broker)).toBe(true);
  return { browser, broker };
}
async function rpc(browser: any, name: string, args: Record<string, unknown> = {}) {
  const res = await fetch(fixture.info.url + "/api/internal/unified-browser", { method: "POST", headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", browser.env)}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name, arguments: args } }) });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: { error: text } }; }
}
/** The engine's permission ask for one tool step, on the turn's own broker. */
async function ask(broker: string, id: string, tool: string, input: Record<string, unknown>) {
  const socket = connect(broker); sockets.push(socket); await once(socket, "connect");
  let replies = "";
  socket.on("data", data => { replies += data.toString(); });
  socket.write(JSON.stringify({ t: "ask", kind: "permission", id, tool, input }) + "\n");
  return () => replies;
}
const decision = async (botId: string, threadId: string) => ((await api("GET", "/api/decisions?limit=500")).body.decisions as any[])
  .filter(row => row.botId === botId && row.threadId === threadId && (row.decision === "auto-approved" || row.decision === "card-shown")).map(row => `${row.decision}:${row.source}`);

/** The turn's mounted browser MCP server, spawned as the engine spawns it; `batch` writes several tools/call frames in ONE write. */
async function proxy(browser: any) {
  const child = await spawnBoundProxy("unifiedBrowser", browser.command, browser.args ?? [], { env: { ...process.env, ...browser.env }, stdio: ["pipe", "pipe", "pipe"] });
  const results = new Map<number, (frame: any) => void>();
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => { try { const frame = JSON.parse(line); results.get(frame.id)?.(frame); } catch { /* not a frame */ } });
  let serial = 0;
  const send = (frames: { method: string; params: unknown }[]) => {
    const ids = frames.map(() => ++serial);
    const answers = ids.map(id => new Promise<any>(resolve => results.set(id, resolve)));
    child.stdin.write(frames.map((frame, i) => JSON.stringify({ jsonrpc: "2.0", id: ids[i], ...frame }) + "\n").join(""));
    return answers;
  };
  await send([{ method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "batch-fixture", version: "1" } } }])[0];
  return { send, close: async () => { lines.close(); child.stdin.end(); child.kill(); await waitForExit(child); } };
}
const gate = () => join(fixture.info.dataDir, "open-hold");
async function heldOpen(browser: any) {
  writeFileSync(gate(), "");
  const running = rpc(browser, "agent_browser_open", { url: "https://fixture.test/" });
  await expect.poll(() => existsSync(gate() + ".entered"), { timeout: 10_000 }).toBe(true);
  unlinkSync(gate() + ".entered");
  return { running };
}

it("BB1026-W1 Full access batch through the turn's own browser proxy: open + get_title in one write both answer, no retry", async () => {
  const bot = await fullAccessBot("Batch proxy fixture");
  let mcp: Awaited<ReturnType<typeof proxy>> | undefined;
  try {
    const { browser, broker } = await turn(bot.id, bot.threadId, "batch-proxy");
    mcp = await proxy(browser);
    writeFileSync(gate(), "");
    const [opened, title] = mcp.send([
      { method: "tools/call", params: { name: "agent_browser_open", arguments: { url: "https://fixture.test/" } } },
      { method: "tools/call", params: { name: "agent_browser_get_title", arguments: {} } },
    ]);
    await expect.poll(() => existsSync(gate() + ".entered"), { timeout: 10_000 }).toBe(true);
    const replies = await ask(broker, "batch-proxy-title", "mcp__browser__agent_browser_get_title", {});
    await expect.poll(() => decision(bot.id, bot.threadId), { timeout: 10_000 }).toEqual(["auto-approved:full-access"]);
    await expect.poll(replies, { timeout: 10_000 }).toContain("allow");
    unlinkSync(gate());
    const answers = (await Promise.all([opened, title])).map(frame => ({ isError: frame.result?.isError === true, text: JSON.stringify(frame.result?.content ?? frame.error) }));
    expect(answers.map(a => a.isError), "both batched steps must answer without an error").toEqual([false, false]);
    expect(answers[1].text).toContain("Fixture Domain");
  } finally {
    if (existsSync(gate())) unlinkSync(gate());
    if (existsSync(gate() + ".entered")) unlinkSync(gate() + ".entered");
    await mcp?.close();
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  }
}, 60_000);

it("BB1026-W2 the same batch delivered to the route at once (as on mac-fresh 06-browser-1): get_title runs after open, both answer", async () => {
  const bot = await fullAccessBot("Batch route fixture");
  let running: Promise<{ status: number; body: any }> | undefined, title: Promise<{ status: number; body: any }> | undefined;
  try {
    const { browser, broker } = await turn(bot.id, bot.threadId, "batch-route");
    ({ running } = await heldOpen(browser));
    const replies = await ask(broker, "batch-route-title", "mcp__browser__agent_browser_get_title", {});
    await expect.poll(() => decision(bot.id, bot.threadId), { timeout: 10_000 }).toEqual(["auto-approved:full-access"]);
    await expect.poll(replies, { timeout: 10_000 }).toContain("allow");
    title = rpc(browser, "agent_browser_get_title");
    // get_title reaches the route while open is held (on the base it is refused there at once).
    await new Promise(resolve => setTimeout(resolve, 300));
    unlinkSync(gate());
    const answers = await Promise.all([running, title]);
    expect(answers.map(answer => ({ status: answer.status, code: answer.body?.code })), "open and get_title must both answer, with no refusal").toEqual([{ status: 200, code: undefined }, { status: 200, code: undefined }]);
    expect(JSON.stringify(answers[1].body)).toContain("Fixture Domain");
  } finally {
    if (existsSync(gate())) unlinkSync(gate());
    await running; await title;
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  }
}, 60_000);

it("BB1026-W3 three steps delivered at once: the two waiting behind open start one at a time, all three answer", async () => {
  const bot = await fullAccessBot("Batch three fixture");
  let running: Promise<{ status: number; body: any }> | undefined, followers: Promise<{ status: number; body: any }[]> | undefined;
  try {
    const { browser } = await turn(bot.id, bot.threadId, "batch-three");
    ({ running } = await heldOpen(browser));
    followers = Promise.all([rpc(browser, "agent_browser_get_title"), rpc(browser, "agent_browser_get_title")]);
    await new Promise(resolve => setTimeout(resolve, 300));
    unlinkSync(gate());
    const answers = [await running, ...await followers];
    expect(answers.map(answer => ({ status: answer.status, code: answer.body?.code, error: answer.body?.error })), "every step of the batch must answer").toEqual(Array(3).fill({ status: 200, code: undefined, error: undefined }));
  } finally {
    if (existsSync(gate())) unlinkSync(gate());
    await running; await followers;
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  }
}, 60_000);

it("BB1026-C1 control: a card the owner is shown while open runs still hands the browser back and discards open's old result", async () => {
  const bot = await fullAccessBot("Batch control fixture");
  let running: Promise<{ status: number; body: any }> | undefined;
  try {
    const { browser, broker } = await turn(bot.id, bot.threadId, "batch-owner-card");
    ({ running } = await heldOpen(browser));
    // The Stop line: a delete outside the folder is carded under Full access too.
    await ask(broker, "batch-owner-card", "Bash", { command: 'rm -rf "$OUT/scripts"' });
    await expect.poll(() => decision(bot.id, bot.threadId), { timeout: 10_000 }).toEqual(["card-shown:no-grant"]);
    const title = rpc(browser, "agent_browser_get_title");
    unlinkSync(gate());
    const stale = await running;
    expect(stale, "open's result from before the card must not reach the model").toMatchObject({ status: 409, body: { code: "browser_not_authorized" } });
    expect((await title).body.code, "the next step waits for the owner's answer").toBe("browser_waiting_for_owner");
  } finally {
    if (existsSync(gate())) unlinkSync(gate());
    await running;
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  }
}, 60_000);

it("reports a built-in sign-in wall to the matching bot's local Settings without moving the turn", async () => {
  const bot = await fullAccessBot("Browser sign-in fixture");
  const { browser } = await turn(bot.id, bot.threadId, "sign-in-fixture");
  const settings = "/api/browser-extension/setup";
  const botSettings = `${settings}?bot=${encodeURIComponent(bot.id)}`;
  const report = async (trigger: "sticky" | "login") => {
    const response = await fetch(fixture.info.url + "/api/internal/unified-browser", {
      method: "POST",
      headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", browser.env)}`, "content-type": "application/json" },
      body: JSON.stringify({ method: "murage/floor-read", params: { trigger, host: "login.fixture.test" } }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ climb: false });
  };
  expect(await api("GET", botSettings)).toMatchObject({ status: 200, body: { connected: false } });
  await report("sticky");
  expect((await api("GET", botSettings)).body.browsedAt).toBeUndefined();
  await report("login");
  const current = await api("GET", botSettings);
  expect(current.body.browsedAt).toBeTypeOf("number");
  expect(JSON.stringify(current.body)).not.toContain("login.fixture.test");
  expect((await api("GET", settings)).body.browsedAt).toBeUndefined();
  expect((await api("GET", `${settings}?bot=other`)).body.browsedAt).toBeUndefined();
  expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
});
