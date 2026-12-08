// A companion that is slow to start is waited for, and one that is dead says
// why. The sidecar is faked, but the control-port conversation, the readiness
// loop and the clock are real. Sean's first launch after an update: the child
// printed its banner, its control port was not up for several seconds, and the
// start was stopped after about 6 s because readiness was 40 quick probes.
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const CONTROL_PORT = Number(process.env.MURAGE_CONTROL_PORT_OVERRIDE) || 8811;
const FAKE_PID = 515151;
let child;
let killed;
let originHealthy = true;

const makeChild = () => Object.assign(new EventEmitter(), {
  pid: FAKE_PID,
  stdout: null,
  stderr: new EventEmitter(),
  postMessage() {},
  kill() { killed += 1; setImmediate(() => this.emit("exit", 0)); return true; },
});

vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: () => mkdtempSync(path.join(tmpdir(), "murage-companion-")), getAppPath: () => process.cwd() },
  utilityProcess: { fork: () => child },
}));
vi.mock("./companion-entry.mjs", () => ({ resolveCompanionEntry: () => ({ entry: "/fake/companion/index.js", execArgv: [] }) }));
vi.mock("./companion-origin-gateway.mjs", () => ({
  createCompanionOriginEndpoint: () => ({ socketPath: "/fake/companion.sock" }),
  cleanupCompanionOriginEndpoint: () => {},
  companionOriginHealth: async () => originHealthy,
}));

const { startCompanion, stopCompanion } = await import("./companion.mjs");

let control = null;
const listenAfter = (ms) => new Promise((resolve) => {
  setTimeout(() => {
    control = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ pid: FAKE_PID, port: 8810, devices: [], connectedDeviceIds: [], pairing: null }));
    });
    control.listen(CONTROL_PORT, "127.0.0.1", resolve);
  }, ms);
});

afterEach(async () => {
  await stopCompanion().catch(() => {});
  if (control) await new Promise((r) => control.close(r));
  control = null;
});

const options = { resourcesPath: "/fake/resources", harnessPort: 8799, companionToken: "t".repeat(64) };

describe("companion readiness under a loaded boot", () => {
  it("waits for a control port that comes up after 9 s", async () => {
    child = makeChild(); killed = 0;
    const listening = listenAfter(9_000);
    const state = await startCompanion(options);
    await listening;
    expect(state.error ?? null).toBeNull();
    expect(state.enabled).toBe(true);
    expect(killed).toBe(0);
  }, 30_000);

  it("a dead child reports its exit code and last output line", async () => {
    child = makeChild(); killed = 0;
    const started = startCompanion(options);
    setTimeout(() => {
      child.stderr.emit("data", "listen EADDRINUSE: address already in use :::8810\n");
      child.emit("exit", 1);
    }, 300);
    const state = await started;
    expect(state.enabled).toBe(false);
    expect(state.error).toContain("exited with code 1");
    expect(state.error).toContain("EADDRINUSE");
  }, 15_000);

  it("a child that never answers is stopped at the given budget and names what was missing", async () => {
    child = makeChild(); killed = 0;
    const started = Date.now();
    const state = await startCompanion({ ...options, readyTimeoutMs: 2_000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    expect(state.enabled).toBe(false);
    expect(state.error).toContain("did not come up in time");
    expect(state.error).toContain("control port was not answering");
    expect(state.error).toContain("2s");
    expect(killed).toBe(1);
  }, 15_000);

  it("a control port that answers while the private origin does not names the origin", async () => {
    child = makeChild(); killed = 0; originHealthy = false;
    await listenAfter(0);
    try {
      const state = await startCompanion({ ...options, readyTimeoutMs: 1_500 });
      expect(state.enabled).toBe(false);
      expect(state.error).toContain("private origin was not answering health checks");
      expect(killed).toBe(1);
    } finally { originHealthy = true; }
  }, 15_000);
});
