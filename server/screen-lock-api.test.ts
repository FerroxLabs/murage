// SPDX-License-Identifier: AGPL-3.0-or-later
// The verification server sees only its scratch account. This process is the other product.
import { appendFileSync, chmodSync, closeSync, constants, linkSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import driverTools from "./testing/cua-tools-0.84.1.json" with { type: "json" };
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
import { persistentBoundProxyClient } from "./testing/persistent-agents-client.ts";
import { viewOf } from "./testing/screen-view.ts";
import { bundledAction } from "./local-computer.ts";
import { screenClass, screenInput } from "./screen-bind.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const longLook = [{ type: "text", text: "Window row\n".repeat(2_000) }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }];
const driverSource = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const dir = process.env.FIXTURE_DIR;
let snapshot = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const name = params?.name;
  let result = { content: [{ type: "text", text: "done" }] };
  if (method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
  if (method === "tools/list") {
    const schema = JSON.parse(readFileSync(dir + "/screen-schema", "utf8"));
    result = { tools: [...new Set(["get_window_state", "press_key", "click", "launch_app", "start_session", ...Object.keys(schema)])].map(name => ({ name, inputSchema: { type: "object", ...schema[name] } })) };
  }
  if (name === "launch_app" && existsSync(dir + "/stay")) {
    writeFileSync(dir + "/driver", String(process.pid));
    const hold = setInterval(() => { if (!existsSync(dir + "/stay")) clearInterval(hold); }, 40);
    setTimeout(() => clearInterval(hold), 15000).unref();
  }
  if (method === "tools/call") {
    if (params.arguments?.screen_view !== undefined) throw new Error("Unrecognized driver argument");
    appendFileSync(dir + "/calls", name + "\\n");
    if (name === "list_windows") {
      const windows = [{ pid: existsSync(dir + "/changed") ? 8 : 7, window_id: 12, app_name: existsSync(dir + "/murage") ? "Murage" : existsSync(dir + "/replacement") ? "Writer" : "Editor", title: existsSync(dir + "/edited") ? "Sign in*" : existsSync(dir + "/renamed") ? "Inbox" : "Sign in" }];
      if (existsSync(dir + "/closed")) windows[0] = { pid: 9, window_id: 19, app_name: "Murage", title: "Murage" };
      if (existsSync(dir + "/sign-in")) windows.push({ pid: 7, window_id: 13, app_name: "Editor", title: "Sign in" });
      if (existsSync(dir + "/duplicate-window")) windows.push(windows[0]);
      result.structuredContent = { windows };
    }
    const chat = dir + "/conversation";
    if (name === "get_window_state") {
      writeFileSync(dir + "/look-args", JSON.stringify(params.arguments));
      while (existsSync(dir + "/slow-look")) await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (name === "click" && params.arguments.x) writeFileSync(chat, String(params.arguments.x));
    if (name === "get_window_state" && existsSync(chat)) {
      if (existsSync(dir + "/read-error")) result = readFileSync(dir + "/read-error", "utf8") === "empty" ? { content: [] } : { ...result, isError: true };
      else if (readFileSync(chat, "utf8") === "long look") result.content = ${JSON.stringify(longLook)};
      else result.structuredContent = { conversation: readFileSync(chat, "utf8") };
    }
    if (name === "get_window_state" && existsSync(dir + "/snapshots") && !existsSync(dir + "/no-snapshot")) {
      const { window_id } = params.arguments;
      const snapshot_id = "s" + (existsSync(dir + "/duplicate-snapshot") ? 1 : ++snapshot).toString(16).padStart(8, "0");
      const label = existsSync(dir + "/action-label") ? readFileSync(dir + "/action-label", "utf8") : "Select";
      result.structuredContent = { snapshot_id, window_id: existsSync(dir + "/wrong-snapshot-window") ? 13 : window_id,
        pid: existsSync(dir + "/wrong-snapshot-pid") ? 8 : 7,
        elements: [{ label, element_token: snapshot_id + ":0" }, { label: "Save", element_token: snapshot_id + ":1" }] };
      result.content.push({ type: "text", text: JSON.stringify(result.structuredContent) });
    }
    if (["get_window_state", "click", "press_key", "type_text", "bring_to_front", "drag"].includes(name)) {
      appendFileSync(dir + "/inputs", JSON.stringify({ name, args: params.arguments }) + "\\n");
    }
    if (name === "drag" && !params.arguments.x1) {
      writeFileSync(dir + "/started", "1");
      while (!existsSync(dir + "/finish")) await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
`;
const instrumentationSource = `
const fs = await import("node:fs"), path = await import("node:path");
const dataDir = process.env.MURAGE_USER_DATA = fs.realpathSync(process.env.MURAGE_DATA_DIR);
${fakeHostDescriptorSource({ driverSource, driverEnv: { FIXTURE_DIR: "dataDir" } })}
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
const configFile = path.join(dataDir, "config.json");
const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
for (const tool of ["click", "launch_app", "steps"]) config.instances["serviceAsk-" + tool] = {
  driver: "cursorAgent", config: { cli: ${JSON.stringify(fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url)))} },
  environment: { FAKE_ACP_MODE: "screen-" + tool, FAKE_ACP_MODELS: "auto", FAKE_ACP_MCP_CONNECT: "1",
    FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_AFTER_LIST: "1", FAKE_ACP_FULL_RESULT: "1", FAKE_ACP_TOOL_LOG: path.join(dataDir, "screen-result-" + tool) },
};
fs.writeFileSync(configFile, JSON.stringify(config));
`;

let app: VerificationServer, dir: string, folder: string, file: string;
let headers: Record<string, string> = {};
let model: string;
const cleanup: Array<() => Promise<unknown>> = [];
async function api(path: string, body?: unknown, method = body ? "POST" : "GET", auth = headers) {
  const response = await fetch(app.info.url + "/api/" + path, {
    method, headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}
// A workspace holds 100 bots. Each case starts at most two.
let cases = 0;
beforeEach(async () => {
  if (cases++ % 50 !== 0) return;
  await app?.close();
  headers = {};
  app = await launchVerificationServer({}, undefined, { instrumentationSource });
  dir = app.info.dataDir;
  writeFileSync(join(dir, "screen-schema"), "{}");
  folder = join(dir, process.platform === "win32" ? "AppData/Local/ScreenControl" :
    process.platform === "darwin" ? "Library/Application Support/ScreenControl" : ".local/state/screen-control");
  file = join(folder, "lock");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("desktop-secret")).body.secret };
  model = (await api("instances")).body.instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
});
afterEach(async () => { for (const stop of cleanup.splice(0)) await stop(); });
afterAll(async () => { await app?.close(); });

async function turn(name: string, previousBot?: { id: string; threadId: string }) {
  const bot = previousBot ?? await (async () => {
    const created = await api("bots", { name, modelSelection: { instanceId: "verification", model } });
    expect(created.status, created.body.error).toBe(201);
    return created.body.bot as { id: string; threadId: string };
  })();
  const path = "bots/" + bot.id;
  const { threadId } = bot;
  expect((await api(path, { composio: false, browser: false, computer: "local" }, "PATCH")).status).toBe(200);
  expect((await api(path + "/messages", { threadId, text: "__fixture_hold_authority__ " + name })).status).toBe(202);
  const stop = () => api(path + "/interrupt", { threadId });
  cleanup.push(stop);
  const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(app.fixtureDumpPath, "utf8"))); } catch { return null; } };
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 15_000 }).toContain(name);
  const engine = dump();
  const token = engine.mcpConfig.mcpServers.computer.env.MURAGE_CONTROL_TOKEN;
  const control = (action: string) => api(path + "/computer/control", { action });
  const call = async (tool: string, args: object = { window_id: 12, pid: 7 }) =>
    (await api("internal/host-computer", { method: "tools/call", params: { name: tool, arguments: args } }, "POST", { authorization: "Bearer " + token })).body;
  return { bot, call, control, stop, threadId, mounted: engine.mcpConfig.mcpServers.computer, finish: () => writeFileSync(join(app.fixtureFinishGateDir, String(engine.pid)), "finish-and-exit") };
}

function peer() {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const extra = process.platform === "darwin" ? constants.O_NONBLOCK | 0x20 : process.platform === "win32" ? 0x10000000 : 0;
  let fd;
  try { fd = openSync(file, constants.O_RDWR | constants.O_CREAT | extra, 0o600); }
  catch (error) {
    if (["EBUSY", "EAGAIN"].includes((error as NodeJS.ErrnoException).code!)) return;
    throw error;
  }
  if (process.platform === "linux") {
    const { status } = spawnSync("flock", ["-xn", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
    if (status !== 0) { closeSync(fd); expect(status).toBe(1); return; }
  }
  return () => closeSync(fd);
}
function available() { const release = peer(); release?.(); return !!release; }
const calls = () => existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [];
const lastInput = () => JSON.parse(readFileSync(join(dir, "inputs"), "utf8").trim().split("\n").at(-1)!);
const info = () => join(folder, "info.json");
const busy = "Fuigo is using your screen right now. Try again when it has finished.";
const unknown = "Another program is using your screen right now.";
const lookAgain = { isError: true, content: [{ text: "Another bot used the screen meanwhile. Look at it again first." }] };
const done = { content: [{ type: "text", text: "done" }] };

const firstLook = { isError: true, content: [{ text: "Look at the screen again before acting." }] };
const repeat = "Nothing was done. This is the window now. Repeat the action if it still fits.";

const refreshed = { isError: true, content: [{ text: repeat }, { text: expect.stringMatching(/screen_view [a-f0-9]{24}/) }, ...done.content] };

it.each(["click", "press_key"] as const)("screen binding sends current token-only %s unchanged", async name => {
  const t = await turn("Token for " + name);
  const flag = join(dir, "snapshots");
  writeFileSync(flag, "1");
  try {
    expect(await t.call("bring_to_front")).toMatchObject(done);
    const look = await t.call("get_window_state");
    const args = { element_token: look.structuredContent.elements[0].element_token, ...(name === "press_key" ? { key: "a" } : {}) };
    const mark = calls().length;
    const answer = await t.call(name, { ...args, screen_view: viewOf(look) });
    const sent = calls().slice(mark).filter(call => call === name);
    expect({ answer, sent }).toEqual({ answer: done, sent: [name] });
    expect(lastInput()).toEqual({ name, args });
  } finally { renameSync(flag, flag + "-" + name); }
});

it.each(["inferred", "explicit"] as const)("keeps using the same look after typing changes the window title (%s window)", async target => {
  const t = await turn("Edit document " + target);
  const snapshots = join(dir, "snapshots"), edited = join(dir, "edited");
  writeFileSync(snapshots, "1");
  try {
    expect(await t.call("bring_to_front")).toMatchObject(done);
    const look = await t.call("get_window_state");
    const [editor, save] = look.structuredContent.elements;
    const args = { element_token: editor.element_token, text: "draft" };
    expect(await t.call("type_text", { ...args, screen_view: viewOf(look) })).toMatchObject(done);
    expect(lastInput()).toEqual({ name: "type_text", args });
    writeFileSync(edited, "1");
    const mark = calls().length;
    const click = { element_token: save.element_token, ...(target === "explicit" ? { window_id: 12 } : {}) };
    const answer = await t.call("click", click);
    expect({ answer, sent: calls().slice(mark).filter(name => name === "click") }).toEqual({ answer: done, sent: ["click"] });
    expect(lastInput()).toEqual({ name: "click", args: click });
  } finally {
    renameSync(snapshots, snapshots + "-edited-" + target);
    if (existsSync(edited)) renameSync(edited, edited + "-" + target);
  }
});

it("sends a coordinate click whose element_token is null", async () => {
  const t = await turn("Coordinate click");
  expect(await t.call("bring_to_front")).toMatchObject(done);
  const look = await t.call("get_window_state");
  const args = { window_id: 12, x: 20, y: 30, element_token: null };
  const mark = calls().length;
  const answer = await t.call("click", { ...args, screen_view: viewOf(look) });
  expect({ answer, sent: calls().slice(mark).filter(name => name === "click") }).toEqual({ answer: done, sent: ["click"] });
  expect(lastInput()).toEqual({ name: "click", args });
});

it.each([
  ["bring_to_front", {}],
  ["drag", { from_x: 5, from_y: 5, to_x: 15, to_y: 15 }],
] as const)("requires a named window for %s even with a known token", async (name, action) => {
  const t = await turn("Explicit target for " + name);
  const snapshots = join(dir, "snapshots"), finish = join(dir, "finish");
  writeFileSync(snapshots, "1");
  writeFileSync(finish, "1");
  try {
    expect(await t.call("bring_to_front")).toMatchObject(done);
    const look = await t.call("get_window_state");
    const { element_token } = look.structuredContent.elements[0];
    const mark = calls().length;
    const answer = await t.call(name, { ...action, element_token, screen_view: viewOf(look) });
    expect({ answer, sent: calls().slice(mark).filter(call => call === name) }).toMatchObject({
      answer: { isError: true, content: [{ text: expect.stringContaining("window_id is missing") }] }, sent: [],
    });
    const args = { ...action, window_id: 12, pid: 7, element_token: "unrecognised" };
    expect(await t.call(name, { ...args, screen_view: viewOf(look) })).toMatchObject(done);
    expect(lastInput()).toEqual({ name, args });
  } finally {
    renameSync(snapshots, snapshots + "-explicit-" + name);
    renameSync(finish, finish + "-explicit-" + name);
  }
});

it.each([
  ["missing window", {}, /window_id is missing/],
  ["unknown token", { window_id: 12, element_token: "unrecognised" }, /element_token does not identify/],
  ["unknown token with a pid", { pid: 7, element_token: "unrecognised" }, /window_id is missing/],
  ["unknown token with a target", { target: { kind: "window", window_id: 12 }, element_token: "unrecognised" }, /window_id is missing/],
  ["desktop scope", { scope: "desktop" }, /Whole-desktop input/],
] as const)("keeps the %s refusal in the tool reply", async (reason, args, copy) => {
  const t = await turn("Repair hint for " + reason);
  const mark = calls().length;
  const answer = await t.call("click", args);
  expect(answer).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(copy) }] });
  expect(calls().slice(mark)).toEqual([]);
  const messages = (await api("threads/" + t.threadId + "/messages")).body.messages;
  expect(messages.map((message: { text?: string }) => message.text)).not.toContain(answer.content[0].text);
});

it.each([
  ["older click", "click", {}],
  ["made-up keypress", "press_key", { key: "a" }],
] as const)("reports an out-of-date %s token supplied alone", async (mode, name, input) => {
  const t = await turn("Out-of-date token for " + mode);
  const snapshots = join(dir, "snapshots");
  writeFileSync(snapshots, "1");
  try {
    expect(await t.call("bring_to_front")).toMatchObject(done);
    const first = await t.call("get_window_state");
    const current = await t.call("get_window_state");
    const element_token = name === "click" ? first.structuredContent.elements[0].element_token : "sfff00000:0";
    const mark = calls().length;
    const answer = await t.call(name, { ...input, element_token, screen_view: viewOf(current) });
    expect({ answer, sent: calls().slice(mark) }).toEqual({
      answer: { isError: true, content: [{ type: "text", text: "This element_token is out of date. Call get_window_state again." }] },
      sent: [],
    });
  } finally { renameSync(snapshots, snapshots + "-out-of-date-" + name); }
});

const integer = { type: "integer" };
const number = { type: "number" };
const numericWindow = { pid: integer, window_id: integer };
const stringWindow = { pid: "7", window_id: "12" };
const badWindow = "window_id must be the number from list_windows.";
const unmatchedWindow = "No open window has this window_id and pid. Call list_windows again.";

async function withTypedDriverSchema(run: () => Promise<void>) {
  const file = join(dir, "screen-schema");
  const original = readFileSync(file, "utf8");
  writeFileSync(file, JSON.stringify({
    get_window_state: { properties: { ...numericWindow, include_screenshot: { type: "boolean" } } },
    bring_to_front: { properties: numericWindow },
    click: { properties: { ...numericWindow, x: number, y: number, count: integer } },
    drag: { properties: { ...numericWindow, from_x: number, from_y: number, to_x: number, to_y: number, duration_ms: integer } },
    type_text: { properties: { ...numericWindow, text: { type: "string" }, delay_ms: { anyOf: [integer, { type: "string" }] } } },
  }));
  try { await run(); } finally { writeFileSync(file, original); }
}

it.each([
  ["get_window_state", { ...stringWindow, include_screenshot: "true" }, { pid: 7, window_id: 12, include_screenshot: true }],
  ["bring_to_front", stringWindow, { pid: 7, window_id: 12 }],
  ["click", { ...stringWindow, x: "10.5", y: "-20.25", count: "2" }, { pid: 7, window_id: 12, x: 10.5, y: -20.25, count: 2 }],
  ["drag", { ...stringWindow, from_x: "5", from_y: "6", to_x: "15", to_y: "16", duration_ms: "450" },
    { pid: 7, window_id: 12, from_x: 5, from_y: 6, to_x: 15, to_y: 16, duration_ms: 450 }],
  ["type_text", { ...stringWindow, text: "120", delay_ms: "7" }, { pid: 7, window_id: 12, text: "120", delay_ms: "7" }],
] as const)("decodes the typed arguments for a direct %s call", async (name, args, decoded) => {
  await withTypedDriverSchema(async () => {
    const t = await turn("Typed values for " + name);
    expect(await t.call("bring_to_front")).toMatchObject(done);
    const screen_view = viewOf(await t.call("get_window_state"));
    const finish = join(dir, "finish");
    if (name === "drag") writeFileSync(finish, "1");
    try {
      const mark = calls().length;
      const answer = await t.call(name, { ...args, screen_view });
      expect({ error: answer.isError, sent: calls().slice(mark).includes(name), call: lastInput() }).toEqual({
        error: undefined, sent: true, call: { name, args: decoded },
      });
    } finally {
      if (name === "drag") renameSync(finish, finish + "-typed");
    }
  });
});

it.each([
  ["swapped IDs", { pid: "12", window_id: "7" }, unmatchedWindow],
  ["another PID", { pid: "8", window_id: "12" }, unmatchedWindow],
  ["a word", { ...stringWindow, window_id: "Editor" }, badWindow],
  ["a plus sign", { ...stringWindow, window_id: "+12" }, badWindow],
  ["surrounding spaces", { ...stringWindow, window_id: " 12 " }, badWindow],
  ["an exponent", { ...stringWindow, window_id: "1.2e1" }, badWindow],
  ["hex", { ...stringWindow, window_id: "0xc" }, badWindow],
  ["an empty string", { ...stringWindow, window_id: "" }, badWindow],
  ["a fractional ID", { ...stringWindow, window_id: "12.0000000000000001" }, badWindow],
  ["an unsafe ID", { ...stringWindow, window_id: "9007199254740993" }, badWindow],
] as const)("refuses %s before looking through a direct tool call", async (reason, args, copy) => {
  await withTypedDriverSchema(async () => {
    const t = await turn("Bad direct look with " + reason);
    const mark = calls().length;
    const answer = await t.call("get_window_state", args);
    expect({ answer, sent: calls().slice(mark).includes("get_window_state") }).toEqual({
      answer: { isError: true, content: [{ type: "text", text: copy }] }, sent: false,
    });
  });
});

it("keeps non-decimal coordinates and stringified targets from the driver", async () => {
  await withTypedDriverSchema(async () => {
    const t = await turn("Malformed click values");
    expect(await t.call("bring_to_front")).toMatchObject(done);
    const screen_view = viewOf(await t.call("get_window_state"));
    const mark = calls().length;
    const input = { window_id: 12, x: 10, y: 20, screen_view };
    const target = JSON.stringify({ kind: "window", window_id: 12 });
    expect.soft(await t.call("click", { ...input, target })).toMatchObject({ isError: true });
    expect.soft(await t.call("click", { ...input, target: { kind: "window", window_id: "12" } })).toMatchObject({ isError: true });
    expect.soft(await t.call("click", { ...input, x: "0xA" })).toMatchObject({ isError: true });
    expect(calls().slice(mark)).not.toContain("click");
  });
});

it.each(["unseen", "older", "new look without snapshot", "ended session", "other window", "other pid", "other target", "other driver session", "other turn", "other bot", "second bot",
  "hand-back", "reused number", "replaced app", "renamed window", "duplicate window", "two snapshots", "wrong reply pid", "wrong reply window", "Murage"] as const)
("screen binding refuses a token with %s", async mode => {
  const t = await turn("Token guard " + mode);
  const flags: string[] = [];
  const flag = (name: string) => { const path = join(dir, name); writeFileSync(path, "1"); flags.push(path); };
  flag("snapshots");
  if (mode === "two snapshots" || mode === "other window" || mode === "other target") flag("sign-in");
  if (mode === "two snapshots") flag("duplicate-snapshot");
  if (mode === "wrong reply pid") flag("wrong-snapshot-pid");
  if (mode === "wrong reply window") flag("wrong-snapshot-window");
  try {
    if (mode !== "second bot") expect(await t.call("bring_to_front")).toMatchObject(done);
    let look = await t.call("get_window_state");
    if (["other window", "other pid", "other target", "other driver session", "replaced app", "renamed window", "duplicate window", "two snapshots"].includes(mode)) {
      expect(await t.call("click", { window_id: 12, screen_view: viewOf(look) })).toMatchObject(done);
      look = await t.call("get_window_state");
    }
    const element_token = mode === "unseen" ? "sfff00000:0" : look.structuredContent.elements[0].element_token;
    let actor = t;
    if (mode === "older") look = await t.call("get_window_state");
    if (mode === "new look without snapshot") { flag("no-snapshot"); look = await t.call("get_window_state"); }
    if (mode === "ended session") expect(await t.call("end_session", {})).toMatchObject(done);
    if (mode === "other turn" || mode === "other bot" || mode === "second bot") {
      if (mode !== "second bot") await t.stop();
      const other = await turn("Token peer " + mode, mode === "other turn" ? t.bot : undefined);
      expect(await other.call("bring_to_front")).toMatchObject(done);
      if (mode === "second bot") await other.stop();
      else actor = other;
    }
    if (mode === "hand-back") {
      expect((await t.control("take")).body.held).toBe(true);
      expect((await t.control("release")).body.held).toBe(false);
    }
    if (mode === "reused number") flag("changed");
    if (mode === "replaced app") flag("replacement");
    if (mode === "renamed window") flag("renamed");
    if (mode === "duplicate window") flag("duplicate-window");
    if (mode === "Murage") flag("murage");
    if (mode === "two snapshots") look = await t.call("get_window_state", { window_id: 13, pid: 7 });
    const mark = calls().length;
    const contradictions = {
      "other window": { window_id: 13 },
      "other pid": { pid: 8 },
      "other target": { target: { kind: "window", window_id: 13 } },
      "other driver session": { session: "other" },
    } as const;
    const conflict = Object.entries(contradictions).find(([name]) => name === mode)?.[1];
    const result = await actor.call("click", { element_token, screen_view: viewOf(look), ...conflict });
    expect({ error: result.isError, sent: calls().slice(mark).filter(call => call === "click") }).toEqual({ error: true, sent: [] });
    if (mode === "second bot" || mode === "other target") expect(calls().slice(mark)).toEqual([]);
    if (mode === "Murage") expect(result.content[0].text).toContain("Murage's own window");
  } finally {
    for (const path of flags) renameSync(path, path + "-" + mode);
  }
});

it("screen binding lists window-only arguments and still refuses whole-desktop input", async () => {
  const t = await turn("Window-only schemas");
  const field = { type: "string", enum: ["window", "desktop"] };
  writeFileSync(join(dir, "screen-schema"), JSON.stringify({
    click: { properties: { scope: field, coordinate_frame: field, x: { type: "number" } } },
    get_window_state: { properties: { screenshot_out_file: { type: "string" }, window_id: { type: "integer" } } },
    start_session: { properties: { capture_scope: field } },
  }));
  const client = await persistentBoundProxyClient("hostComputer", t.mounted.command, t.mounted.args, t.mounted.env);
  try {
    await client.initialize();
    const { tools } = await client.request("tools/list", {}) as { tools: Array<{ name: string; inputSchema: { properties: object } }> };
    const listed = (name: string) => tools.find(tool => tool.name === name)?.inputSchema.properties;
    expect.soft(listed("click")).toEqual({ scope: { type: "string", enum: ["window"] }, coordinate_frame: { type: "string", enum: ["window"] }, x: { type: "number" }, screen_view: expect.any(Object) });
    expect.soft(listed("get_window_state")).toEqual({ window_id: { type: "integer" } });
    expect.soft(listed("start_session")).toEqual({});
    const mark = calls().length;
    for (const name of ["press_key", "press_key", "click"]) {
      expect.soft(await t.call(name, { scope: "desktop" })).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/whole-desktop.*name a window/i) }] });
    }
    expect(await t.call("click", { window_id: 12, coordinate_frame: "desktop" })).toMatchObject({ isError: true });
    expect(await t.call("start_session", { capture_scope: "desktop" })).toMatchObject({ isError: true });
    expect(await t.call("get_window_state", { window_id: 12, screenshot_out_file: "look.png" })).toMatchObject({ isError: true });
    expect(calls().slice(mark)).toEqual([]);
  } finally {
    writeFileSync(join(dir, "screen-schema"), "{}");
    await client.close();
  }
});

it("screen binding asks which window to read when get_window_state names none", async () => {
  const t = await turn("Unnamed look");
  const mark = calls().length;
  expect(await t.call("get_window_state", {})).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("add the window_id from get_window_state") }] });
  expect(calls().slice(mark)).toEqual([]);
});

it("returns the locked window on first input after a free look and runs only the repeat", async () => {
  const t = await turn("Fresh state");
  const chat = join(dir, "conversation");
  writeFileSync(chat, "before");
  try {
    const look = await t.call("get_window_state");
    expect(look.structuredContent).toEqual({ conversation: "before" });
    expect(available()).toBe(true);
    writeFileSync(chat, "after");
    const mark = calls().length;
    const click = { window_id: 12, x: 4, y: 1 };
    const refused = await t.call("click", click);
    const screen_view = viewOf(refused);
    expect({ refused, sent: calls().slice(mark), free: available() }).toMatchObject({
      refused: { ...refreshed,
        structuredContent: { conversation: "after", screen_view: expect.any(String) } },
      sent: ["list_windows", "get_window_state"], free: false,
    });
    expect(screen_view).toBe(refused.structuredContent.screen_view);
    expect(JSON.parse(readFileSync(join(dir, "look-args"), "utf8"))).toEqual({ pid: 7, window_id: 12 });
    expect(readFileSync(chat, "utf8")).toBe("after");
    expect(await t.call("click", { ...click, screen_view })).toMatchObject(done);
    expect(calls().slice(mark).filter(name => name === "click")).toEqual(["click"]);
    expect(readFileSync(chat, "utf8")).toBe("4");
  } finally { renameSync(chat, chat + "-first"); }
});

it("keeps a pre-lock look older than 30 seconds from authorizing the first click", async () => {
  const t = await turn("Old observation");
  await t.call("get_window_state");
  await new Promise(resolve => setTimeout(resolve, 30_050));
  const mark = calls().length;
  expect(await t.call("click", { window_id: 12, x: 4, y: 1 })).toMatchObject(refreshed);
  expect(calls().slice(mark)).toEqual(["list_windows", "get_window_state"]);
});

it.each(["Stop", "timeout"])("releases a stalled first-input look on %s without sending the click", async reason => {
  const t = await turn("Slow " + reason);
  const slow = join(dir, "slow-look");
  writeFileSync(slow, "1");
  const mark = calls().length;
  const pending = t.call("click").catch(() => undefined);
  try {
    if (reason === "Stop") {
      await expect.poll(() => calls().slice(mark)).toContain("get_window_state");
      expect(available()).toBe(false);
      await t.stop();
      expect(available()).toBe(true);
      expect(viewOf((await pending) ?? {})).toBeUndefined();
    } else {
      expect(await pending).toMatchObject(firstLook);
      expect(calls().slice(mark)).toContain("get_window_state");
      await t.stop();
      expect(available()).toBe(true);
    }
    expect(calls().slice(mark)).not.toContain("click");
  } finally { renameSync(slow, slow + "-" + reason); await pending; }
});

it("returns only an ordinary look's long text and image after a stale view through the proxy", async () => {
  const { mounted } = await turn("Long reply");
  const client = await persistentBoundProxyClient("hostComputer", mounted.command, mounted.args, mounted.env);
  const chat = join(dir, "conversation");
  writeFileSync(chat, "long look");
  try {
    await client.initialize();
    const call = (name: string, args: object = { window_id: 12 }) => client.request("tools/call", { name, arguments: args });
    await call("bring_to_front");
    const old = viewOf(await call("get_window_state"));
    const ordinary = await call("get_window_state");
    const mark = calls().length;
    const refused = await call("click", { window_id: 12, screen_view: old });
    expect(refused.content?.slice(2)).toEqual(ordinary.content?.slice(1));
    expect(refused.structuredContent?.content).toEqual(ordinary.structuredContent?.content);
    expect(viewOf(refused)).toBeTruthy();
    expect(viewOf(refused)).not.toBe(viewOf(ordinary));
    expect(calls().slice(mark)).not.toContain("click");
  } finally { renameSync(chat, chat + "-long"); await client.close(); }
});

it.each(["structuredContent", "content", "both", "text driver", "first 20,000 bytes"] as const)("looks and clicks through the proxy using %s", async mode => {
  const { mounted } = await turn("Client " + mode);
  const client = await persistentBoundProxyClient("hostComputer", mounted.command, mounted.args, mounted.env);
  try {
    await client.initialize();
    const target = { pid: 7, window_id: 12 };
    const call = (name: string, args: object) => client.request("tools/call", { name, arguments: args });
    expect(await call("bring_to_front", target)).toMatchObject(done);
    const chat = join(dir, "conversation");
    const clipped = mode === "first 20,000 bytes";
    if (mode !== "text driver") writeFileSync(chat, clipped ? "long look" : "draft");
    const result = await call("get_window_state", target);
    if (mode !== "text driver") renameSync(chat, chat + "-" + mode);
    const structured = mode === "content" || clipped ? undefined : result.structuredContent;
    const text = Buffer.from(result.content?.map(part => part.text).join("\n") ?? "");
    if (clipped) expect(text.length).toBeGreaterThan(20_000);
    const hint = clipped ? viewOf({ content: text.subarray(0, 20_000).toString() }) : viewOf(result);
    const screen_view = mode === "content" || clipped ? hint : structured?.screen_view;
    const start = calls().length;
    const answer = await call("click", { ...target, screen_view });
    expect({ answer, sent: calls().slice(start).filter(n => n === "click"), screen_view })
      .toMatchObject({ answer: done, sent: ["click"], screen_view: expect.any(String) });
    if (mode === "both") expect(hint).toEqual(screen_view);
    if (mode === "text driver") expect(structured?.content).toEqual(done.content);
    else if (structured) expect(structured.conversation).toBe("draft");
    expect(result.content?.slice(1)).toEqual(clipped ? longLook : done.content);
  } finally { await client.close(); }
});

it("gives a lone bot and its owner an accurate first-click refusal", async () => {
  const t = await turn("Uncontended");
  const mark = calls().length;
  const answer = await t.call("click");
  const notices = (await api("threads/" + t.threadId + "/messages")).body.messages.filter((m: any) => m.murageLine).map((m: any) => m.text);
  expect({ answer, notices, sent: calls().slice(mark).includes("click") })
    .toMatchObject({ answer: refreshed, notices: expect.arrayContaining([repeat]), sent: false });
  expect(notices).not.toContain(lookAgain.content[0].text);
});

it.each(["click", "launch_app"])("asks only for the fresh %s at Ask level", async tool => {
  const { bot } = (await api("bots", { name: "Screen approval", modelSelection: { instanceId: "serviceAsk-" + tool, model: "auto" } })).body;
  const path = "bots/" + bot.id;
  const { threadId } = bot;
  cleanup.push(() => api(path + "/interrupt", { threadId }));
  expect((await api(path, { computer: "local", browser: false, composio: false, autoApprove: false, autoReview: "off" }, "PATCH")).status).toBe(200);
  const mark = calls().length;
  expect((await api(path + "/messages", { threadId, text: "Check the window" })).status).toBe(202);
  const cards = async () => (await api("threads/" + threadId + "/messages")).body.messages.filter((m: any) => m.card?.requestHandle);
  await expect.poll(async () => (await cards()).length, { timeout: 15_000 }).toBe(1);
  const log = join(dir, "screen-result-" + tool);
  const results = () => existsSync(log) ? readFileSync(log, "utf8") : "";
  const refusal = results();
  if (tool === "launch_app") expect(refusal.split(firstLook.content[0].text)).toHaveLength(3);
  expect({ refusal, sent: calls().slice(mark).includes(tool) })
    .toEqual({ refusal: expect.stringContaining(tool === "click" ? repeat : firstLook.content[0].text), sent: false });
  expect((await api("threads/" + threadId + "/respond", { requestHandle: (await cards())[0].card.requestHandle, action: "allow" })).status).toBe(200);
  await expect.poll(results).not.toBe(refusal);
  expect({ result: results().slice(refusal.length), sent: calls().slice(mark).filter(n => n === tool) })
    .toEqual({ result: expect.stringContaining("done"), sent: [tool] });
  expect(await cards()).toHaveLength(1);
});

it.each([
  ["launch_app", { urls: ["https://example.org/"] }],
  ["launch_app", { launch_path: "/apps/editor" }],
  ["launch_app", { pid: 7 }],
  ["kill_app", { pid: 7 }],
  ["move_cursor", { x: 1, y: 1 }],
] as const)("sends first input %s %j only with the latest view", async (name, args) => {
  const t = await turn("First input " + name + " " + Object.keys(args)[0]);
  const sentName = process.platform === "win32" && name === "move_cursor" ? "hover" : name;
  const mark = calls().length;
  const sent = () => calls().slice(mark).filter(n => n === sentName);
  expect(await t.call(name, args)).toMatchObject(firstLook);
  const old = viewOf(await t.call("get_window_state"));
  const fresh = viewOf(await t.call("get_window_state"));
  expect(old).toBeTruthy();
  expect(fresh).toBeTruthy();
  expect(fresh).not.toBe(old);
  expect({ answer: await t.call(name, { ...args, screen_view: old }), sent: sent() }).toMatchObject({ answer: firstLook, sent: [] });
  expect({ answer: await t.call(name, { ...args, screen_view: fresh }), sent: sent() }).toMatchObject({ answer: done, sent: [sentName] });
});

/** The scripted Cursor engine keeps its turn open and makes each call through its own mount. */
async function cursorTurn(name: string, webhook = false) {
  const log = join(dir, "screen-result-steps");
  writeFileSync(log, "");
  writeFileSync(log + ".in", "");
  const { bot } = (await api("bots", { name, modelSelection: { instanceId: "serviceAsk-steps", model: "auto" } })).body;
  const path = "bots/" + bot.id;
  let { threadId } = bot;
  cleanup.push(() => api(path + "/interrupt", { threadId }));
  expect((await api(path, { computer: "local", browser: false, composio: false, autoApprove: false, autoReview: "off" }, "PATCH")).status).toBe(200);
  if (webhook) {
    const hook = await api("webhooks", { name, prompt: name, botId: bot.id, runOn: "ember" });
    expect(hook.status).toBe(201);
    const response = await fetch(hook.body.credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(response.status).toBe(202);
    const { runId } = await response.json() as { runId: string };
    await expect.poll(async () => threadId = (await api("routines")).body.runs.find((run: any) => run.id === runId)?.threadId, { timeout: 15_000 }).toBeTruthy();
  } else expect((await api(path + "/messages", { threadId, text: name })).status).toBe(202);
  const cards = async () => (await api("threads/" + threadId + "/messages")).body.messages.filter((m: any) => m.card?.requestHandle);
  let approved = 0, asked = 0;
  const enqueue = (tool: string, args: object) => {
    const row = asked++;
    appendFileSync(log + ".in", JSON.stringify([tool, args]) + "\n");
    return () => readFileSync(log, "utf8").split("\n").slice(0, -1)[row];
  };
  const call = async (tool: string, args: object = { window_id: 12 }) => {
    const reply = enqueue(tool, args);
    await expect.poll(async () => {
      const card = (await cards())[approved];
      if (card) {
        approved++;
        expect((await api("threads/" + threadId + "/respond", { requestHandle: card.card.requestHandle, action: "allow" })).status).toBe(200);
      }
      return reply();
    }, { timeout: 15_000 }).toBeTruthy();
    return JSON.parse(reply());
  };
  return { call, enqueue, cards, threadId, control: (action: string) => api(path + "/computer/control", { action }),
    stop: () => api(path + "/interrupt", { threadId }), approvals: () => approved };
}

it("shows and remembers the decoded arguments on the screen approval card", async () => {
  await withTypedDriverSchema(async () => {
    const t = await cursorTurn("Typed approval values");
    expect(await t.call("bring_to_front")).toMatchObject(done);
    const screen_view = viewOf(await t.call("get_window_state"));
    const before = (await t.cards()).length, mark = calls().length;
    const result = t.enqueue("click", { ...stringWindow, x: "31.5", y: "18", screen_view });
    await expect.poll(async () => Boolean(result() || (await t.cards()).length > before)).toBe(true);
    const message = (await t.cards())[before];
    const input = { pid: 7, window_id: 12, x: 31.5, y: 18 };
    expect({ visible: message && JSON.parse(message.card.subtitle), sent: calls().slice(mark).includes("click") }).toEqual({ visible: input, sent: false });
    expect((await api("threads/" + t.threadId + "/respond", { requestHandle: message.card.requestHandle, action: "allow" })).status).toBe(200);
    await expect.poll(result).toBeTruthy();
    expect(JSON.parse(result())).toMatchObject(done);
    expect(lastInput()).toEqual({ name: "click", args: input });
    const stored = (await api("threads/" + t.threadId + "/messages")).body.messages.find((item: { id: string }) => item.id === message.id);
    expect({ answered: stored.card.answered, remembered: JSON.parse(stored.card.subtitle) }).toEqual({ answered: "allow", remembered: input });
    await expect.poll(async () => (await api("decisions")).body.decisions.some((row: { threadId: string; tool: string; decision: string }) =>
      row.threadId === t.threadId && row.tool === "mcp__computer__click" && row.decision === "user-approved")).toBe(true);
  });
});

it.each(["Send", "Buy", "Publish", "Delete", "Stop", "Changed window"])("screen binding keeps the Ask boundary for %s", async action => {
  const t = await cursorTurn("Click approval " + action);
  const flag = join(dir, "snapshots");
  const label = join(dir, "action-label");
  const renamed = join(dir, "renamed");
  writeFileSync(flag, "1");
  writeFileSync(label, action);
  try {
    expect(await t.call("bring_to_front")).toMatchObject(done);
    const initial = await t.call("get_window_state");
    expect(await t.call("click", { window_id: 12, screen_view: viewOf(initial) })).toMatchObject(done);
    const look = await t.call("get_window_state");
    const published = look.content.find((part: { text?: string }) => part.text?.startsWith('{"snapshot_id":'));
    const [element] = JSON.parse(published.text).elements;
    expect(element.label).toBe(action);
    const args = { element_token: element.element_token };
    const mark = calls().length, before = (await t.cards()).length;
    const result = t.enqueue("click", args);
    await expect.poll(async () => Boolean(result() || (await t.cards()).length > before), { timeout: 15_000 }).toBe(true);
    expect({ card: (await t.cards()).length, sent: calls().slice(mark).includes("click") }).toEqual({ card: before + 1, sent: false });
    if (action === "Stop") {
      expect((await t.stop()).status).toBe(200);
      expect(available()).toBe(true);
    } else {
      const { requestHandle } = (await t.cards())[before].card;
      if (action === "Changed window") writeFileSync(renamed, "1");
      expect((await api("threads/" + t.threadId + "/respond", { requestHandle, action: action === "Changed window" ? "allow" : "deny" })).status).toBe(200);
      await expect.poll(result).toBeTruthy();
      expect(JSON.parse(result())).toMatchObject({ isError: true });
    }
    expect(calls().slice(mark)).not.toContain("click");
  } finally {
    if (existsSync(renamed)) renameSync(renamed, renamed + "-during-card");
    renameSync(flag, flag + "-card-" + action);
    renameSync(label, label + "-" + action);
  }
});

it("does not give an unattended turn a look that needs an approval", async () => {
  const t = await cursorTurn("Outside request", true);
  const mark = calls().length;
  expect(await t.call("click")).toMatchObject(firstLook);
  expect({ calls: calls().slice(mark), cards: t.approvals() }).toEqual({ calls: ["list_windows"], cards: 0 });
  expect(viewOf(await t.call("get_window_state"))).toBeTruthy();
  expect(t.approvals()).toBe(1);
});

it.each(["gone", "error", "empty", "no window"])("keeps the refusal without a fresh window (%s)", async mode => {
  const t = await turn("Fallback " + mode);
  const chat = join(dir, "conversation"), flag = join(dir, mode === "gone" ? "closed" : "read-error");
  writeFileSync(chat, "draft");
  try {
    expect((await t.call("get_window_state")).structuredContent.conversation).toBe("draft");
    const mark = calls().length;
    writeFileSync(flag, mode);
    const answer = mode === "no window" ? await t.call("press_key", { pid: 7, key: "a" }) : await t.call("click");
    expect(answer).toMatchObject(mode === "gone" ? { isError: true, content: [{ text: unmatchedWindow }] } : firstLook);
    expect(viewOf(answer)).toBeUndefined();
    expect(answer.structuredContent).toBeUndefined();
    expect(calls().slice(mark)).toEqual(mode === "gone" || mode === "no window" ? ["list_windows"] : ["list_windows", "get_window_state"]);
  } finally {
    renameSync(chat, chat + "-" + mode);
    if (existsSync(flag)) renameSync(flag, flag + "-" + mode);
  }
});

// Every input the driver takes. A tool added to the list joins with the fields its class needs.
const fields: Record<string, Record<string, unknown>> = {
  hotkey: { keys: ["ctrl", "a"] },
  drag: { x1: 1, y1: 1, x2: 2, y2: 2 },
  move_cursor: { x: 1, y: 1 },
  set_agent_cursor_enabled: { session: "test", enabled: true },
  set_agent_cursor_badge: { session: "test", show_session_label: true },
};
const urls = ["https://example.org/"];
const inputs = Object.keys(driverTools.tools).filter(screenInput).flatMap((name): [string, Record<string, unknown>][] => {
  if (name === "launch_app") return [{ name: "Editor" }, { urls }, { name: "Editor", urls }, { launch_path: "/apps/editor" }, { pid: 7 }, { name: "Editor", pid: 7 }].map(args => [name, args]);
  const kind = screenClass(name);
  return [[name, { ...(kind === "window" ? { window_id: 12 } : kind === "free" ? {} : { pid: 7 }), ...fields[name] }]];
// This fixture has no desktop to start the previous Windows driver, which these inputs need.
}).filter(([name, args]) => process.platform !== "win32" || name === "drag" || bundledAction(name, args, "win32"));

it.each(inputs.flatMap(([name, args]) => (["No card", "Cursor at Ask"] as const).map(level => [name, args, level] as const)))
("after hand-back sends first input %s %j once, only with the latest view (%s)", async (name, args, level) => {
  const t = await (level === "No card" ? turn : cursorTurn)("Hand-back " + name + " " + (Object.keys(args).join(" ") || "plain"));
  cleanup.push(() => t.control("release"));
  const approvals = () => "approvals" in t ? t.approvals() : 0;
  const look = async () => viewOf(await t.call("get_window_state", { window_id: 12 }));
  expect(await t.call("bring_to_front", { window_id: 12 })).toMatchObject(done);
  const before = await look();
  expect((await t.control("take")).body.held).toBe(true);
  expect((await t.control("release")).body.held).toBe(false);
  const sentName = process.platform === "win32" && name !== "drag" ? bundledAction(name, { ...args }, "win32")!.name : name;
  const mark = calls().length, cards = approvals();
  const sent = () => calls().slice(mark).filter(n => n === sentName);
  const named = args.window_id !== undefined;
  const refused = { answer: named ? refreshed : firstLook, sent: [], cards };
  expect({ answer: await t.call(name, args), sent: sent(), cards: approvals() }).toMatchObject(refused);
  expect({ answer: await t.call(name, { ...args, screen_view: before }), sent: sent(), cards: approvals() }).toMatchObject(refused);
  const old = await look(), fresh = await look();
  expect(new Set([before, old, fresh, undefined]).size).toBe(4);
  const answer = await t.call(name, { ...args, screen_view: old });
  expect({ answer, sent: sent(), cards: approvals() }).toMatchObject(refused);
  const latest = named ? viewOf(answer) : fresh;
  if (named) expect(new Set([before, old, fresh, latest, undefined]).size).toBe(5);
  expect({ answer: await t.call(name, { ...args, screen_view: latest }), sent: sent(), cards: approvals() })
    .toMatchObject({ answer: done, sent: [sentName], cards: level === "No card" ? 0 : cards + 1 });
});

it.each([
  ["another window of the app opened", "sign-in", "press_key", { pid: 7, key: "a" }],
  ["the window's title changed", "renamed", "click", { window_id: 12 }],
  ["the window's title changed", "renamed", "bring_to_front", { window_id: 12 }],
] as const)("does not ask at Ask level once %s (%s, %s)", async (_, change, name, args) => {
  const t = await cursorTurn("Changed " + change + " " + name);
  cleanup.push(() => t.control("release"));
  const look = async () => viewOf(await t.call("get_window_state"));
  expect(await t.call("bring_to_front")).toMatchObject(done);
  await t.control("take");
  expect((await t.control("release")).body.held).toBe(false);
  const screen_view = await look();
  const mark = calls().length, cards = t.approvals();
  const sent = () => calls().slice(mark).filter(n => n === name);
  writeFileSync(join(dir, change), "1");
  try {
    const answer = await t.call(name, { ...args, screen_view });
    const expected = change === "renamed" ? refreshed : { isError: true, content: [{ text: expect.stringMatching(/several windows.*window_id/) }] };
    expect({ answer, sent: sent(), cards: t.approvals() }).toMatchObject({ answer: expected, sent: [], cards });
    const latest = change === "renamed" ? viewOf(answer) : await look();
    expect(latest).not.toBe(screen_view);
    expect({ answer: await t.call(name, { ...args, window_id: 12, screen_view: latest }), sent: sent(), cards: t.approvals() })
      .toMatchObject({ answer: done, sent: [name], cards: cards + 1 });
  } finally { renameSync(join(dir, change), join(dir, change + "-asked")); }
});

it.each(["No card", "Cursor at Ask"])("opens an app after hand-back when no window is left to look at (%s)", async level => {
  const t = await (level === "No card" ? turn : cursorTurn)("Closed all");
  cleanup.push(() => t.control("release"));
  expect(await t.call("bring_to_front", { window_id: 12 })).toMatchObject(done);
  await t.control("take");
  writeFileSync(join(dir, "closed"), "1");
  try {
    expect((await t.control("release")).body.held).toBe(false);
    const mark = calls().length;
    const sent = () => calls().slice(mark).filter(n => n !== "list_windows");
    expect(await t.call("launch_app", { name: "Editor" })).toMatchObject(firstLook);
    const old = viewOf(await t.call("list_windows", {})), screen_view = viewOf(await t.call("list_windows", {}));
    expect(old).toBeTruthy();
    expect(await t.call("launch_app", { name: "Editor", screen_view: old })).toMatchObject(firstLook);
    expect((await t.call("click", { window_id: 12, screen_view })).content[0].text).toBe(unmatchedWindow);
    expect(sent()).toEqual([]);
    expect({ answer: await t.call("launch_app", { name: "Editor", screen_view }), sent: sent() }).toMatchObject({ answer: done, sent: ["launch_app"] });
  } finally { renameSync(join(dir, "closed"), join(dir, "closed-" + level.length)); }
});

it("gives no view for a list that shows a window", async () => {
  const t = await turn("Listed");
  expect(await t.call("bring_to_front")).toMatchObject(done);
  expect(viewOf(await t.call("list_windows", {}))).toBeUndefined();
});

it("refuses a key press whose own target is not the window that was read", async () => {
  const t = await turn("Nested target");
  writeFileSync(join(dir, "sign-in"), "1");
  try {
    expect(await t.call("bring_to_front")).toMatchObject(done);
    const screen_view = viewOf(await t.call("get_window_state"));
    const mark = calls().length;
    const key = { pid: 7, window_id: 12, keys: ["ctrl", "a"], screen_view };
    const press = (window_id: number) => t.call("hotkey", { ...key, target: { kind: "window", window_id } });
    const sent = () => calls().slice(mark).filter(n => n === "hotkey" || n === "press_key");
    expect({ answer: await press(13), sent: sent() }).toMatchObject({ answer: firstLook, sent: [] });
    expect({ answer: await press(12), sent: sent().length }).toMatchObject({ answer: done, sent: 1 });
  } finally { renameSync(join(dir, "sign-in"), join(dir, "sign-in-nested")); }
});

it("does not ask at Ask level for a closed window while another bot has the screen", async () => {
  const a = await turn("Has screen");
  expect(await a.call("bring_to_front")).toMatchObject(done);
  const b = await cursorTurn("Closed window");
  const answer = await b.call("bring_to_front", { window_id: 99 });
  expect({ text: answer.content[0].text, cards: b.approvals() }).toEqual({ text: unmatchedWindow, cards: 0 });
});

it("does not ask at Ask level for a shortcut the driver cannot take", async () => {
  const t = await cursorTurn("One key");
  expect(await t.call("bring_to_front")).toMatchObject(done);
  const screen_view = viewOf(await t.call("get_window_state"));
  const cards = t.approvals(), mark = calls().length;
  const answer = await t.call("hotkey", { pid: 7, window_id: 12, keys: ["a"], screen_view });
  // Only the Windows driver needs two keys.
  const refused = process.platform === "win32";
  expect({ text: answer.content[0].text, cards: t.approvals() - cards, sent: calls().slice(mark).filter(n => n === "hotkey" || n === "press_key") })
    .toEqual(refused ? { text: expect.stringContaining("Use at least two keys"), cards: 0, sent: [] } : { text: "done", cards: 1, sent: ["hotkey"] });
});

it("keeps guarding a reused window number after an app was opened by name", async () => {
  const t = await cursorTurn("Reused number");
  cleanup.push(() => t.control("release"));
  const look = async () => viewOf(await t.call("get_window_state"));
  expect(await t.call("bring_to_front")).toMatchObject(done);
  await t.control("take");
  writeFileSync(join(dir, "changed"), "1");
  try {
    expect((await t.control("release")).body.held).toBe(false);
    expect(await t.call("launch_app", { name: "Editor", screen_view: await look() })).toMatchObject(done);
    const mark = calls().length, cards = t.approvals();
    expect({ answer: await t.call("click", { window_id: 12, screen_view: await look() }), sent: calls().slice(mark).includes("click"), cards: t.approvals() })
      .toMatchObject({ answer: { isError: true, content: [{ text: expect.stringContaining("window may have changed") }] }, sent: false, cards });
  } finally { renameSync(join(dir, "changed"), join(dir, "changed-reused")); }
});

it.each(["multiple windows", "changed title"])("explains how to retry a key press with %s", async reason => {
  const t = await turn("Key " + reason);
  expect(await t.call("bring_to_front")).toMatchObject(done);
  const view = viewOf(await t.call("get_window_state"));
  const change = join(dir, reason === "multiple windows" ? "sign-in" : "renamed");
  writeFileSync(change, "1");
  try {
    const key = { pid: 7, key: "a" };
    const mark = calls().length;
    const answer = await t.call("press_key", { ...key, screen_view: view });
    expect({ answer, sent: calls().slice(mark).includes("press_key") }).toMatchObject({
      answer: { isError: true, content: [{ text: expect.stringMatching(/look.*again.*window_id/i) }] }, sent: false,
    });
    const screen_view = viewOf(await t.call("get_window_state"));
    expect(await t.call("press_key", { ...key, window_id: 12, screen_view })).toMatchObject(done);
    expect(calls().slice(mark).filter(n => n === "press_key")).toEqual(["press_key"]);
  } finally { renameSync(change, change + "-key"); }
});

it("binds the first click to the window read after taking control", async () => {
  const t = await turn("Two windows");
  const dialog = join(dir, "sign-in");
  writeFileSync(dialog, "1");
  try {
    expect(await t.call("get_window_state")).toMatchObject(done);
    expect(available()).toBe(true);
    expect(await t.call("bring_to_front", { window_id: 13 })).toMatchObject(done);
    const other = viewOf(await t.call("get_window_state", { window_id: 13 }));
    expect(other).toBeTruthy();
    const mark = calls().length;
    const answer = await t.call("click", { window_id: 12, screen_view: other });
    expect({ answer, sent: calls().slice(mark).includes("click") }).toMatchObject({ answer: refreshed, sent: false });
    const screen_view = viewOf(await t.call("get_window_state"));
    expect(await t.call("click", { window_id: 12, screen_view })).toMatchObject(done);
    expect(calls().slice(mark).filter(name => name === "click")).toEqual(["click"]);
  } finally { renameSync(dialog, dialog + "-done"); }
});

it("resumes in the window read after the owner closes the sign-in dialog", async () => {
  const t = await turn("Sign in");
  cleanup.push(async () => renameSync(join(dir, "renamed"), join(dir, "signed-in")));
  cleanup.push(() => t.control("release"));
  const dialog = join(dir, "sign-in");
  writeFileSync(dialog, "1");
  try {
    expect(await t.call("bring_to_front", { window_id: 13 })).toMatchObject(done);
    const old = viewOf(await t.call("get_window_state", { window_id: 13 }));
    expect(await t.call("click", { window_id: 13, screen_view: old })).toMatchObject(done);
    expect((await t.control("take")).body.held).toBe(true);
    expect(available()).toBe(true);
  } finally { renameSync(dialog, join(dir, "renamed")); }
  expect((await t.control("release")).body.held).toBe(false);
  const mark = calls().length;
  expect(await t.call("click", { window_id: 12 })).toMatchObject(refreshed);
  const screen_view = viewOf(await t.call("get_window_state"));
  const answer = await t.call("click", { window_id: 12, screen_view });
  expect({ answer, sent: calls().slice(mark).filter(name => name === "click") }).toMatchObject({ answer: done, sent: ["click"] });
});

it.each(["launch", "title"])("resumes after a fresh window read following a %s change", async mode => {
  const t = await turn("Handback " + mode);
  cleanup.push(() => t.control("release"));
  expect(await (mode === "launch" ? t.call("launch_app", { name: "Editor" }) : t.call("bring_to_front"))).toMatchObject(done);
  expect((await t.control("take")).body.held).toBe(true);
  if (mode === "title") writeFileSync(join(dir, "renamed"), "1");
  expect((await t.control("release")).body.held).toBe(false);
  const mark = calls().length;
  expect((await t.call("click")).isError).toBe(true);
  const screen_view = viewOf(await t.call("get_window_state"));
  const answer = await t.call("click", { window_id: 12, screen_view });
  expect({ answer, sent: calls().slice(mark).filter(n => n === "click") }).toMatchObject({ answer: done, sent: ["click"] });
});

it("leaves observation free and rejects input with the live holder in the tool and chat", async () => {
  const t = await turn("Observe");
  const release = peer()!;
  try {
    expect(await t.call("list_windows", {})).toHaveProperty("structuredContent");
    expect(await t.call("get_window_state")).toMatchObject(done);
    for (const [product, pid, text] of [["fuigo", process.pid, busy], ["take-the-wheel", process.pid, busy.replace("Fuigo", "Take the Wheel")],
      ["fuigo", 2147483647, unknown], ["untrusted", process.pid, unknown]] as const) {
      writeFileSync(info(), JSON.stringify({ protocol: 2, product, pid }));
      const start = calls().length;
      const answer = await t.call("click");
      expect({ sent: calls().slice(start).includes("click"), answer }).toMatchObject({ sent: false, answer: { isError: true, content: [{ text }] } });
      const messages = (await api("threads/" + t.threadId + "/messages")).body.messages;
      expect(messages.some((m: any) => m.murageLine && m.text === text)).toBe(true);
    }
  } finally { release(); }
  if (process.platform === "win32") {
    // A sharing violation waited through the platform retries, even when the last open failed.
    expect(await t.call("click")).toMatchObject(refreshed);
    const view = await t.call("get_window_state");
    expect(view.content.slice(1)).toEqual(done.content);
    expect(await t.call("click", { window_id: 12, screen_view: viewOf(view) })).toMatchObject(done);
  }
});

it("owns a private unchanged file across calls and returns it at normal completion", async () => {
  const t = await turn("Complete");
  mkdirSync(join(folder, "fuigo-input-pending"), { recursive: true });
  peer()!();
  if (process.platform !== "win32") chmodSync(folder, 0o750);
  const inode = lstatSync(file).ino;
  expect(await t.call("launch_app", { name: "Editor" })).toMatchObject(done);
  expect(available()).toBe(false);
  if (process.platform !== "win32") expect(lstatSync(folder).mode & 0o777).toBe(0o700);
  expect(JSON.parse(readFileSync(info(), "utf8"))).toEqual({ protocol: 1, product: "murage", pid: app.info.pid, started_at: expect.stringMatching(/^\d{4}-.*Z$/) });
  const view = await t.call("get_window_state");
  expect(await t.call("click", { window_id: 12, screen_view: viewOf(view) })).toMatchObject(done);
  t.finish();
  await expect.poll(available).toBe(true);
  expect(lstatSync(file).ino).toBe(inode);
  expect(existsSync(join(folder, "fuigo-input-pending"))).toBe(true);
});

it.each([
  ["press_key", { pid: 7, key: "Enter" }],
  ["click", { window_id: 12, x: 3, y: 1 }],
  ["type_text", { pid: 7, text: "sample" }],
  ["drag", { window_id: 12, x1: 1, y1: 1, x2: 2, y2: 2 }],
] as const)("queues a second bot until Stop and discards stale %s after a conversation switch", async (tool, args) => {
  const a = await turn("First"), b = await turn("Second");
  expect(await a.call("bring_to_front")).toMatchObject(done);
  const firstView = viewOf(await a.call("get_window_state"));
  expect(await a.call("click", { window_id: 12, x: 1, y: 1, screen_view: firstView })).toMatchObject(done);
  expect(await b.call("get_window_state")).toMatchObject({ structuredContent: { conversation: "1" } });
  const before = calls().length;
  let settled = false;
  const next = b.call(tool, args).finally(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 200));
  expect(settled).toBe(false);
  expect(calls().slice(before)).not.toContain(tool);
  expect(await b.call("get_window_state")).toMatchObject({ structuredContent: { conversation: "1" } });
  expect(await a.call("click", { window_id: 12, x: 2, y: 1 })).toMatchObject(done);
  const mark = calls().length;
  await a.stop();
  const answer = await next;
  const expected = "window_id" in args ? { ...refreshed, structuredContent: { conversation: "2", screen_view: expect.any(String) } } : lookAgain;
  expect({ sent: calls().slice(mark).includes(tool), answer }).toMatchObject({ sent: false, answer: expected });
  expect(available()).toBe(false);
  expect(await b.call("list_windows", {})).toHaveProperty("structuredContent");
  expect(await b.call(tool, args)).toMatchObject(expected);
  const failed = join(dir, "read-error");
  writeFileSync(failed, "1");
  try {
    expect(await b.call("get_window_state")).toMatchObject({ isError: true });
    expect(await b.call(tool, args)).toMatchObject(lookAgain);
    writeFileSync(failed, "empty");
    expect(await b.call("get_window_state")).toEqual({ content: [] });
    expect(await b.call(tool, args)).toMatchObject(lookAgain);
  } finally { renameSync(failed, failed + "-" + tool); }
  expect(calls().slice(mark)).not.toContain(tool);
  const fresh = await b.call("get_window_state");
  expect(fresh).toMatchObject({ structuredContent: { conversation: "2" } });
  expect(await b.call("press_key", { pid: 7, key: "a", screen_view: viewOf(fresh) })).toMatchObject(done);
  expect(calls().slice(mark).filter(name => name === "press_key")).toEqual(["press_key"]);
  await b.stop();
  expect(available()).toBe(true);
});

it("refuses an unavailable window while the bot holding the screen waits for its peer", async () => {
  const a = await turn("Delegating"), b = await turn("Delegated");
  expect(await a.call("bring_to_front")).toMatchObject(done);
  expect(await b.call("get_window_state")).toMatchObject(done);
  const mark = calls().length;
  const pending = b.call("click", { window_id: 99 });
  const reply = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve(null), 1500))]);
  await a.stop();
  await pending;
  expect(reply).toMatchObject({ isError: true, content: [{ text: unmatchedWindow }] });
  expect(calls().slice(mark)).not.toContain("click");
});

it("rejects a stale click even without waiting for the other bot", async () => {
  const a = await turn("Switch"), b = await turn("Return");
  const old = await b.call("get_window_state");
  expect(await a.call("bring_to_front")).toMatchObject(done);
  const screen_view = viewOf(await a.call("get_window_state"));
  expect(await a.call("click", { window_id: 12, x: 4, y: 1, screen_view })).toMatchObject(done);
  await a.stop();
  expect(available()).toBe(true);
  const mark = calls().length;
  const answer = await b.call("click", { window_id: 12, screen_view: viewOf(old) });
  expect({ sent: calls().slice(mark).includes("click"), answer }).toMatchObject({ sent: false, answer: { ...refreshed, structuredContent: { conversation: "4" } } });
  const fresh = await b.call("get_window_state");
  expect(fresh.structuredContent).toEqual({ conversation: "4", screen_view: viewOf(fresh) });
  const rejected = await b.call("click", { window_id: 12, screen_view });
  expect(rejected).toMatchObject(refreshed);
  expect(viewOf(rejected)).not.toBe(viewOf(fresh));
  expect(await b.call("click", { window_id: 12, screen_view: viewOf(rejected) })).toMatchObject(done);
  expect(calls().slice(mark).filter(name => name === "click")).toEqual(["click"]);
});

it("select, look and Enter in one reply require a new reply from the model", async () => {
  const { mounted } = await turn("OneReply");
  const client = await persistentBoundProxyClient("hostComputer", mounted.command, mounted.args, mounted.env);
  try {
    await client.initialize();
    const planned = [
      { name: "bring_to_front", arguments: { window_id: 12 } },
      { name: "get_window_state", arguments: { window_id: 12 } },
      { name: "press_key", arguments: { pid: 7, key: "Enter" } },
    ];
    const mark = calls().length;
    const replies = [];
    for (const step of planned) replies.push(await client.request("tools/call", step));
    expect(replies[0]).toMatchObject(done);
    expect({ sent: calls().slice(mark).includes("press_key"), answer: replies[2] }).toMatchObject({ sent: false, answer: firstLook });
    const screen_view = viewOf(replies[1]);
    expect(screen_view).toBeTruthy();
    expect(await client.request("tools/call", { name: "press_key", arguments: { ...planned[2].arguments, screen_view } })).toMatchObject(done);
    expect(calls().slice(mark).filter(name => name === "press_key")).toEqual(["press_key"]);
    const list = await client.request("tools/list", {}) as any;
    expect(list.tools.find((t: any) => t.name === "press_key").inputSchema.properties.screen_view.type).toBe("string");
  } finally { await client.close(); }
});

it("recovers a first PID-only key press after a free look without replaying it", async () => {
  const t = await turn("PID-only key");
  expect(viewOf(await t.call("get_window_state"))).toBeUndefined();
  const args = { pid: 7, key: "a" };
  const mark = calls().length;
  expect(await t.call("press_key", args)).toMatchObject(firstLook);
  expect(calls().slice(mark)).toEqual(["list_windows"]);
  const { structuredContent } = await t.call("list_windows", {});
  const look = await t.call("get_window_state", { window_id: structuredContent.windows[0].window_id });
  expect(await t.call("press_key", { ...args, screen_view: viewOf(look) })).toMatchObject(done);
  expect(calls().slice(mark).filter(name => name === "press_key")).toEqual(["press_key"]);
});

it("requires a fresh reply on Continue and accepts a unique PID target", async () => {
  const t = await turn("Resumed");
  cleanup.push(() => t.control("release"));
  expect(await t.call("bring_to_front")).toMatchObject(done);
  const old = viewOf(await t.call("get_window_state"));
  expect(await t.call("click", { window_id: 12, screen_view: old })).toMatchObject(done);
  expect((await t.control("take")).body.held).toBe(true);
  expect((await t.control("release")).body.held).toBe(false);
  const mark = calls().length;
  const key = { pid: 7, key: "Enter" };
  expect(await t.call("press_key", { ...key, screen_view: old })).toMatchObject(firstLook);
  const fresh = viewOf(await t.call("get_window_state"));
  expect(await t.call("press_key", { ...key, screen_view: old })).toMatchObject(firstLook);
  expect(await t.call("press_key", { ...key, screen_view: fresh })).toMatchObject(done);
  expect(calls().slice(mark).filter(name => name === "press_key")).toEqual(["press_key"]);
});

it("explains a busy screen to the other chat without sending a second action", async () => {
  const first = await turn("Using the screen");
  const second = await turn("Inspecting");
  const mark = calls().length;
  expect(await first.call("bring_to_front")).toMatchObject(done);
  const screen_view = viewOf(await first.call("get_window_state"));
  const action = first.call("drag", { pid: 7, window_id: 12, screen_view });
  try {
    await expect.poll(() => calls().slice(mark)).toContain("drag");
    const result = await second.call("list_windows", {});
    const notices = (await api("threads/" + second.threadId + "/messages")).body.messages.filter((m: any) => m.murageLine).map((m: any) => m.text);
    expect({ notices, last: calls().at(-1), refused: result.isError }).toEqual({
      notices: expect.arrayContaining([expect.stringContaining("Another computer action is in progress")]), last: "drag", refused: true,
    });
  } finally {
    writeFileSync(join(dir, "finish"), "1");
    await action;
    for (const name of ["started", "finish"]) renameSync(join(dir, name), join(dir, name + "-before-busy"));
  }
});

it("waits for the stopped drag before spending the next approval", async () => {
  const first = await turn("Dragging");
  const next = await cursorTurn("Waiting for screen");
  expect(await first.call("bring_to_front")).toMatchObject(done);
  const screen_view = viewOf(await first.call("get_window_state"));
  const mark = calls().length;
  const active = first.call("drag", { pid: 7, window_id: 12, screen_view }).catch(() => undefined);
  try {
    await expect.poll(() => calls().slice(mark)).toContain("drag");
    await first.stop();
    await active;
    const pending = next.call("bring_to_front", { pid: 7, window_id: 12 });
    await expect.poll(async () => (await api("threads/" + next.threadId + "/messages")).body.messages.map((m: any) => m.text))
      .toContain("Waiting for the previous screen action to finish.");
    expect.soft(next.approvals()).toBe(0);
    writeFileSync(join(dir, "finish"), "1");
    expect(await pending).toMatchObject(done);
    expect(next.approvals()).toBe(1);
    expect(calls().slice(mark).filter(n => n === "bring_to_front")).toHaveLength(1);
  } finally {
    writeFileSync(join(dir, "finish"), "1");
    for (const name of ["started", "finish"]) if (existsSync(join(dir, name))) renameSync(join(dir, name), join(dir, name + "-before-approval"));
  }
});

it("drains a running action before hand-back and checks the window after Continue", async () => {
  const t = await turn("Paused");
  cleanup.push(() => t.control("release"));
  expect(await t.call("bring_to_front")).toMatchObject(done);
  const screen_view = viewOf(await t.call("get_window_state"));
  const action = t.call("drag", { pid: 7, window_id: 12, screen_view }).catch(() => undefined);
  try {
    await expect.poll(() => existsSync(join(dir, "started"))).toBe(true);
    expect((await t.control("take")).body.held).toBe(true);
    await action;
    expect(available()).toBe(false);
  } finally { writeFileSync(join(dir, "finish"), "1"); }
  await expect.poll(available).toBe(true);
  const release = peer()!;
  try {
    writeFileSync(info(), JSON.stringify({ protocol: 1, product: "fuigo", pid: process.pid }));
    expect((await t.control("release")).body).toMatchObject({ held: true, error: busy });
  } finally { release(); }
  writeFileSync(join(dir, "changed"), "1");
  expect((await t.control("release")).body.held).toBe(false);
  expect(available()).toBe(false);
  const mark = calls().length;
  expect((await t.call("click", { window_id: 12 })).isError).toBe(true);
  const changed = await t.call("get_window_state", { window_id: 12 });
  const click = await t.call("click", { window_id: 12, screen_view: viewOf(changed) });
  expect(click).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("window may have changed") }] });
  expect(calls().slice(mark)).not.toContain("click");
  await t.control("take");
  await t.stop();
  await t.control("release");
  expect(available()).toBe(true);
});

it("will not resume into a busy screen or replay a stopped pause", async () => {
  const t = await turn("Reclaim");
  cleanup.push(() => t.control("release"));
  expect(await t.call("launch_app", { name: "Editor" })).toMatchObject(done);
  await t.control("take");
  const release = peer()!;
  try {
    writeFileSync(info(), JSON.stringify({ protocol: 1, product: "fuigo", pid: process.pid }));
    expect((await t.control("release")).body).toMatchObject({ held: true, error: busy });
  } finally { release(); }
  await t.stop();
  await t.control("release");
  expect(available()).toBe(true);
});

it("rejects a linked file and leaves its contents alone", async () => {
  const t = await turn("Linked");
  peer()!();
  const target = join(dir, "plain");
  writeFileSync(target, "untouched");
  renameSync(file, file + "-saved");
  if (process.platform === "win32") linkSync(target, file);
  else symlinkSync(target, file);
  try {
    const start = calls().length;
    const result = await t.call("move_cursor", { x: 1, y: 1 });
    expect({ refused: result.isError, sent: calls().slice(start), data: readFileSync(target, "utf8") })
      .toEqual({ refused: true, sent: [], data: "untouched" });
  } finally {
    renameSync(file, file + "-link");
    renameSync(file + "-saved", file);
  }
});

it("does not give a busy screen to a stopped waiter", async () => {
  const a = await turn("Leader"), b = await turn("Waiting");
  expect(await a.call("launch_app", { name: "Editor" })).toMatchObject(done);
  const mark = calls().length;
  const waiting = b.call("type_text", { pid: 7, text: "sample" }).catch(() => undefined);
  await new Promise(resolve => setTimeout(resolve, 200));
  await b.stop();
  await a.stop();
  await waiting;
  expect({ sent: calls().slice(mark).includes("type_text"), free: available() }).toEqual({ sent: false, free: true });
});

it("refuses a redirected lock directory without creating a lock in the destination", async () => {
  const t = await turn("Redirect");
  peer()!();
  const target = join(dir, "target");
  mkdirSync(target);
  renameSync(folder, folder + "-saved");
  symlinkSync(target, folder, "junction");
  const result = await t.call("launch_app", { name: "Editor" });
  renameSync(folder, folder + "-link");
  renameSync(folder + "-saved", folder);
  expect({ refused: result.isError, followed: existsSync(join(target, "lock")) }).toEqual({ refused: true, followed: false });
  expect(result.content[0].text).toContain("Murage can't lock your screen for screen control. Check the screen control folder and file.");
});

it("a crash frees the screen, also while the child driver lives on", async () => {
  const t = await turn("Crash");
  const stay = join(dir, "stay");
  writeFileSync(stay, "1");
  try {
    expect(await t.call("launch_app", { name: "Editor" })).toMatchObject(done);
    const child = Number(readFileSync(join(dir, "driver"), "utf8"));
    const held = !available();
    const exit = once(app.child, "exit");
    app.child.kill("SIGKILL");
    await exit;
    cleanup.length = 0;
    t.finish();
    const alive = () => {
      try { return process.kill(child, 0); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
    };
    if (process.platform === "win32") {
      // Windows ends the driver with its parent. Gone is the wanted end, and the screen must be free.
      expect({ held, free: available() }).toEqual({ held: true, free: true });
      await expect.poll(alive).toBe(false);
    } else expect({ held, free: available(), alive: alive() }).toEqual({ held: true, free: true, alive: true });
  } finally { renameSync(stay, stay + "-done"); }
});
