// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A bot that has a tool for a command, on a turn it may use it, is told to run the command itself, on every engine. A guest's turn and a
// drafts-only bot are told nothing new. Words only: levels, cards and the wipe check are not read here. What a real turn is handed, in the
// bot's own chat and in a project, is bot-runs-commands-1029-api.test.ts.
import { expect, it } from "vitest";
import { capabilitiesPrimer, runCommandsPrompt, turnCapabilityFacts } from "./capabilities-primer.ts";
import { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";

const ENGINES = BUILT_IN_DRIVERS.map(driver => driver.driverKind);
/** The words of a turn in the bot's own chat, put together as index.ts does. */
const told = (driverKind: string, over: { canAskOwner?: boolean; ownerAudience?: boolean; draftOnly?: boolean } = {}, integrations: Record<string, unknown> = { agents: {} }) => capabilitiesPrimer(turnCapabilityFacts({
  instance: { driverKind, displayName: driverKind, models: { default: "m", options: [] }, adapter: { capabilities: driverKind === "openclawAgent" ? { runsOnOwnTools: true } : {} } },
  integrations, peers: 0, memory: "off", imageProvider: false, canAskOwner: true, ownerAudience: true, ...over,
} as Parameters<typeof turnCapabilityFacts>[0])) + runCommandsPrompt(over.ownerAudience ?? true, over.draftOnly);

it("covers the engines Murage ships", () => { expect(ENGINES).toEqual(expect.arrayContaining(["claudeAgent", "codex", "fuigoAgent"])); });

it.each(ENGINES)("%s: the owner's turn is told to run the command itself, with approvals and sign-ins as they were", (engine) => {
  for (const canAskOwner of [true, false]) for (const integrations of [{ agents: {} }, {}]) {
    const text = told(engine, { canAskOwner }, integrations);
    expect(text).toContain("run it yourself and report what came back, instead of asking the owner to type it into a terminal.");
    expect(text).toContain("Approvals still apply, and sign-ins stay with the owner.");
    // the refusal rule stands beside it, unless the engine has approvals of its own
    if (engine !== "openclawAgent") expect(text).toContain("A refusal is a decision");
  }
});

it("an engine that mounts no Murage tools is not told to answer from memory when its own tools can do the work", () => {
  expect(told("piAgent", {}, {})).toContain("You have no Murage tools mounted in this conversation; use your engine's own tools for what they can do, answer the rest from what you know, and say when you cannot act.");
});

it.each([["a guest", { ownerAudience: false }], ["a drafts-only bot", { draftOnly: true }]])("%s: the words stay as they were", (_who, over) => {
  for (const integrations of [{ agents: {} }, {}]) expect(told("claudeAgent", over, integrations)).not.toMatch(/run it yourself|into a terminal/);
  expect(told("claudeAgent", over, {})).toContain("You have no Murage tools mounted in this conversation; answer from what you know and say when you cannot act.");
});
