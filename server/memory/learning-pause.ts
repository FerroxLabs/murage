// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { classifyLocalHostname } from "../../shared/local-models.ts";
import { transaction } from "../database.ts";
import type { LearningGate } from "./learning-send.ts";

export const LEARNING_HTTP_TIMEOUT_MS = 130_000;
export const LOCAL_LEARNING_TIMEOUT_MS = 60_000;
export function learningHttpTimeout(url: URL, localMs: number) {
  return classifyLocalHostname(url.hostname) === "public" ? LEARNING_HTTP_TIMEOUT_MS : localMs;
}
const waits = [5, 15, 30, 60];
type Pause = { failures: number; until: number; probe?: string };
const active = new Map<LearningGate, LearningAttempt>();

// Reflection returns its verdict to PIP even on failure. Only the transport knows why the text is empty.
export function reportLearningInterruption(gate: LearningGate) {
  const call = active.get(gate);
  if (call) call.interrupted = true;
}

function binding(connection: string) {
  const key = connection.startsWith("@murage/flux-") ? "@murage/flux" : connection;
  return "learning-pause:" + createHash("sha256").update(key).digest("hex");
}
function read(db: DatabaseSync, id: string): Pause {
  const row = db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(id);
  return row ? JSON.parse(String(row.intent)) : { failures: 0, until: 0 };
}
export function learningWaiting(db: DatabaseSync, connection?: string | null) {
  return !!connection && read(db, binding(connection)).failures >= 3;
}

// The other slot may have opened a pause while this call was waiting for its engine.
export function learningReleaseAllowed(db: DatabaseSync, gate: LearningGate) {
  const call = active.get(gate);
  if (!call?.id) return true;
  const state = read(db, call.id);
  return state.failures < 3 || (!!call.probe && state.probe === call.probe && gate.released === call.before);
}

export function cancelForgottenLearning() {
  for (const [gate, call] of active) {
    if (gate.released > call.before) try { gate.check(); } catch { call.cancel.abort(); }
  }
}

export class LearningAttempt {
  readonly id?: string;
  readonly cancel = new AbortController();
  readonly before: number;
  interrupted = false;
  probe?: string;
  retryAfter?: number;
  private scope = "";
  private db?: DatabaseSync;

  private gate?: LearningGate;
  constructor(connection: string | undefined, gate?: LearningGate) {
    this.gate = gate;
    if (connection) this.id = binding(connection);
    this.before = gate?.released ?? 0;
  }

  // Inside the existing BEGIN IMMEDIATE. A crash leaves at most one bounded probe lease.
  admit(db: DatabaseSync, scope: string) {
    this.db = db;
    this.scope = scope;
    if (!this.id) return true;
    const state = read(db, this.id);
    if (state.failures < 3) return true;
    if (state.until > Date.now()) {
      this.retryAfter = state.probe ? Date.now() + 1000 : state.until;
      return false;
    }
    this.probe = randomUUID();
    this.save(db, { ...state, probe: this.probe, until: Date.now() + 300_000 });
    return true;
  }

  start(signal: AbortSignal, ms = LEARNING_HTTP_TIMEOUT_MS) {
    if (this.gate) active.set(this.gate, this);
    return AbortSignal.any([signal, this.cancel.signal, AbortSignal.timeout(ms)]);
  }

  finish(outcome: "success" | "failure" | "cancelled") {
    if (this.gate) active.delete(this.gate);
    const id = this.id;
    if (!id || !this.db?.isOpen || (outcome === "cancelled" && !this.probe)) return;
    if (outcome === "success" && !read(this.db, id).failures) return;
    transaction(db => {
      if (db !== this.db) return;
      const state = read(db, id);
      if (outcome === "success") {
        db.prepare("DELETE FROM memory_scope_bindings WHERE id=?").run(id);
        return;
      }
      if (state.probe !== this.probe || (state.failures >= 3 && !this.probe)) return;
      const failures = Math.min(6, state.failures + Number(outcome === "failure"));
      const until = failures < 3 || outcome === "cancelled" ? 0 : Date.now() + waits[failures - 3]! * 60_000;
      this.retryAfter = until || undefined;
      this.save(db, { failures, until });
    });
  }

  private save(db: DatabaseSync, state: Pause) {
    db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'system','learning-pause',0,'granted',?) ON CONFLICT(id) DO UPDATE SET intent=excluded.intent")
      .run(this.id!, this.scope, JSON.stringify(state));
  }
}
