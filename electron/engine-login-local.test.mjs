// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The local sign-in runner (ENGINE-SIGNIN-SIMPLE-1014): no sign-in output enters Murage, and done detection.
import { EventEmitter } from "node:events";
import { copyFileSync, mkdtempDisposableSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createLocalEngineLogin, LOCAL_ENGINE_LOGIN_CHANNELS, LOCAL_ENGINE_LOGIN_LIMITS, registerLocalEngineLoginIpc } from "./engine-login-local.mjs";

const recipe = (over = {}) => ({ kind: "headless", argv: ["/bin/grok", "login", "--oauth"], env: { PATH: "/p", HOME: "/h" }, unsetKeys: ["XAI_API_KEY"], accountRoot: "/h/.grok", accountEnv: {}, label: "Grok", ...over });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function fixture({ platform = "darwin", native, reply = recipe(), signedIn = [false], apiKeyConfigured = false, setupCheck = { status: 200, body: { result: "ready" } }, spawnThrows = false, launchTerminal, closeOnKill = true, newId = () => "session-1" } = {}) {
  const order = [];
  const sent = [];
  const child = Object.assign(new EventEmitter(), { pid: 4242 });
  child.kill = () => queueMicrotask(() => child.emit("close", null));
  const timers = [];
  const clock = {
    setTimeout: (fn, ms) => { const timer = { fn, ms, on: true }; timers.push(timer); return timer; }, clearTimeout: (timer) => { if (timer) timer.on = false; },
    setInterval: (fn, ms) => { const timer = { fn, ms, on: true, every: true }; timers.push(timer); return timer; }, clearInterval: (timer) => { if (timer) timer.on = false; },
  };
  const fire = async (ms) => { for (const timer of [...timers]) if (timer.on && timer.ms === ms) { if (!timer.every) timer.on = false; timer.fn(); } await flush(); };
  const readings = [...signedIn];
  const api = vi.fn(async (path, body) => {
    order.push(path);
    if (path === "/api/engine-signin-recipe") return { status: 200, body: reply };
    if (path === "/api/engine-signin-probe") return { status: 200, body: { authenticated: readings.length > 1 ? readings.shift() : readings[0], apiKeyConfigured } };
    if (path === "/api/engine-setup-check") return setupCheck;
    return { status: 404, body: { path, body } };
  });
  const spawn = vi.fn(() => { order.push("spawn"); if (spawnThrows) throw new Error("ENOENT"); return child; });
  const killTree = vi.fn((target, signal) => { order.push(`kill-${signal}`); if (closeOnKill) queueMicrotask(() => target.emit("close", null)); });
  const log = vi.fn();
  const runner = createLocalEngineLogin({ platform, native, api, log, spawn, killTree, launchTerminal, timers: clock, newId });
  const sender = Object.assign(new EventEmitter(), { send: (channel, payload) => sent.push({ channel, payload }), isDestroyed: () => false });
  const closed = () => sent.find((entry) => entry.channel === LOCAL_ENGINE_LOGIN_CHANNELS.closed)?.payload;
  return { runner, sender, api, log, spawn, killTree, child, order, sent, closed, fire, timers };
}
const begin = async (rig) => { const started = await rig.runner.start({ sender: rig.sender, instanceId: "grok" }); expect(started).toEqual({ ok: true, id: "session-1" }); };
const { probeMs, finishMs, totalMs } = LOCAL_ENGINE_LOGIN_LIMITS;

it("allows a slow engine sign-in for 25 minutes", async () => {
  const rig = fixture();
  await begin(rig);
  await rig.fire(15 * 60_000);
  expect(rig.killTree).not.toHaveBeenCalled();
  await rig.fire(25 * 60_000);
  expect(rig.killTree).toHaveBeenCalled();
});

describe("no sign-in output enters Murage", () => {
  it("spawns with all three stdio on ignore, no shell, the tree detached, and the recipe's environment alone", async () => {
    const rig = fixture({ reply: recipe({ env: { PATH: "/p", XAI_API_KEY: "left-over" } }) });
    await begin(rig);
    const [file, args, options] = rig.spawn.mock.calls[0];
    expect(file).toBe("/bin/grok");
    expect(args).toEqual(["login", "--oauth"]);
    expect(options.stdio).toEqual(["ignore", "ignore", "ignore"]);
    expect(options).toMatchObject({ shell: false, windowsHide: true, detached: process.platform !== "win32" });
    const hide = process.platform === "win32" ? { NODE_OPTIONS: `--require=${JSON.stringify(fileURLToPath(new URL("../shared/win-hide-child-process.cjs", import.meta.url)))}` } : {};
    expect(options.env).toEqual({ PATH: "/p", ...hide });
  });
  it("the source holds no reader of a child's output, no clipboard, no link opener and no capture hold", () => {
    const source = readFileSync(new URL("./engine-login-local.mjs", import.meta.url), "utf8");
    for (const word of ["stdout", "stderr", "stdin", "openExternal", "clipboard", "setContentProtection", "/api/engine-signin-hold", "findSigninLink"]) expect(source).not.toContain(word);
  });
  it("the channels are the agreed few, with no input, no open-link and no copy-code", () => {
    expect(Object.values(LOCAL_ENGINE_LOGIN_CHANNELS).sort()).toEqual(["closed", "data", "open-terminal", "preview", "start", "stop"].map((name) => `local-engine-login:${name}`));
  });
});

describe("opening the dialog starts nothing", () => {
  it("preview names the engine and folder, spawns nothing, and hands a window no argv or env", async () => {
    const rig = fixture();
    expect(await rig.runner.preview({ instanceId: "grok" })).toEqual({ ok: true, kind: "headless", label: "Grok", accountRoot: "/h/.grok" });
    expect(rig.spawn).not.toHaveBeenCalled();
    expect(rig.runner.isOpen()).toBe(false);
  });
  it("start refuses anything but a headless recipe", async () => {
    const rig = fixture({ reply: recipe({ kind: "terminal" }) });
    expect(await rig.runner.start({ sender: rig.sender, instanceId: "grok" })).toMatchObject({ ok: false, code: "start-failed" });
    expect(rig.spawn).not.toHaveBeenCalled();
    expect(rig.runner.isOpen()).toBe(false);
  });
  it("preserves a configured Codex API key on either sign-in entry point", async () => {
    const launchTerminal = vi.fn();
    const rig = fixture({ signedIn: [true], apiKeyConfigured: true, launchTerminal });
    const input = { sender: rig.sender, instanceId: "codex" };
    await expect(rig.runner.start(input)).resolves.toMatchObject({ ok: false, code: "api-key-configured" });
    await expect(rig.runner.openTerminal(input)).resolves.toMatchObject({ ok: false, code: "api-key-configured" });
    expect(rig.spawn).not.toHaveBeenCalled();
    expect(launchTerminal).not.toHaveBeenCalled();
    expect(rig.runner.isOpen()).toBe(false);
  });

  it("one sign-in at a time, seen before any await", async () => {
    const rig = fixture();
    const first = rig.runner.start({ sender: rig.sender, instanceId: "grok" });
    expect(await rig.runner.start({ sender: rig.sender, instanceId: "grok" })).toMatchObject({ ok: false, code: "busy" });
    await first;
  });
  it("records the starting state before the child runs", async () => {
    const rig = fixture();
    await begin(rig);
    expect(rig.order.slice(0, 3)).toEqual(["/api/engine-signin-recipe", "/api/engine-signin-probe", "spawn"]);
  });
});

describe("done detection", () => {
  it.each([1, 2, 3, 4, 5, 0])("clean exit waits for a late login through retry %i and records only outcomes", async (retry) => {
    const reply = recipe({ driverKind: "claudeAgent", label: "private label", accountRoot: "/private", env: { USER: "private" } });
    const rig = fixture({ reply, signedIn: retry ? [...Array(retry + 1).fill(false), true] : [false] });
    await begin(rig);
    rig.child.emit("close", 0);
    await flush();
    for (let i = 0; i < (retry || 5); i++) {
      expect(rig.closed()).toBeUndefined();
      await rig.fire(5000);
    }
    if (!retry) await rig.fire(30000);
    const result = retry ? "signed-in" : "not-finished";
    expect(rig.closed()).toEqual({ id: "session-1", result });
    const checks = retry ? [...Array(retry).fill("out"), "in"] : Array(6).fill("out");
    expect(rig.log.mock.calls).toEqual([["engine-signin start kind=headless"],
      [`engine-signin end kind=headless result=${result} engine=claudeAgent exit=0 checks=${checks.join(",")}`]]);
    expect(rig.order.filter(path => path.endsWith("probe"))).toHaveLength(1 + checks.length + Number(!!retry));
  });
  it("Cancel at child close stops before the first status check", async () => {
    const rig = fixture({ signedIn: [false, true] });
    await begin(rig);
    rig.api.mockClear();
    rig.child.emit("close", 0);
    const stopped = await rig.runner.stop({ sender: rig.sender, id: "session-1" });
    expect(rig.api).not.toHaveBeenCalled();
    expect(stopped).toEqual({ ok: true });
    expect(rig.closed()).toEqual({ id: "session-1", result: "stopped" });
  });
  it.each([[1, false], [1, true], [2, false], [2, true]])("Cancel during post-exit check %i stops before it answers %s and never confirms", async (check, authenticated) => {
    const rig = fixture({ signedIn: check === 1 ? [false, true] : [false, false, true] });
    await begin(rig);
    const pending = Promise.withResolvers();
    rig.child.emit("close", 0);
    if (check === 2) await flush();
    rig.api.mockReturnValueOnce(pending.promise);
    if (check === 2) await rig.fire(probeMs);
    else await flush();
    expect(rig.api).toHaveBeenLastCalledWith("/api/engine-signin-probe", { instanceId: "grok", signingIn: true });
    expect(rig.api.mock.results.at(-1).value).toBe(pending.promise);
    rig.api.mockClear();
    const stopped = rig.runner.stop({ sender: rig.sender, id: "session-1" });
    await flush();
    const beforeAnswer = rig.closed();
    pending.resolve({ status: 200, body: { authenticated } });
    await flush();
    await rig.fire(probeMs);
    expect(rig.api).not.toHaveBeenCalled();
    expect(beforeAnswer).toEqual({ id: "session-1", result: "stopped" });
    expect(await stopped).toEqual({ ok: true });
    expect(rig.sent).toEqual([{ channel: LOCAL_ENGINE_LOGIN_CHANNELS.data, payload: { id: "session-1", finishing: true } }, { channel: LOCAL_ENGINE_LOGIN_CHANNELS.closed, payload: beforeAnswer }]);
  });
  it.each([["Cancel", false], ["window close", false], ["Cancel", true], ["window close", true]])("%s aborts a pending real reply after headless or Terminal login, scoped = %s", async (action, scoped) => {
    const pending = Promise.withResolvers();
    const rig = fixture({ signedIn: [true], setupCheck: pending.promise,
      launchTerminal: async () => ({ ok: true, supervisor: { alive: () => false } }) });
    const input = { sender: rig.sender, instanceId: "grok", scoped };
    if (action === "Cancel") {
      expect(await rig.runner.start(input)).toEqual({ ok: true, id: "session-1" });
      rig.child.emit("close", 0);
      await flush();
    } else {
      expect(await rig.runner.openTerminal(input)).toMatchObject({ ok: true });
      await rig.fire(LOCAL_ENGINE_LOGIN_LIMITS.supervisorPollMs);
    }
    const [path, , options] = rig.api.mock.calls.at(-1);
    expect(path).toBe("/api/engine-setup-check");
    const stopped = action === "Cancel" ? rig.runner.stop({ sender: rig.sender, id: "session-1" }) : rig.sender.emit("destroyed");
    const aborted = options.signal?.aborted;
    pending.resolve({ status: 200, body: { result: "ready" } });
    await flush();
    expect(aborted).toBe(true);
    expect(await stopped).toEqual(action === "Cancel" ? { ok: true } : true);
    expect(rig.closed()).toEqual({ id: "session-1", result: "stopped" });
    expect(rig.runner.isOpen()).toBe(false);
  });
  it("a stop during a late login cancels the next check", async () => {
    const rig = fixture({ signedIn: [false, false, true] });
    await begin(rig);
    rig.child.emit("close", 0);
    await flush();
    const stopped = rig.runner.stop({ sender: rig.sender, id: "session-1" });
    await rig.fire(5000);
    expect(await stopped).toEqual({ ok: true });
    expect(rig.closed().result).toBe("stopped");
    expect(rig.order.filter(path => path.endsWith("probe"))).toHaveLength(2);
  });
  it("logs a negative result without the instance name or label", async () => {
    const rig = fixture({ reply: recipe({ driverKind: "grokAgent", label: "private" }) });
    await begin(rig);
    rig.child.emit("close", 1);
    await flush();
    expect(rig.closed()).toBeUndefined();
    await rig.fire(30000);
    expect(rig.log).toHaveBeenLastCalledWith("engine-signin end kind=headless result=not-finished engine=grokAgent exit=1 checks=out");
  });
  it("started signed out: a clean change needs a passing reply", async () => {
    const rig = fixture({ signedIn: [false, true] });
    await begin(rig);
    rig.child.emit("close", 0);
    await flush();
    expect(rig.closed()).toEqual({ id: "session-1", result: "signed-in" });
    expect(rig.api).toHaveBeenCalledWith("/api/engine-setup-check", { instanceId: "grok", signingIn: true }, { timeoutMs: 120_000, signal: expect.any(AbortSignal) });
  });
  it("a child that left with the probe still false is Not finished, so a port taken offers Terminal", async () => {
    const rig = fixture({ signedIn: [false] });
    await begin(rig);
    rig.child.emit("close", 1);
    await flush();
    expect(rig.closed()).toBeUndefined();
    await rig.fire(30000);
    expect(rig.closed().result).toBe("not-finished");
  });
  it("false to true shows Finishing and ends nothing; the child gets 30 seconds, then is ended and it is Signed in", async () => {
    const rig = fixture({ signedIn: [false, true] });
    await begin(rig);
    await rig.fire(probeMs);
    expect(rig.sent).toContainEqual({ channel: LOCAL_ENGINE_LOGIN_CHANNELS.data, payload: { id: "session-1", finishing: true } });
    expect(rig.killTree).not.toHaveBeenCalled();
    await rig.fire(finishMs);
    await flush();
    expect(rig.killTree).toHaveBeenCalled();
    expect(rig.closed().result).toBe("signed-in");
  });
  it("a change the login itself did not finish needs the real reply: a failed exit, a child Murage ended, a Terminal", async () => {
    const refused = { status: 200, body: { result: "signin" } };
    const failedExit = fixture({ signedIn: [false, true], setupCheck: refused });
    await begin(failedExit);
    failedExit.child.emit("close", 1);
    await flush();
    expect(failedExit.closed().result).toBe("not-finished");
    expect(failedExit.api.mock.calls.map(([path, body]) => [path, body])).not.toContainEqual(["/api/engine-signin-probe", { instanceId: "grok", signedIn: true }]);
    const ended = fixture({ signedIn: [false, true], setupCheck: refused });
    await begin(ended);
    await ended.fire(probeMs);
    await ended.fire(finishMs);
    await flush();
    expect(ended.closed().result).toBe("not-finished");
    const passed = fixture({ signedIn: [false, true] });
    await begin(passed);
    passed.child.emit("close", 1);
    await flush();
    expect(passed.closed().result).toBe("signed-in");
    expect(passed.api).toHaveBeenCalledWith("/api/engine-setup-check", { instanceId: "grok", signingIn: true }, { timeoutMs: 120_000, signal: expect.any(AbortSignal) });
  });
  it("Finishing and a child that leaves by itself is Signed in with no kill", async () => {
    const rig = fixture({ signedIn: [false, true] });
    await begin(rig);
    await rig.fire(probeMs);
    rig.child.emit("close", 0);
    await flush();
    expect(rig.closed().result).toBe("signed-in");
    expect(rig.killTree).not.toHaveBeenCalled();
  });
  it("started signed in: the flag is ignored, nothing ends on a probe", async () => {
    const rig = fixture({ signedIn: [true] });
    await begin(rig);
    await rig.fire(probeMs);
    await rig.fire(probeMs);
    expect(rig.sent).toEqual([]);
    expect(rig.killTree).not.toHaveBeenCalled();
    expect(rig.runner.isOpen()).toBe(true);
  });
  it("started signed in: on child exit, Signed in needs the one real reply to pass", async () => {
    const rig = fixture({ signedIn: [true] });
    await begin(rig);
    rig.child.emit("close", 0);
    await flush();
    expect(rig.api).toHaveBeenCalledWith("/api/engine-setup-check", { instanceId: "grok", signingIn: true }, { timeoutMs: 120_000, signal: expect.any(AbortSignal) });
    expect(rig.closed().result).toBe("signed-in");
  });
  it("started signed in: a plan limit keeps the line from the setup check", async () => {
    const rig = fixture({ signedIn: [true], setupCheck: { status: 200, body: { result: "limit", line: "You've hit your plan limit." } } });
    await begin(rig);
    rig.child.emit("close", 0);
    await flush();
    expect(rig.closed()).toEqual({ id: "session-1", result: "not-finished", message: "You've hit your plan limit." });
  });
  it("a probe that could not answer at the start counts as signed in, so a stale login proves nothing", async () => {
    const rig = fixture({ signedIn: [null, true], setupCheck: { status: 200, body: { result: "signin" } } });
    await begin(rig);
    rig.child.emit("close", 0);
    await flush();
    expect(rig.api).toHaveBeenCalledWith("/api/engine-setup-check", { instanceId: "grok", signingIn: true }, { timeoutMs: 120_000, signal: expect.any(AbortSignal) });
    expect(rig.closed().result).toBe("not-finished");
  });
  it("an engine whose probe cannot say at the end is decided by the real reply, not read as signed out", async () => {
    const rig = fixture({ signedIn: [false, null] });
    await begin(rig);
    rig.child.emit("close", 0);
    await flush();
    expect(rig.api).toHaveBeenCalledWith("/api/engine-setup-check", { instanceId: "grok", signingIn: true }, { timeoutMs: 120_000, signal: expect.any(AbortSignal) });
    expect(rig.closed().result).toBe("signed-in");
  });
  it("a finished sign-in tells the server, so an older rejection stops marking the engine signed out", async () => {
    const rig = fixture({ signedIn: [false, true] });
    await begin(rig);
    rig.child.emit("close", 0);
    await flush();
    expect(rig.api).toHaveBeenCalledWith("/api/engine-signin-probe", { instanceId: "grok", signedIn: true }, { signal: expect.any(AbortSignal) });
  });
  it("timeout always stops, even if a subsequent probe would change", async () => {
    const out = fixture({ signedIn: [false] });
    await begin(out);
    await out.fire(totalMs);
    await flush();
    expect(out.closed().result).toBe("timeout");
    const flipped = fixture({ signedIn: [false, true] });
    await begin(flipped);
    await flipped.fire(totalMs);
    await flush();
    expect(flipped.closed().result).toBe("timeout");
  });
  it("a timeout on a session that started signed in is a timeout", async () => {
    const rig = fixture({ signedIn: [true] });
    await begin(rig);
    await rig.fire(totalMs);
    await flush();
    expect(rig.closed().result).toBe("timeout");
  });
});

describe("stop and quit", () => {
  it("Windows Cancel stops only the current sign-in, even through a launcher", async () => {
    const alive = new Set([10, 11, 12, 13, 14, 15, 16, 17, 18]);
    const child = Object.assign(new EventEmitter(), { pid: 10, kill: () => { alive.delete(10); queueMicrotask(() => child.emit("close")); } });
    const row = (pid, ppid, exe, arg, start = pid) => ({ pid, ppid, start, mine: true, exe, argv: [exe, arg] });
    const native = {
      processes: () => [row(10, process.pid, "node.exe", "login"), row(11, 10, "codex.exe", "login"),
        row(12, 11, "browser.exe", "page"), row(13, 1, "codex.exe", "login"),
        row(14, 10, "codex.exe", "login", 5), row(15, 10, "codex.exe", "login"),
        row(16, 12, "helper.exe", "page"), row(17, 10, "cmd.exe", "/c"), row(18, 17, "codex.exe", "login")].filter(p => alive.has(p.pid)),
      processStart: pid => String((pid === 15 ? 19 : pid) * 1e7),
      terminateIfStart(pid, start) {
        if (start !== this.processStart(pid)) return "mismatch";
        setTimeout(() => alive.delete(pid), 10);
        return "terminated";
      },
      processPresence: pid => alive.has(pid) ? "present" : "absent",
    };
    const runner = createLocalEngineLogin({
      platform: "win32", native, spawn: () => child,
      killTree() { alive.delete(11); alive.delete(12); child.kill(); },
      api: async path => ({ status: 200, body: path.endsWith("recipe")
        ? recipe({ driverKind: "codex", argv: ["node.exe", "codex.js", "login"] }) : { authenticated: false } }),
    });
    const sender = { send() {} };
    const started = await runner.start({ sender, instanceId: "codex" });
    expect(await runner.stop({ sender, id: started.id })).toEqual({ ok: true });
    expect([...alive]).toEqual([12, 13, 14, 15, 16]);
  });

  it.each(["comet.exe", "chrome-login.exe", "rundll32.exe"])("Cancel leaves an unknown browser whole and does not call it gone (%s)", async exe => {
    const alive = new Set([4242, 4243, 4244, 4245]);
    const row = (pid, ppid, ...argv) => ({ pid, ppid, start: pid, mine: true, exe: argv[0], argv });
    const rig = fixture({ platform: "win32", native: {
      processes: () => [row(4243, 4242, "codex.exe", "login"), row(4244, 4243, exe, "https://example.com/login"), row(4245, 4244, "comet.exe", "--type=renderer")].filter(p => alive.has(p.pid)),
      processStart: pid => String(pid * 1e7),
      terminateIfStart: pid => { alive.delete(pid); return "terminated"; },
      processPresence: pid => alive.has(pid) ? "present" : "absent",
    } });
    await begin(rig);
    expect((await rig.runner.stop({ sender: rig.sender, id: "session-1" })).ok).toBe(false);
    expect([...alive]).toEqual([4242, 4244, 4245]);
  });

  it.each(["inspection", "identity", "program", "unknown browser", "denied", "unconfirmed", "timeout"])("Cancel cannot report success without a confirmed exit (%s)", async fault => {
    const native = {
      processes() {
        if (fault === "inspection") throw new Error("unavailable");
        return [{ pid: 4243, ppid: 4242, mine: true, start: 2, exe: fault === "program" ? null : "engine",
          argv: ["engine", ...(fault === "unknown browser" ? ["https://example.com/login"] : ["login", "--oauth"])] }];
      },
      processStart: pid => pid === 4242 ? "10000000" : fault === "identity" ? null : "20000000",
      terminateIfStart: () => fault === "denied" ? "unknown" : "terminated",
      processPresence: () => fault === "unconfirmed" ? "unknown" : "present",
    };
    const rig = fixture({ platform: "win32", native });
    await begin(rig);
    const reply = await rig.runner.stop({ sender: rig.sender, id: "session-1" });
    expect({ ok: reply.ok, result: rig.closed()?.result }).toEqual({ ok: false, result: "failed" });
  });

  it.each(["no exit", "kill error"])("a live launcher after escalation cannot report success (%s)", async fault => {
    const rig = fixture({ platform: "win32", native: { processStart: () => "10000000", processes: () => [] }, closeOnKill: false });
    rig.child.kill = () => {
      if (fault === "kill error") queueMicrotask(() => { if (rig.child.listenerCount("error")) rig.child.emit("error", new Error("failed")); });
      return false;
    };
    await begin(rig);
    const stop = rig.runner.stop({ sender: rig.sender, id: "session-1" });
    await rig.fire(LOCAL_ENGINE_LOGIN_LIMITS.killGraceMs);
    await rig.fire(LOCAL_ENGINE_LOGIN_LIMITS.killForceMs);
    expect((await stop).ok).toBe(false);
    expect(rig.closed()?.result).toBe("failed");
  });

  it("an unconfirmed stop blocks handoff to a second listener", async () => {
    const launchTerminal = vi.fn(async () => ({ ok: true, supervisor: { alive: () => true, stop: async () => {} } }));
    const rig = fixture({ platform: "win32", native: null, launchTerminal });
    await begin(rig);
    expect((await rig.runner.openTerminal({ sender: rig.sender, instanceId: "grok" })).ok).toBe(false);
    expect(launchTerminal).not.toHaveBeenCalled();
  });

  it("a failed terminal stop cannot report success", async () => {
    const rig = fixture({ launchTerminal: async () => ({ ok: true, supervisor: {
      alive: () => true, stop: async () => { throw new Error("unconfirmed"); },
    } }) });
    const opened = await rig.runner.openTerminal({ sender: rig.sender, instanceId: "grok" });
    expect(opened.ok).toBe(true);
    const reply = await rig.runner.stop({ sender: rig.sender, id: opened.id });
    expect({ ok: reply.ok, result: rig.closed()?.result }).toEqual({ ok: false, result: "failed" });
  });

  it.each(["launcher", "wrapper", "helper", "script"])("Cancel releases the login listener and leaves the browser open (%s)", async root => {
    const { spawn } = await import("node:child_process");
    const { connect } = await import("node:net");
    const { loadExclusionAddon } = await import("../server/engine-exclusion.ts");
    const folder = mkdtempDisposableSync(join(tmpdir(), "login-"));
    const file = join(folder.path, "fixture.cjs");
    const script = join(folder.path, process.platform === "win32" ? "chrome-login.cmd" : "chrome-login.sh");
    writeFileSync(script, process.platform === "win32" ? "@%*\r\n" : '"$@" && :\n');
    writeFileSync(join(folder.path, "xdg-open"), "", { mode: 0o755 });
    // A package launcher (or a helper that runs the login in a shell), its login worker, then the browser it opens with its own live socket.
    const browser = join(folder.path, process.platform === "win32" ? "chrome.exe" : "chrome");
    copyFileSync(process.execPath, browser);
    writeFileSync(file, `
      const fs = require("node:fs");
      const role = process.argv[2];
      fs.writeFileSync(__filename + role + ".json", JSON.stringify({ pid: process.pid, ppid: process.ppid, exe: process.execPath, argv: process.argv, start: Date.now(), mine: true }));
      // Both children must outlive a launcher kill, outside the Node fixture's Windows kill-on-close job.
      const { spawn } = require("node:child_process");
      const options = { stdio: "ignore", detached: process.platform === "win32", windowsHide: true };
      const start = (...args) => spawn(process.execPath, [__filename, ...args], options);
      const login = '"' + process.execPath + '" "' + __filename + '" ';
      if (role === "script") {
        const script = ${JSON.stringify(script)};
        if (process.platform === "win32") spawn('"' + script + '" ' + login + "worker login", { ...options, shell: true });
        else spawn("/bin/bash", [script, process.execPath, __filename, "worker", "login"], options);
      }
      else if (role === "helper") spawn(login + "worker login && " + login + "status", { ...options, shell: true });
      else if (role === "wrapper") start("launcher", "login");
      else if (role === "launcher") start("worker", "login");
      else {
        if (role === "worker") spawn(${JSON.stringify(browser)}, [__filename, "browser"], { ...options, detached: process.platform !== "linux" });
        const server = require("node:net").createServer(socket => socket.end());
        server.listen(0, "127.0.0.1", () => fs.writeFileSync(__filename + role, String(server.address().port)));
      }
      setInterval(() => { if (!fs.existsSync(__filename)) process.exit(); }, 100);
      setTimeout(() => process.exit(), 30000);
    `);
    const open = role => new Promise(resolve => {
      let port;
      try { port = Number(readFileSync(file + role, "utf8")); } catch { return resolve(false); }
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => resolve(false));
    });
    const { builtAddonPath, useRealExclusion } = await import("../server/testing/engine-exclusion-fake.ts");
    const addon = process.env.MURAGE_TEST_NATIVE_ADDON || builtAddonPath();
    const restore = addon && useRealExclusion(addon);
    const addonApi = addon ? loadExclusionAddon() : {
      processes: () => [root, ...(root === "wrapper" ? ["launcher"] : []), "worker", "browser"]
        .map(role => JSON.parse(readFileSync(file + role + ".json", "utf8")))
        .filter(row => { try { return process.kill(row.pid, 0); } catch { return false; } }),
    };
    // Let a killed parent leave the process table before the next ancestry check.
    const native = Object.create(addonApi, { processes: { value() {
      if (root === "wrapper") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
      return addonApi.processes();
    } } });
    const sender = { send() {} };
    const killTree = vi.fn((child, signal) => process.kill(-child.pid, signal));
    const runner = createLocalEngineLogin({
      native, spawn, killTree,
      api: async path => ({ status: 200, body: path.endsWith("recipe")
        ? recipe({ driverKind: "codex", argv: [process.execPath, file, root, "login"], env: { PATH: folder.path, DISPLAY: ":0", ...(process.platform === "win32" && { ComSpec: process.env.ComSpec, SystemRoot: process.env.SystemRoot }) } })
        : { authenticated: false } }),
    });
    try {
      const started = await runner.start({ sender, instanceId: "codex" });
      expect(started.ok).toBe(true);
      await expect.poll(async () => await open("worker") && await open("browser"), { timeout: root === "helper" ? 10_000 : 1_000 }).toBe(true);
      const identity = role => JSON.parse(readFileSync(file + role + ".json", "utf8"));
      expect(identity("browser").ppid).toBe(identity("worker").pid);
      expect(identity("browser").exe).not.toBe(identity("worker").exe);
      if (root === "helper" || root === "script") expect(identity("worker").ppid).not.toBe(identity(root).pid);
      else expect(identity("worker").ppid).toBe(identity("launcher").pid);
      const reply = await runner.stop({ sender, id: started.id });
      expect({ listener: await open("worker"), browser: await open("browser"), wholeTree: killTree.mock.calls.length > 0 })
        .toEqual({ listener: false, browser: true, wholeTree: process.platform === "darwin" });
      expect(reply.ok).toBe(true);
    } finally {
      await runner.shutdown(); restore?.();
      rmSync(file, { force: true }); // the browser stand-in leaves when its script is gone, and Windows keeps a running program's file
      await expect.poll(() => { try { folder.remove(); return true; } catch { return false; } }, { timeout: 5_000 }).toBe(true);
    }
  });

  it("stop ends the tree and says stopped; another sender cannot", async () => {
    const rig = fixture();
    await begin(rig);
    expect(await rig.runner.stop({ sender: new EventEmitter(), id: "session-1" })).toMatchObject({ ok: false });
    expect(await rig.runner.stop({ sender: rig.sender, id: "session-1" })).toEqual({ ok: true });
    expect(rig.killTree).toHaveBeenCalled();
    expect(rig.closed().result).toBe("stopped");
  });
  it("a window that goes away stops the sign-in", async () => {
    const rig = fixture();
    await begin(rig);
    rig.sender.emit("destroyed");
    await flush();
    expect(rig.killTree).toHaveBeenCalled();
  });
  it("quit ends what is open, awaits it, and refuses new starts", async () => {
    const rig = fixture();
    await begin(rig);
    await rig.runner.shutdown();
    expect(rig.killTree).toHaveBeenCalled();
    expect(await rig.runner.start({ sender: rig.sender, instanceId: "grok" })).toMatchObject({ ok: false, code: "closing" });
  });
  it("a child that cannot start refuses", async () => {
    const rig = fixture({ spawnThrows: true });
    expect(await rig.runner.start({ sender: rig.sender, instanceId: "grok" })).toMatchObject({ ok: false, code: "start-failed" });
    expect(rig.runner.isOpen()).toBe(false);
  });
});

describe("changing the way of signing in", () => {
  const attempt = "11111111-1111-4111-8111-111111111111";
  const cancels = rig => rig.api.mock.calls.filter(([, body]) => body?.cancelAttempt).map(([, body]) => body.cancelWaiting === true);
  const handoff = rig => rig.runner.stop({ sender: rig.sender, id: "session-1", handoff: true });
  it("is not a Cancel", async () => {
    const rig = fixture({ reply: recipe({ attempt }) });
    await begin(rig);
    expect(await handoff(rig)).toEqual({ ok: true });
    await begin(rig);
    expect(rig.spawn).toHaveBeenCalledTimes(2);
    expect(cancels(rig)).toEqual([]);
  });
  it.each(["Cancel while it stops", "Cancel before the next start", "window close before the next start", "quit before the next start", "Cancel during the next start"])("%s still ends the waiting message", async when => {
    let ids = 0;
    const rig = fixture({ reply: recipe({ attempt }), closeOnKill: when !== "Cancel while it stops", newId: () => `session-${++ids}` });
    await begin(rig);
    const moving = handoff(rig);
    if (when === "Cancel while it stops") {
      const stopped = rig.runner.stop({ sender: rig.sender, id: "session-1" });
      rig.child.emit("close", null);
      expect(await stopped).toEqual({ ok: true });
    }
    await moving;
    if (when === "Cancel before the next start") expect(await rig.runner.stop({ sender: rig.sender, id: "session-1" })).toEqual({ ok: true });
    if (when.startsWith("window")) rig.sender.emit("destroyed");
    if (when.startsWith("quit")) await rig.runner.shutdown();
    if (when === "Cancel during the next start") {
      const next = rig.runner.start({ sender: rig.sender, instanceId: "grok" });
      expect(await rig.runner.stop({ sender: rig.sender, id: "session-1" })).toEqual({ ok: true });
      expect((await next).ok).toBe(false);
      expect(rig.spawn).toHaveBeenCalledTimes(1);
    }
    await flush();
    expect(cancels(rig)).toEqual([true]);
    expect(rig.runner.isOpen()).toBe(false);
  });
  const changed = async (second, over = {}) => {
    let ids = 0;
    const rig = fixture({ reply: recipe({ attempt }), newId: () => `session-${++ids}`, launchTerminal: async () => ({ ok: false, code: "no-terminal" }), ...over });
    await begin(rig);
    await handoff(rig);
    if (second === "window") expect(await rig.runner.openTerminal({ sender: rig.sender, instanceId: "grok" })).toMatchObject({ ok: false, code: "no-terminal" });
    else {
      // The spawn error of a missing program arrives after start answered.
      expect((await rig.runner.start({ sender: rig.sender, instanceId: "grok" })).ok).toBe(true);
      rig.child.pid = undefined;
      rig.child.emit("error", new Error("ENOENT"));
      await flush();
      expect(rig.closed()).toMatchObject({ id: "session-2", result: "failed" });
    }
    expect(cancels(rig)).toEqual([]);
    return rig;
  };
  const endings = {
    Close: rig => rig.runner.stop({ sender: rig.sender, id: "session-1" }),
    "window close": rig => rig.sender.emit("destroyed"),
    quit: rig => rig.runner.shutdown(),
  };
  it.each(["window", "program"].flatMap(second => Object.keys(endings).map(how => [second, how])))("the other %s does not start, then %s ends the waiting message", async (second, how) => {
    const rig = await changed(second);
    await endings[how](rig);
    await endings[how](rig);
    await flush();
    expect(cancels(rig)).toEqual([true]);
  });
  it("a sign-in for another engine in between leaves that Close its own message", async () => {
    const rig = await changed("window");
    const other = Object.assign(new EventEmitter(), { send() {} });
    expect((await rig.runner.start({ sender: other, instanceId: "codex" })).ok).toBe(true);
    expect(await rig.runner.stop({ sender: rig.sender, id: "session-1" })).toEqual({ ok: true });
    expect(rig.api.mock.calls.filter(([, body]) => body?.cancelAttempt).map(([, body]) => body)).toEqual([{ instanceId: "grok", cancelAttempt: attempt, cancelWaiting: true }]);
    expect(rig.runner.isOpen()).toBe(true);
  });
  it("Cancel ends the waiting message even when the program will not stop", async () => {
    const rig = fixture({ reply: recipe({ attempt }), closeOnKill: false });
    rig.child.kill = () => {};
    await begin(rig);
    const stopping = rig.runner.stop({ sender: rig.sender, id: "session-1" });
    await flush();
    await rig.fire(LOCAL_ENGINE_LOGIN_LIMITS.killGraceMs);
    await rig.fire(LOCAL_ENGINE_LOGIN_LIMITS.killForceMs);
    expect(await stopping).toMatchObject({ ok: false, code: "stop-failed" });
    expect(cancels(rig)).toEqual([true]);
  });
  it("another way whose first program will not stop: Close still ends the waiting message", async () => {
    const rig = fixture({ reply: recipe({ attempt }), closeOnKill: false });
    rig.child.kill = () => {};
    await begin(rig);
    const moving = handoff(rig);
    await flush();
    await rig.fire(LOCAL_ENGINE_LOGIN_LIMITS.killGraceMs);
    await rig.fire(LOCAL_ENGINE_LOGIN_LIMITS.killForceMs);
    expect(await moving).toMatchObject({ ok: false, code: "stop-failed" });
    expect(cancels(rig)).toEqual([]);
    expect(await rig.runner.stop({ sender: rig.sender, id: "session-1" })).toEqual({ ok: true });
    expect(cancels(rig)).toEqual([true]);
  });
});

describe("Terminal", () => {
  const supervisor = (alive = true) => ({ alive: () => alive, stop: vi.fn(async () => {}) });
  it("from a running sign-in: the child is stopped and awaited before the launch, and that session closes with no word", async () => {
    const launch = vi.fn(async () => ({ ok: true, supervisor: supervisor() }));
    const rig = fixture({ launchTerminal: launch });
    await begin(rig);
    const reply = await rig.runner.openTerminal({ sender: rig.sender, instanceId: "grok" });
    expect(reply).toEqual({ ok: true, id: "session-1" });
    expect(rig.order.indexOf("kill-SIGTERM")).toBeGreaterThan(-1);
    expect(rig.killTree.mock.invocationCallOrder[0]).toBeLessThan(launch.mock.invocationCallOrder[0]);
    expect(rig.closed()).toBeUndefined();
  });
  it("from an ended sign-in of the same dialog it starts clean", async () => {
    const launch = vi.fn(async () => ({ ok: true, supervisor: supervisor() }));
    const rig = fixture({ launchTerminal: launch });
    await begin(rig);
    rig.child.emit("close", 1);
    await flush();
    await rig.fire(30000);
    expect((await rig.runner.openTerminal({ sender: rig.sender, instanceId: "grok" })).ok).toBe(true);
    expect(launch).toHaveBeenCalledTimes(1);
  });
  it("another engine's sign-in stays busy", async () => {
    const launch = vi.fn();
    const rig = fixture({ launchTerminal: launch });
    await begin(rig);
    expect(await rig.runner.openTerminal({ sender: rig.sender, instanceId: "codex" })).toMatchObject({ ok: false, code: "busy" });
    expect(launch).not.toHaveBeenCalled();
    expect(rig.killTree).not.toHaveBeenCalled();
  });
  it("quit during a launch waits for it and stops what it opened", async () => {
    const opened = supervisor();
    let land;
    const launch = vi.fn(() => new Promise((resolve) => { land = resolve; }));
    const rig = fixture({ launchTerminal: launch });
    const pressed = rig.runner.openTerminal({ sender: rig.sender, instanceId: "grok" });
    await flush();
    let quit = false;
    const quitting = rig.runner.shutdown().then(() => { quit = true; });
    await flush();
    expect(quit).toBe(false);
    land({ ok: true, supervisor: opened });
    await quitting;
    expect(opened.stop).toHaveBeenCalled();
    expect(await pressed).toMatchObject({ ok: false, code: "not-open" });
  });
  it("a supervisor that ended and a probe that flipped is Signed in", async () => {
    let alive = true;
    const rig = fixture({ signedIn: [false, true], launchTerminal: async () => ({ ok: true, supervisor: { alive: () => alive, stop: async () => {} } }) });
    await rig.runner.openTerminal({ sender: rig.sender, instanceId: "grok" });
    alive = false;
    await rig.fire(LOCAL_ENGINE_LOGIN_LIMITS.supervisorPollMs);
    await flush();
    expect(rig.closed().result).toBe("signed-in");
  });
  it("the setup terminal path takes the same road and reports a window it could not open", async () => {
    const rig = fixture({ launchTerminal: async () => ({ ok: false, code: "failed" }) });
    expect(await rig.runner.openRecipeTerminal({ instanceId: "grok" })).toBe(false);
    expect(rig.runner.isOpen()).toBe(false);
  });
});

describe("the channels", () => {
  it("answers the main frame alone", async () => {
    const handlers = new Map();
    const runner = { preview: vi.fn(async () => "previewed"), start: vi.fn(), stop: vi.fn(), openTerminal: vi.fn() };
    registerLocalEngineLoginIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, runner });
    const mainFrame = {};
    const event = { sender: { mainFrame }, senderFrame: mainFrame };
    expect(await handlers.get(LOCAL_ENGINE_LOGIN_CHANNELS.preview)(event, { instanceId: "grok" })).toBe("previewed");
    expect(await handlers.get(LOCAL_ENGINE_LOGIN_CHANNELS.preview)({ sender: { mainFrame }, senderFrame: {} }, { instanceId: "grok" })).toMatchObject({ ok: false, code: "bad-request" });
  });
});

it("a fresh login confirms its real reply once", async () => {
  const rig = fixture({ signedIn: [false, true], setupCheck: { status: 200, body: { result: "ready", replyProof: "fixture" } } });
  await rig.runner.start({ sender: rig.sender, instanceId: "grok" });
  rig.child.emit("close", 0);
  await flush();
  expect(rig.closed().result).toBe("signed-in");
  expect(rig.api.mock.calls.filter(([, body]) => body.signedIn).map(([, body]) => body.replyProof)).toEqual(["fixture"]);
});

it("a card login leaves confirmation to the scoped callback", async () => {
  const rig = fixture({ signedIn: [false, true] });
  await rig.runner.start({ sender: rig.sender, instanceId: "grok", scoped: true });
  rig.child.emit("close", 0);
  await flush();
  expect(rig.closed()).toEqual({ id: "session-1", result: "signed-in", freshLogin: true });
  expect(rig.api.mock.calls.some(([, body]) => body.signedIn)).toBe(false);
});

it.each([["openTerminal", true], ["openTerminal", false], ["start", true]])("a scoped %s checks the reply without confirming a waiting send, already signed in = %s", async (method, initial) => {
  const rig = fixture({ signedIn: [initial, true], launchTerminal: async () => ({ ok: true, supervisor: { alive: () => false, stop: async () => {} } }) });
  const handlers = new Map();
  registerLocalEngineLoginIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, runner: rig.runner });
  const outcome = await handlers.get(LOCAL_ENGINE_LOGIN_CHANNELS[method])({ sender: rig.sender }, { instanceId: "claude", scoped: true });
  expect(outcome.ok).toBe(true);
  if (method === "start") rig.child.emit("close", 0);
  else await rig.fire(LOCAL_ENGINE_LOGIN_LIMITS.supervisorPollMs);
  await flush();
  expect(rig.closed().result).toBe("signed-in");
  expect(rig.closed().freshLogin).not.toBe(true);
  expect(rig.api.mock.calls.filter(([path]) => path === "/api/engine-setup-check")).toHaveLength(1);
  expect(rig.api.mock.calls.some(([, body]) => body.signedIn)).toBe(false);
});

it.each([{ PATH: "/empty" }, { PATH: "/empty", DISPLAY: ":0" }])("Linux without a browser offers Terminal immediately %j", async env => {
  const rig = fixture({ platform: "linux", reply: recipe({ env }) });
  const result = await rig.runner.start({ sender: rig.sender, instanceId: "grok" });
  expect(result).toMatchObject({ ok: false, code: "no-browser" });
  expect(rig.spawn).not.toHaveBeenCalled();
  expect(rig.runner.isOpen()).toBe(false);
});

it.each([["openTerminal", false], ["openTerminal", true], ["start", true]])("a card keeps its scope through IPC (%s, timeout %s)", async (method, timeout) => {
  const handlers = new Map();
  const rig = fixture({ signedIn: [timeout ? true : null], setupCheck: { status: 200, body: { result: "ready", replyProof: "fixture" } },
    launchTerminal: async () => ({ ok: true, supervisor: { alive: () => false } }) });
  registerLocalEngineLoginIpc({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, runner: rig.runner });
  if (timeout) rig.api.mockResolvedValueOnce({ status: 200, body: recipe() }).mockRejectedValueOnce(new Error("timeout"));
  await handlers.get(LOCAL_ENGINE_LOGIN_CHANNELS[method])({ sender: rig.sender }, { instanceId: "grok", scoped: true });
  if (method === "start") rig.child.emit("close", 0);
  else await rig.fire(LOCAL_ENGINE_LOGIN_LIMITS.supervisorPollMs);
  await flush();
  expect(rig.closed()).toMatchObject({ result: "signed-in", replyProof: "fixture", freshLogin: false });
  expect(rig.api.mock.calls.some(([, body]) => body.signedIn)).toBe(false);
});

it("Linux with a display and an executable opener starts the login", async () => {
  const dir = mkdtempDisposableSync(join(tmpdir(), "opener-"));
  try {
    writeFileSync(join(dir.path, "xdg-open"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const path = dir.path.replace(/^[a-z]:/i, "").replaceAll("\\", "/");
    const rig = fixture({ platform: "linux", reply: recipe({ env: { PATH: path, DISPLAY: ":0" } }) });
    await begin(rig);
    expect(rig.spawn).toHaveBeenCalledOnce();
    await rig.runner.shutdown();
  } finally { dir.remove(); }
});

it.each(["start", "openTerminal"])("card %s checks a previous account without releasing a message", async method => {
  const rig = fixture({ signedIn: [true], launchTerminal: async () => ({ ok: true, supervisor: { alive: () => false, stop: async () => {} } }) });
  const handlers = new Map();
  registerLocalEngineLoginIpc({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, runner: rig.runner });
  await handlers.get(LOCAL_ENGINE_LOGIN_CHANNELS[method])({ sender: rig.sender }, { instanceId: "grok", scoped: true });
  if (method === "start") rig.child.emit("close", 0);
  else await rig.fire(2000);
  await flush();
  expect(rig.api.mock.calls.filter(([path]) => path.endsWith("setup-check"))).toHaveLength(1);
  expect(rig.api.mock.calls.some(([, body]) => body.signedIn)).toBe(false);
  expect(rig.closed()).toEqual({ id: "session-1", result: "signed-in", freshLogin: false });
});

it.each(["cancel", "destroy", "quit"])("%s during the final probe prevents later confirmation", async action => {
  const rig = fixture();
  await begin(rig);
  const pending = Promise.withResolvers();
  rig.api.mockReturnValueOnce(pending.promise);
  rig.child.emit("close", 0);
  await flush();
  if (action === "quit") void rig.runner.shutdown();
  else if (action === "destroy") rig.sender.emit("destroyed");
  else void rig.runner.stop({ sender: rig.sender, id: "session-1" });
  pending.resolve({ status: 200, body: { authenticated: true } });
  await flush();
  expect(rig.closed()?.result).toBe("stopped");
  expect(rig.api.mock.calls.some(([, body]) => body.signedIn)).toBe(false);
  expect(rig.runner.isOpen()).toBe(false);
});

it("checking announces the single real reply before it is sent", async () => {
  const rig = fixture({ signedIn: [true] });
  await begin(rig);
  rig.child.emit("close", 0);
  await flush();
  expect(rig.sent.map(entry => entry.payload.testing)).toContain(true);
  expect(rig.closed()?.result).toBe("signed-in");
});

it("a stalled final check cannot hold the window past half a minute", async () => {
  const rig = fixture();
  await begin(rig);
  rig.api.mockReturnValueOnce(new Promise(() => {}));
  rig.child.emit("close", 0);
  await flush();
  await rig.fire(30000);
  expect(rig.closed()?.result).toBe("not-finished");
  expect(rig.runner.isOpen()).toBe(false);
});

it("only admission of a waiting line reaches a general sign-in window", async () => {
  const rig = fixture();
  await begin(rig);
  rig.api.mockResolvedValueOnce({ status: 200, body: { authenticated: true } })
    .mockResolvedValueOnce({ status: 200, body: { result: "ready" } })
    .mockResolvedValueOnce({ status: 200, body: { authenticated: true, resumed: true } });
  rig.child.emit("close", 0);
  await flush();
  expect(rig.closed()).toEqual({ id: "session-1", result: "signed-in", resumed: true });
});

it("a real stand-in exits before its login becomes visible", async () => {
  const { spawn } = await import("node:child_process");
  const done = Promise.withResolvers();
  let exited = false, checks = 0;
  const runner = createLocalEngineLogin({ platform: "darwin",
    spawn(...args) {
      const child = spawn(...args);
      child.once("close", () => { exited = true; });
      return child;
    },
    killTree: (child, signal) => child.kill(signal),
    api: async path => path.endsWith("recipe")
      ? { status: 200, body: recipe({ argv: [process.execPath, "-e", "process.exit(0)"] }) }
      : path.endsWith("setup-check") ? { status: 200, body: { result: "ready" } }
      : { status: 200, body: { authenticated: exited && ++checks >= 2 } },
    limits: { probeMs: 100 },
  });
  const heard = [];
  const sender = { send: (channel, payload) => {
    heard.push(payload);
    if (channel === LOCAL_ENGINE_LOGIN_CHANNELS.closed) done.resolve();
  } };
  expect(await runner.start({ sender, instanceId: "grok" })).toMatchObject({ ok: true });
  await done.promise;
  expect(heard[0]).toMatchObject({ finishing: true });
  expect(heard.at(-1)).toMatchObject({ result: "signed-in" });
});

it("a closed browser with a nonzero exit still gives a late sign-in its check window", async () => {
  const rig = fixture({ signedIn: [false, false, true] });
  await begin(rig);
  rig.child.emit("close", 1);
  await flush();
  expect(rig.closed()).toBeUndefined();
  await rig.fire(5000);
  expect(rig.closed()?.result).toBe("signed-in");
  expect(rig.api).toHaveBeenCalledWith("/api/engine-setup-check", { instanceId: "grok", signingIn: true }, { timeoutMs: 120_000, signal: expect.any(AbortSignal) });
  expect(rig.api.mock.calls.some(([, body]) => body.signedIn)).toBe(false);
});

it.each(["stop", "deadline"])("stopping a pending general confirmation by %s aborts its request", async action => {
  const rig = fixture();
  await begin(rig);
  const pending = Promise.withResolvers();
  rig.api.mockResolvedValueOnce({ status: 200, body: { authenticated: true } })
    .mockResolvedValueOnce({ status: 200, body: { result: "ready" } }).mockReturnValueOnce(pending.promise);
  rig.child.emit("close", 0);
  await flush();
  const [, body, options] = rig.api.mock.calls.at(-1);
  expect(body.signedIn).toBe(true);
  if (action === "stop") await rig.runner.stop({ sender: rig.sender, id: "session-1" });
  else await rig.fire(30000);
  pending.resolve({ status: 200, body: { resumed: true } });
  await flush();
  expect(options?.signal?.aborted).toBe(true);
  expect(rig.closed()).toEqual({ id: "session-1", result: action === "stop" ? "stopped" : "not-finished" });
});

it.each(["ready", "signin"])("a slow scoped renewal waits for the real reply: %s", async result => {
  const pending = Promise.withResolvers();
  const rig = fixture({ signedIn: [true], setupCheck: pending.promise });
  await rig.runner.start({ sender: rig.sender, instanceId: "grok", scoped: true });
  rig.child.emit("close", 0);
  await flush();
  await rig.fire(30000);
  expect(rig.closed()).toBeUndefined();
  pending.resolve({ status: 200, body: { result } });
  await flush();
  expect(rig.closed()).toEqual({ id: "session-1", result: result === "ready" ? "signed-in" : "not-finished", ...(result === "ready" && { freshLogin: false }) });
  expect(rig.api.mock.calls.some(([, body]) => body.signedIn)).toBe(false);
});

it.each([true, false])("a fresh login cannot confirm a refused reply, scoped %s", async scoped => {
  const rig = fixture({ signedIn: [false, true], setupCheck: { status: 200, body: { result: "signin" } } });
  await rig.runner.start({ sender: rig.sender, instanceId: "grok", scoped });
  rig.child.emit("close", 0);
  await flush();
  expect(rig.closed()).toEqual({ id: "session-1", result: "not-finished" });
  expect(rig.api.mock.calls.some(([, body]) => body.signedIn)).toBe(false);
});
