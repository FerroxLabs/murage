// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { activeMessages, busyClaims, cardOnly, failure, fixture, flag, refuse, startFixture, zero } from "./testing/gateway-busy-resend-fixture.ts";

describe("Cloud home", () => {
  beforeAll(() => startFixture(true), 120_000);
  afterAll(async () => { await fixture?.close(); });

  it.each([false, true])("resends once after the Flux wait and normal teardown (second refusal %s)", async repeat => {
    const run = await refuse({ ...failure, usage: zero }, {
      repeat, successUsage: { ...zero, inputTokens: 2, outputTokens: 1, costUsdTicks: 25_000_000 },
    });
    await expect.poll(() => run.prompts().length, { timeout: 35_000 }).toBe(2).catch(async cause => {
      const card = (await cardOnly(run.bot.threadId)).map(at => at === undefined ? "manual" : "scheduled");
      const claims = busyClaims(run.bot.threadId).map(row => row.state);
      throw new Error(`Cloud resend receipt: ${JSON.stringify({ card, claims, cancellation: run.cancellation() })}`, { cause });
    });
    const [original, resent] = run.prompts();
    expect(resent.at - original.at).toBeGreaterThanOrEqual(3_000);
    const closed = readFileSync(flag("fixture-relay-closed.jsonl"), "utf8").trim().split("\n")
      .map(line => JSON.parse(line) as { threadId: string; at: number }).find(row => row.threadId === run.bot.threadId);
    expect(closed?.at).toBeGreaterThanOrEqual(original.at);
    expect(closed?.at).toBeLessThanOrEqual(resent.at);
    expect(run.prompts().every(prompt => prompt.target === "primary" && prompt.sameText)).toBe(true);
    if (repeat) {
      await expect.poll(() => cardOnly(run.bot.threadId)).toEqual([undefined]);
    } else {
      await expect.poll(async () => (await activeMessages(run.bot.threadId)).filter(row => row.text === "The fixture answer.")).toHaveLength(1);
      expect(await cardOnly(run.bot.threadId)).toEqual([]);
    }
    await sleep(4_000);
    expect(run.prompts()).toHaveLength(2);
  }, 50_000);
});
