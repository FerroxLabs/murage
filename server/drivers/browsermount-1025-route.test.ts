// q1025-browsermount (05bm M1, MAIN-RULING :16246). Owners: browser proxy + route answer + witnesses = q1025-browsermount; rulings = MAIN.
// On the packaged Mac the bot's own browser opened the page, then ONE agent_browser_get_text {} (no selector) made the route answer an
// uncoded 400; the proxy took that as transport loss, the relay retired the whole browser mount ("tools-call:http-400"), and the bot fell
// back to the computer and asked the owner for setup mid-job. This witness enters where the engine does: the real browser proxy over
// stdio, against the real POST /api/internal/unified-browser on a booted server, with the turn's own control token. Declared fakes, none
// of them the thing under test: the agent-browser binary and its native relay (no Chrome in the container).
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";
import { boundProxyState, boundTerminalReason, spawnBoundProxy } from "../testing/bound-proxy-fixture.ts";
import { turnSecret } from "../turn-credential.ts";

const PROXY = fileURLToPath(new URL("./unified-browser-proxy.ts", import.meta.url));
let fixture: VerificationServer, headers: Record<string, string>, model: string;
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
        export function createNativeBrowser() { return {
          request: async (method, params) => method === 'tools/list'
            ? {tools: ['agent_browser_snapshot', 'agent_browser_get_text'].map(name => ({name, inputSchema: {type: 'object', properties: {}}}))}
            : {content: [{type: 'text', text: 'fixture page ' + params?.name}]},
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
afterAll(async () => { await fixture?.close(); });

/** A bot on its own (built-in) browser with a turn held open, and the browser mount that turn was given. */
async function heldBrowserTurn() {
  const bot = (await api("POST", "/api/bots", { name: "Browser mount fixture", modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: true, composio: false })).status).toBe(200);
  const label = `browsermount-${bot.threadId}`;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_hold_authority__ ${label} Open https://fixture.test/` })).status).toBe(202);
  let dump: any;
  await expect.poll(() => { try { dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); return JSON.stringify(dump.prompt).includes(label); } catch { return false; } }, { timeout: 20_000 }).toBe(true);
  const mounted = Object.values(dump.mcpConfig.mcpServers).find((m: any) => m.env?.MURAGE_CONTROL_URL && m.args?.some((a: string) => a.includes("unified-browser"))) as any;
  expect(mounted).toBeTruthy();
  return { bot, mounted };
}

/** The real proxy over stdio, as the engine runs it: requests go one at a time, each after the previous reply. */
async function engineCalls(mounted: any, requests: unknown[]) {
  const child = await spawnBoundProxy("unifiedBrowser", process.execPath, [PROXY], {
    env: { PATH: process.env.PATH, MURAGE_CONTROL_URL: mounted.env.MURAGE_CONTROL_URL, MURAGE_CONTROL_TOKEN: turnSecret("MURAGE_CONTROL_TOKEN", mounted.env),
      MURAGE_BOT_ID: mounted.env.MURAGE_BOT_ID, MURAGE_THREAD_ID: mounted.env.MURAGE_THREAD_ID },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const replies: any[] = [];
  const closed = new Promise(resolve => child.once("close", resolve));
  const send = (request: unknown) => child.stdin.write(`${JSON.stringify(request)}\n`);
  const delivered = new Promise<void>(resolve => createInterface({ input: child.stdout }).on("line", line => {
    replies.push(JSON.parse(line));
    // The reply is delivered inside the fixture's release transaction: offer the next request after it, as an engine does (a request
    // written from inside the delivery callback nests a second release transaction and seals the fixture ingress, not the route).
    if (replies.length === requests.length) resolve(); else queueMicrotask(() => send(requests[replies.length]));
  }));
  send(requests[0]);
  let wait: ReturnType<typeof setTimeout> | undefined;
  try {
    // A request the proxy swallows (no reply, no seal) fails on the reply assertion after a bounded wait, not on the test timeout.
    await Promise.race([delivered, closed, new Promise(resolve => { wait = setTimeout(resolve, 15_000); })]);
    clearTimeout(wait);
    return { replies, state: boundProxyState(child), reason: boundTerminalReason(child) };
  } finally { child.kill(); await closed; }
}

const call = (id: number, name: string, args: Record<string, unknown>) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

it("q1025-browsermount W2: a get_text with no selector fails that call with its reason; the mount stays and the next step runs", async () => {
  const { bot, mounted } = await heldBrowserTurn();
  try {
    const { replies, state, reason } = await engineCalls(mounted, [call(1, "agent_browser_snapshot", {}), call(2, "agent_browser_get_text", {}), call(3, "agent_browser_snapshot", {})]);
    // The mount was not sealed by the refused call (the packaged Mac: sealed, refusals 1, and calls 2..3 never answered).
    expect(state, `sealed by ${String(reason)} after ${JSON.stringify(replies.map(reply => reply.id))}`).toEqual({ sealed: false, refusals: 0 });
    expect(replies.map(reply => reply.id)).toEqual([1, 2, 3]);
    // The bot reads why its call was refused, so it can correct it (uncoded, it only learned that a step failed).
    expect(replies[1].result).toMatchObject({ isError: true, code: "browser_arguments" });
    expect(replies[1].result.content[0].text).toContain("`selector`");
    expect(replies[2].result.isError).not.toBe(true);
  } finally { await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }); }
}, 60_000);
