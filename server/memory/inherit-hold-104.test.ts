// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// READER-PRIVACY-104 (U07, the inherit hold): fresh memory written while a content revoke is walked is held only as long as the revoke can
// reach it. A forget seeds the flow of its supporting sources' scopes and capture threads at commit (R1, R2), so the flow gate's closure is
// whole; a late memory child then inherits its parent's own scope window, and a `*` window only from a job this build did not certify (R3 a,
// b); an uncertified single forget past its gate holds every late child to its tidy (R3 c). Before: every record written by import,
// pin-copy, correction, consolidation or extraction during any content walk read "checking" until that walk's tidy (up to hours).
// REWRITE-THIN (q1026-l5revokewalk, MAIN-RULING :22476): the seed, `*` window, hold, flow-gate, frontier and drain assertions are deleted
// (DESIGN-REVOKE-SIMPLE-1026 D-3, D-4, D-5); the reader verdicts are kept with the old test's own settled (after-drain) values.
// SIMPLE witness: server/memory/revoke-simple-1026.test.ts W9; revoke-marker.test.ts A2 (records on a forgotten record's source), F1.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as marker from "./revoke-marker.ts";
import { commitRevoke, inheritEdge } from "./revoke-commit.ts";
import { denyLookup, refsLookup } from "./deny-read.ts";
import { OWNER_TURN_READER, type MemoryRef } from "./lineage-types.ts";
import { CONTENT, WritetimeFixture } from "./testing/writetime-fixture.ts";

type Db = DatabaseSync;
const tx = <T>(db: Db, run: () => T): T => { db.exec("BEGIN IMMEDIATE"); try { const out = run(); db.exec("COMMIT"); return out; } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; } };
const pathOf = (db: Db) => String((db.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>).find(r => r.name === "main")!.file);
const verdict = (db: Db, ref: MemoryRef) => refsLookup(db, [{ kind: "memory", ref }], CONTENT).state;
const lineVerdict = (db: Db, thread: string, messageId: string, reader = CONTENT) => denyLookup(db, { threadId: thread, lines: [{ messageId, author: "generated" }] }, reader).get(messageId)?.state;

/** Astra's interleaving (codex-jobs/astra-103-inherit-scope): X in A and P in B both cite S, captured in B from thread TS at line 20 (a
 * generated line at 15 precedes it, one at 30 follows); an unrelated import scope IMP and a copy scope D. */
function store(): WritetimeFixture {
  const fx = new WritetimeFixture();
  fx.cert(true).scope("A").scope("B").scope("D").scope("IMP");
  fx.reply("TS", "TS-15", 15).owner("TS", "TS-20", 20).reply("TS", "TS-30", 30);
  fx.source("S", "B", { thread: "TS", message: "TS-20" });
  fx.record("X", 1, "A", ["S"]).record("P", 1, "B", ["S"]);
  fx.db.prepare("UPDATE memory_lsn SET next=max(next,5000) WHERE id=1").run();
  return fx;
}
/** The owner forgets X: a real commit. */
function forget(db: Db, id = "X"): number {
  return tx(db, () => commitRevoke(db, { kind: "memory", ref: { kind: "record", id, version: 1 }, cause: "forget" }, { inline: false }));
}
/** An import (import.ts): a pinned record of an unrelated scope with evidence from its imported source, in one transaction. */
function importPinned(fx: WritetimeFixture, id = "IR", scope = "IMP"): MemoryRef {
  const db = fx.db;
  tx(db, () => {
    fx.scope(scope).source(`${id}-src`, scope, { kind: "legacy-import" });
    fx.record(id, 1, scope, [`${id}-src`]);
    inheritEdge(db, { kind: "record", id, version: 1 }, { kind: "source", id: `${id}-src` });
  });
  return { kind: "record", id, version: 1, scopeId: scope };
}
/** A pin-copy (authority.ts promote): P (cites S, outside X's own forward closure) copied into D. */
function copyOfP(fx: WritetimeFixture, id = "C", parent = "P", scope = "D"): MemoryRef {
  const db = fx.db;
  tx(db, () => {
    fx.scope(scope).record(id, 1, scope).derive(parent, 1, id, 1);
    inheritEdge(db, { kind: "record", id, version: 1 }, { kind: "record", id: parent, version: 1 });
  });
  return { kind: "record", id, version: 1, scopeId: scope };
}

describe("READER-PRIVACY-104 U07: fresh memory while a forget is walked", () => {
  let fx: WritetimeFixture | null = null;
  beforeEach(() => { marker.setScopeFlowEdgesRecorded(true); });
  afterEach(() => { fx?.close(); fx = null; });

  it("T1: an imported pinned record of an unrelated scope is shown after the flow gate while the walk still runs", () => {
    fx = store();
    forget(fx.db);
    const ir = importPinned(fx);
    expect.soft(verdict(fx.db, ir), "an unrelated import").toBe("shown");                                    // old :96, :98
    expect.soft(verdict(fx.db, { kind: "record", id: "X", version: 1, scopeId: "A" }), "the forgotten record").toBe("withheld"); // old :99
  });

  it("T2: a copy of a record that only shares a supporting source with X is held from its write until the walk marks it, then withheld", () => {
    fx = store();
    forget(fx.db);
    const c = copyOfP(fx);
    const c2 = copyOfP(fx, "C2"); // a copy written later inherits the same way
    // old settled values (old :121, after the drain)
    expect.soft(verdict(fx.db, { kind: "record", id: "P", version: 1, scopeId: "B" }), "P rests on S, X's supporting source").toBe("withheld");
    // NOT PROMISED (S1, DESIGN-REVOKE-SIMPLE-1026 :31-33; board :21374, owner reader): a pin-copy (derivation, no shared evidence); old settled value was withheld
    expect.soft(verdict(fx.db, c), "C, a pin-copy of P").toBe("shown");
    expect.soft(verdict(fx.db, c2), "C2, a later pin-copy of P").toBe("shown");
  });

  it("T2b: a copy of a record whose scope row is stamped after the record (evidence added at activation) is held from its write until the walk marks it", () => {
    fx = store();
    const db = fx.db;
    // Q in C created at one slot; its evidence for S (an owner invitation accepted at activation, authority.ts) arrives 1_000 slots later
    fx.scope("C").record("Q", 1, "C");
    db.prepare("UPDATE memory_lsn SET next=next+1000 WHERE id=1").run();
    db.prepare("INSERT INTO memory_evidence(record_id,record_version,source_id,source_revision,start_byte,end_byte) VALUES('Q',1,'S',1,0,3)").run();
    forget(db);
    const cq = copyOfP(fx, "CQ", "Q"); // a pin-copy of Q into D
    const cq2 = copyOfP(fx, "CQ2", "Q", "D2"); // a later copy into a scope nothing else reaches
    // old settled values (old :151, after the drain)
    expect.soft(verdict(db, { kind: "record", id: "Q", version: 1, scopeId: "C" }), "Q rests on S").toBe("withheld");
    // NOT PROMISED (S1, DESIGN-REVOKE-SIMPLE-1026 :31-33; board :21374, owner reader): a pin-copy (derivation, no shared evidence); old settled value was withheld
    expect.soft(verdict(db, cq), "CQ, a pin-copy of Q").toBe("shown");
    expect.soft(verdict(db, cq2), "CQ2, a later pin-copy of Q").toBe("shown");
  });

  it("T3c: the capture thread is held from the capture line, not from its first line", () => {
    fx = store();
    forget(fx.db);
    // Deny-rule D2 (MAIN 2026-11-26T22:27:29Z): the Forget commits a durable range before the walk runs.
    expect(lineVerdict(fx.db, "TS", "TS-15", OWNER_TURN_READER), "the owner's earlier reply stays visible").toBe("shown");
    expect(lineVerdict(fx.db, "TS", "TS-30", OWNER_TURN_READER), "the owner's later reply is withheld before the walk").toBe("withheld");
    expect(lineVerdict(fx.db, "TS", "TS-15"), "a generated line before the capture").toBe("shown"); // old :158
  });

  it("T4: a restart mid-walk keeps the holds", () => {
    fx = store();
    forget(fx.db);
    const c = copyOfP(fx);
    const ir = importPinned(fx);
    const file = pathOf(fx.db);
    fx.db.close();
    const db = new DatabaseSync(file); // a restart
    try {
      expect.soft(verdict(db, ir), "an unrelated import").toBe("shown");    // old :255, :258
      // NOT PROMISED (S1, DESIGN-REVOKE-SIMPLE-1026 :31-33; board :21374, owner reader): a pin-copy (derivation, no shared evidence); old settled value was withheld (old :257)
      expect.soft(verdict(db, c), "C, a pin-copy of P").toBe("shown");
    } finally { db.close(); }
  });
});
