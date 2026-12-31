// MAC LAUNCH PROMPT: the engine's first computer-use tool call of a server run tells the desktop once (the second
// of the two triggers; the first is the owner's own click). Booted production server (launchVerificationServer), the
// fake Claude CLI and a fake host driver as the host platform's descriptor; the host route is the unmodified
// production one. The desktop's parent port is a recorder, so every message the server sends main is a line in a
// file. A turn that mounts the computer but only lists tools, and a turn that never touches it, send nothing.
// HEADLESS ONLY: nothing touches a real screen; the data directory is a throwaway temp dir.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { shouldMountLocalComputer } from "./local-routing.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
import { viewOf } from "./testing/screen-view.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const LOCAL_MOUNTS = process.platform === "linux" && shouldMountLocalComputer({ requested: "local", hostPlatform: process.platform, providerSupportsLocal: true });

const fakeHostSource = `import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const log = process.env.FIXTURE_HOST_LOG;
const gate = process.env.FIXTURE_HOLD_GATE;
const addressWritten = new Set();
let windows = [21, 22].map(window_id => ({ pid: 5151, window_id, app_name: 'chrome.exe' }));
windows.push({ pid: 4242, window_id: 7, app_name: 'notepad.exe' });
let snapshot = 0;
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const rpc = JSON.parse(line);
  if (rpc.method === 'notifications/cancelled' && existsSync(gate + '.die')) {
    while (!existsSync(gate + '.exit')) await new Promise(resolve => setTimeout(resolve, 20));
    process.exit(3);
  }
  if (rpc.id === undefined || rpc.method === 'stop') continue;
  let result;
  if (rpc.method === 'initialize') appendFileSync(log + '.sessions', '1' + String.fromCharCode(10));
  if (rpc.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'tool-ask-fake-host', version: '1' } };
  else if (rpc.method === 'tools/list') result = { tools: [
    ...['click', 'drag', 'type_text', 'press_key', 'get_window_state', 'set_value', 'launch_app', 'list_windows'].map(name => ({ name, description: name, inputSchema: { type: 'object' } })),
    { name: 'get_screen_size', description: 'No computer action', inputSchema: { type: 'object', properties: {} } },
    { name: 'health_report', description: 'No computer action', inputSchema: { type: 'object', properties: {} } },
  ] };
  else if (rpc.method === 'tools/call') {
    appendFileSync(log, rpc.params.name + String.fromCharCode(10));
    if (rpc.params.name === 'drag' && (existsSync(gate + '.die') || existsSync(gate + '.silent'))) continue;
    if (rpc.params.name === 'get_window_state' && existsSync(gate + '.silent')) continue;
    if (rpc.params.name === 'check_permissions') process.exit(3);
    if (rpc.params.name === 'health_report' || (rpc.params.name === 'drag' && rpc.params.arguments.to_x === 91)) {
      writeFileSync(gate + '.started', '1');
      while (!existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 25));
    }
    const { name, arguments: args } = rpc.params;
    let text = 'tool-ask-pong', structuredContent, isError;
    if (name === 'list_windows') text = JSON.stringify({ windows });
    if (name === 'get_window_state' && args.pid === 5151) {
      const id = 's' + String(++snapshot).padStart(8, '0');
      const elements = ['Address and search bar', 'Search', 'Go', 'Unavailable', 'Inactive', 'Failed', 'Error'].map((label, element_index) => ({
        label, element_index, depth: 1, role: element_index < 2 ? 'Edit' : 'Button',
        element_token: id + ':' + element_index, in_web_content: element_index !== 0,
      }));
      structuredContent = { pid: 5151, window_id: args.window_id, snapshot_id: id, elements };
    }
    if (name === 'drag') appendFileSync(log + '.drags', JSON.stringify(args) + String.fromCharCode(10));
    if (name === 'drag' && args.to_x === 90) {
      text = 'SendInput inserted fewer drag moves than expected; the button was released.';
      isError = true;
    }
    if (name === 'set_value') {
      if (args.element_token.endsWith(':0')) addressWritten.add(args.window_id);
      text = addressWritten.has(args.window_id) ? 'Value changed. Form field still focused.' : 'Search field changed';
    }
    if (name === 'click') {
      const index = Number(args.element_token?.split(':')[1]);
      let effect = args.element_token ? 'confirmed' : 'partial';
      if (index === 1 && args.window_id === 21) effect = 'unverifiable';
      if (index === 3) effect = 'refused';
      if (index === 4) effect = 'suspected_noop';
      const mode = args.x === 140 ? 'background' : args.delivery_mode;
      structuredContent = { effect, route: 'accessibility', delivery: mode && { mode } };
      if (index === 5) isError = true;
      else if (index === 6) structuredContent.error = { code: 'delivery_failed' };
      else if (effect !== 'refused' && effect !== 'suspected_noop' && args.button !== 'right' && mode === 'foreground') addressWritten.delete(args.window_id);
    }
    if (name === 'press_key' && args.key === 'Ctrl+W') windows = windows.filter(row => row.window_id !== args.window_id);
    if (name === 'press_key' && args.key === 'Enter' && addressWritten.has(args.target?.window_id ?? args.window_id)) text = 'Form submitted';
    result = { content: [{ type: 'text', text }], structuredContent, isError };
  }
  else result = { isError: true, content: [{ type: 'text', text: 'unsupported fixture request' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + String.fromCharCode(10));
}`;

const instrumentation = (windows: boolean, packagedWindows: boolean) => `
const fs = await import('node:fs');
const path = await import('node:path');
process.env.MURAGE_USER_DATA = process.env.MURAGE_DATA_DIR;
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);
${fakeHostDescriptorSource({ windows, packagedWindows, driverSource: fakeHostSource, driverEnv: {
  FIXTURE_HOST_LOG: "path.join(dataDir, 'host-calls.log')",
  FIXTURE_HOLD_GATE: "path.join(dataDir, 'hold-gate')",
} })}
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
let deliver, announce;
function restart(expected, crashed) {
  const file = path.join(dataDir, 'cua-connection.json');
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (expected && old.generation !== expected) throw Error("wrong driver");
  if (!crashed) announce(old.generation);
  deliver({ live: null });
  deliver({ withdrawn: old.generation, cause: "restart" });
  fs.unlinkSync(file);
  setTimeout(() => {
    deliver({ retired: old.generation, exitConfirmed: true });
    const timer = setInterval(() => {
      if (fs.existsSync(path.join(dataDir, 'hold-restart'))) return;
      clearInterval(timer);
      const generation = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
      fs.writeFileSync(file, JSON.stringify({ ...old, generation }));
      setTimeout(() => deliver({ live: generation }), 200);
    }, 200);
  }, 200);
}
process.parentPort = { on(event, receive) {
  if (${windows} && event === 'message') {
    deliver = update => receive({ data: { type: 'murage:cua-generation', ...update } });
    const { generation } = JSON.parse(fs.readFileSync(path.join(dataDir, 'cua-connection.json'), 'utf8'));
    receive({ data: { type: 'murage:host-desktop', state: 'active' } });
    announce = generation => receive({ data: { type: 'murage:cua-restart', generation } });
    deliver({ live: generation });
    const independent = path.join(dataDir, 'independent');
    const crash = path.join(dataDir, 'crash'), disable = path.join(dataDir, 'disable');
    setInterval(() => {
      if (fs.existsSync(disable)) { announce(null); fs.unlinkSync(disable); }
      for (const file of [independent, crash]) {
        if (!fs.existsSync(file)) continue;
        fs.unlinkSync(file);
        restart(undefined, file === crash);
      }
    }, 25).unref();
  }
}, async postMessage(message) {
  if (message.type === "murage:cua-stuck" && fs.existsSync(path.join(dataDir, "restart"))) restart(message.generation);
  fs.appendFileSync(path.join(dataDir, 'parent-messages.log'), JSON.stringify(message) + String.fromCharCode(10));
  if (message.type !== 'murage:cua-previous') return;
  const file = path.join(dataDir, 'cua-connection.json');
  const next = JSON.parse(fs.readFileSync(file, 'utf8'));
  deliver({ withdrawn: next.generation, cause: 'restart' });
  deliver({ retired: next.generation, exitConfirmed: true });
  while (fs.existsSync(path.join(dataDir, 'hold-switch'))) await new Promise(resolve => setTimeout(resolve, 25));
  const previous = next.driver.path.replace('cua-win32-x64', 'cua-previous-win32-x64');
  fs.mkdirSync(path.dirname(previous), { recursive: true });
  fs.linkSync(next.driver.path, previous);
  next.driver.path = next.mcp.command = previous;
  next.generation = '0123456789ac';
  next.driver.version = '0.73.7';
  next.daemon.contractVersion = '0.9.0';
  fs.writeFileSync(file, JSON.stringify(next));
  deliver({ live: next.generation });
} };
`;

let fixture: VerificationServer;
let model: string;
let headers: Record<string, string> = {};

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
};
const hostCalls = () => {
  const file = join(fixture.info.dataDir, "host-calls.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
};
const parentMessages = (): any[] => {
  const file = join(fixture.info.dataDir, "parent-messages.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
};
const toolAsks = () => parentMessages().filter((m) => m.type === "murage:cua-tool-call").length;
const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; } };
const hostResponse = async (token: string, tool: string, method: "tools/call" | "tools/list" = "tools/call", args: Record<string, unknown> = {}) => {
  return fetch(`${fixture.info.url}/api/internal/host-computer`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(method === "tools/list" ? { method } : { method, params: { name: tool, arguments: args } }),
  });
};
const hostRpc = async (token: string, tool: string, method: "tools/call" | "tools/list" = "tools/call", args: Record<string, unknown> = {}) => {
  const response = await hostResponse(token, tool, method, args);
  return { status: response.status, body: await response.json() as any };
};

/** A bot on "This computer" whose turn is held on the screen, so its mount token is live. */
async function turnOnScreen(name: string) {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  const patched = await api("PATCH", `/api/bots/${bot.id}`, { composio: false, browser: false, computer: "local" });
  expect(patched.status, JSON.stringify([patched.body, bot.id])).toBe(200);
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `__fixture_hold_authority__ ${name}` })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 15_000 }).toContain(name);
  const mounted = dump()?.mcpConfig?.mcpServers?.computer;
  expect(mounted, "the turn mounted this computer").toBeTruthy();
  return { bot, token: mounted.env.MURAGE_CONTROL_TOKEN as string };
}

async function start(windows: boolean, packagedWindows = false) {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation(windows, packagedWindows), portRange: { from: 24_199, span: 200 } });
  // with a parent port the server pushes the surface proof to main instead of answering /api/desktop-secret
  const secret = parentMessages().find((m) => m.type === "murage:desktop-secret")?.secret;
  expect(secret, "the desktop proof was pushed to the parent port").toBeTruthy();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
}

describe("desktop notification", () => {
  beforeAll(() => start(false), 60_000);
  afterAll(async () => { await fixture?.close(); });

  it.runIf(LOCAL_MOUNTS)("a turn that mounts the computer but only lists its tools never tells the desktop to ask", async () => {
    const { bot, token } = await turnOnScreen("toolask-list");
    try {
      expect((await hostRpc(token, "", "tools/list")).status).toBe(200);
      expect(hostCalls().length, "no tool reached the driver").toBe(0);
      expect(toolAsks()).toBe(0);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
    }
  }, 90_000);

  it.runIf(LOCAL_MOUNTS)("the engine's first tool call tells the desktop exactly once; later calls do not", async () => {
    const { bot, token } = await turnOnScreen("toolask-call");
    try {
      expect(toolAsks()).toBe(0);
      expect((await hostRpc(token, "get_screen_size")).status).toBe(200);
      expect(hostCalls()).toEqual(["get_screen_size"]);
      expect(toolAsks()).toBe(1);
      expect((await hostRpc(token, "get_screen_size")).status).toBe(200);
      expect(hostCalls().length).toBe(2);
      expect(toolAsks()).toBe(1);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
    }
  }, 90_000);
});

describe("Windows browser input", () => {
  async function select(token: string, defaults: Record<string, unknown> = {}) {
    const target = { pid: 5151, window_id: 21 };
    expect((await hostRpc(token, "bring_to_front", "tools/call", target)).body.isError).not.toBe(true);
    let screen_view: string | undefined;
    return async (name: string, args: Record<string, unknown>) => {
      const result = (await hostRpc(token, name, "tools/call", { ...defaults, ...args, screen_view })).body;
      if (name === "get_window_state") screen_view = viewOf(result);
      return result;
    };
  }
  beforeAll(() => start(true), 60_000);
  afterAll(() => fixture?.close());

  it("keeps a token that needs a driver switch in the tool reply", async () => {
    const { bot, token } = await turnOnScreen("Zoom token");
    const call = await select(token, { pid: 5151, window_id: 21 });
    try {
      const state = await call("get_window_state", {});
      const { element_token } = state.structuredContent.elements[1];
      const mark = hostCalls().length;
      const answer = await call("click", { element_token, from_zoom: true });
      expect(answer).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("needs a different driver") }] });
      expect(hostCalls().slice(mark)).toEqual([]);
      const messages = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages;
      expect(messages.map((message: { text?: string }) => message.text)).not.toContain(answer.content[0].text);
    } finally { await api("POST", `/api/bots/${bot.id}/interrupt`, {}); }
  });

  it("uses a Windows token's window for the browser Enter hold", async () => {
    const { bot, token } = await turnOnScreen("Token-only form");
    try {
      const call = await select(token);
      const look = await call("get_window_state", { window_id: 21, pid: 5151, tree_format: "elements" });
      const { element_token } = look.structuredContent.elements[0];
      const mark = hostCalls().length;
      const write = await call("set_value", { element_token, value: "news" });
      expect(write.content[0].text).toContain("Form field still focused");
      const enter = () => call("press_key", { element_token, key: "Enter" });
      expect(await enter()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("launch_app") }] });
      expect(hostCalls().slice(mark)).not.toContain("press_key");
      expect((await call("click", { element_token, delivery_mode: "foreground" })).structuredContent.effect).toBe("confirmed");
      expect((await enter()).content[0].text).toBe("tool-ask-pong");
      expect(hostCalls().slice(mark).filter(name => name !== "list_windows")).toEqual(["set_value", "click", "press_key"]);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
    }
  });

  it("keeps Enter away from a focused form after an address bar write", async () => {
    const start = hostCalls().length;
    const { bot, token } = await turnOnScreen("address-entry");
    const call = await select(token);
    const browser = { pid: 5151, window_id: 21 };
    const editor = { pid: 4242, window_id: 7 };
    try {
      const tools = (await hostRpc(token, "", "tools/list")).body.tools.map((tool: { name: string }) => tool.name);
      expect(tools).toEqual(expect.arrayContaining(["set_value", "press_key", "hotkey", "launch_app"]));
      expect(tools).not.toContain("computer_batch");
      const url = "https://example.org/";
      const read = async () => (await call("get_window_state", { ...browser, tree_format: "elements" })).structuredContent.elements
        .map((row: { element_token: string }) => row.element_token);
      const click = async (element_token: string) => (await call("click", { ...browser, element_token, delivery_mode: "foreground" })).structuredContent.effect;
      const enter = () => call("press_key", { ...browser, key: "Enter", delivery_mode: "foreground" });
      const refused = { isError: true, content: [{ text: "Enter was not sent, because another field may still have the keyboard. To open a web address use launch_app with urls. To use a field on the page, click it in this window first." }] };
      const [address, search] = await read();
      expect(await click(search)).toBe("unverifiable");
      expect((await call("type_text", { ...browser, text: "flowers" })).content[0].text).toBe("tool-ask-pong");
      expect((await enter()).content[0].text).toBe("tool-ask-pong");
      expect((await call("set_value", { window_id: 21, element_token: address, value: url, delivery_mode: "foreground" })).content[0].text).toContain("Form field still focused");
      expect.soft(await enter()).toMatchObject(refused);
      expect((await call("get_window_state", editor)).content[0].text).toBe("tool-ask-pong");
      expect((await call("press_key", { ...editor, key: "Enter" })).content[0].text).toBe("tool-ask-pong");
      expect((await call("press_key", { ...browser, key: "Escape" })).content[0].text).toBe("tool-ask-pong");
      const before = hostCalls().length;
      for (const [name, args] of [
        ["press_key", { pid: 5151, key: "Enter" }],
        ["press_key", { ...browser, key: "Return" }],
        ["press_key", { ...browser, key: "Ctrl+NumpadEnter" }],
        ["press_key", { ...browser, key: "KP_Enter" }],
        ["hotkey", { ...browser, keys: ["ctrl", "enter"] }],
        ["type_text", { ...browser, text: "\r\n" }],
      ] as const) {
        const reply = await call(name, args);
        expect.soft({ error: reply.isError, message: reply.content?.[0]?.text, sent: hostCalls().slice(before).filter(n => n !== "list_windows") }, name)
          .toEqual({ error: true, message: expect.stringContaining("launch_app"), sent: [] });
      }
      expect((await call("launch_app", { urls: [url] })).content[0].text).toBe("tool-ask-pong");
      expect.soft(await enter()).toMatchObject(refused);
      expect.soft(hostCalls().slice(start).filter(n => n !== "list_windows")).toEqual(["bring_to_front", "get_window_state", "click", "type_text", "press_key", "set_value", "get_window_state", "press_key", "press_key", "launch_app"]);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
    }
  });

  it("keeps Enter held on failed clicks and restores it on a left click in the same window", async () => {
    const { bot, token } = await turnOnScreen("page-field");
    const call = await select(token, { pid: 5151, window_id: 21 });
    const read = async () => (await call("get_window_state", { tree_format: "elements" })).structuredContent.elements
      .map((row: { element_token: string }) => row.element_token);
    const click = async (element_token: string) => (await call("click", { element_token, delivery_mode: "foreground" })).structuredContent.effect;
    const enter = () => call("press_key", { key: "Enter" });
    try {
      const [address] = await read();
      await call("set_value", { element_token: address, value: "news" });
      const [bar, search, button, missing, inactive, failed, error] = await read();
      expect.soft((await enter()).isError).toBe(true);
      expect(await click(missing)).toBe("refused");
      expect.soft((await enter()).isError).toBe(true);
      expect(await click(inactive)).toBe("suspected_noop");
      expect.soft((await enter()).isError).toBe(true);
      expect((await call("click", { delivery_mode: "foreground", element_token: failed })).isError).toBe(true);
      expect.soft((await enter()).isError).toBe(true);
      expect((await call("click", { delivery_mode: "foreground", element_token: error })).structuredContent.error).toBeTruthy();
      expect.soft((await enter()).isError).toBe(true);
      expect((await call("click", { delivery_mode: "foreground", element_token: button, button: "right" })).structuredContent.effect).toBe("confirmed");
      expect.soft((await enter()).isError).toBe(true);
      expect(await click(bar)).toBe("confirmed");
      expect.soft((await enter()).content[0].text).toBe("tool-ask-pong");
      expect((await call("set_value", { element_token: search, value: "news" })).content[0].text).toBe("Search field changed");
      expect.soft((await enter()).isError).toBe(true);
      const [freshAddress, freshSearch, freshButton] = await read();
      expect(await click(freshSearch)).toBe("unverifiable");
      expect.soft((await enter()).content[0].text).toBe("tool-ask-pong");
      await call("set_value", { element_token: freshSearch, value: "news" });
      expect(await click(freshSearch)).toBe("unverifiable");
      expect.soft((await enter()).content[0].text).toBe("tool-ask-pong");
      await call("set_value", { element_token: freshSearch, value: "news" });
      expect((await call("click", { delivery_mode: "foreground", x: 120, y: 80 })).structuredContent.effect).toBe("partial");
      expect.soft((await enter()).content[0].text).toBe("tool-ask-pong");
      await call("set_value", { element_token: freshSearch, value: "news" });
      expect(await click(freshButton)).toBe("confirmed");
      expect.soft((await enter()).content[0].text).toBe("tool-ask-pong");
      await call("set_value", { element_token: freshAddress, value: "news" });
      expect((await call("click", { element_token: freshSearch, delivery_mode: "background" })).structuredContent.effect).toBe("unverifiable");
      expect.soft((await enter()).isError).toBe(true);
      expect((await call("click", { element_token: freshSearch })).structuredContent.effect).toBe("unverifiable");
      expect.soft((await enter()).isError).toBe(true);
      expect((await call("click", { x: 140, y: 80, delivery_mode: "foreground" })).structuredContent.delivery.mode).toBe("background");
      expect.soft((await enter()).isError).toBe(true);
      expect(await click(freshSearch)).toBe("unverifiable");
      expect.soft((await enter()).content[0].text).toBe("tool-ask-pong");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
    }
  });

  it("isolates two windows of one process in both write orders and releases a closed window", async () => {
    const { bot, token } = await turnOnScreen("browser-windows");
    const call = await select(token, { pid: 5151 });
    const field = async (window_id: number, index: number) =>
      (await call("get_window_state", { window_id, tree_format: "elements" })).structuredContent.elements[index].element_token;
    const enter = (args: Record<string, unknown> = {}) => call("press_key", { key: "Enter", delivery_mode: "foreground", ...args });
    const a = { window_id: 21 }, b = { window_id: 22 };
    try {
      for (const order of [[a, b], [b, a]]) {
        for (const win of order) {
          const element_token = await field(win.window_id, win === a ? 0 : 1);
          const write = await call("set_value", { ...win, element_token, value: win === a ? "https://example.org/" : "news" });
          expect(write.content[0].text).toContain(win === a ? "Form field still focused" : "Search field changed");
        }
        expect.soft((await enter(b)).isError).toBe(true);
        expect((await call("click", { ...b, delivery_mode: "foreground", element_token: await field(22, 1) })).structuredContent.effect).toBe("confirmed");
        const before = hostCalls().length;
        expect.soft(await enter(a)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("launch_app") }] });
        expect.soft((await enter()).isError).toBe(true);
        expect.soft((await enter({ ...b, target: { kind: "window", ...a } })).isError).toBe(true);
        expect.soft(hostCalls().slice(before)).not.toContain("press_key");
        expect.soft((await enter(b)).content[0].text).toBe("tool-ask-pong");
        expect.soft((await enter({ target: { kind: "window", ...b } })).content[0].text).toBe("tool-ask-pong");
        await call("click", { ...a, delivery_mode: "foreground", x: 120, y: 80 });
        expect.soft((await enter()).content[0].text).toBe("tool-ask-pong");
      }
      await call("set_value", { ...a, element_token: await field(21, 0), value: "news" });
      expect.soft((await enter()).isError).toBe(true);
      expect((await call("press_key", { ...a, key: "Ctrl+W" })).content[0].text).toBe("tool-ask-pong");
      expect.soft((await enter()).content[0].text).toBe("tool-ask-pong");
      expect.soft((await enter(b)).content[0].text).toBe("tool-ask-pong");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
    }
  });

  const file = (name: string) => join(fixture.info.dataDir, name);
  const target = { pid: 4242, window_id: 7 };
  const notices = async (id: string) => (await api("GET", "/api/threads/" + id + "/messages")).body.messages.map((m: any) => m.text);
  const send = async (bot: { id: string }, name: string) => {
    rmSync(fixture.fixtureDumpPath, { force: true });
    expect((await api("POST", "/api/bots/" + bot.id + "/messages", { text: "__fixture_hold_authority__ " + name })).status).toBe(202);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 15_000 }).toContain(name);
    return dump()?.mcpConfig?.mcpServers?.computer?.env.MURAGE_CONTROL_TOKEN;
  };
  const interrupt = (bot: { id: string }) => api("POST", "/api/bots/" + bot.id + "/interrupt", {});

  const screenBot = async (name: string, local = false) => {
    const { bot } = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body;
    expect((await api("PATCH", "/api/bots/" + bot.id, { computer: local ? "local" : null, hostComputerConsent: "allowed", browser: false, composio: false })).status).toBe(200);
    return bot;
  };
  const hold = () => file("hold-restart");
  const connected = () => existsSync(file("cua-connection.json"));
  const waited = async (thread: string) => (await notices(thread)).includes("Waiting for computer control to restart.");
  const front = (token: string) => hostRpc(token, "bring_to_front", "tools/call", target);
  const done = { status: 200, body: { content: [{ text: "tool-ask-pong" }] } };
  // Engines list the tools of each mount before they answer.
  const listed = async () => {
    const turn = await turnOnScreen("Lists tools");
    expect((await hostRpc(turn.token, "", "tools/list")).status).toBe(200);
    await interrupt(turn.bot);
  };

  it.each(["auto", "local", "revoked", "unavailable"])("a message during a driver restart answers at once and only its first screen call waits (%s)", async mode => {
    await listed();
    const bot = await screenBot("Restart " + mode, mode === "local");
    writeFileSync(hold(), "1");
    writeFileSync(file("independent"), "1");
    try {
      await expect.poll(connected).toBe(false);
      const token = await send(bot, "Independent " + mode);
      expect(!!token).toBe(true);
      const list = await hostRpc(token, "", "tools/list");
      expect(list.status).toBe(200);
      expect(list.body.tools.map((tool: { name: string }) => tool.name)).toContain("launch_app");
      expect({ connected: connected(), waited: await waited(bot.threadId) }).toEqual({ connected: false, waited: false });
      const mark = hostCalls().length;
      const call = front(token);
      await expect.poll(() => waited(bot.threadId)).toBe(true);
      if (mode === "revoked") {
        expect((await api("PATCH", "/api/bots/" + bot.id, { computer: "off" })).status).toBe(200);
        expect((await call).status).not.toBe(200);
        expect(hostCalls().slice(mark)).toEqual([]);
      } else if (mode === "unavailable") {
        const text = "Computer control did not restart. Nothing was done on the screen.";
        expect(await call).toMatchObject({ status: 200, body: { isError: true, content: [{ text }] } });
        expect(await notices(bot.threadId)).toContain(text);
        await interrupt(bot);
        const from = (await notices(bot.threadId)).length;
        // One wait for this driver. Later messages go the ordinary way until it is back.
        expect(await send(bot, "Second message")).toBeUndefined();
        expect((await notices(bot.threadId)).slice(from).filter((line: string) => /computer control/i.test(line ?? ""))).toEqual([]);
        expect(connected()).toBe(false);
        await interrupt(bot);
        rmSync(hold());
        await expect.poll(connected).toBe(true);
        const back = await send(bot, "Driver is back");
        expect(await front(back)).toMatchObject(done);
      } else {
        rmSync(hold());
        expect(await call).toMatchObject(done);
      }
    } finally {
      rmSync(hold(), { force: true });
      await interrupt(bot);
      await expect.poll(connected).toBe(true);
    }
  }, 60000);

  it("a driver that dies without a restart holds up no message, before and after Disable", async () => {
    await listed();
    const bot = await screenBot("Dead driver");
    const mounted = await turnOnScreen("Mounted before");
    writeFileSync(hold(), "1");
    writeFileSync(file("crash"), "1");
    try {
      await expect.poll(connected).toBe(false);
      expect(await front(mounted.token)).toMatchObject({ status: 409, body: { cause: "restart", sent: false } });
      for (const text of ["First message", "Second message", "After Disable"]) {
        if (text === "After Disable") {
          writeFileSync(file("disable"), "1");
          await expect.poll(() => existsSync(file("disable"))).toBe(false);
        }
        expect(await send(bot, text)).toBeUndefined();
        await interrupt(bot);
      }
      for (const thread of [bot.threadId, mounted.bot.threadId]) {
        expect((await notices(thread)).filter((line: string) => /computer control|previous screen action/i.test(line ?? ""))).toEqual([]);
      }
    } finally {
      rmSync(hold(), { force: true });
      await interrupt(bot);
      await interrupt(mounted.bot);
      await expect.poll(connected).toBe(true);
    }
  }, 60000);

  it.each([0, 3, 5, 7, 9])("an Auto message %i s after a silent cancelled drag gets the screen", async delay => {
    if (delay >= 5) await listed();
    const bot = await screenBot("Silent " + delay);
    if (delay < 5) writeFileSync(file("restart"), "1");
    try {
      const first = await send(bot, "Drag " + delay);
      expect(!!first).toBe(true);
      // Select the drag-capable driver before taking the view that the drag uses.
      expect((await hostRpc(first, "get_screen_size")).body.content[0].text).toBe("tool-ask-pong");
      expect((await hostRpc(first, "bring_to_front", "tools/call", target)).status).toBe(200);
      const screen_view = viewOf((await hostRpc(first, "get_window_state", "tools/call", target)).body);
      const mark = hostCalls().length;
      writeFileSync(file("hold-gate.silent"), "1");
      const drag = hostRpc(first, "drag", "tools/call", { ...target, screen_view, from_x: 1, from_y: 2, to_x: 3, to_y: 4 }).catch(() => undefined);
      await expect.poll(() => hostCalls().slice(mark)).toContain("drag");
      await interrupt(bot);
      const stopped = Date.now();
      await drag;
      rmSync(file("hold-gate.silent"), { force: true });
      // The signed build lost the descriptor from second five through second nine.
      if (delay >= 5) {
        await new Promise(resolve => setTimeout(resolve, Math.max(0, stopped + 4900 - Date.now())));
        writeFileSync(hold(), "1");
        writeFileSync(file("independent"), "1");
        await expect.poll(() => existsSync(file("cua-connection.json"))).toBe(false);
      }
      await new Promise(resolve => setTimeout(resolve, Math.max(0, stopped + delay * 1000 - Date.now())));
      const next = await send(bot, "After " + delay);
      expect(!!next).toBe(true);
      const call = front(next);
      if (delay >= 5) {
        await expect.poll(() => waited(bot.threadId)).toBe(true);
        rmSync(hold());
      }
      expect(await call).toMatchObject(done);
      expect(hostCalls().slice(mark)).toEqual(["list_windows", "drag", "list_windows", "bring_to_front"]);
    } finally {
      rmSync(file("hold-gate.silent"), { force: true });
      rmSync(hold(), { force: true });
      await interrupt(bot);
      await expect.poll(() => existsSync(file("cua-connection.json"))).toBe(true);
      rmSync(file("restart"), { force: true });
    }
  }, 60000);

  it.each(["dead child", "silent look"])("only a task that sent no input follows a confirmed restart after a %s", async mode => {
    const previous = await turnOnScreen("Already read");
    if (mode === "dead child") expect((await hostRpc(previous.token, "get_screen_size")).body.content[0].text).toBe("tool-ask-pong");
    const first = await turnOnScreen("Stopping");
    const next = await turnOnScreen("Waiting");
    const peer = await turnOnScreen("Competing");
    const stop = (turn: typeof first) => api("POST", "/api/bots/" + turn.bot.id + "/interrupt", {});
    const passive = mode === "silent look";
    const tool = passive ? "get_window_state" : "drag";
    try {
      expect((await hostRpc(previous.token, "list_windows")).status).toBe(200);
      expect((await hostRpc(next.token, "", "tools/list")).status).toBe(200);
      const old = JSON.parse(readFileSync(file("cua-connection.json"), "utf8")).generation;
      writeFileSync(file("restart"), "1");
      writeFileSync(file(passive ? "hold-gate.silent" : "hold-gate.die"), "1");
      if (!passive) expect((await hostRpc(first.token, "bring_to_front", "tools/call", target)).body.content[0].text).toBe("tool-ask-pong");
      const args = passive ? target : { ...target, from_x: 1, from_y: 2, to_x: 3, to_y: 4,
        screen_view: viewOf((await hostRpc(first.token, "get_window_state", "tools/call", target)).body) };
      const mark = hostCalls().length;
      const active = hostRpc(first.token, tool, "tools/call", args).catch(() => undefined);
      await expect.poll(() => hostCalls().slice(mark)).toContain(tool);
      await stop(first);
      await active;
      const start = hostCalls().length;
      const select = (turn: typeof next) => hostRpc(turn.token, "bring_to_front", "tools/call", target);
      const waiting = select(next);
      const competing = select(peer);
      const visible = async (turn: typeof next) => (await notices(turn.bot.threadId)).includes("Waiting for the previous screen action to finish.");
      await expect.poll(async () => await visible(next) && await visible(peer)).toBe(true);
      expect(hostCalls().slice(start)).toEqual([]);
      writeFileSync(file("hold-gate.exit"), "1");
      const winner = await Promise.race([waiting.then(reply => ({ turn: next, reply })), competing.then(reply => ({ turn: peer, reply }))]);
      await expect.poll(() => parentMessages().some(m => m.type === "murage:cua-stuck" && m.generation === old), { timeout: 15000 }).toBe(true);
      await expect.poll(() => existsSync(file("cua-connection.json"))).toBe(true);
      expect(JSON.parse(readFileSync(file("cua-connection.json"), "utf8")).generation).not.toBe(old);
      expect(winner.reply).toMatchObject({ status: 200, body: { content: [{ text: "tool-ask-pong" }] } });
      expect(hostCalls().slice(start).filter(n => n === "bring_to_front")).toHaveLength(1);
      await stop(winner.turn);
      expect(await (winner.turn === next ? competing : waiting)).toMatchObject({ status: 200, body: { content: [{ text: "tool-ask-pong" }] } });
      await stop(winner.turn === next ? peer : next);
      // It only read, so it follows too. Now that it has sent input, the next restart ends its screen use.
      expect(await select(previous)).toMatchObject({ status: 200, body: { content: [{ text: "tool-ask-pong" }] } });
      expect(hostCalls().slice(start).filter(n => n === "bring_to_front")).toHaveLength(3);
      const second = JSON.parse(readFileSync(file("cua-connection.json"), "utf8")).generation;
      writeFileSync(file("independent"), "1");
      await expect.poll(() => { try { return JSON.parse(readFileSync(file("cua-connection.json"), "utf8")).generation; } catch { return second; } }).not.toBe(second);
      expect(await select(previous)).toMatchObject({ status: 409, body: { cause: "restart", sent: false } });
      expect(hostCalls().slice(start).filter(n => n === "bring_to_front")).toHaveLength(3);
    } finally {
      writeFileSync(file("hold-gate.exit"), "1");
      for (const turn of [previous, first, next, peer]) await stop(turn);
      for (const name of ["hold-gate.die", "hold-gate.silent", "hold-gate.exit", "restart"]) rmSync(file(name), { force: true });
    }
  }, 60000);

  it("holds Enter across hand-backs until a foreground click after an address bar write", async () => {
    const { bot, token } = await turnOnScreen("address-pause");
    const call = await select(token, { pid: 5151, window_id: 21 });
    const read = async () => (await call("get_window_state", { tree_format: "elements" })).structuredContent.elements;
    const enter = () => call("press_key", { key: "Enter" });
    const control = (action: string) => api("POST", `/api/bots/${bot.id}/computer/control`, { action });
    try {
      const [address] = await read();
      expect((await call("set_value", { element_token: address.element_token, value: "news" })).content[0].text).toContain("Form field still focused");
      const mark = hostCalls().length;
      for (let pause = 0; pause < 2; pause++) {
        expect((await control("take")).body.held).toBe(true);
        expect((await control("release")).body.held).toBe(false);
        await read();
        expect({ reply: await enter(), sent: hostCalls().slice(mark).includes("press_key") })
          .toMatchObject({ reply: { isError: true, content: [{ text: expect.stringContaining("Enter was not sent") }] }, sent: false });
      }
      const [, search] = await read();
      expect((await call("click", { element_token: search.element_token, delivery_mode: "foreground" })).structuredContent.effect).toBe("unverifiable");
      expect((await enter()).content[0].text).toBe("tool-ask-pong");
      expect(hostCalls().slice(mark).filter(n => n === "press_key")).toEqual(["press_key"]);
    } finally {
      await control("release");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
    }
  });
});

const window = { pid: 4242, window_id: 7 };
const drag = { ...window, from_x: 12, from_y: 24, to_x: 60, to_y: 80, delivery_mode: "foreground" };
const dragView = async (token: string) => {
  expect((await hostRpc(token, "bring_to_front", "tools/call", window)).body.content[0].text).toBe("tool-ask-pong");
  const state = (await hostRpc(token, "get_window_state", "tools/call", window)).body;
  expect(state.content[1].text).toBe("tool-ask-pong");
  const view = viewOf(state);
  expect(view).toBeTruthy();
  return view;
};

describe("Windows drag with the packaged repair", () => {
  afterEach(() => fixture?.close());
  beforeEach(() => start(true, true), 60_000);

  it("sends a drag once on the current driver and never retries partial input", async () => {
    const { bot, token } = await turnOnScreen("packaged-drag");
    try {
      const screen_view = await dragView(token);
      const send = async (to_x: number) => (await hostRpc(token, "drag", "tools/call", { ...drag, to_x, screen_view })).body;
      const mark = hostCalls().length;
      expect((await send(60)).content[0].text).toBe("tool-ask-pong");
      expect(hostCalls().slice(mark)).toEqual(["list_windows", "drag"]);
      expect(await send(90)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Something may have been moved") }] });
      expect(hostCalls().slice(mark)).toEqual(["list_windows", "drag", "list_windows", "drag"]);
      expect(parentMessages().filter(m => m.type === "murage:cua-previous")).toEqual([]);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
    }
  });
});

describe("Windows drag without the packaged repair", () => {
  beforeEach(() => start(true), 60_000);
  afterEach(() => fixture?.close());

  it("keeps a peer session, then switches before input and waits for a new window read", async () => {
    const { bot, token } = await turnOnScreen("file-move");
    const call = async (name: string, args: Record<string, unknown>) => (await hostRpc(token, name, "tools/call", args)).body;
    const switches = () => parentMessages().filter(m => m.type === "murage:cua-previous");
    try {
      const peer = await turnOnScreen("other-window");
      try {
        expect.soft(await call("drag", drag)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("This action needs a driver switch while another turn is using this desktop") }] });
        expect(switches()).toEqual([]);
        expect((await hostRpc(peer.token, "get_window_state", "tools/call", window)).body.content[0].text).toBe("tool-ask-pong");
      } finally {
        await api("POST", `/api/bots/${peer.bot.id}/interrupt`, {});
      }
      expect((await call("get_window_state", window)).content[0].text).toBe("tool-ask-pong");
      expect.soft(await call("drag", drag)).toMatchObject({ isError: true, content: [{ text: "Nothing was done. Read the window again, then repeat the drag." }] });
      expect.soft(switches()).toHaveLength(1);
      expect.soft(hostCalls()).not.toContain("drag");
      expect((await call("get_window_state", window)).content[0].text).toBe("tool-ask-pong");
      const screen_view = await dragView(token);
      const before = hostCalls().length;
      expect((await call("drag", { ...drag, screen_view })).content[0].text).toBe("tool-ask-pong");
      expect(hostCalls().slice(before)).toEqual(["list_windows", "drag"]);
      const moved = hostCalls().length;
      expect.soft(await call("drag", { ...drag, to_x: 90 })).toEqual({ isError: true, content: [{ type: "text", text: "SendInput inserted fewer drag moves than expected; the button was released. Something may have been moved. Read the window again and check before you try again." }] });
      expect(hostCalls().slice(moved)).toEqual(["list_windows", "drag"]);
      expect(switches()).toHaveLength(1);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
    }
  });

  it("limits long drags on the previous driver, keeps short and default durations and seals the turn on Stop", async () => {
    const { bot, token } = await turnOnScreen("drag-duration");
    const gate = join(fixture.info.dataDir, "hold-gate");
    const description = async () => (await hostRpc(token, "", "tools/list")).body.tools.find((tool: { name: string }) => tool.name === "drag").description;
    try {
      expect.soft(await description()).toContain("on Windows at most 1 second");
      // This action also selects the previous driver on builds before the drag change.
      expect((await hostRpc(token, "get_screen_size")).body.content[0].text).toBe("tool-ask-pong");
      expect.soft(await description()).toContain("on Windows at most 1 second");
      expect((await hostRpc(token, "get_window_state", "tools/call", window)).body.content[0].text).toBe("tool-ask-pong");
      const screen_view = await dragView(token);
      for (const timing of [{ duration_ms: 3000 }, { duration_ms: "1500" }, {}, { duration_ms: 450 }]) {
        expect((await hostRpc(token, "drag", "tools/call", { ...drag, ...timing, screen_view })).body.content[0].text).toBe("tool-ask-pong");
      }
      const sent = readFileSync(join(fixture.info.dataDir, "host-calls.log.drags"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect.soft(sent).toStrictEqual([{ ...drag, duration_ms: 1000 }, { ...drag, duration_ms: 1000 }, drag, { ...drag, duration_ms: 450 }]);
      const pending = hostResponse(token, "drag", "tools/call", { ...drag, to_x: 91 });
      await expect.poll(() => existsSync(gate + ".started")).toBe(true);
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, {})).status).toBe(200);
      expect((await pending).ok).toBe(false);
      writeFileSync(gate, "release");
      const mark = hostCalls().length;
      expect((await hostResponse(token, "drag", "tools/call", drag)).ok).toBe(false);
      expect(hostCalls().slice(mark)).toEqual([]);
    } finally {
      writeFileSync(gate, "release");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
    }
  });

  it("sends no drag when Stop lands during the switch", async () => {
    const { bot, token } = await turnOnScreen("drag-stop");
    const gate = join(fixture.info.dataDir, "hold-switch");
    writeFileSync(gate, "hold");
    let answered = false;
    const pending = hostResponse(token, "drag", "tools/call", drag).finally(() => { answered = true; });
    try {
      await expect.poll(() => answered || parentMessages().some(m => m.type === "murage:cua-previous")).toBe(true);
      expect.soft(answered).toBe(false);
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, {})).status).toBe(200);
    } finally {
      rmSync(gate, { force: true });
    }
    expect.soft((await pending).ok).toBe(false);
    expect(hostCalls()).not.toContain("drag");
    await expect.poll(() => JSON.parse(readFileSync(join(fixture.info.dataDir, "cua-connection.json"), "utf8")).driver.version).toBe("0.73.7");
    expect((await hostResponse(token, "drag", "tools/call", drag)).ok).toBe(false);
    expect(hostCalls()).not.toContain("drag");
  });
});
