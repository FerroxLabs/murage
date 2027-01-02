import { withClaudeFixtureCwd } from "../testing/claude-s2-wire-receipt.ts";
import { assertConsumingMountAdmission } from "./mcp-mounts.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
// DRV / D8: idle Claude children are held by the adaptive warm pool (no fixed
// cap), active children excluded, browser capabilities scoped to turns.
// Uses the existing scripted CLI and Vitest's disposable home, no live engine.
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureDirs } from "../config.ts";
import type { ProviderInstance, SendTurnInput } from "../contracts.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { ClaudeDriver } from "./claude.ts";
import { fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { claudeMountConfiguration } from "../testing/claude-mount-configuration.ts";
import { createTurnCredentialStore } from "./turn-credentials.ts";
import { setWarmS2rSource } from "./warm-s2r-flag.ts";
// S04: mounted reuse is the warm.s2r flag (MAIN flips it); these suites exercise the reuse path, so it is ON here.
setWarmS2rSource(() => ({ warmS2r: true }));

// Explicit receipt injection for the scripted executable's identity I/O
// edge; native qualification and environment handling remain production code.
vi.mock("./claude-s2-qualification.ts", async original => {
  const actual = await original<typeof import("./claude-s2-qualification.ts")>();
  const { withClaudeWireReceipt } = await import("../testing/claude-s2-wire-receipt.ts");
  return withClaudeWireReceipt(actual);
});

const cli = fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url));
const instances: Array<{ instance: ProviderInstance; recorder: EventRecorder }> = [];
const pids = new Set<number>();
let scratch: string;
beforeEach(() => {
  ensureDirs(); chmodSync(cli, 0o755);
  scratch = mkdtempSync(join(tmpdir(), "drv-claude-idle-"));
  vi.stubEnv("FAKE_CLAUDE_MODE", "happy");
  vi.stubEnv("MURAGE_CLAUDE_SESSION_IDLE_MS", "600000");
});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; } };
afterEach(async () => {
  for (const { instance, recorder } of instances.splice(0)) { recorder.stop(); await instance.dispose(); }
  try { for (const pid of pids) await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false); }
  finally { pids.clear(); vi.unstubAllEnvs(); await removeTempDir(scratch); }
});
async function create() {
  const instance = await ClaudeDriver.create({ instanceId: `drv-${instances.length}`, displayName: "Fixture Claude", enabled: true, environment: {}, config: { cli, permissionMode: "acceptEdits" } });
  withClaudeFixtureCwd(instance.adapter);
  const owner = { instance, recorder: recordEvents(instance.adapter), admissionChecked: false };
  instances.push(owner);
  return owner;
}
type Owner = Awaited<ReturnType<typeof create>>;
type Dump = { pid: number; argv: string[]; mcpConfig: { mcpServers: { browser: { env: Record<string, string> } } } | null; credFile: { path: string; content: Record<string, Record<string, string>> } | null };
async function turn(owner: Owner, threadId: string, extra: Partial<SendTurnInput> = {}) {
  const dumpPath = join(scratch, `${threadId}.json`);
  vi.stubEnv("FAKE_CLAUDE_DUMP", dumpPath);
  // red-at-4df086541; design 397: the implicit permission mount is an
  // external mount too. Keep all real PID/pool controls on tool-less turns.
  if (!owner.admissionChecked) {
    expect(() => assertConsumingMountAdmission(fixtureMountTurn({ threadId, text: "Fixture turn", ...extra }), "external", true)).toThrow("MEMORY_CONTEXT_REVOKED");
    expect(owner.recorder.events).toEqual([]); expect(existsSync(dumpPath)).toBe(false);
    expect(owner.instance.adapter.hasSession(threadId)).toBe(false);
    owner.admissionChecked = true;
  }
  const sent = await owner.instance.adapter.sendTurn(fixtureMountTurn({ cwd: fixtureBotFolder(), threadId, text: "Fixture turn", ...extra, draftOnly: true }));
  await owner.recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId);
  const dump = JSON.parse(readFileSync(dumpPath, "utf8")) as Dump;
  pids.add(dump.pid);
  const started = owner.recorder.events.findLast(event => event.type === "session.started" && event.threadId === threadId) as { sessionId: string };
  return { ...dump, sessionId: started.sessionId };
}

it("every chat keeps its own engine: three chats on two instances, each one's next message runs on the engine that answered it", async () => {
  vi.stubEnv("MURAGE_WARM_POOL_BUDGET_MB", "100000"); vi.stubEnv("MURAGE_WARM_POOL_MIN_FREE_MB", "0");
  const one = await create(), two = await create();
  const first = [await turn(one, "drv-a"), await turn(two, "drv-b"), await turn(two, "drv-c")];
  const next = [await turn(one, "drv-a", { resumeCursor: first[0]!.sessionId }), await turn(two, "drv-b", { resumeCursor: first[1]!.sessionId }), await turn(two, "drv-c", { resumeCursor: first[2]!.sessionId })];
  expect(next.map(t => t.pid)).toEqual(first.map(t => t.pid));
}, 40_000);

it("a background turn in a chat nobody uses releases its engine as soon as it finishes", async () => {
  vi.stubEnv("MURAGE_WARM_POOL_BUDGET_MB", "100000"); vi.stubEnv("MURAGE_WARM_POOL_MIN_FREE_MB", "0");
  const owner = await create();
  const a = await turn(owner, "drv-unused", { background: true });
  await expect.poll(() => alive(a.pid), { timeout: 10_000 }).toBe(false);
});

// fix/1020-warm-pool-fable (Sean's 1.0.19 log: `warm pool evict ... reason=background turn` on a thread he was chatting in).
it("two owner turns on one thread: the second is process=reused, and a background turn in between does not close the engine", async () => {
  vi.stubEnv("MURAGE_WARM_POOL_BUDGET_MB", "100000"); vi.stubEnv("MURAGE_WARM_POOL_MIN_FREE_MB", "0");
  const lines: string[] = [];
  const info = vi.spyOn(console, "info").mockImplementation((line: unknown) => { if (typeof line === "string") lines.push(line); });
  try {
    const owner = await create();
    const dispatches = () => lines.filter(l => l.startsWith("claude dispatch thread=drv-hot "));
    const a = await turn(owner, "drv-hot");
    expect(dispatches().at(-1)).toContain("process=spawned reason=no-process");
    const b = await turn(owner, "drv-hot", { resumeCursor: a.sessionId });
    expect(dispatches().at(-1)).toContain("process=reused");
    expect(b.pid).toBe(a.pid);
    // a routine's turn lands on the same thread and runs on the owner's hot engine
    const bg = await turn(owner, "drv-hot", { resumeCursor: a.sessionId, background: true });
    expect(dispatches().at(-1)).toContain("process=reused");
    expect(bg.pid).toBe(a.pid);
    await new Promise(resolve => setTimeout(resolve, 1_500)); // the settle probe and the pool check have both answered
    expect(alive(a.pid)).toBe(true);
    expect(lines.filter(l => l.includes("thread=drv-hot") && (l.startsWith("warm pool evict") || l.startsWith("claude close")))).toEqual([]);
    const c = await turn(owner, "drv-hot", { resumeCursor: a.sessionId });
    expect(dispatches().at(-1)).toContain("process=reused");
    expect(c.pid).toBe(a.pid);
    expect(dispatches()).toHaveLength(4);
  } finally { info.mockRestore(); }
}, 40_000);

it("a memory warning in one turn is not the reason a kept engine closes in the next (CRASHTEXT c)", async () => {
  vi.stubEnv("MURAGE_WARM_POOL_BUDGET_MB", "100000"); vi.stubEnv("MURAGE_WARM_POOL_MIN_FREE_MB", "0");
  vi.stubEnv("FAKE_CLAUDE_SCRIPT", JSON.stringify([
    [["stderr", "starting up\n", 30_000], ["stderr", "tool process: JavaScript heap out of memory\n"], ["text", "done"]],
    [["die", "", 5]],
  ]));
  const lines: string[] = [];
  const info = vi.spyOn(console, "info").mockImplementation((line: unknown) => { if (typeof line === "string") lines.push(line); });
  try {
    const owner = await create();
    const first = await turn(owner, "drv-warned");
    await turn(owner, "drv-warned", { resumeCursor: first.sessionId });
    expect(lines.filter(l => l.startsWith("claude dispatch thread=drv-warned ")).at(1)).toContain("process=reused");
    const said = owner.recorder.events.flatMap(event => event.type === "runtime.error" ? [event.message] : []);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("Claude closed");
    expect(said[0]).not.toContain("memory");
  } finally { info.mockRestore(); }
}, 40_000);

it("over budget retires idle children but never an active one", async () => {
  vi.stubEnv("MURAGE_WARM_POOL_BUDGET_MB", "100000"); vi.stubEnv("MURAGE_WARM_POOL_MIN_FREE_MB", "0");
  const owner = await create();
  const gate = join(scratch, "release-active");
  const seen = join(scratch, "active-pid");
  vi.stubEnv("FAKE_CLAUDE_HOLD_MARKER", "hold-active");
  vi.stubEnv("FAKE_CLAUDE_HOLD_GATE", gate);
  vi.stubEnv("FAKE_CLAUDE_HOLD_SEEN", seen);
  const active = await turn(owner, "drv-a");
  const held = await owner.instance.adapter.sendTurn(fixtureMountTurn({ cwd: fixtureBotFolder(), threadId: "drv-a", text: "hold-active", resumeCursor: active.sessionId, draftOnly: true }));
  await expect.poll(() => existsSync(seen)).toBe(true);
  vi.stubEnv("MURAGE_WARM_POOL_BUDGET_MB", "1"); // now over budget; drv-a is mid-turn
  const b = await turn(owner, "drv-b");
  await expect.poll(() => alive(b.pid), { timeout: 10_000 }).toBe(false);
  expect(alive(active.pid)).toBe(true);
  expect(owner.instance.adapter.hasSession("drv-a")).toBe(true);
  writeFileSync(gate, "continue");
  await owner.recorder.until(event => event.type === "turn.completed" && event.turnId === held.turnId);
});

// red-at-4df086541; design line 397: neither a first nor a resumed external
// browser mount may launch. Token rotation/clear remains a real-store control.
it("a retained child has no live browser claim and the next turn reissues its MCP token", async () => {
  const owner = await create();
  const authority = new InternalCapabilities();
  const threadId = "drv-browser";
  let generation = "";
  // This is the harness's existing turn-capability lifecycle, not a driver-owned grant.
  const issue = () => {
    generation = authority.begin("bot", threadId);
    return authority.mint({ botId: "bot", threadId, generation, depth: 0, kind: "computer", skillAuthoring: false });
  };
  const integrations = (token: string) => ({ browser: { command: process.execPath, args: ["fixture-browser-proxy"], env: { MURAGE_CONTROL_TOKEN: token, MURAGE_CONTROL_URL: "http://127.0.0.1:1", MURAGE_BROWSER_TRANSPORT: "extension" } } });
  const credential = createTurnCredentialStore();
  try {
    const firstToken = issue();
    expect(authority.resolve(`Bearer ${firstToken}`)).not.toBeNull();
    // Warm Claude (mobile lane): the per-turn token never rides the MCP config or the process env;
    // it sits in the process's 0600 credential file for the turn only, emptied when the turn settles.
    const firstInput = { threadId, text: "Fixture turn", integrations: integrations(firstToken) };
    expect(() => assertConsumingMountAdmission(fixtureMountTurn(firstInput), "external", true)).toThrow("MEMORY_CONTEXT_REVOKED");
    expect(owner.recorder.events).toEqual([]);
    expect(owner.instance.adapter.hasSession(threadId)).toBe(false);
    const first = claudeMountConfiguration(firstInput);
    expect(JSON.stringify(first.mcpConfig)).not.toContain(firstToken);
    expect(first.credFile!.content.browser.MURAGE_CONTROL_TOKEN).toBe(firstToken);
    expect(existsSync(first.credFile!.path)).toBe(false);
    credential.write(first.credFile!.content);
    expect(JSON.parse(readFileSync(credential.path, "utf8")).browser.MURAGE_CONTROL_TOKEN).toBe(firstToken);
    credential.clear();
    expect(JSON.parse(readFileSync(credential.path, "utf8"))).toEqual({});
    authority.bindProviderTurn(threadId, generation, "fixture-first");
    authority.completeProviderTurn(threadId, "fixture-first");
    expect(authority.resolve(`Bearer ${firstToken}`)).toBeNull();
    const secondToken = issue();
    expect(secondToken).not.toBe(firstToken);
    expect(authority.resolve(`Bearer ${firstToken}`)).toBeNull();
    const secondInput = { threadId, text: "Fixture turn", resumeCursor: "fixture-first", integrations: integrations(secondToken) };
    expect(() => assertConsumingMountAdmission(fixtureMountTurn(secondInput), "external", true)).toThrow("MEMORY_CONTEXT_REVOKED");
    expect(owner.recorder.events).toEqual([]);
    expect(owner.instance.adapter.hasSession(threadId)).toBe(false);
    const second = claudeMountConfiguration(secondInput);
    expect(second.credFile!.content.browser.MURAGE_CONTROL_TOKEN).toBe(secondToken);
    expect(JSON.stringify(second.credFile!.content)).not.toContain(firstToken);
    expect(JSON.stringify(second.mcpConfig)).not.toContain(firstToken);
    expect(existsSync(second.credFile!.path)).toBe(false);
    credential.write(second.credFile!.content);
    expect(JSON.parse(readFileSync(credential.path, "utf8")).browser.MURAGE_CONTROL_TOKEN).toBe(secondToken);
    expect(readFileSync(credential.path, "utf8")).not.toContain(firstToken);
    credential.clear();
    expect(JSON.parse(readFileSync(credential.path, "utf8"))).toEqual({});
    authority.bindProviderTurn(threadId, generation, "fixture-second");
    authority.completeProviderTurn(threadId, "fixture-second");
    expect(authority.resolve(`Bearer ${secondToken}`)).toBeNull();
  } finally { credential.dispose(); authority.revokeAll(); }
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
