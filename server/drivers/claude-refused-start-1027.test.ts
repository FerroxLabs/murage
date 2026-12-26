// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// What the server hears about a turn's engine (SendTurnInput.processStarting, told by the shared launcher procs.ts spawnCli): nothing for a turn
// refused before its engine starts, so nobody waits for the close of an engine that never was; and always before an engine runs, so no chat is
// freed beside a live one. A refusal is no stop proof: awaitTurnTeardown keeps answering unconfirmed (claude-turn-teardown.test.ts W12d).
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderInstance } from "../contracts.ts";
import { ensureDirs } from "../config.ts";
import { recordEvents } from "../testing/events.ts";
import { fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { CLAUDE_NO_ANSWER_SENTENCE } from "../../shared/engine-close-copy.ts";
import { CLAUDE_UPDATE_MESSAGE, ClaudeNoAnswer, ClaudeUpdateRequired, requireClaudeCliVersion, resetClaudeVersionGate } from "./claude-guards.ts";
import { ClaudeDriver, claudeOverlays } from "./claude.ts";
import { CliMountRelay } from "./cli-mount-relay.ts";
import { PiDriver } from "./pi.ts";

const stand = (name: string) => fileURLToPath(new URL(`../testing/${name}`, import.meta.url));
let instance: ProviderInstance | undefined, root = "", events: ReturnType<typeof recordEvents> | undefined;
const threadId = "refused-start";
/** The messages whose engine was told to be starting, in order; `atStart` runs inside that telling. */
let started: string[] = [], atStart: () => void = () => {};
const starting = (text: string) => ({ processStarting: () => { atStart(); started.push(text); return () => { started.splice(started.lastIndexOf(text), 1); }; } });
afterEach(async () => {
  started = []; atStart = () => {}; vi.restoreAllMocks(); events?.stop(); events = undefined;
  await instance?.dispose().catch(() => {}); instance = undefined; resetClaudeVersionGate(); if (root) await removeTempDir(root); root = "";
});
const cli = () => join(root, "claude"), bad = () => join(root, "bad"), asked = () => join(root, "asked");
/** The stand-in behind a starter: while `bad` is there its version check fails, after the seconds it holds. `build` reads as another program. */
function starter(build: string) {
  writeFileSync(cli(), `#!/bin/sh\n# ${build}\nif [ "$1" = --version ] && [ -e '${bad()}' ]; then echo asked >> '${asked()}'; sleep "$(cat '${bad()}')"; exit 1; fi\nexec '${process.execPath}' --no-warnings --experimental-strip-types '${stand("fake-claude-cli.ts")}' "$@"\n`);
  chmodSync(cli(), 0o755);
}
const breakCheck = (seconds = 0) => { writeFileSync(bad(), String(seconds)); starter(`broken-${seconds}`); };
const mend = () => { rmSync(bad(), { force: true }); starter("mended"); };
async function driver(environment: Record<string, string> = {}) {
  ensureDirs(); root = mkdtempSync(join(tmpdir(), "claude-refused-start-")); starter("first");
  instance = await ClaudeDriver.create({ instanceId: threadId, displayName: "Fixture", enabled: true, config: { cli: cli(), permissionMode: "bypassPermissions" },
    environment: { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: root, FAKE_CLAUDE_DUMP: join(root, "dump.json"), FAKE_CLAUDE_DUMP_EACH_TURN: "1", ...environment } });
  events = recordEvents(instance.adapter);
  return instance.adapter;
}
const turn = (text: string, more: Record<string, unknown> = {}) => fixtureMountTurn({ threadId, cwd: root, text, draftOnly: true, ...starting(text), ...more } as Parameters<typeof fixtureMountTurn>[0]);
const ending = (turnId?: string) => events!.until(event => event.type === "turn.completed" && (turnId === undefined || event.turnId === turnId));
const send = async (text: string) => ending((await instance!.adapter.sendTurn(turn(text))).turnId);
const enginePid = () => JSON.parse(readFileSync(join(root, "dump.json"), "utf8")).pid as number;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe.skipIf(process.platform === "win32")("a Claude turn refused before its engine starts", () => {
  it("starts nothing, and the next message is answered by an engine that was told first", async () => {
    const adapter = await driver(); breakCheck();
    const refused = await send("one");
    expect(refused).toMatchObject({ ok: false, stopReason: "update_required" }); expect(started).toEqual([]);
    expect(await adapter.awaitTurnTeardown!(threadId, refused.turnId)).toMatchObject({ closeConfirmed: false });
    mend();
    expect(await send("two")).toMatchObject({ ok: true }); expect(started).toEqual(["two"]);
  }, 30_000);

  it("starts nothing beside the chat's own resting engine, which the next message uses or replaces", async () => {
    await driver(); expect(await send("one")).toMatchObject({ ok: true }); const first = enginePid();
    breakCheck();
    expect(await send("two")).toMatchObject({ ok: false, stopReason: "update_required" }); expect(started).toEqual(["one"]);
    mend(); expect(await send("three")).toMatchObject({ ok: true });
    if (enginePid() !== first) await expect.poll(() => alive(first), { timeout: 5_000 }).toBe(false);
  }, 30_000);

  it("starts nothing beside an older engine of the chat that is still closing, and the next message's engine starts only after that close", async () => {
    const gate = join(tmpdir(), `refused-start-gate-${process.pid}`); rmSync(gate, { force: true });
    try {
      const adapter = await driver({ FAKE_CLAUDE_SIGTERM_DELAY_MS: "1", FAKE_CLAUDE_SIGTERM_GATE: gate });
      expect(await send("one")).toMatchObject({ ok: true }); const older = enginePid();
      breakCheck();
      const closing = adapter.interruptTurn(threadId).catch(() => {});
      await vi.waitFor(() => expect(existsSync(`${gate}.seen`)).toBe(true), { timeout: 5_000 });
      const refused = await send("two");
      expect(refused).toMatchObject({ ok: false, stopReason: "update_required" });
      expect(alive(older)).toBe(true); expect(started).toEqual(["one"]);
      mend(); let beside: boolean | undefined; atStart = () => { beside = alive(older); };
      const next = send("three"); await new Promise(resolve => setTimeout(resolve, 300)); expect(started).toEqual(["one"]);
      writeFileSync(gate, ""); expect(await next).toMatchObject({ ok: true }); expect(started).toEqual(["one", "three"]); expect(beside).toBe(false); await closing;
    } finally { rmSync(gate, { force: true }); rmSync(`${gate}.seen`, { force: true }); }
  }, 30_000);

  it("replaces a resting engine without connectors only once that engine is gone", async () => {
    const gate = join(tmpdir(), `replaced-engine-gate-${process.pid}`); rmSync(gate, { force: true });
    try {
      const adapter = await driver({ FAKE_CLAUDE_SIGTERM_DELAY_MS: "1", FAKE_CLAUDE_SIGTERM_GATE: gate });
      expect(await send("one")).toMatchObject({ ok: true }); const older = enginePid();
      // another system text is another start contract, as a changed setting is: the resting engine cannot take this message
      let beside: boolean | undefined; atStart = () => { beside = alive(older); };
      const next = adapter.sendTurn(turn("two", { system: "changed settings" }));
      await new Promise(resolve => setTimeout(resolve, 1_000)); expect(alive(older)).toBe(true); expect(started).toEqual(["one"]);
      writeFileSync(gate, ""); expect(await ending((await next).turnId)).toMatchObject({ ok: true }); expect(started).toEqual(["one", "two"]); expect(beside).toBe(false);
    } finally { rmSync(gate, { force: true }); rmSync(`${gate}.seen`, { force: true }); }
  }, 30_000);

  it("starts nothing for a message beside a warm-up, and never tells a message of the warm-up's engine", async () => {
    const adapter = await driver(); expect(await send("one")).toMatchObject({ ok: true });
    await adapter.interruptTurn(threadId); breakCheck(1); rmSync(asked(), { force: true });
    const warming = adapter.prewarm!(threadId);
    await vi.waitFor(() => expect(existsSync(asked())).toBe(true), { timeout: 5_000 });
    expect(await send("two")).toMatchObject({ ok: false, stopReason: "update_required" }); expect(started).toEqual(["one"]);
    expect(await warming).toBe(false);
    mend(); expect(await send("three")).toMatchObject({ ok: true });
  }, 30_000);

  it("leaves a Stop during the check to the Stop's own proof", async () => {
    const adapter = await driver(); breakCheck(1);
    const sending = adapter.sendTurn(turn("one"));
    await vi.waitFor(() => expect(existsSync(asked())).toBe(true), { timeout: 5_000 });
    expect(await adapter.interruptTurn(threadId)).toEqual({ closeConfirmed: true });
    const ended = await ending((await sending).turnId);
    expect(ended).toMatchObject({ ok: true, stopReason: "cancelled" }); expect(started).toEqual([]);
    expect(await adapter.awaitTurnTeardown!(threadId, ended.turnId)).toEqual({ closeConfirmed: true });
  }, 30_000);

  it("starts nothing when the engine is closed during the check", async () => {
    const adapter = await driver(); breakCheck(1);
    const sending = adapter.sendTurn(turn("one")).catch(() => {});
    await vi.waitFor(() => expect(existsSync(asked())).toBe(true), { timeout: 5_000 });
    const closed = instance!.dispose();
    expect(await ending()).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    await closed; await sending; expect(started).toEqual([]);
  }, 30_000);

  it("is told before an engine runs, however early that ends", async () => {
    await driver({ FAKE_CLAUDE_MODE: "exit-early" });
    expect(await send("one")).toMatchObject({ ok: false }); expect(started).toEqual(["one"]);
  }, 30_000);

  it("starts no engine when the turn's own tool servers cannot start", async () => {
    await driver(); const create = vi.spyOn(CliMountRelay, "create").mockRejectedValue(new ClaudeUpdateRequired("fixture"));
    const ended = await ending((await instance!.adapter.sendTurn(turn("one", { draftOnly: undefined, integrations: { agents: { command: process.execPath, args: [stand("fake-idle-mcp.mjs")], env: {} } } }))).turnId);
    expect(create).toHaveBeenCalled(); expect(ended).toMatchObject({ ok: false, stopReason: "update_required" }); expect(started).toEqual([]);
  }, 30_000);

  it("starts no engine when the turn is refused after its tool servers are up, and leaves no engine to wait for", async () => {
    const adapter = await driver(), create = CliMountRelay.create.bind(CliMountRelay); let up = 0;
    const servers = { draftOnly: undefined, integrations: { agents: { command: process.execPath, args: [stand("fake-idle-mcp.mjs")], env: {} } } };
    vi.spyOn(CliMountRelay, "create").mockImplementationOnce(async (...args) => { const relay = await create(...args); up++; return relay; });
    // the last thing before the start: writing the launch's private settings file
    vi.spyOn(claudeOverlays, "acquire").mockImplementationOnce(() => { throw new ClaudeUpdateRequired("fixture"); });
    const refused = await ending((await adapter.sendTurn(turn("one", servers))).turnId);
    expect(refused).toMatchObject({ ok: false }); expect(adapter.turnChildTracked!(threadId, refused.turnId!)).toBe(false);
    expect(up).toBe(1); expect(started).toEqual([]); expect(existsSync(join(root, "dump.json"))).toBe(false);
    expect(await send("two")).toMatchObject({ ok: true }); expect(started).toEqual(["two"]);
  }, 30_000);

  it("starts nothing when the closing debt cannot be written, and the next message is answered", async () => {
    await driver(); atStart = () => { throw new Error("disk full"); };
    await expect(instance!.adapter.sendTurn(turn("one"))).rejects.toThrow("disk full"); expect(started).toEqual([]); expect(existsSync(join(root, "dump.json"))).toBe(false);
    atStart = () => {}; expect(await send("two")).toMatchObject({ ok: true }); expect(started).toEqual(["two"]);
  }, 30_000);

  it("a version check with no answer in time says so, offers no update, and the next message asks again", async () => {
    await driver();
    vi.spyOn(await import("./claude-guards.ts"), "requireClaudeCliVersion").mockRejectedValueOnce(new ClaudeNoAnswer());
    expect(await send("one")).toMatchObject({ ok: false, stopReason: "no_answer" });
    const said = events!.events.find(event => event.type === "runtime.error");
    expect(said).toMatchObject({ message: "Claude Code didn't answer in time. Send your message again." }); expect(said).not.toHaveProperty("claudeUpdate"); expect(said).not.toHaveProperty("setup");
    expect(await send("two")).toMatchObject({ ok: true });
  }, 30_000);
});

it.skipIf(process.platform === "win32")("a Pi turn refused for its model starts nothing; one that runs is told before", async () => {
  ensureDirs(); root = mkdtempSync(join(tmpdir(), "pi-refused-start-")); chmodSync(stand("fake-pi-cli.ts"), 0o755);
  instance = await PiDriver.create({ instanceId: threadId, displayName: "Fixture", enabled: true, config: { cli: stand("fake-pi-cli.ts"), fullAuto: true }, environment: { HOME: root } });
  events = recordEvents(instance.adapter);
  const run = async (model?: string) => ending((await instance!.adapter.sendTurn({ threadId, cwd: root, text: "one", ...starting(model ?? "own"), ...(model ? { model } : {}) })).turnId);
  expect(await run("bare")).toMatchObject({ ok: false }); expect(started).toEqual([]);
  expect(await run()).toMatchObject({ ok: true }); expect(started).toEqual(["own"]);
}, 30_000);

describe("the remembered answer of the version check", () => {
  type Run = NonNullable<Parameters<typeof requireClaudeCliVersion>[3]>;
  /** Each check takes the next answer; the last one stays. */
  const answers = (...given: Array<string | Error>) => vi.fn((_cli: string, _args: string[], _opts: unknown, done: (error: Error | null, out: string) => void) => {
    const answer = given.length > 1 ? given.shift()! : given[0]!; queueMicrotask(() => typeof answer === "string" ? done(null, answer) : done(answer, ""));
  });
  const check = (run: ReturnType<typeof answers>) => requireClaudeCliVersion(process.execPath, process.env, undefined, run as unknown as Run);
  const timedOut = () => Object.assign(new Error("Probe timed out"), { killed: true });

  it("a check that ran out of time is asked again by the next message", async () => {
    const run = answers(timedOut(), "2.1.295 (Claude Code)");
    await expect(check(run)).rejects.toMatchObject({ code: "no_answer", message: CLAUDE_NO_ANSWER_SENTENCE });
    await expect(check(run)).resolves.toBeUndefined(); expect(run).toHaveBeenCalledTimes(2);
  });
  it("two messages share the check that is running", async () => {
    const run = answers(timedOut());
    const both = [check(run), check(run)]; await Promise.allSettled(both); expect(run).toHaveBeenCalledTimes(1);
  });
  it.each([["a version read as too old", "2.0.1 (Claude Code)"], ["a check that failed", Object.assign(new Error("exit 1"), { code: 1, killed: false })],
    ["an answer that was too long", Object.assign(new Error("limit"), { killed: true, code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" })]])("%s stays remembered", async (_name, answer) => {
    const run = answers(answer, "2.1.295 (Claude Code)");
    await expect(check(run)).rejects.toMatchObject({ code: "update_required", message: CLAUDE_UPDATE_MESSAGE }); await expect(check(run)).rejects.toBeInstanceOf(ClaudeUpdateRequired);
    expect(run).toHaveBeenCalledTimes(1);
  });
  describe("after a good answer in this app run, with the program unchanged", () => {
    const GOOD = "2.1.295 (Claude Code)", HOURS = 60 * 60_000;
    /** A check answered only when the test says so. */
    const slow = () => { const open: Array<(error: Error | null, out: string) => void> = []; return { open, run: vi.fn((_cli: string, _args: string[], _opts: unknown, done: (error: Error | null, out: string) => void) => { open.push(done); }) }; };
    const settle = () => new Promise(resolve => setImmediate(resolve));
    afterEach(() => { vi.useRealTimers(); });
    const aged = async () => { vi.useFakeTimers({ toFake: ["Date"] }); await check(answers(GOOD)); vi.setSystemTime(Date.now() + 7 * HOURS); };
    it("no message waits for the check that refreshes it, and only one runs", async () => {
      await aged(); const { run, open } = slow();
      await check(run); await check(run); await settle(); expect(run).toHaveBeenCalledTimes(1);
      open[0]!(null, GOOD); await settle(); await check(run); expect(run).toHaveBeenCalledTimes(1);
    });
    it.each([["ran out of time", timedOut()], ["failed", Object.assign(new Error("exit 1"), { code: 1 })]])("a refresh that %s takes nothing away and is tried again", async (_name, error) => {
      await aged(); const { run, open } = slow();
      await check(run); await settle(); open[0]!(error, ""); await settle();
      await check(run); await settle(); expect(run).toHaveBeenCalledTimes(2);
    });
    it("a refresh that reads a too old version refuses the next message", async () => {
      await aged(); const { run, open } = slow();
      await check(run); await settle(); open[0]!(null, "2.0.1 (Claude Code)"); await settle();
      await expect(check(run)).rejects.toMatchObject({ code: "update_required", message: CLAUDE_UPDATE_MESSAGE });
    });
  });
});
