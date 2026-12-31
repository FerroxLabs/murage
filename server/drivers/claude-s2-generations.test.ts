import { afterEach, expect, it, vi } from "vitest";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { connect, type Socket } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type { SendTurnInput } from "../contracts.ts";
import { consumingFixture } from "../testing/consuming-fixture.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { createProxyReleaseAuthority } from "../consuming-turn-ingress.ts";
import { createMcpMountAdmission } from "./mcp-mounts.ts";
import { createTurnCredentialStore } from "./turn-credentials.ts";
import { CliMountRelay } from "./cli-mount-relay.ts";

const death = vi.hoisted(() => ({ confirmed: true, killed: [] as unknown[], onKill: undefined as undefined | (() => void),
  /** r15 H1: mount children (by start order, 1-based) whose own tree can never be confirmed stopped, while everything else is. */
  stuck: new Set<number>(), started: 0,
  /** The late signals (engine gone, a mount child's close and descendants gone) fire; a stuck child's only once it is no longer stuck. */
  late: false }));
const whenFree = (n: number) => new Promise<void>(resolve => { const t = setInterval(() => { if (!death.stuck.has(n)) { clearInterval(t); resolve(); } }, 10); });
vi.mock("../procs.ts", async original => ({
  ...await original<typeof import("../procs.ts")>(),
  killCliTree: (child: unknown) => { death.killed.push(child); death.onKill?.(); },
  awaitCliTreeStopped: async () => death.confirmed,
  cliTreeStoppedSignal: () => death.late ? Promise.resolve() : new Promise(() => {}),
}));
vi.mock("./chat-mcp-client.ts", async original => ({
  ...await original<typeof import("./chat-mcp-client.ts")>(),
  ChatMcpDescendants: class {
    readonly n = ++death.started;
    track() {} async ready() {} async stop() { return death.confirmed && !death.stuck.has(this.n); }
    goneSignal() { return death.late ? whenFree(this.n) : new Promise<void>(() => {}); }
  },
  chatMcpTeardown: (_child: unknown, descendants?: { n?: number }) => ({ markStopRequested() {}, wait: async () => ({ closeConfirmed: death.confirmed && !death.stuck.has(descendants?.n ?? 0) }),
    onClosed: (resolve: () => void) => { if (death.late) void whenFree(descendants?.n ?? 0).then(resolve); } }),
}));
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  death.confirmed = true; death.onKill = undefined; death.stuck.clear(); death.started = 0; death.late = false;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  death.killed = [];
});
function child(): ChildProcess {
  return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, pid: undefined }) as unknown as ChildProcess;
}
function admission(threadId: string = randomUUID(), botId: string = randomUUID()) {
  const f = consumingFixture(undefined, { botId, threadId });
  cleanups.push(() => f.close());
  const caps = new InternalCapabilities();
  caps.begin(f.binding.identity.botId, f.turn.threadId, f.binding.identity.dispatchGeneration);
  const mountAdmission = createMcpMountAdmission(f.binding, createProxyReleaseAuthority(caps), "http://127.0.0.1:1");
  const turn: SendTurnInput = { threadId: f.turn.threadId, text: "fixture", releaseBinding: f.binding, mountAdmission };
  return { f, turn };
}
const servers = { one: { command: "isolated-mount", args: [], env: {} } };
async function fixture(set: Record<string, unknown> = servers) {
  const first = admission();
  const cred = createTurnCredentialStore(); cleanups.push(() => cred.dispose());
  const children: ChildProcess[] = [];
  const spawn = () => { const c = child(); children.push(c); return c; };
  const relay = await CliMountRelay.create(first.turn, set, {}, cred, spawn);
  const cli = child(); const eof = vi.fn(); relay.attach(cli, vi.fn(), eof);
  cleanups.push(() => relay.finish());
  return { ...first, relay, cli, eof, children, spawn, cred };
}
async function auth(relay: CliMountRelay, ticket = relay.ticket): Promise<Socket> {
  const socket = connect(relay.socketPath); socket.on("error", () => {});
  cleanups.push(() => socket.destroy()); await once(socket, "connect");
  socket.write(JSON.stringify({ ticket, server: "one" }) + "\n");
  return socket;
}
it("T-S2-GENERATION-CUT: sockets and ingresses retire before child stop; CLI and pathname survive", async () => {
  const x = await fixture(); const ticket = x.relay.ticket;
  const socket = await auth(x.relay);
  const forwarded = once(x.children[0]!.stdin!, "data");
  socket.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n'); await forwarded;
  const closed = once(socket, "close");
  death.onKill = () => expect(x.relay.mounts.get("one")!.mount.ingress.retired).toBe(true);
  expect(await x.relay.retireGeneration()).toBe(true); await closed;
  expect(death.killed).toEqual(x.children); expect(x.eof).not.toHaveBeenCalled();
  expect(x.relay.ticket).not.toBe(ticket); expect(x.relay.ticket).toBe("");
  expect(existsSync(x.cred.path)).toBe(true); expect(JSON.parse(readFileSync(x.cred.path, "utf8"))).toEqual({});
  expect(existsSync(x.relay.socketPath)).toBe(true);
});
it("T-S2-CRED-FIRST: fresh ticket/admission/mount precede spawn on the same process listener", async () => {
  const x = await fixture(); const ticket = x.relay.ticket; const mount = x.relay.mounts.get("one");
  expect(await x.relay.retireGeneration()).toBe(true);
  const next = admission(x.turn.threadId, x.f.binding.identity.botId);
  const relay = await x.relay.nextGeneration(next.turn, servers, { one: { MURAGE_COMMS_TOKEN: "new" } }, vi.fn(), () => {
    const file = JSON.parse(readFileSync(x.cred.path, "utf8"));
    expect(file.one.MURAGE_COMMS_TOKEN).toBe("new"); expect(file.one.MURAGE_RELAY_TICKET).not.toBe(ticket);
    return x.spawn();
  });
  cleanups.push(() => relay.finish());
  expect(relay.socketPath).toBe(x.relay.socketPath); expect(relay.mounts.get("one")).not.toBe(mount);
  expect(relay.turn.mountAdmission).not.toBe(x.turn.mountAdmission);
  await x.relay.finish(); // obsolete generation cannot close its successor
  expect(existsSync(relay.socketPath)).toBe(true); expect(x.eof).not.toHaveBeenCalled();
});
it("T-S2-BETWEEN: between-turn and stale-ticket sockets cannot seal either admission", async () => {
  const x = await fixture(); const oldTicket = x.relay.ticket;
  await x.relay.retireGeneration();
  const between = await auth(x.relay, oldTicket); await once(between, "close");
  const next = admission(x.turn.threadId, x.f.binding.identity.botId); const fail = vi.fn();
  const relay = await x.relay.nextGeneration(next.turn, servers, {}, fail, x.spawn); cleanups.push(() => relay.finish());
  for (const ticket of [oldTicket, "unknown"]) {
    const stale = await auth(relay, ticket); await once(stale, "close");
  }
  expect(fail).toHaveBeenCalledTimes(2); expect(x.f.refusals).toBe(0); expect(next.f.refusals).toBe(0);
  expect(relay.mounts.get("one")!.mount.ingress.sealed).toBe(false);
});
it("T-S2-DEFAULT-COLD: finish still ends CLI, disposes credentials and closes listener", async () => {
  const x = await fixture(); expect(await x.relay.finish()).toBe(true);
  expect(x.eof).toHaveBeenCalledWith(x.cli); expect(death.killed).toContain(x.cli);
  expect(existsSync(x.cred.path)).toBe(false); expect(existsSync(x.relay.socketPath)).toBe(false);
});
it("T-S2-UNCONFIRMED: failed generation death recycles CLI and cannot create a successor", async () => {
  const x = await fixture(); death.confirmed = false;
  expect(await x.relay.retireGeneration()).toBe(false);
  expect(await x.relay.finish()).toBe(false);
  expect(death.killed).toContain(x.cli);
  await expect(x.relay.nextGeneration(admission().turn, servers, {}, vi.fn(), x.spawn)).rejects.toThrow("S2_GENERATION_NOT_AVAILABLE");
});
// ASTRA arev-foldA1fxf-1c92085 H1 (MAIN r15): a generation whose build fails never takes the listener and its stop verdict is carried: the
// generation that still owns it cannot report a confirmed stop (finish) while the failed one's mount child is unconfirmed. Real relay,
// real build; only the mount launcher fails (second mount) and the death proof of the failed generation's first child is withheld.
const pair = { one: { command: "isolated-mount", args: [], env: {} }, two: { command: "isolated-mount", args: [], env: {} } };
it.each([[true, false], [false, true]])("r15-H1 failed next generation: its unconfirmed child=%s is carried to the owner's finish (confirmed=%s)", async (stuck, confirmed) => {
  const x = await fixture(pair);
  expect(await x.relay.retireGeneration()).toBe(true);
  const next = admission(x.turn.threadId, x.f.binding.identity.botId);
  let spawned = 0;
  if (stuck) { death.stuck.add(death.started + 1); death.late = true; } // the failed generation's first mount child; its late signals are live
  // The engine's close asks the owner for its verdict while the failed generation is still being built and stopped (claude.ts close
  // handler). r16: asked from inside the build (its second mount's start); before the build, the owner is no longer eligible at all.
  let meanwhile: Promise<boolean> | undefined;
  const building = expect(x.relay.nextGeneration(next.turn, pair, {}, vi.fn(), () => {
    if (spawned++ === 1) { if (stuck) meanwhile = x.relay.finish(x.cli); throw new Error("second mount could not start"); }
    return x.spawn();
  })).rejects.toThrow("second mount could not start");
  await building;
  const verdict = meanwhile ?? x.relay.finish(x.cli);
  expect(spawned, "the failed generation started its first mount child and failed on the second").toBe(2);
  expect(await verdict, "the owner's stop verdict carries the failed generation's, also when asked meanwhile").toBe(confirmed);
  if (confirmed) return;
  // ASTRA r15 re-check: the owner's LATE confirmation (its `stopped`, which launch fences accept) waits for the failed generation's
  // child too: not while that child is alive, once it is gone.
  const early = await Promise.race([x.relay.stopped.then(() => "stopped"), new Promise(r => setTimeout(() => r("held"), 300))]);
  expect(early, "the owner is not stopped while the failed generation's child is unconfirmed").toBe("held");
  death.stuck.clear();
  await expect(Promise.race([x.relay.stopped.then(() => "stopped"), new Promise(r => setTimeout(() => r("held"), 3000))])).resolves.toBe("stopped");
});
// ASTRA arev-foldA1fxf-ca609f0 H1 (MAIN-RULING :31012): eligibility is current only after the links settle. The engine closes, or a
// Stop finishes the owner, while nextGeneration() waits for #linksPending (cli-mount-relay.ts nextGeneration): no mount of the next
// generation may start, and the owner's stop verdict stays its own. Real relay, real retire, real nextGeneration; nothing is stubbed in
// the relay. Rows: the owner's finish (claude.ts close handler and Stop), the engine's exit alone, and (arev-foldA1fxf-0761f46 H1)
// the engine killed by a signal before its close runs: exitCode stays null, only signalCode is set.
it.each(["finish", "exit", "signal"])("r16-H1 owner %s while the links settle: no mount of the next generation starts", async trigger => {
  const x = await fixture();
  expect(await x.relay.retireGeneration()).toBe(true);
  const next = admission(x.turn.threadId, x.f.binding.identity.botId);
  let spawned = 0;
  const building = x.relay.nextGeneration(next.turn, servers, {}, vi.fn(), () => { spawned++; return x.spawn(); });
  // The first check passed synchronously; the engine ends before the links wait is over.
  const verdict = trigger === "finish" ? x.relay.finish(x.cli) : undefined;
  if (trigger === "exit") Object.assign(x.cli, { exitCode: 0 });
  if (trigger === "signal") Object.assign(x.cli, { signalCode: "SIGKILL" });
  const [outcome] = await Promise.allSettled([building]);
  if (outcome.status === "fulfilled") cleanups.push(() => outcome.value.finish());
  expect(spawned, "no mount of the next generation started once the owner was no longer eligible").toBe(0);
  expect(outcome.status === "rejected" ? String(outcome.reason) : "built", "the next generation is refused").toMatch(/S2_GENERATION_NOT_AVAILABLE/);
  if (verdict) expect(await verdict, "the owner's own stop verdict").toBe(true);
});
// Same High, the build window (MAIN-RULING :31012 "preserve the post-build ownership check"): the owner is finished while the next
// generation's mounts start. Its stop may not be confirmed while that generation's mount child is unconfirmed, the build does not
// take the listener, and the owner's late confirmation follows the child's.
it("r16-H1 owner finished during the next generation's build: no confirmed stop beside its unconfirmed child", async () => {
  const x = await fixture(pair);
  expect(await x.relay.retireGeneration()).toBe(true);
  const next = admission(x.turn.threadId, x.f.binding.identity.botId);
  death.stuck.add(death.started + 1); death.late = true; // the next generation's first mount child
  let spawned = 0, verdict: Promise<boolean> | undefined;
  const building = x.relay.nextGeneration(next.turn, pair, {}, vi.fn(), () => {
    if (spawned++ === 1) verdict = x.relay.finish(x.cli); // the engine's close (or a Stop) while the second mount starts
    return x.spawn();
  });
  const [outcome] = await Promise.allSettled([building]);
  if (outcome.status === "fulfilled") cleanups.push(() => outcome.value.finish());
  expect(spawned).toBe(2);
  expect(await verdict, "the owner's stop is not confirmed while the next generation's mount child is unconfirmed").toBe(false);
  expect(outcome.status === "rejected" ? String(outcome.reason) : "built", "the next generation does not take the listener").toMatch(/S2_GENERATION_NOT_AVAILABLE/);
  const early = await Promise.race([x.relay.stopped.then(() => "stopped"), new Promise(r => setTimeout(() => r("held"), 300))]);
  expect(early, "the owner is not stopped while that child is unconfirmed").toBe("held");
  death.stuck.clear();
  await expect(Promise.race([x.relay.stopped.then(() => "stopped"), new Promise(r => setTimeout(() => r("held"), 3000))])).resolves.toBe("stopped");
});
// arev-foldA1fxf-0761f46 H1, the build window: the engine is killed by a signal while the next generation's mounts start, before its
// close runs (exitCode still null). The post-build check refuses the handoff: the next generation does not take the listener.
it("r17-H1 engine killed by a signal during the next generation's build: the next generation does not take the listener", async () => {
  const x = await fixture(pair);
  expect(await x.relay.retireGeneration()).toBe(true);
  const next = admission(x.turn.threadId, x.f.binding.identity.botId);
  let spawned = 0;
  const building = x.relay.nextGeneration(next.turn, pair, {}, vi.fn(), () => {
    if (spawned++ === 1) Object.assign(x.cli, { signalCode: "SIGKILL" });
    return x.spawn();
  });
  const [outcome] = await Promise.allSettled([building]);
  if (outcome.status === "fulfilled") cleanups.push(() => outcome.value.finish());
  expect(spawned).toBe(2);
  expect(outcome.status === "rejected" ? String(outcome.reason) : "built", "the next generation does not take the listener").toMatch(/S2_GENERATION_NOT_AVAILABLE/);
});

it("a closing engine prevents the next generation from launching more tools", async () => {
  const pair = { ...servers, two: servers.one };
  const x = await fixture(pair);
  expect(await x.relay.retireGeneration()).toBe(true);
  const next = admission(x.turn.threadId, x.f.binding.identity.botId);
  const started: ChildProcess[] = [];
  const result = await x.relay.nextGeneration(next.turn, pair, {}, vi.fn(), () => {
    if (!started.length) setImmediate(() => Object.assign(x.cli, { exitCode: 0 }));
    const tool = x.spawn();
    started.push(tool);
    return tool;
  }).then(relay => { cleanups.push(() => relay.finish()); return "ready"; }, (error: Error) => error.message);
  expect([result, started.length]).toEqual(["S2_GENERATION_NOT_AVAILABLE", 1]);
});
