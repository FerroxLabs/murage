// q1024-screentool (SCREENTOOL-XCHECK 2026-11-30T18:58Z): on a Mac whose permissions are still pending, the computer mount
// listed a hard-coded set of names, and a call after the owner's grant goes to the driver unchanged. The set held
// "screenshot", which cua-driver does not serve: "Take a screenshot of the Murage window" found mcp__computer__screenshot
// through ToolSearch, the owner allowed control, and the call answered "Unknown tool: screenshot" (RC12/RC13, Sean's Mac).
// The fake driver below serves the real cua-driver 0.55.0 tool names (linux tools/list, the same names 0.69.2 keeps) and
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
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const DRIVER_TOOLS = [
  "bring_to_front", "browser_click", "browser_dialog", "browser_download", "browser_motion_policy", "browser_navigate",
  "browser_pointer", "browser_prepare", "browser_select", "browser_set_input_files", "browser_type",
  "check_for_update", "check_permissions", "click", "clipboard_read", "clipboard_write", "double_click", "drag",
  "end_session", "get_accessibility_tree", "get_agent_cursor_state", "get_browser_state", "get_config",
  "get_cursor_position", "get_desktop_state", "get_guide", "get_recording_state", "get_screen_size", "get_session",
  "get_window_state", "health_report", "hotkey", "install_extension", "install_ffmpeg", "invoke_menu", "kill_app",
  "launch_app", "list_apps", "list_sessions", "list_windows", "mouse_button_down", "mouse_button_up", "mouse_drag",
  "move_cursor", "page", "parallel_mouse_drag", "parse_visual_regions", "press_key", "replay_trajectory",
  "right_click", "run_script", "run_steps", "scroll", "set_agent_cursor_enabled", "set_agent_cursor_motion",
  "set_agent_cursor_theme", "set_config", "set_value", "set_window_frame", "start_recording", "start_session",
  "stop_recording", "type_text", "verify_state", "zoom",
];

// The driver's own answer to a name it does not serve, as cua-driver 0.55.0 words it.
const fakeHostSource = `import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const names = ${JSON.stringify(DRIVER_TOOLS)};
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
process.parentPort = { on() {}, postMessage(message) { fs.appendFileSync(path.join(dataDir, 'parent-messages.log'), JSON.stringify(message) + String.fromCharCode(10)); } };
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
const publishGranted = () => {
  const dir = fixture.info.dataDir;
  writeFileSync(join(dir, "cua-connection.json"), JSON.stringify({
    mode: "embedded", status: "ready", generation: "0123456789ab", socketPath: join(dir, "cua.sock"), mcpCommand: join(dir, "fake-host-driver.mjs"), mcpArgs: ["mcp"],
    mcpEnv: { FIXTURE_HOST_LOG: join(dir, "host-calls.log"), FIXTURE_HOLD_GATE: join(dir, "hold-gate"), CUA_DRIVER_RS_TELEMETRY_ENABLED: "0", CUA_DRIVER_RS_UPDATE_CHECK: "false" },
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
    for (const name of names.slice(1)) answers.push({ name, answer: await hostRpc(token, name, "tools/call", args) });
    const unknown = answers.filter(({ answer }) => JSON.stringify(answer.body).includes("Unknown tool")).map(({ name }) => name);
    expect(unknown).toEqual([]);
    // the driver's own reply came back: "driver-ran <name>", or for a list the fake's plain app row (kept by the browser filter)
    const ranText = (name: string) => name === "list_windows" || name === "list_apps" ? "TextEdit" : `driver-ran ${name}`;
    const notRun = answers.filter(({ name, answer }) => answer.body?.isError === true || !JSON.stringify(answer.body).includes(ranText(name)));
    expect(notRun.map(({ name, answer }) => ({ name, answer: answer.body }))).toEqual([]);
    // the server's own list_windows reads are logged beside the bot's calls; every other name reaches the driver once, in order
    expect(hostCalls().filter((name) => name !== "list_windows")).toEqual(names.filter((name) => name !== "list_windows"));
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
    setTimeout(publishGranted, 300);
    const answer = (await call).body;
    expect({ tool: picked!.name, kinds: (answer.content ?? []).map((part: any) => part.type), isError: answer.isError === true })
      .toEqual({ tool: picked!.name, kinds: ["image", "text"], isError: false });
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
  }
}, 120_000);
