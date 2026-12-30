// q1024-screentool (SCREENTOOL-XCHECK 2026-11-30T18:58Z): on a Mac whose permissions are still pending, the computer mount
// listed a hard-coded set of names, and a call after the owner's grant goes to the driver unchanged. The set held
// "screenshot", which cua-driver does not serve: "Take a screenshot of the Murage window" found mcp__computer__screenshot
// through ToolSearch, the owner allowed control, and the call answered "Unknown tool: screenshot" (RC12/RC13, Sean's Mac).
// The fake driver below serves the real cua-driver 0.84.1 tool names (linux tools/list) and
// answers every other name the way the driver does. Every name listed while the grant is pending must run after the grant.
// Harness as cua-pending-grant-mount-1024-api.test.ts: MAC LAUNCH PROMPT, mount anyway (MAIN 2026-11-30T06:16Z): on a Mac with nothing granted the app publishes the
// permissions-required descriptor and no driver runs. The booted production server still mounts the computer tools;
// the engine's first call asks once and then runs, or is told plainly what to do. The desktop is a recorder on the
// parent port; the test plays the app by republishing the descriptor as ready (the grant) while a call waits.
// HEADLESS ONLY: darwin is spoofed in the harness child, nothing touches a screen.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { viewOf } from "./testing/screen-view.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const DRIVER_TOOLS = Object.keys(JSON.parse(readFileSync(new URL("./testing/cua-tools-0.84.1.json", import.meta.url), "utf8")).tools);

// The driver's own answer to a name it does not serve, as cua-driver 0.55.0 words it.
const fakeHostSource = `import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const names = process.env.FIXTURE_VERSION === "0.87.0" ? ["bring_to_front", "browser_cdp", "browser_prepare", "check_for_update", "check_permissions", "click", "clipboard_read", "clipboard_write", "drag", "end_session", "get_agent_cursor_state", "get_browser_state", "get_config", "get_desktop_state", "get_recording_state", "get_session", "get_window_state", "health_report", "hover", "invoke_menu", "kill_app", "launch_app", "list_apps", "list_sessions", "list_windows", "parallel_mouse_drag", "parse_visual_regions", "press_key", "run_steps", "scroll", "set_agent_cursor", "set_config", "set_value", "set_window_frame", "start_recording", "start_session", "stop_recording", "type_text"] : ${JSON.stringify(DRIVER_TOOLS)};
const log = process.env.FIXTURE_HOST_LOG;
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  let result;
  if (rpc.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'pending-names-fake-driver', version: '1' } };
  else if (rpc.method === 'tools/list') result = { tools: names.map((name) => ({ name, description: name, inputSchema: { type: 'object' } })) };
  else if (rpc.method === 'tools/call' && (rpc.params.name === 'list_windows' || rpc.params.name === 'list_apps')) {
    // B11a R-BIND: lists answer rows the route can filter (one plain app window); the server reads list_windows before a window call
    appendFileSync(log, rpc.params.name + String.fromCharCode(10));
    const row = { pid: 4242, window_id: 7, app_name: 'TextEdit', bundle_id: 'com.apple.TextEdit' };
    result = { content: [{ type: 'text', text: JSON.stringify(rpc.params.name === 'list_apps' ? { apps: [row] } : { windows: [row] }) }] };
  }
  else if (rpc.method === 'tools/call') {
    appendFileSync(log, rpc.params.name + String.fromCharCode(10));
    // the driver's captures answer an image, as cua-driver's get_desktop_state / get_window_state / zoom do, and refuse a call
    // missing the arguments the driver requires (0.55.0 macOS: get_window_state pid + window_id; zoom window_id + the region)
    appendFileSync(log + ".args", JSON.stringify(rpc.params) + String.fromCharCode(10));
    const required = { get_window_state: ['pid', 'window_id'], zoom: ['window_id', 'x1', 'y1', 'x2', 'y2'] }[rpc.params.name] ?? [];
    const missing = required.filter((key) => !(key in (rpc.params.arguments ?? {})));
    const image = ['get_desktop_state', 'get_window_state', 'zoom'].includes(rpc.params.name)
      ? [{ type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', mimeType: 'image/png' }] : [];
    result = !names.includes(rpc.params.name) ? { isError: true, content: [{ type: 'text', text: 'Unknown tool: ' + rpc.params.name }] }
      : missing.length ? { isError: true, content: [{ type: 'text', text: 'Missing required argument: ' + missing.join(', ') }] }
      : { content: [...image, { type: 'text', text: 'driver-ran ' + rpc.params.name }] };
  }
  else result = { isError: true, content: [{ type: 'text', text: 'unsupported fixture request' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + String.fromCharCode(10));
}`;

const instrumentation = `
// Keep the real host lock implementation when simulating the Mac permission prompt.
await import(${JSON.stringify(new URL("./screen-lock.ts", import.meta.url).href)});
Object.defineProperty(process, 'platform', { value: 'darwin' });
const fs = await import('node:fs');
const path = await import('node:path');
process.env.MURAGE_USER_DATA = process.env.MURAGE_DATA_DIR;
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);
const driver = path.join(dataDir, 'fake-host-driver.mjs');
fs.writeFileSync(driver, '#!' + process.execPath + String.fromCharCode(10) + ${JSON.stringify(fakeHostSource)});
fs.chmodSync(driver, 0o755);
fs.writeFileSync(path.join(dataDir, 'cua-connection.json'), JSON.stringify({ mode: 'unavailable', reasonCode: 'permissions-required', reason: 'not granted yet' }));
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
const port = new (await import('node:events')).EventEmitter();
process.parentPort = port;
const macRestart = path.join(dataDir, 'mac-restart');
setInterval(() => {
  if (!fs.existsSync(macRestart)) return;
  const generation = fs.readFileSync(macRestart, 'utf8');
  port.emit("message", { data: { type: "murage:cua-restart", generation } });
  port.emit("message", { data: { type: "murage:cua-generation", withdrawn: generation, cause: "restart" } });
  port.emit("message", { data: { type: "murage:cua-generation", retired: generation, exitConfirmed: true } });
  fs.writeFileSync(path.join(dataDir, 'cua-connection.json'), JSON.stringify({ mode: 'unavailable', reasonCode: 'permissions-required' }));
  fs.unlinkSync(macRestart);
}, 25).unref();
port.postMessage = message => {
  fs.appendFileSync(path.join(dataDir, 'parent-messages.log'), JSON.stringify(message) + String.fromCharCode(10));
  if (message.type !== "murage:cua-previous") return;
  port.emit("message", { data: { type: "murage:cua-generation", withdrawn: message.generation, cause: "restart" } });
  port.emit("message", { data: { type: "murage:cua-generation", retired: message.generation, exitConfirmed: true } });
};
`;

const DARWIN_SPOOF_HOST = process.platform !== "win32";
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
const hostRpc = async (token: string, tool: string, method: "tools/call" | "tools/list" = "tools/call", args: Record<string, unknown> = {}) => {
  const response = await fetch(`${fixture.info.url}/api/internal/host-computer`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(method === "tools/list" ? { method } : { method, params: { name: tool, arguments: args } }),
  });
  return { status: response.status, body: await response.json() as any };
};
const publishGranted = (version = "", generation = version === "0.73.7" ? "0123456789ac" : "0123456789ab") => {
  const dir = fixture.info.dataDir;
  writeFileSync(join(dir, "cua-connection.json"), JSON.stringify({
    mode: "embedded", status: "ready", driverVersion: version, generation, socketPath: join(dir, "cua.sock"), mcpCommand: join(dir, "fake-host-driver.mjs"), mcpArgs: ["mcp"],
    mcpEnv: { FIXTURE_VERSION: version, FIXTURE_HOST_LOG: join(dir, "host-calls.log"), FIXTURE_HOLD_GATE: join(dir, "hold-gate"), CUA_DRIVER_RS_TELEMETRY_ENABLED: "0", CUA_DRIVER_RS_UPDATE_CHECK: "false" },
  }));
};
const publishPending = () => writeFileSync(join(fixture.info.dataDir, "cua-connection.json"), JSON.stringify({ mode: "unavailable", reasonCode: "permissions-required" }));

async function turnOnScreen(name: string, setting: "local" | "default" | "auto" = "local") {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  if (setting === "default") expect(bot.computer, "a new bot on a Mac with nothing granted keeps computer use on, not off").not.toBe("off");
  const patched = await api("PATCH", `/api/bots/${bot.id}`, setting === "default" ? { composio: false, browser: false } : setting === "auto" ? { composio: false, browser: false, computer: null } : { composio: false, browser: false, computer: "local" });
  expect(patched.status, JSON.stringify([patched.body, bot.id])).toBe(200);
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `__fixture_hold_authority__ ${name}` })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 15_000 }).toContain(name);
  const mounted = dump()?.mcpConfig?.mcpServers?.computer;
  expect(mounted, "a fresh Mac with nothing granted still mounts the computer tools").toBeTruthy();
  return { bot, token: mounted.env.MURAGE_CONTROL_TOKEN as string };
}

beforeAll(async () => {
  if (!DARWIN_SPOOF_HOST) return;
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, portRange: { from: 24_419, span: 200 } });
  const secret = parentMessages().find((m) => m.type === "murage:desktop-secret")?.secret;
  expect(secret, "the desktop proof was pushed to the parent port").toBeTruthy();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
}, 60_000);

afterAll(async () => { await fixture?.close(); });

it.runIf(DARWIN_SPOOF_HOST)("pending grant: a search for a screenshot finds only tools the driver serves", async () => {
  const { bot, token } = await turnOnScreen("pending-search");
  try {
    const listed = await hostRpc(token, "", "tools/list");
    expect(listed.status).toBe(200);
    // ToolSearch matches names and descriptions: what "screenshot" finds must be callable once the owner allows control
    const found = listed.body.tools.filter((tool: any) => /screenshot/i.test(`${tool.name} ${tool.description}`)).map((tool: any) => tool.name);
    expect(found.length, "a screenshot request still finds a screen capture").toBeGreaterThan(0);
    expect(found.filter((name: string) => !DRIVER_TOOLS.includes(name))).toEqual([]);
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
  }
}, 90_000);

it.runIf(DARWIN_SPOOF_HOST)("pending grant: every listed tool runs on the driver after the owner allows control, none answers Unknown tool", async () => {
  publishPending();
  const { bot, token } = await turnOnScreen("pending-every-name");
  try {
    const names: string[] = (await hostRpc(token, "", "tools/list")).body.tools.map((tool: any) => tool.name);
    expect(names.length).toBeGreaterThan(0);
    // FABLE :34289: whole-desktop reads are never listed (get_accessibility_tree takes no window at the pinned driver, like get_desktop_state)
    expect(names.filter((name) => ["get_desktop_state", "get_accessibility_tree"].includes(name))).toEqual([]);
    // B11a R-BIND: every call names the one plain app window the fake's list_windows serves (pid 4242, window 7, TextEdit),
    // so a window, keystroke or app tool passes the rule and must reach the driver like any other listed name.
    const args = { pid: 4242, window_id: 7, name: "TextEdit", x1: 0, y1: 0, x2: 10, y2: 10 };
    const first = hostRpc(token, names[0]!, "tools/call", args);
    await expect.poll(() => toolAsks(), { timeout: 15_000 }).toBe(1);
    publishGranted();
    const answers = [{ name: names[0]!, answer: await first }];
    await hostRpc(token, "bring_to_front", "tools/call", args);
    const screen_view = viewOf((await hostRpc(token, "get_window_state", "tools/call", args)).body);
    for (const name of names.slice(1)) answers.push({ name, answer: await hostRpc(token, name, "tools/call", { ...args, screen_view }) });
    const unknown = answers.filter(({ answer }) => JSON.stringify(answer.body).includes("Unknown tool")).map(({ name }) => name);
    expect(unknown).toEqual([]);
    // the driver's own reply came back: "driver-ran <name>", or for a list the fake's plain app row (kept by the browser filter)
    const ranText = (name: string) => name === "list_windows" || name === "list_apps" ? "TextEdit" : `driver-ran ${name}`;
    const notRun = answers.filter(({ name, answer }) => answer.body?.isError === true || !JSON.stringify(answer.body).includes(ranText(name)));
    expect(notRun.map(({ name, answer }) => ({ name, answer: answer.body }))).toEqual([]);
    // the server's own list_windows reads are logged beside the bot's calls; every other name reaches the driver once, in order
    expect(hostCalls().filter((name) => name !== "list_windows")).toEqual([names[0], "bring_to_front", "get_window_state", ...names.slice(1)].filter((name) => name !== "list_windows"));
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
  }
}, 180_000);

it.runIf(DARWIN_SPOOF_HOST)("pending grant: \"take a screenshot\" picks the listed tool a search ranks first and gets an image after the grant", async () => {
  publishPending();
  const { bot, token } = await turnOnScreen("pending-screenshot");
  try {
    const tools: { name: string; description: string }[] = (await hostRpc(token, "", "tools/list")).body.tools;
    // ToolSearch ranks a name hit above a description hit; the model calls the first tool it is handed
    const picked = tools.find((tool) => /screenshot/i.test(tool.name)) ?? tools.find((tool) => /screenshot/i.test(tool.description));
    expect(picked, "a screenshot request finds a tool").toBeTruthy();
    // B11a R-BIND: the screenshot is one window the server finds in its own list_windows read
    const call = hostRpc(token, picked!.name, "tools/call", { pid: 4242, window_id: 7 });
    setTimeout(() => publishGranted(), 300);
    const answer = (await call).body;
    expect({ tool: picked!.name, kinds: (answer.content ?? []).map((part: any) => part.type), isError: answer.isError === true })
      .toEqual({ tool: picked!.name, kinds: ["image", "text"], isError: false });
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
  }
}, 120_000);

it.runIf(DARWIN_SPOOF_HOST)("refuses invalid translated arguments before any driver call", async () => {
  publishGranted("0.87.0");
  const { bot, token } = await turnOnScreen("invalid-actions");
  try {
    const window = { pid: 4242, window_id: 7 };
    for (const [name, args] of [
      ["hotkey", { ...window, keys: ["enter"], modifiers: ["shift"] }],
      ["hotkey", { ...window, keys: ["enter"] }],
      ["hotkey", { ...window, keys: ["ctrl", "a"], key: "enter" }],
      ["hotkey", { ...window, keys: ["ctrl", "a"], modifiers: ["shift"] }],
      ["hotkey", { ...window, keys: ["", "a"] }],
      ["double_click", { ...window, count: 1 }],
      ["double_click", { ...window, button: "right" }],
      ["right_click", { ...window, button: "left" }],
      ["right_click", { ...window, count: 2 }],
      ["move_cursor", { x: 1, y: 2, pid: 4242, window_id: 7 }],
      ["move_cursor", { x: 1, y: 2, dwell_ms: 49 }],
      ["move_cursor", { x: 1 }],
      ["set_agent_cursor_enabled", { session: "s", enabled: true, badge: {} }],
      ["set_agent_cursor_enabled", { session: "s", enabled: "false" }],
      ["set_agent_cursor_badge", { session: "s", show_session_label: false, enabled: true }],
      ["set_agent_cursor_badge", { session: "s" }],
    ] as const) {
      const before = hostCalls().length;
      const { body } = await hostRpc(token, name, "tools/call", args);
      expect.soft({ name, error: body.isError, message: body.content?.[0]?.text, calls: hostCalls().slice(before) }, JSON.stringify(args))
        .toEqual({ name, error: true, message: expect.stringContaining("Invalid arguments for " + name), calls: [] });
    }
    const tools = (await hostRpc(token, "", "tools/list")).body.tools;
    for (const name of ["hotkey", "double_click", "right_click", "move_cursor", "set_agent_cursor_enabled", "set_agent_cursor_badge"]) {
      const schema = tools.find((tool: any) => tool.name === name).inputSchema;
      expect.soft(schema.additionalProperties, name).toBe(false);
      if (name === "hotkey") expect.soft(schema.properties?.keys?.minItems).toBe(2);
    }
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, {});
  }
}, 90_000);

// Recorded 0.87.0 names above come from tools/list on its embedded socket.
it.runIf(DARWIN_SPOOF_HOST)("the bundled driver keeps old host actions, with no page or desktop access", async () => {
  publishGranted("0.87.0");
  const { bot, token } = await turnOnScreen("desktop-actions");
  try {
    const names = (await hostRpc(token, "", "tools/list")).body.tools.map((tool: any) => tool.name);
    const previous = ["double_click", "right_click", "hotkey", "move_cursor", "get_screen_size", "get_cursor_position", "zoom",
      "set_agent_cursor_enabled", "set_agent_cursor_badge", "set_agent_cursor_motion", "set_agent_cursor_theme"];
    expect(previous.filter(name => !names.includes(name))).toEqual([]);
    const window = { pid: 4242, window_id: 7 };
    for (const name of ["browser_cdp", "get_desktop_state", "page"]) {
      expect(names).not.toContain(name);
      expect((await hostRpc(token, name)).body.isError).toBe(true);
    }
    const before = hostCalls().length;
    expect((await hostRpc(token, "double_click", "tools/call", { ...window, scope: "desktop" })).body.isError).toBe(true);
    expect(hostCalls()).toHaveLength(before);
    await hostRpc(token, "bring_to_front", "tools/call", window);
    const screen_view = viewOf((await hostRpc(token, "get_window_state", "tools/call", window)).body);
    for (const [name, args, expected] of [
      ["double_click", window, { name: "click", arguments: { ...window, count: 2 } }],
      ["right_click", window, { name: "click", arguments: { ...window, button: "right" } }],
      ["hotkey", { ...window, keys: ["ctrl", "a"] }, { name: "press_key", arguments: { ...window, key: "a", modifiers: ["ctrl"] } }],
      ["move_cursor", { x: 1, y: 2 }, { name: "hover", arguments: { x: 1, y: 2 } }],
      ["set_agent_cursor_enabled", { session: "s", enabled: true }, { name: "set_agent_cursor", arguments: { session: "s", enabled: true } }],
      ["set_agent_cursor_badge", { session: "s", show_session_label: true }, { name: "set_agent_cursor", arguments: { session: "s", badge: { show_session_label: true } } }],
    ] as const) {
      expect((await hostRpc(token, name, "tools/call", { ...args, screen_view })).body.isError).not.toBe(true);
      const log = readFileSync(join(fixture.info.dataDir, "host-calls.log.args"), "utf8");
      expect(JSON.parse(log.trim().split("\n").at(-1)!)).toEqual(expected);
    }
    const request = hostRpc(token, "zoom", "tools/call", { ...window, x1: 0, y1: 0, x2: 10, y2: 10 });
    await expect.poll(() => parentMessages().some(m => m.type === "murage:cua-previous" && m.generation === "0123456789ab")).toBe(true);
    publishGranted("0.73.7");
    expect(JSON.stringify((await request).body)).toContain("driver-ran zoom");
    for (const name of ["get_screen_size", "get_cursor_position", "set_agent_cursor_motion", "set_agent_cursor_theme"]) {
      expect(JSON.stringify((await hostRpc(token, name)).body)).toContain("driver-ran " + name);
    }
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
  }
}, 90_000);

it.runIf(DARWIN_SPOOF_HOST)("zoom leaves another bot's desktop session usable between actions", async () => {
  const generation = "0123456789ad";
  publishGranted("0.87.0", generation);
  const a = await turnOnScreen("zoom-request");
  const b = await turnOnScreen("working-window");
  try {
    const window = { pid: 4242, window_id: 7 };
    await hostRpc(b.token, "bring_to_front", "tools/call", window);
    const look = await hostRpc(b.token, "get_window_state", "tools/call", window);
    expect(look.body.content[1].type).toBe("image");
    const switching = () => parentMessages().some(m => m.type === "murage:cua-previous" && m.generation === generation);
    let answered = false;
    const zoom = hostRpc(a.token, "zoom", "tools/call", { ...window, x1: 0, y1: 0, x2: 10, y2: 10 }).finally(() => { answered = true; });
    await expect.poll(() => answered || switching()).toBe(true);
    if (switching()) publishGranted("0.73.7", "0123456789ae");
    const reply = await zoom;
    const next = await hostRpc(b.token, "hotkey", "tools/call", { ...window, screen_view: viewOf(look.body), keys: ["ctrl", "a"] });
    expect(next.body.content?.[0]?.text).toBe("driver-ran press_key");
    expect(switching()).toBe(false);
    expect(reply.body).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("another turn") }] });
  } finally {
    for (const { bot } of [a, b]) await api("POST", `/api/bots/${bot.id}/interrupt`, {});
  }
}, 90_000);

it.runIf(DARWIN_SPOOF_HOST)("a restart that ends without the permissions keeps the tools and the first-call request", async () => {
  const generation = "0123456789af";
  publishGranted("0.87.0", generation);
  const restart = join(fixture.info.dataDir, "mac-restart");
  writeFileSync(restart, generation);
  await expect.poll(() => existsSync(restart)).toBe(false);
  const { bot, token } = await turnOnScreen("permission-gone", "auto");
  try {
    const lines = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages.map((m: any) => m.text);
    expect(lines.filter((text: string) => /computer control/i.test(text ?? ""))).toEqual([]);
    expect((await hostRpc(token, "", "tools/list")).body.tools.length).toBeGreaterThan(0);
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
  }
}, 90_000);
