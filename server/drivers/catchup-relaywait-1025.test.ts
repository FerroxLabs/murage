// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness = q1025-idlestarve-fable; the start's catch-up (memory-revocation.ts catchupOwed) = q1024-revokecatchup; the relay
// (cli-mount-relay.ts) = cause22-main-fable; the ingress wait (consuming-turn-ingress.ts waitPending) = cause22-cli; the fence wait
// (memory/fence-pending.ts awaitExactPendingCheck) = its 1.0.20 revkill lanes; rulings = MAIN (2026-12-08T23:01:29Z).
// W-CATCHUP-RELAYWAIT-1025: the start's revoke catch-up is armed by the start at listen and by nothing after it. The one production wake
// of the runner the booted rows (fence-pending-turn-api W-CATCHUP-REWAKE-1025) do not reach is the default wake of the fence wait
// (fence-pending.ts awaitExactPendingCheck), made only for a relayed CLI mount: a tool reply (or a call) that meets a pending memory
// check waits in cli-mount-relay.ts holdReply / waitPending -> ingress.waitPending -> awaitExactPendingCheck. Driven here from the
// engine's real socket through the real relay, ingress, fence wait and runner, on a file that holds the owed walk of revoke-catchup-1024.
// Nothing of the runner is replaced: its wake is passed through and the option each caller gave is written down.
import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { connect } from "node:net";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { consumingFixture } from "../testing/consuming-fixture.ts";
import { createProxyReleaseAuthority } from "../consuming-turn-ingress.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { createMcpMountAdmission } from "./mcp-mounts.ts";
import { createTurnCredentialStore } from "./turn-credentials.ts";
import { refsLookup } from "../memory/deny-read.ts";
import * as budget from "../memory/revoke-budget.ts";
import { MEMBER } from "../memory/testing/writetime-fixture.ts";
import { seedRevokeBacklog } from "../memory/testing/revoke-catchup-backlog.ts";
import type { SendTurnInput } from "../contracts.ts";

const seen = vi.hoisted(() => ({ wakes: [] as Array<{ arms: boolean }> }));
vi.mock("../procs.ts", async original => ({
  ...await original<typeof import("../procs.ts")>(),
  killCliTree: vi.fn(), awaitCliTreeStopped: async () => true,
  cliTreeStoppedSignal: () => new Promise<true>(() => {}),
}));
// passed through to the real runner; only the option of each call from outside the runner is written down
vi.mock("../memory/memory-revocation.ts", async original => {
  const real = await original<typeof import("../memory/memory-revocation.ts")>();
  return { ...real, wakeMemoryRevocation: (...args: Parameters<typeof real.wakeMemoryRevocation>) => { seen.wakes.push({ arms: Boolean(args[1]?.catchup) }); return real.wakeMemoryRevocation(...args); } };
});
const runner = await import("../memory/memory-revocation.ts");
const { CliMountRelay, RelayedMount } = await import("./cli-mount-relay.ts");

const STARTED = "finishing the revoke walk left owed at this start", HELD = "a tool reply waits for a pending memory check";
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  runner.stopMemoryRevocation();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks(); budget.resetRevokeWriteBudget(); runner.resetMemoryRevocationStats(); seen.wakes.length = 0;
});
const held = { kind: "line", threadId: "T", messageId: "X" } as const;

it("W-CATCHUP-RELAYWAIT-1025 the start at listen finishes the owed revoke walk, and the wake a relayed mount's held tool reply makes (the fence wait's own) never arms the catch-up again", async () => {
  const logged: string[] = [], warned: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logged.push(String(args[0])); });
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { warned.push(String(args[0])); });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const starts = () => logged.filter(line => line.includes(STARTED)).length;
  // a turn that is not the owner's own (the owner's own running turn never waits on a pending check: send-fence.ts ownerHeldPendingProposal)
  const f = consumingFixture(undefined, { botId: randomUUID() });
  cleanups.push(() => f.close());
  const db = f.f.db, owed = () => Number((db.prepare("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state IN ('active','undoing','seeding')").get() as { n: number }).n);
  // (1) the owed walk of revoke-catchup-1024 in this turn's own file (ids above the fixture's), then the start at listen as index.ts wakes it
  f.f.cert(true);
  seedRevokeBacklog(f.f, { inherit: 1200, thread: 4, line: 1, bulkMark: 60, bulkFlow: 6 }, 1000);
  const owedAtStart = owed();
  runner.wakeMemoryRevocation(() => db, { busy: () => false, catchup: true } as Parameters<typeof runner.wakeMemoryRevocation>[1]);
  const t0 = performance.now();
  while (owed() > 0 && performance.now() - t0 < 90_000) await new Promise<void>(resolve => setTimeout(resolve, 20));
  console.info(`CATCHUP RELAYWAIT owedAtStart=${owedAtStart} leftAfterStart=${owed()} wallS=${((performance.now() - t0) / 1000).toFixed(1)} starts=${starts()}`);
  const start = { owedAtStart: owedAtStart > 0, left: owed(), startsLogged: starts(), armingWakes: seen.wakes.filter(wake => wake.arms).length };
  expect.soft(start).toEqual({ owedAtStart: true, left: 0, startsLogged: 1, armingWakes: 1 });

  // (2) the mounted turn attached to its CLI: the engine is the relay's real socket, the tool server is the mount child
  const bound = RelayedMount.pendingWaitMs;
  RelayedMount.pendingWaitMs = 2000; cleanups.push(() => { RelayedMount.pendingWaitMs = bound; });
  const caps = new InternalCapabilities(); caps.begin(f.binding.identity.botId, f.turn.threadId, f.binding.identity.dispatchGeneration);
  const admission = createMcpMountAdmission(f.binding, createProxyReleaseAuthority(caps), "http://127.0.0.1:1");
  const cred = createTurnCredentialStore(); cleanups.push(() => cred.dispose());
  const turn: SendTurnInput = { threadId: f.turn.threadId, text: "use the computer", warmIdentity: { botId: f.binding.identity.botId, audience: "non-owner" }, releaseBinding: f.binding, mountAdmission: admission };
  const children: ChildProcess[] = [];
  const spawn = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: undefined, exitCode: null, signalCode: null, connected: false, send: vi.fn() }) as unknown as ChildProcess;
    children.push(child); return child;
  });
  const relay = await CliMountRelay.create(turn, { computer: { command: "fixture-mcp", args: [], env: {} } }, {}, cred, spawn);
  cleanups.push(() => relay.finish());
  const cli = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, pid: undefined }) as unknown as ChildProcess;
  relay.attach(cli, vi.fn());
  const socket = connect(relay.socketPath); cleanups.push(() => { socket.destroy(); });
  socket.on("error", () => {}); await once(socket, "connect");
  socket.write(JSON.stringify({ ticket: relay.ticket, server: "computer" }) + "\n");
  let forwarded = "";
  children[0]!.stdin!.on("data", (chunk: Buffer) => { forwarded += chunk.toString("utf8"); });
  socket.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "computer", arguments: { text: "" } } }) + "\n");
  await vi.waitFor(() => expect(forwarded).toContain("\"id\":1"), { timeout: 10_000, interval: 5 });
  // a revoke walk is open over the line the turn holds: memory is checking:pending, and a revoke job is owed again
  f.f.job(1, 50).pending("T", 1);
  const pending = refsLookup(db, [held], MEMBER);
  const mark = seen.wakes.length;
  // the tool server's reply meets that check: the relay holds it and waits (holdReply -> ingress.waitPending -> the fence wait's default wake)
  children[0]!.stdout!.emit("data", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "s".repeat(1024) }] } }) + "\n"));
  try { await vi.waitFor(() => expect(seen.wakes.length).toBeGreaterThan(mark), { timeout: 10_000, interval: 5 }); } catch { /* reported by the expectation below */ }
  // the runner's next ticks: an armed catch-up with a job owed logs its start on the first of them
  await new Promise<void>(resolve => setTimeout(resolve, 500));
  const waitWakes = seen.wakes.slice(mark);
  console.info(`CATCHUP RELAYWAIT waitWakes=${waitWakes.length} arming=${seen.wakes.filter(wake => wake.arms).length} starts=${starts()} held=${warned.filter(line => line.includes(HELD)).length}`);
  const after = { pending: `${pending.state}:${"reason" in pending ? pending.reason : ""}`, replyHeld: warned.some(line => line.includes(HELD)), woke: waitWakes.length > 0, armedAgain: waitWakes.filter(wake => wake.arms), startsLogged: starts(), armingWakes: seen.wakes.filter(wake => wake.arms).length };
  expect(after).toEqual({ pending: "checking:pending", replyHeld: true, woke: true, armedAgain: [], startsLogged: 1, armingWakes: 1 });
}, 300_000);
