// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Sean log 12-09 (L02), on the mounted-child path: CliMountRelay.create spawns the mount's real child and RelayedMount
// (cli-mount-relay.ts:80) has the turn's ingress supervise it. A child that drops its IPC channel after its turn closed is the
// known late outcome (sealed, no "swallowed error" line at ingress.supervise); one that drops it on a displaced generation is a
// real fault and still logs there. (On a plain exit the relay sees stdout end first and seals as relay.seal:native, a transport
// loss logged at its own site, before supervise runs; "disconnect" is the event supervise sees first.)
import { afterEach, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { consumingFixture } from "../testing/consuming-fixture.ts";
import { createProxyReleaseAuthority } from "../consuming-turn-ingress.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { closeTurnLineage } from "../memory/lineage-write.ts";
import { createMcpMountAdmission } from "./mcp-mounts.ts";
import { createTurnCredentialStore } from "./turn-credentials.ts";
import type { SendTurnInput } from "../contracts.ts";

vi.mock("../procs.ts", async original => ({
  ...await original<typeof import("../procs.ts")>(),
  killCliTree: vi.fn(), awaitCliTreeStopped: async () => true, cliTreeStoppedSignal: () => new Promise<true>(() => {}),
}));
const { CliMountRelay } = await import("./cli-mount-relay.ts");

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });

/** A real mount child under the real relay: on the stdin line "bye" it drops its IPC channel; it runs until its stdin ends. */
async function mountedChild() {
  const fixture = consumingFixture(undefined, { botId: randomUUID() });
  const caps = new InternalCapabilities(); caps.begin(fixture.binding.identity.botId, fixture.turn.threadId, fixture.binding.identity.dispatchGeneration);
  const admission = createMcpMountAdmission(fixture.binding, createProxyReleaseAuthority(caps), "http://127.0.0.1:1");
  const cred = createTurnCredentialStore(); cleanups.push(() => cred.dispose());
  const turn: SendTurnInput = { threadId: fixture.turn.threadId, text: "isolated", warmIdentity: { botId: fixture.binding.identity.botId, audience: "owner" }, releaseBinding: fixture.binding, mountAdmission: admission };
  const warnings: string[] = [];
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(" ")); });
  let child: ChildProcess | undefined;
  const relay = await CliMountRelay.create(turn, { one: { command: "fixture-mcp", args: [], env: {} } }, {}, cred, () => {
    child = spawn(process.execPath, ["-e", "process.stdin.on('data', d => { if (String(d).includes('bye')) process.disconnect(); }); process.stdin.on('end', () => process.exit(0))"],
      { env: { PATH: process.env.PATH ?? "" }, stdio: ["pipe", "pipe", "pipe", "ipc"] });
    cleanups.push(() => { if (child!.exitCode === null && child!.signalCode === null) child!.kill("SIGKILL"); });
    return child;
  });
  cleanups.push(() => relay.finish());
  cleanups.push(() => fixture.f.close());
  const disconnect = async () => { const gone = once(child!, "disconnect"); child!.stdin!.write("bye\n"); await gone; await new Promise(resolve => setImmediate(resolve)); };
  return { fixture, relay, warnings, disconnect, sealed: () => relay.mounts.get("one")!.mount.ingress.sealed };
}
const superviseLines = (warnings: string[]) => warnings.filter(line => line.startsWith("[consuming] swallowed error site=ingress.supervise"));

it("CF1209-7: a real mounted child that drops its channel after its turn closed seals its ingress with no 'swallowed error' line at ingress.supervise (ASTRA LATE High :19735)", async () => {
  const x = await mountedChild();
  expect(x.sealed()).toBe(false);
  closeTurnLineage(x.fixture.turn);
  await x.disconnect();
  expect(x.sealed()).toBe(true);
  expect(superviseLines(x.warnings)).toEqual([]);
});

it("CF1209-8: a real mounted child that drops its channel on a displaced generation seals its ingress AND is still logged at ingress.supervise (ASTRA LATE High :19735)", async () => {
  const x = await mountedChild();
  expect(x.sealed()).toBe(false);
  x.fixture.replace();
  await x.disconnect();
  expect(x.sealed()).toBe(true);
  expect(superviseLines(x.warnings).some(line => line.includes("MEMORY_CONTEXT_REVOKED"))).toBe(true);
});
