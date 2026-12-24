// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Sean 12-09 audit H25 ("keep the cooldown"): the per-rule cooldown of decide() step 4 holds at No limits too. Driven
// through the runtime index.ts wires (createBotCallsRuntime, world.noLimits as server/index.ts passes it), not decide().
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { initializeMessageTables } from "./message-tables.ts";
import { initializeMobilePush } from "./mobile-push-store.ts";
import { initializeBotCalls, insertCallRule, setBotCallsEnabled } from "./bot-calls-schema.ts";
import { admitIntent, getIntent } from "./bot-calls-machine.ts";
import { createBotCallsRuntime, type CallOutbox } from "./bot-calls-runtime.ts";

const T0 = 1_800_000_000_000;
const dbs: DatabaseSync[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

function setup(noLimits: boolean) {
  const db = new DatabaseSync(":memory:"); dbs.push(db);
  initializeMessageTables(db); initializeMobilePush(db); initializeBotCalls(db);
  setBotCallsEnabled(db, "scout", true);
  const now = T0;
  const outbox: CallOutbox = { ringCall: () => 1, noteCall: () => 1, resolveCall: () => 1, dropCallNotes: () => 0, sendNow: async () => ({ attempted: 0 }) };
  const runtime = createBotCallsRuntime({
    db: () => db, outbox, card: () => {},
    world: { quietHours: () => false, voiceReady: () => true, ringingDevice: () => true, factValid: () => true, calendar: async () => "free", noLimits: () => noLimits },
    hint: () => {}, threadRunning: () => false, senderOf: () => null, turnEndedAt: () => null, startOutbox: () => {}, now: () => now,
  });
  runtime.boot();
  const ruleId = insertCallRule(db, { kind: "watch", params: { watchId: "w" }, how: "ring", botId: "scout" }, T0);
  let n = 0;
  const admit = () => admitIntent(db, { botId: "scout", ruleId, threadId: "t1", factKind: "watch.changed", factKey: `k${n++}`, factAt: now }, now)!;
  const settle = () => new Promise<void>((r) => setTimeout(r, 20));
  return { db, runtime, admit, settle };
}
const final = (db: DatabaseSync, id: string) => { const i = getIntent(db, id)!; return { state: i.state, outcome: i.outcome, last: i.receipt.steps.at(-1) }; };

describe("H25: the per-rule cooldown holds at No limits", () => {
  for (const [label, previous] of [["rang 10 minutes ago", "rang"], ["declined 1 hour ago", "declined"]] as const) {
    for (const noLimits of [false, true]) {
      it(`a second call on the rule it ${label} texts instead of ringing (noLimits=${noLimits})`, async () => {
        const t = setup(noLimits);
        const first = t.admit();
        if (previous === "rang") t.db.prepare("UPDATE bot_calls SET state='done', outcome='missed', rang_at=?, ended_at=? WHERE id=?").run(T0 - 10 * 60_000, T0 - 9 * 60_000, first);
        else t.db.prepare("UPDATE bot_calls SET state='done', outcome='declined', created_at=?, rang_at=NULL, ended_at=? WHERE id=?").run(T0 - 3 * 3600_000, T0 - 3600_000, first);
        const second = t.admit();
        t.runtime.admitted(second);
        await t.settle();
        expect(final(t.db, second)).toMatchObject({ state: "done", outcome: "texted", last: { check: "cooldown", result: "cooling" } });
        t.runtime.stop();
      });
    }
  }
  it("control: with no earlier call on the rule, No limits rings", async () => {
    const t = setup(true);
    const id = t.admit();
    t.runtime.admitted(id);
    await t.settle();
    expect(final(t.db, id).state).toBe("ringing");
    t.runtime.stop();
  });
});
