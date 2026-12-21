// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING H114 case IMMEDIATE, through the learn runner's own owner-route adapter (learn-run.mjs httpApp) on a booted server
// with the scripted Claude CLI: the runner must see the bot's previous answer in what the app hands the engine for a new chat
// (C04), and must not see it for another bot or after the first chat is deleted. Synthetic text only.
// Split in four parts by run time (each under the suite's per-file budget): this one, learn-run-api-codex (the Codex command's
// fault cases), learn-run-api-credit (teaching credit and managed settings) and learn-run-api-fallback (the run-ID fallback).
import { describe, expect, it } from "vitest";
import { NAME, codexCommand, scenario, withServer } from "./learn-run-api-fixture.mjs";
import { immediateRun } from "./learn-scenario.mjs";

describe.skipIf(process.platform === "win32")("H114 IMMEDIATE through the runner's owner-route adapter", () => {
  it("sees the previous answer handed to a new chat of the same bot, not to another bot, not after the chat is deleted", async () => {
    await withServer(async app => {
      // The scenario's one-minute wait is the runner's clock; the server is real.
      const run = await immediateRun({ scenario, app, clock: { now: Date.now, sleep: async () => {} } });
      expect([run.completed, run.key]).toEqual([true, NAME]);
      expect(run.reached, "the new chat's turn carried the bot's previous answer").toBe(true);
      expect([run.otherBot.completed, run.otherBot.reached], "another bot's turn did not carry it").toEqual([true, false]);
      expect([run.afterDelete.completed, run.afterDelete.reached], "after the first chat is deleted no turn carries it").toEqual([true, false]);
    });
  }, 180_000);

  // Astra :24644 H-A: each counter run switches off the setting it names, as the owner would, read back from the app.
  it("switches each learning setting the owner has: continuity, and the bot's switch on the Memory screen", async () => {
    await withServer(async (app, call) => {
      const state = async bot => {
        const row = (await call("GET", "/api/bots?messages=0")).json.bots.find(item => item.id === bot);
        return { continuity: row.continuity === true, reflect: row.continuityOptions?.reflect === true,
          paused: (await call("GET", "/api/memory/status")).json.learning.settings.botsPaused.includes(bot) };
      };
      const on = await app.makeBot("Learn canary"), off = await app.makeBot("Learn canary off"), paused = await app.makeBot("Learn canary paused");
      await app.setLearning(on, true);
      await app.setLearning(off, false);
      await app.setLearning(paused, "memory-paused");
      expect(await state(on), "learning run").toEqual({ continuity: true, reflect: true, paused: false });
      expect((await state(off)).continuity, "c2: continuity off").toBe(false);
      expect(await state(paused), "c2 second run: continuity on, Memory-screen switch off").toEqual({ continuity: true, reflect: true, paused: true });
      expect(await app.learnedRecords(on), "a fresh bot has no learned or saved rows").toEqual([]);
    });
  }, 120_000);

  // MAIN :24548 (1): Codex has no learning step on desktop (pip-reflect-host.ts no-text-only-turn); the runner's own command runs
  // case IMMEDIATE for it and says learning is not offered. A stand-in package: its launcher boots this tree's server with the
  // scripted CLI as the "codex" instance (no Codex protocol in a container); the runner's main, judge and cleanup are the real ones.
  it.each([false])("the Codex command runs only IMMEDIATE and judges the teach turn (case=%s)", codexCommand, 480_000);
});
