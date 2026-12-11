// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR17 (SWEEP-1210): a held Signal recovery (signalAuthorityReplayHeld: a failed Keep both or boot replay) closed routine
// dispatch for EVERY routine (index.ts dispatchOpen), and because routines.ts returns before enforceRunLimits() the run time
// limits stopped too; nothing was shown and only a restart cleared it. The real RoutineManager runs with the exact scheduler
// options server/index.ts passes it (dispatchOpen / runHeld read from the source, as park-review.test.ts reads the boot
// replay block), with the Signal recovery held: other routines run, limits apply, and only Signal work waits.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { RoutineManager } from "./routines.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });

/** index.ts's own `dispatchOpen:` and (when present) `runHeld:` scheduler options, bound to the two host flags. */
function hostSchedulerOptions(flags: { routineDispatchOpen: boolean; signalAuthorityReplayHeld: boolean }) {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const option = (name: string) => source.match(new RegExp(`^  ${name}: (.+),$`, "m"))?.[1];
  const open = option("dispatchOpen"), held = option("runHeld");
  expect(open, "index.ts passes dispatchOpen to the RoutineManager").toBeTruthy();
  // eslint-disable-next-line no-new-func
  return new Function("flags", `with (flags) { return { dispatchOpen: ${open}, runHeld: ${held ?? "undefined"} }; }`)(flags) as { dispatchOpen: () => boolean; runHeld?: (run: unknown) => boolean };
}

it("SR17: with a Signal recovery held, a scheduled routine still runs, run limits still apply, and only Signal runs wait", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-sr17-")); roots.push(root);
  let now = Date.UTC(2026, 11, 10, 9), sequence = 0;
  const flags = { routineDispatchOpen: true, signalAuthorityReplayHeld: false };
  const started: string[] = [];
  const manager = new RoutineManager({
    file: join(root, "routines.json"), now: () => now, ...hostSchedulerOptions(flags),
    botState: () => "ready", createTask: () => ({ threadId: `thread-${++sequence}` }), isChannelCurrent: () => true,
    startTurn: async (bot) => { started.push(bot); },
  });
  manager.start();
  // a run already going before the hold, with a 5-minute limit
  const long = manager.create({ botId: "long", name: "Long", prompt: "Work", timeoutMinutes: 5, schedule: { type: "once", at: now + 86_400_000 } });
  manager.runNow(long.id);
  await manager.tick();
  await vi.waitFor(() => expect(started).toEqual(["long"]));
  const longRun = () => manager.listRuns().find(run => run.routineId === long.id)!;
  expect(longRun().status).toBe("running");

  // Keep both fails: the recovery stays held (index.ts fence / failed replay)
  flags.signalAuthorityReplayHeld = true;
  manager.create({ botId: "daily", name: "Daily", prompt: "Brief", schedule: { type: "once", at: now + 60_000 } });
  const signalRun = manager.enqueueWebhook({ webhookId: "signal:fixture", webhookName: "Signal", prompt: "hi", botId: "chat", runOn: "ember", deliveryId: "signal:fixture:1", receivedAt: now,
    channelOrigin: { platform: "signal", connectionId: "fixture-connection" }, humanPrincipal: { personId: "workspace-owner", bindingId: "local", revision: 1 } });
  now += 6 * 60_000;
  await manager.tick();
  await new Promise(resolve => setTimeout(resolve, 20));
  // the scheduled routine ran and the run limit stopped the long run, though Signal is held
  expect(started).toContain("daily");
  expect(longRun()).toMatchObject({ status: "failed", error: expect.stringMatching(/5-minute run limit/) });
  // Signal work itself waits for the recovery, queued, not failed
  expect(manager.listRuns().find(run => run.id === signalRun.id)?.status).toBe("queued");
  expect(started).not.toContain("chat");

  flags.signalAuthorityReplayHeld = false;
  await manager.tick();
  await vi.waitFor(() => expect(started).toContain("chat"));
  manager.stop();
});
