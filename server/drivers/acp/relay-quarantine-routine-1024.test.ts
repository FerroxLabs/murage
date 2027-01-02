// q1024-relayquar (Sean, 1.0.23 live): one connector whose mount child would not confirm its stop left the bot quarantined, and every
// later routine turn of that bot was refused (MOUNT_RELAY_STOP_UNCONFIRMED) until a restart. Now a held mount never blocks a turn:
// the turn runs without that mount and the owner is told its name; once the held child is gone (its exit seen, or killed by the
// confirm-or-kill sweep before the next turn), the hold clears and the mount is back. Entry: the real ACP driver's sendTurn, with a
// real mount child; only its stop is made to fail (its kill does nothing and its tree never reads as stopped) while `stuck` is set.
// Every row runs twice: as the scheduler's routine turn (Sean's bug: refused) and as the owner's own turn through the registry's
// owner decorator (never refused on dev/1024 either, so its rows reach the hold-clearing assertions on the base). A gone child only
// ends the bot hold: the stop is certified (Stop all, dispose) once the held tree's own proof arrives (a9b2c3b7ba review High).
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { bindFixtureAdapter } from "../../testing/mcp-admission-fixture.ts";
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
import { recordEvents } from "../../testing/events.ts";
import { decorateOwnerTurnInstance, setOwnerTurnResolver } from "../../harness/power-owner-adapter.ts";
import { createAcpDriver } from "./core.ts";
import type { ProviderInstance, SendTurnInput } from "../../contracts.ts";

// A child whose argv carries the marker is the failed connector while `stuck.on` holds (a literal: the mock factory is hoisted).
// A child whose kill was ignored there stays `unproven`: its tree (the process group seen empty) never reads as stopped, even once
// it is gone, until `proveTree` proves it (or every one): a gone root says nothing about what it started.
const stuck = vi.hoisted(() => {
  const proofs = new Map<number | undefined, { promise: Promise<true>; resolve: (value: true) => void }>();
  const proof = (pid: number | undefined) => {
    let entry = proofs.get(pid);
    if (!entry) { let resolve!: (value: true) => void; entry = { promise: new Promise<true>(r => { resolve = r; }), resolve }; proofs.set(pid, entry); }
    return entry;
  };
  const unproven = new Set<number | undefined>();
  const proveTree = (pid?: number) => { for (const at of pid === undefined ? [...unproven] : [pid]) { unproven.delete(at); proof(at).resolve(true); } };
  return { on: true, marker: "relayquar-stuck-connector", unproven, tree: (pid: number | undefined) => proof(pid).promise, proveTree };
});
vi.mock("../../procs.ts", async original => {
  const actual = await original<typeof import("../../procs.ts")>();
  const held = (child: { spawnargs?: string[] }) => stuck.on && (child.spawnargs ?? []).some(arg => arg.includes(stuck.marker));
  const unproven = (child: { spawnargs?: string[]; pid?: number }) => held(child) || stuck.unproven.has(child.pid);
  return {
    ...actual,
    killCliTree: (...args: Parameters<typeof actual.killCliTree>) => { if (held(args[0])) stuck.unproven.add(args[0].pid); else actual.killCliTree(...args); },
    awaitCliTreeStopped: (...args: Parameters<typeof actual.awaitCliTreeStopped>) => unproven(args[0]) ? Promise.resolve(false) : actual.awaitCliTreeStopped(...args),
    cliTreeStoppedSignal: (...args: Parameters<typeof actual.cliTreeStoppedSignal>) => unproven(args[0]) ? stuck.tree(args[0].pid) : actual.cliTreeStoppedSignal(...args),
  };
});

const cli = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));
let instance: ProviderInstance | undefined;
afterEach(async () => { stuck.on = false; stuck.proveTree(); setOwnerTurnResolver(() => false); await instance?.dispose(); instance = undefined; });

type Audience = "routine" | "owner";
async function routineBot(name: string, audience: Audience) {
  stuck.on = true;
  stuck.proveTree();
  const botId = `relayquar-${name}-${randomUUID()}`;
  const marks = mkdtempSync(join(tmpdir(), "relayquar-"));
  onTestFinished(() => rmSync(marks, { recursive: true, force: true }));
  // Each started copy of the connector appends its pid to its own file, then runs on past its stdin end and SIGTERM (a hung connector).
  // It leaves only when its case is over and that file is gone: the last held copy is really alive, and on Windows it would keep the bot folder.
  const connector = (file: string) => ({ command: process.execPath, args: ["-e",
    "require('fs').appendFileSync(process.argv[1], process.pid + '\\n'); process.on('SIGTERM', () => {}); setInterval(() => { if (!require('fs').existsSync(process.argv[1])) process.exit(0); }, 100)",
    join(marks, file), stuck.marker], env: {} });
  const pids = (file: string) => existsSync(join(marks, file)) ? readFileSync(join(marks, file), "utf8").split("\n").filter(Boolean).map(Number) : [];
  const driver = createAcpDriver({ driverKind: "relayquar-fixture", fluxReach: () => "elsewhere", displayName: "Fixture", defaultCli: cli,
    nativeSource: "fixture", models: { default: "fixture", options: [] }, loginNote: "fixture", spawnArgs: () => [],
    pickAuthMethod: () => null, isAuthenticated: () => true, authFailure: "continue" });
  const live = await driver.create({ instanceId: "relayquar-fixture", displayName: "Fixture", enabled: true, environment: {}, config: { cli, fullAuto: false } });
  instance = live;
  // A routine turn: the plain driver adapter, never marked the owner's (no hostPowerOwnerTurn), as the scheduler sends it. The owner's
  // turn goes through the registry's owner decorator, the one place hostPowerOwnerTurn is set.
  setOwnerTurnResolver(threadId => audience === "owner" && threadId.startsWith("owner-"));
  const adapter = audience === "owner" ? decorateOwnerTurnInstance(live).adapter : live.adapter;
  bindFixtureAdapter(live.adapter);
  const records = recordEvents(live.adapter);
  const input = (): SendTurnInput => ({ threadId: `${audience}-${randomUUID()}`, cwd: fixtureBotFolder(), text: "Operators Table sweep",
    warmIdentity: { botId, audience: "owner" }, integrations: { custom: { metrics: connector("metrics") } } });
  const run = async () => {
    const turnId = await adapter.sendTurn(input()).then(({ turnId: id }) => id, (error: unknown) => `refused: ${String(error)}`);
    expect(turnId, "a routine turn of the held bot is never refused").not.toMatch(/^refused:/);
    const completed = await records.until(e => e.type === "turn.completed" && e.turnId === turnId, 20_000);
    expect(completed, "the routine turn runs to its reply").toMatchObject({ ok: true });
    const notice = records.events.find(e => e.type === "item.started" && e.turnId === turnId && (e as { toolKind?: string }).toolKind === "notice");
    return { turnId, notice: (notice as { title?: string } | undefined)?.title };
  };
  // Stop all (the real driver call dispose and an engine switch make) reports whether every owned stop is certified.
  const certified = () => live.adapter.stopAll!().then(() => "certified", (error: unknown) => `unproven: ${String(error)}`);
  return { run, pids, certified };
}
const audiences: Audience[] = ["routine", "owner"];

it.each(audiences)("q1024-relayquar (%s turn): a held connector never blocks a turn; the confirm-or-kill sweep brings it back", async audience => {
  const bot = await routineBot("sweep", audience);
  const first = await bot.run();
  expect(first.notice, "fixture: the first turn had its connector").toBeUndefined();
  const [heldPid] = bot.pids("metrics");
  expect(heldPid, "fixture: the connector child started").toBeGreaterThan(0);
  expect(() => process.kill(heldPid!, 0), "fixture: its stop failed, the child is still alive").not.toThrow();

  // The bot is held by that child. The next routine turn runs without it, and says which connector it went without.
  const second = await bot.run();
  expect(second.notice ?? "", "the owner is told, in one line naming the connector").toMatch(/metrics/);
  expect(bot.pids("metrics"), "no second copy of the held connector beside its live child").toHaveLength(1);

  // The kill now lands: the sweep before the next turn kills the held child, its exit clears the hold, and the connector is back.
  stuck.on = false;
  const third = await bot.run();
  expect(() => process.kill(heldPid!, 0), "the sweep killed the held child").toThrow();
  expect(third.notice, "no connector is left out once the held child is gone").toBeUndefined();
  expect(bot.pids("metrics"), "the connector started again for this turn").toHaveLength(2);
  // The killed child is gone, but nothing yet proves what it started is: its stop stays unconfirmed until its tree's proof arrives.
  expect(await bot.certified(), "a gone child never certifies its stop").toMatch(/^unproven: .*did not exit after termination was requested/);

  // A newer stop of the same bot is held while the first one's proof is still out. That late proof ends only its own stop: the newer
  // hold stays, so the next turn still goes without the connector and starts no copy beside the newer live child.
  // Told apart by the stop itself: on Windows the process Murage started and stops is a launcher, not the connector that logs its pid.
  const older = [...stuck.unproven];
  expect(older, "fixture: only the first stop is still out").toHaveLength(1);
  stuck.on = true;
  await bot.run();
  await vi.waitFor(() => expect([...stuck.unproven].filter(pid => !older.includes(pid)), "fixture: the newer stop failed too").toHaveLength(1), { timeout: 10_000 });
  stuck.proveTree(older[0]);
  await new Promise(resolve => setTimeout(resolve, 200));
  const fifth = await bot.run();
  expect(fifth.notice ?? "", "the older stop's late proof never ends the newer hold").toMatch(/metrics/);
  expect(bot.pids("metrics"), "no copy beside the newer held child").toHaveLength(3);
  stuck.on = false;
  stuck.proveTree();
  await expect.poll(bot.certified, { timeout: 10_000, message: "the tree's own proof certifies the stop" }).toBe("certified");
}, 60_000);

it.each(audiences)("q1024-relayquar (%s turn): a held connector whose child exits on its own is back on the next turn", async audience => {
  const bot = await routineBot("exit", audience);
  await bot.run();
  const [heldPid] = bot.pids("metrics");
  expect(() => process.kill(heldPid!, 0), "fixture: its stop failed, the child is still alive").not.toThrow();
  const second = await bot.run();
  expect(second.notice ?? "", "the held connector is left out, by name").toMatch(/metrics/);
  // The child goes away by itself (the sweep's kill is still a no-op): its exit is seen and the hold clears.
  process.kill(heldPid!, "SIGKILL");
  await vi.waitFor(() => expect(() => process.kill(heldPid!, 0)).toThrow(), { timeout: 5_000 });
  stuck.on = false; // the next turn's own connector child stops as usual
  const third = await bot.run();
  expect(third.notice, "the connector is back once its held child exited").toBeUndefined();
  expect(bot.pids("metrics"), "the connector started again for this turn").toHaveLength(2);
  expect(await bot.certified(), "an exit alone never certifies its stop").toMatch(/^unproven: .*did not exit after termination was requested/);
  stuck.proveTree();
  await expect.poll(bot.certified, { timeout: 10_000, message: "the tree's own proof certifies the stop" }).toBe("certified");
}, 60_000);
