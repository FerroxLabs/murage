// SPDX-License-Identifier: AGPL-3.0-or-later
import childProcess, { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bundledAction } from "./local-computer.ts";
import { HostComputerBroker, hostComputerSession } from "./host-computer-broker.ts";

let dir: string;
vi.mock("node:os", async importOriginal => {
  const os = await importOriginal<typeof import("node:os")>();
  return { ...os, userInfo: () => ({ ...os.userInfo(), homedir: dir }) };
});
vi.mock("./engine-exclusion.ts", async importOriginal => ({
  ...await importOriginal<typeof import("./engine-exclusion.ts")>(),
  exclusionAddonPath: () => join(dir, "device.cjs"),
  loadExclusionAddon: () => ({ driveInfo: () => ({ type: "Fixed" }) }),
}));

// Only the Windows device is simulated. The broker owns the real lock and
// sends each observation lifetime over a private pipe to a real child.
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "screen-"));
  writeFileSync(join(dir, "device.cjs"), `
const fs = require("node:fs");
const path = name => require("node:path").join(__dirname, name);
const has = name => fs.existsSync(path(name));
exports.version = () => 11;
exports.driveInfo = () => ({ type: "Fixed" });
module.exports = new Proxy(exports, { get: (target, key) => target[key] ?? (() => {}) });
let button, keys;
exports.watchButton = (pid, vk, requested) => {
  fs.writeFileSync(path("watch"), "");
  button = vk;
  keys = requested & (has("human") ? ~2 : ~0);
  return pid === 42 && !has("held");
};
exports.pollButton = () => has("takeover") ? -1 : has("injected") ? 1 | (has("chord") ? keys : 0) : 0;
exports.driverGone = () => has("gone");
const refusals = {}, released = new Set();
exports.buttonDown = (part = 1) => !released.has(part) && (part === 1 ? has("down") : !(part === 2 && has("shiftUp")));
exports.releaseButton = (part = 1, mask = false) => {
  // Windows can refuse an input. The real call then answers false.
  if (has("refuse") || (part === 1 && has("refuseButton")) || ((has("refuseTwice") || (part === 1 && has("refuseButtonTwice"))) && (refusals[part] = (refusals[part] ?? 0) + 1) < 3)) { fs.appendFileSync(path("refused"), "x"); return false; }
  released.add(part);
  fs.appendFileSync(path("ups"), (mask ? "~" : "") + (part === 1 ? String(button) : ({2:"S",4:"C",8:"A",16:"W"})[part]));
  return true;
};
`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const mark = (name: string) => writeFileSync(join(dir, name), "");
const ups = () => existsSync(join(dir, "ups")) ? readFileSync(join(dir, "ups"), "utf8") : "";
const spec = { command: "fixture", platform: "win32", generation: "one", daemonPid: 42, args: [], env: {} };
const yes = () => true;
const session = hostComputerSession("agent", "thread", "turn", 1);

async function exercise(condition: string, kept = true, name = "drag", button = "left", modifier: string[] = [], args: Record<string, unknown> = { button, modifier }) {
  let ended = false;
  const broker = new HostComputerBroker(() => ({
    async request(method) {
      if (method === "initialize") return {};
      if (condition !== "up") mark("down");
      if (condition !== "unsent") mark("injected");
      if (condition === "takeover") mark("takeover");
      if (condition === "reply" || condition === "error") mark("gone");
      if (condition === "reply") return {};
      if (condition === "error") throw Object.assign(new Error("reply"), { replied: true });
      ended = true;
      throw new Error("lost");
    },
    close: async () => {}, ended: () => ended,
  }), { verifySpawn: async () => "ok" });
  const other = new HostComputerBroker();
  if (condition === "foreign") expect(await other.useScreen("other", yes)).toBeUndefined();
  const lock = await broker.useScreen("turn", yes);
  if (condition === "foreign") expect(lock).toEqual(expect.any(String));
  else expect(lock).toBeUndefined();
  if (condition === "held") mark("held");
  const connection = { ...spec, platform: ["darwin", "linux"].includes(condition) ? condition : "win32" };
  const dispatch = () => broker.dispatch(connection, "tools/call", { name, arguments: args }, yes, undefined, kept ? session : undefined);
  try {
    const call = dispatch();
    expect(() => dispatch()).toThrow("in progress");
    if (condition === "reply") await call;
    else await expect(call).rejects.toThrow(condition === "error" ? "reply" : "connection broke");
    if (lock) expect(existsSync(join(dir, "watch"))).toBe(false);
    broker.releaseScreen("turn");
    broker.retireGeneration("one", { exitConfirmed: false });
    broker.retireGeneration("other", { exitConfirmed: true });
    expect(ups()).toBe("");
    if (ended && !lock) expect(broker.screenOwner).toBe("turn");
    mark("gone");
    broker.retireGeneration("one", { exitConfirmed: true });
    await vi.waitFor(() => expect(broker.screenOwner).toBeUndefined());
    await broker.drain();
    return ups();
  } finally { other.releaseScreen("other"); }
}

it.each([
  ["right_click", true, "2S"], ["double_click", true, "1"],
  ["right_click", false, "2S"], ["double_click", false, "1"],
] as const)("driver loss during %s kept=%s", async (name, kept, expected) => {
  mark("chord");
  const args = name === "right_click" ? { modifier: ["shift"] } : {};
  expect(await exercise("lost", kept, name, undefined, undefined, args)).toBe(expected);
});

it.each([
  ["right_click", "2S"], ["double_click", "1"],
] as const)("driver loss after translating %s", async (name, expected) => {
  mark("chord");
  const call = bundledAction(name, name === "right_click" ? { modifier: ["shift"] } : {}, "win32")!;
  expect(await exercise("lost", false, call.name, undefined, undefined, call.arguments)).toBe(expected);
});

it.each([
  ["lost", "drag", "left", true, "1"],
  ["lost", "drag", "right", false, "2"],
  ["lost", "click", "middle", true, "4"],
  ["up", "drag", "left", true, ""],
  ["foreign", "drag", "left", true, ""],
  ["held", "drag", "left", true, ""],
  ["takeover", "drag", "left", true, ""],
  ["unsent", "drag", "left", true, ""],
  ["reply", "drag", "left", false, ""],
  ["error", "drag", "left", true, ""],
  ["lost", "list_windows", "left", true, ""],
  ["darwin", "drag", "left", true, ""],
  ["linux", "drag", "left", true, ""],
] as const)("press recovery %s %s %s kept=%s", async (condition, name, button, kept, expected) => {
  const observed = await exercise(condition, kept, name, button);
  if (expected) expect(observed).toBe(expected);
  else {
    for (const flag of ["held", "takeover", "gone", "injected", "down", "ups"]) rmSync(join(dir, flag), { force: true });
    expect([observed, await exercise("lost")]).toEqual(["", "1"]);
  }
});

it("a person holds the button, no record: never released", async () => {
  mark("down");
  const broker = new HostComputerBroker();
  expect(await broker.useScreen("turn", yes)).toBeUndefined();
  broker.retireGeneration("one", { exitConfirmed: true });
  await broker.drain();
  expect(ups()).toBe("");
});

it.each([
  ["chord", ["shift", "ctrl"], "1CS"],
  ["human", ["shift", "ctrl"], "1C"],
  ["shiftUp", ["shift", "control"], "1C"],
  ["both menus", ["alt", "windows"], "1~W~A"],
  ["alias", ["option", "cmd"], "1~W~A"],
  ["alias2", ["menu", "command"], "1~W~A"],
  ["start", ["meta"], "1~W"],
  ["win", ["win"], "1~W"],
  ["menu", ["alt"], "1~A"],
  ["missing", ["shift", "ctrl"], "1"],
  ["unknown", ["rightshift", "rightctrl"], "1"],
  ["up", ["shift", "ctrl"], "CS"],
] as const)("driver loss with modifiers %s", async (condition, modifier, expected) => {
  if (condition !== "missing") mark("chord");
  mark(condition);
  expect(await exercise(condition, true, "drag", "left", [...modifier])).toBe(expected);
});

it.each([
  ["bare", "1"], ["chord", "1CS"], ["human", "1C"], ["menus", "1~W~A"],
])("a lost broker leaves the interrupted drag with its own observer %s", async (condition, expected) => {
  if (condition !== "bare") mark("chord");
  mark(condition);
  const modifier = condition === "bare" ? [] : condition === "menus" ? ["alt", "windows"] : ["shift", "ctrl"];
  const script = `
    import os from "node:os";
    import { syncBuiltinESMExports } from "node:module";
    import { writeFileSync } from "node:fs";
    const dir = ${JSON.stringify(dir)};
    const info = os.userInfo();
    os.userInfo = () => ({ ...info, homedir: dir });
    syncBuiltinESMExports();
    const { HostComputerBroker } = await import("./server/host-computer-broker.ts");
    const broker = new HostComputerBroker(() => ({
      async request(method) {
        if (method === "initialize") return {};
        for (const flag of ["down", "injected", "gone"]) writeFileSync(dir + "/" + flag, "");
        process.exit(17);
      },
      close: async () => {},
    }), { verifySpawn: async () => "ok" });
    if (await broker.useScreen("turn", () => true)) throw new Error("no lock");
    await broker.dispatch(${JSON.stringify(spec)}, "tools/call", { name: "drag", arguments: { modifier: ${JSON.stringify(modifier)} } }, () => true);
  `;
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
    encoding: "utf8", env: { ...process.env, NODE_ENV: "test", MURAGE_ENGINE_EXCLUSION_PATH: join(dir, "device.cjs"),
      MURAGE_PACKAGED: "", MURAGE_RESOURCES_PATH: "", OMB_RESOURCES_PATH: "" },
  });
  expect(child.status, child.stderr).toBe(17);
  await vi.waitFor(() => expect(ups()).toBe(expected));
});

// The pinned driver's own MCP child outlives its daemon and answers the open
// action itself (0.87.0-ttw.7, 3 ms after the daemon was killed). This child
// says the same words over the real transport.
const disconnected = { code: -32603, message: "Daemon disconnected. Earlier actions may have run. Do not replay." };
function driverChild(error: { code: number; message: string }, gone: boolean) {
  writeFileSync(join(dir, "child.cjs"), `
    const fs = require("node:fs");
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method } = JSON.parse(line);
      if (id === undefined) return;
      const say = body => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\\n");
      if (method === "initialize") return say({ result: {} });
      for (const name of ${JSON.stringify(gone ? ["down", "injected", "gone"] : ["down", "injected"])}) fs.writeFileSync(require("node:path").join(__dirname, name), "");
      say({ error: ${JSON.stringify(error)} });
    });`);
  return { ...spec, command: process.execPath, args: [join(dir, "child.cjs")] };
}

it.each([
  ["lost driver, kept connection", disconnected, true, true, "1"],
  ["lost driver, own connection", disconnected, true, false, "1"],
  ["refused arguments", { code: -32602, message: "Invalid params" }, true, true, ""],
  ["internal error, driver still running", { code: -32603, message: "Internal error" }, false, true, ""],
] as const)("the driver's child answers for it: %s", async (_name, error, gone, kept, expected) => {
  const broker = new HostComputerBroker(undefined, { verifySpawn: async () => "ok" });
  expect(await broker.useScreen("turn", yes)).toBeUndefined();
  const call = () => broker.dispatch(driverChild(error, gone), "tools/call", { name: "drag", arguments: {} }, yes, undefined, kept ? session : undefined);
  await expect(call()).rejects.toMatchObject({ replied: true });
  expect(ups()).toBe(expected);
  // The answered action is over: the next one is not refused as busy.
  rmSync(join(dir, "gone"), { force: true });
  await expect(broker.dispatch(driverChild({ code: -32602, message: "Invalid params" }, false), "tools/call", { name: "drag", arguments: {} }, yes, undefined, kept ? session : undefined)).rejects.toMatchObject({ replied: true });
  broker.releaseScreen("turn");
  await broker.drain();
}, 30_000);

it("the app and its driver end together: the observer lets go after the child's last answer", async () => {
  const connection = driverChild(disconnected, false);
  const script = `
    import os from "node:os";
    import { syncBuiltinESMExports } from "node:module";
    import { existsSync } from "node:fs";
    const dir = ${JSON.stringify(dir)};
    const info = os.userInfo();
    os.userInfo = () => ({ ...info, homedir: dir });
    syncBuiltinESMExports();
    const { HostComputerBroker } = await import("./server/host-computer-broker.ts");
    const broker = new HostComputerBroker(undefined, { verifySpawn: async () => "ok" });
    if (await broker.useScreen("turn", () => true)) throw new Error("no lock");
    broker.dispatch(${JSON.stringify(connection)}, "tools/call", { name: "drag", arguments: {} }, () => true).catch(() => {});
    setInterval(() => { if (existsSync(dir + "/injected")) setTimeout(() => process.exit(17), 150); }, 5);
  `;
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
    encoding: "utf8", env: { ...process.env, NODE_ENV: "test", MURAGE_ENGINE_EXCLUSION_PATH: join(dir, "device.cjs"),
      MURAGE_PACKAGED: "", MURAGE_RESOURCES_PATH: "", OMB_RESOURCES_PATH: "" },
  });
  expect(child.status, child.stderr).toBe(17);
  expect(ups()).toBe("");
  mark("gone");
  await vi.waitFor(() => expect(ups()).toBe("1"));
});

it.each([true, false])("Stop while the observer waits for a running driver keeps the screen usable, kept=%s", async kept => {
  const broker = new HostComputerBroker(undefined, { verifySpawn: async () => "ok" });
  expect(await broker.useScreen("turn", yes)).toBeUndefined();
  const stop = new AbortController();
  const call = (error: { code: number; message: string }, signal?: AbortSignal) =>
    broker.dispatch(driverChild(error, false), "tools/call", { name: "drag", arguments: {} }, yes, signal, kept ? session : undefined);
  const stopped = expect(call(disconnected, stop.signal)).rejects.toThrow();
  await vi.waitFor(() => expect(existsSync(join(dir, "injected"))).toBe(true));
  await new Promise(resolve => setTimeout(resolve, 300));
  stop.abort();
  await stopped;
  await vi.waitFor(() => expect(broker.actionEnding).toBe(false), { timeout: 10_000 });
  await expect(call({ code: -32602, message: "Invalid params" })).rejects.toMatchObject({ replied: true });
  expect(ups()).toBe("");
  broker.releaseScreen("turn");
  await broker.drain();
}, 30_000);

it.each([["button", [], "1"], ["chord", ["shift", "ctrl"], "1CS"]] as const)("a refused release is tried again within the observer's limit: %s", async (condition, modifier, expected) => {
  if (condition === "chord") mark("chord");
  mark("refuseTwice");
  expect(await exercise("lost", true, "drag", "left", [...modifier])).toBe(expected);
});

it.each([
  ["shift and ctrl", ["shift", "ctrl"], "1CS"], ["alt", ["alt"], "1~A"],
] as const)("the keys stay held until a refused button is really up: %s", async (_name, modifier, expected) => {
  mark("chord");
  mark("refuseButtonTwice");
  expect(await exercise("lost", true, "drag", "left", [...modifier])).toBe(expected);
  expect(readFileSync(join(dir, "refused"), "utf8")).toBe("xx");
});

it("a button that stays refused keeps the keys held until the observer's limit, then lets them go", async () => {
  mark("chord");
  mark("refuseButton");
  const broker = new HostComputerBroker(undefined, { verifySpawn: async () => "ok" });
  expect(await broker.useScreen("turn", yes)).toBeUndefined();
  const start = Date.now();
  const call = expect(broker.dispatch(driverChild(disconnected, true), "tools/call", { name: "drag", arguments: { modifier: ["shift", "ctrl"] } }, yes)).rejects.toMatchObject({ replied: true });
  await vi.waitFor(() => expect(existsSync(join(dir, "refused"))).toBe(true), { timeout: 4_000 });
  await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(ups()).toBe("");
  await call;
  expect(Date.now() - start).toBeLessThan(6_500);
  expect(ups()).toBe("CS");
  broker.releaseScreen("turn");
  await broker.drain();
}, 15_000);

it("a release that stays refused ends with the observer's own limit", async () => {
  mark("refuse");
  const broker = new HostComputerBroker(undefined, { verifySpawn: async () => "ok" });
  expect(await broker.useScreen("turn", yes)).toBeUndefined();
  const start = Date.now();
  await expect(broker.dispatch(driverChild(disconnected, true), "tools/call", { name: "drag", arguments: {} }, yes)).rejects.toMatchObject({ replied: true });
  const spent = Date.now() - start;
  expect(readFileSync(join(dir, "refused"), "utf8").length).toBeGreaterThan(1);
  expect(spent).toBeGreaterThan(4_000);
  expect(spent).toBeLessThan(6_500);
  expect(ups()).toBe("");
  broker.releaseScreen("turn");
  await broker.drain();
});

it("a failed observer spawn without pipes leaves the broker usable", async () => {
  const failed = new EventEmitter();
  const spawn = vi.spyOn(childProcess, "spawn").mockReturnValueOnce(failed as childProcess.ChildProcess);
  syncBuiltinESMExports();
  try {
    expect(await exercise("reply")).toBe("");
    expect(() => failed.emit("error", new Error("EMFILE"))).not.toThrow();
  } finally { spawn.mockRestore(); syncBuiltinESMExports(); }
  expect(await exercise("lost")).toBe("1");
});
