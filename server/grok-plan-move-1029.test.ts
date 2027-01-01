// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GROKPLANWAY-1029: what stays on the earlier Grok plan sign-in keeps that sign-in on this computer.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { engineBilling, limitBackupAllowed } from "./limit-backup.ts";
import { grokMoveOwed } from "../shared/setup.ts";
import { GrokPlanMove, OLD_GROK_LEARNING, OLD_GROK_PLAN, type GrokPlanMoveDeps } from "./grok-plan-move.ts";

const old = { instanceId: "fuigo", model: "grok-4.6", connectionId: OLD_GROK_PLAN }, other = { instanceId: "claude", model: "opus" };
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "grok-plan-move-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const moveOf = (bot: object, deps: Partial<GrokPlanMoveDeps> = {}) => {
  const told = { moveBot: vi.fn(), moveChat: vi.fn(), removeEarlier: vi.fn() };
  return { told, move: new GrokPlanMove({ file: join(dir, "press.json"), laterFile: join(dir, "later"), earlier: () => ({ revision: "r" }), program: async instanceId => ({ instanceId, account: "me", models: new Set(["grok-4.6"]), efforts: [] }),
    bots: () => [{ id: "a", name: "Ada", modelSelection: other, tasks: [], ...bot }] as never, busy: () => false, limitReturn: () => undefined, learning: () => null, moveLearning: async () => {}, running: () => false, ...told, ...deps }) };
};
const press = async (bot: object, deps: Partial<GrokPlanMoveDeps> = {}) => {
  const { told, move } = moveOf(bot, deps);
  expect(await move.start("grok", "me")).toBe("pressed");
  await move.step();
  return told;
};

it.each([
  ["a bot waiting for the owner's approval", { modelSelection: old, staged: { intended: { modelSelection: old } } }],
  ["a bot with a change waiting for approval", { modelSelection: old, pendingRevision: { fields: { modelSelection: old } } }],
])("%s keeps what the owner was shown, and the earlier sign-in stays", async (_, bot) => {
  const told = await press(bot);
  expect(told.moveBot).not.toHaveBeenCalled();
  expect(told.removeEarlier).not.toHaveBeenCalled();
});

it("a chat on its limit backup is left alone, and the earlier sign-in it goes back to stays", async () => {
  const told = await press({ tasks: [{ threadId: "t", modelSelection: other, limitFailover: "row" }] }, { limitReturn: () => old });
  expect(told.moveChat).not.toHaveBeenCalled();
  expect(told.removeEarlier).not.toHaveBeenCalled();
});

it("a bot whose model was missing at the press waits for the owner, also when that model is listed later", async () => {
  const models = new Set(["grok-4.5"]);
  const told = await press({ modelSelection: old }, { program: async instanceId => { const listed = new Set(models); models.add("grok-4.6"); return { instanceId, account: "me", models: listed, efforts: [] }; } });
  expect(models).toContain("grok-4.6");
  expect(told.moveBot).not.toHaveBeenCalled();
  expect(told.removeEarlier).not.toHaveBeenCalled();
});

it("a turn that still runs on the earlier sign-in keeps it; with nothing left it goes", async () => {
  expect((await press({}, { running: () => true })).removeEarlier).not.toHaveBeenCalled();
  expect((await press({})).removeEarlier).toHaveBeenCalled();
});

it("nothing moves and nothing goes while the desktop has not handed over its sign-ins yet", async () => {
  let known = true;
  const told = await press({ modelSelection: other }, { earlier: () => known ? { revision: "r" } : undefined, program: async instanceId => { known = false; return { instanceId, account: "me", models: new Set(["grok-4.6"]), efforts: [] }; } });
  expect(told.removeEarlier).not.toHaveBeenCalled();
});

it("a plan on Grok's own program is the owner's own subscription, and the same one as the earlier sign-in", () => {
  const program = { driverKind: "grokAgent", billing: "subscription" }, earlier = { driverKind: "fuigoAgent", preset: "supergrok", billing: "subscription" };
  expect(engineBilling({ instanceId: "grok", model: "grok-4.6" }, program as never)).toBe("own-subscription");
  expect(engineBilling({ instanceId: "grok", model: "grok-4.6" }, { driverKind: "grokAgent" } as never), "not read yet").toBe("unknown");
  expect(limitBackupAllowed(old, earlier as never, { instanceId: "grok", model: "grok-4.5" }, program as never)).toBe(false);
});

it.each([["xhigh", ["low", "medium", "high"], "high"], ["max", ["low", "medium", "high"], "high"], ["none", ["low", "medium", "high"], "low"], ["medium", ["low", "high"], "low"], ["medium", ["low", "medium", "high"], "medium"]] as const)(
  "a saved effort level %s becomes the nearest one of %j", async (effort, efforts, nearest) => {
    const told = await press({ modelSelection: { ...old, effort } }, { program: async instanceId => ({ instanceId, account: "me", models: new Set(["grok-4.6"]), efforts }) });
    expect(told.moveBot).toHaveBeenCalledWith("a", { modelSelection: { instanceId: "grok", model: "grok-4.6", effort: nearest } });
  });

it("Not now holds over a restart, for this earlier sign-in only, and only while it works", () => {
  const read = (revision: string, works: boolean) => moveOf({ modelSelection: old }, { earlier: () => ({ revision, works }) }).move.reading({}, new Set(["grok-4.6"]))!;
  expect(grokMoveOwed(read("r", true))).toBe(true);
  const { move, told } = moveOf({ modelSelection: old }, { earlier: () => ({ revision: "r", works: true }) });
  expect(move.later()).toBe(true);
  // every reading below is a fresh start over the same folder
  expect(read("r", true)).toMatchObject({ later: true, pressed: false, users: [{ id: "a" }] });
  expect(grokMoveOwed(read("r", true))).toBe(false);
  expect(grokMoveOwed(read("r", false)), "the earlier sign-in stopped working").toBe(true);
  expect(read("r", false).later, "nothing to put off then").toBeUndefined();
  expect(grokMoveOwed(read("another", true)), "a later sign-in is asked about again").toBe(true);
  expect(told.moveBot).not.toHaveBeenCalled();
  expect(told.removeEarlier).not.toHaveBeenCalled();
});

it("after Not now the move in Settings still works, and Needs you asks again if that move stops", async () => {
  let account = "me";
  const { move, told } = moveOf({ modelSelection: old }, { busy: () => account === "me", earlier: () => ({ revision: "r", works: true }), program: async instanceId => ({ instanceId, account, models: new Set(["grok-4.6"]), efforts: [] }) });
  move.later();
  expect(await move.start("grok", "me")).toBe("pressed");
  account = "other";
  await move.step();
  expect(told.moveBot).not.toHaveBeenCalled();
  expect(grokMoveOwed(move.reading({}, new Set(["grok-4.6"])))).toBe(true);
  expect(await move.start("grok", "other")).toBe("pressed");
  expect(told.moveBot).toHaveBeenCalled();
});

it("Not now ends a saved yes: nothing moves later, also after a restart and a new sign-in to the same account", async () => {
  let signedIn = true;
  const deps = (busy: boolean): Partial<GrokPlanMoveDeps> => ({ busy: () => busy, earlier: () => ({ revision: "r", works: true }), program: async instanceId => signedIn ? { instanceId, account: "me", models: new Set(["grok-4.6"]), efforts: [] } : null });
  const before = moveOf({ modelSelection: old }, deps(true));
  expect(await before.move.start("grok", "me")).toBe("pressed");
  signedIn = false;
  await before.move.step();
  expect(before.move.later()).toBe(true);
  signedIn = true;
  const after = moveOf({ modelSelection: old }, deps(false)); // a fresh start over the same folder
  await after.move.step(); await after.move.step();
  expect(after.told.moveBot).not.toHaveBeenCalled();
  expect(after.told.removeEarlier).not.toHaveBeenCalled();
  expect(after.move.reading({ account: { id: "me", name: "me", same: false } }, new Set(["grok-4.6"]))).toMatchObject({ pressed: false, later: true, users: [{ id: "a" }] });
});

it("only what the card named moves: learning or a bot put on the earlier sign-in later stays there and is asked about", async () => {
  const fleet = [{ id: "a", name: "Ada", modelSelection: old, tasks: [] }, { id: "c", name: "Cy", modelSelection: other, tasks: [] }] as any[];
  let learning: string | null = null, busy = true;
  const moveLearning = vi.fn(async () => { learning = "grok"; }), moveBot = vi.fn((id: string, patch: object) => { Object.assign(fleet.find(bot => bot.id === id), patch); });
  const { move, told } = moveOf({}, { bots: () => fleet as never, busy: () => busy, learning: () => learning, moveLearning, moveBot });
  const reading = () => move.reading({ account: { id: "me", name: "me", same: false } }, new Set(["grok-4.6"]))!;
  expect(await move.start("grok", "me")).toBe("pressed");
  expect(reading()).toMatchObject({ pressed: true, users: [{ id: "a" }] });
  learning = OLD_GROK_LEARNING; fleet[1].modelSelection = old;
  expect(reading(), "the card asks, and names them").toMatchObject({ pressed: false, users: [{ id: "a" }, { id: "c" }, { id: "learning" }] });
  expect(grokMoveOwed(reading())).toBe(true);
  busy = false;
  for (let round = 0; round < 3; round++) await move.step();
  expect(moveBot.mock.calls.map(([id]) => id)).toEqual(["a"]);
  fleet[0].modelSelection = old; // back on the earlier sign-in, by the owner's own choice
  await move.step();
  expect(moveBot).toHaveBeenCalledTimes(1);
  expect(moveLearning).not.toHaveBeenCalled();
  expect(told.removeEarlier).not.toHaveBeenCalled();
  expect(await move.start("grok", "me")).toBe("pressed");
  expect(moveBot).toHaveBeenCalledTimes(3);
  expect(moveLearning).toHaveBeenCalledTimes(1);
  await move.step();
  expect(told.removeEarlier).toHaveBeenCalled();
});

it("Not now while learning is just moving is not undone when that is done", async () => {
  let learning: string | null = OLD_GROK_LEARNING;
  const { move, told } = moveOf({ modelSelection: old }, { busy: () => true, earlier: () => ({ revision: "r", works: true }), learning: () => learning, moveLearning: async () => { move.later(); learning = "grok"; } });
  expect(await move.start("grok", "me")).toBe("pressed");
  expect(move.pending).toBe(false);
  await move.step();
  expect(told.removeEarlier).not.toHaveBeenCalled();
});
