// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.2 lineage-cold: the lineage work one piece of work may do, owned by the work.
//
// Every history read of the replay checks (a receipt group, a cited record, a source, a stored root set) is paid for from ONE
// allowance, and the allowance is a parameter: a reader that takes none does not compile. The first design kept it in an
// AsyncLocalStorage and switched it off with a phase marker, so a reader that ran after the marker (or outside the wrapper)
// silently read without limit. Here a closed allowance is the opposite of unlimited: spending on it stops the read with the
// limit error (MEMORY_REPLAY_LIMIT), which every check already turns into "not proven, so not shown".
import type { ReadMeter } from "./root-set-handles.ts";
import { chargeReleaseWork } from "./release-budget.ts";

/** Index rows one node of the allowance pays for. A node is a judgement (a record read, a group, a source); a row of an index scan is
 * a small share of one, but never free: a read of the history is paid for by the rows it reads. */
export const ROWS_PER_NODE = 16;
/** Lineage work one turn may spend in all: its setup (index.ts startTurn) holds one allowance, whatever checks it makes. */
export const TURN_LINEAGE_NODES = 3000;
let turnNodesOverride: number | null = null;
/** Was the wall-clock time one turn's lineage reads could take (1.0.2 lineage-cold r3). 1.0.22 (mem-strict): no allowance uses it; a loaded
 * box left recall and the owner's brief out daily. Kept for the time tests' fixtures and the warm-path proofs that name it. */
export const TURN_LINEAGE_MS = 50;
/** 1.0.18 TURNSTART r14 1E / r14.1 X2: the half of a turn's nodes the warm confirm leaves to the turn's overlapped recall. The confirm
 * charges exactly this (spend) before E1, so E1 is proven at the least room a turn within the contract can have. */
export const RECALL_RESERVE = TURN_LINEAGE_NODES / 2;
/** Was the time of a check made outside a turn's setup (a bot's own memory tool, a route; the continuity brief). 1.0.22: unused, see above. */
export const TOOL_LINEAGE_MS = 100;
/** The time of a resume check's one second look (designs/RESUME-SECOND-LOOK-1013.md). A check that ran out of time on the coldest read of
 * a process, the first turn after a start, is unfinished, not failed: this bounds the check that finishes it. Used only where the cost
 * today is a whole reset and replay; nodes bound its reads as they bound every other. */
export const RESUME_SECOND_LOOK_MS = 500;
let timeOverride: number | null | undefined;
/** Tests set the time budget of the default allowances (null: none). Unset, a test run has none, so a slow runner does not change what the
 * existing suites prove; the time tests set it. */
export function setLineageTimeBudgetForTest(ms: number | null | undefined): void { timeOverride = ms; }
const defaultMs = (ms: number): number => timeOverride !== undefined ? (timeOverride ?? Infinity) : process.env.VITEST ? Infinity : ms;
/** 1.0.22 (mem-strict): the turn, room, tool and steer allowances have no wall-clock budget; the node bound (TURN_LINEAGE_NODES) alone
 * stops them. A test may still set one (setLineageTimeBudgetForTest) to reach the limit path. */
const untimed = (): number => timeOverride !== undefined ? (timeOverride ?? Infinity) : Infinity;
/** Tests lower the allowance to reach the warming path; null is the real one. */
export function setTurnLineageNodesForTest(nodes: number | null): void { turnNodesOverride = nodes; }

export type AllowanceScope = "turn" | "room" | "tool" | "warm" | "steer" | "writer";

/** What the module that owns the lineage state does when an allowance is spent (kept out of here so this file has no imports of it). */
export const allowanceHooks = {
  /** The allowance ran out (or was closed) while `thread` was being checked: the thread wants warming, and the check is unfinished. */
  exhausted: (_thread: string): void => {},
  /** The allowance was refused work it could not pay for: the thread wants warming. */
  wanted: (_thread: string): void => {},
  /** A read made progress a later call can build on. */
  progress: (): void => {},
};

export class LineageAllowance {
  readonly scope: AllowanceScope;
  /** Why a writer's allowance exists (a writer that reads one stored set whole, bounded by the root ceiling), for grep. */
  readonly reason: string | undefined;
  remaining: number;
  spent = 0;
  /** Set once the allowance ran out or refused work: what it withheld may be only unproven, not bad. A renewal (renew) clears it. */
  get hit(): boolean { return this.hitNow; }
  set hit(value: boolean) { this.hitNow = value; if (value) this.everHit = true; }
  private hitNow = false;
  /** Whether the allowance ever ran out or refused work, renewals included (the warmer's guaranteed slice follows this). */
  everHit = false;
  /** How many times the allowance was renewed (renew): at most once. */
  private renewals = 0;
  /** The one allowance every second look of this allowance draws on (secondLook). */
  private second: LineageAllowance | undefined;
  /** Rows read and not yet paid for (a node pays for ROWS_PER_NODE rows). */
  debt = 0;
  closed = false;
  /** The wall-clock budget, the time already spent inside timed reads, and the start of the timed read in progress. */
  private readonly msBudget: number;
  private msUsed = 0;
  private sectionAt = 0;
  private depth = 0;
  /** Receipts per thread, counted once for the whole allowance (a strategy figure, never a verdict). */
  counts?: Map<string, number>;

  /** The nodes the allowance started with (a renewal restores them). */
  private readonly nodesAtStart: number;
  private constructor(scope: AllowanceScope, nodes: number, reason?: string, msBudget = Infinity) {
    this.scope = scope; this.remaining = nodes; this.nodesAtStart = nodes; this.reason = reason; this.msBudget = msBudget;
  }
  private static nodes(nodes?: number): number { return nodes ?? turnNodesOverride ?? TURN_LINEAGE_NODES; }
  /** A direct turn's setup (startTurn): one allowance for working context, replay, recall, the continuation check and output roots. */
  static turn(nodes?: number): LineageAllowance { return new LineageAllowance("turn", LineageAllowance.nodes(nodes), undefined, nodes === undefined ? untimed() : Infinity); }
  /** A room member's turn (runGroupMemberTurn). */
  static room(nodes?: number): LineageAllowance { return new LineageAllowance("room", LineageAllowance.nodes(nodes), undefined, nodes === undefined ? untimed() : Infinity); }
  /** A check made outside a turn (a tool, a route, a procedure check, consolidation, skills). */
  static tool(nodes?: number): LineageAllowance { return new LineageAllowance("tool", LineageAllowance.nodes(nodes), undefined, nodes === undefined ? untimed() : Infinity); }
  /** A memory search's own hydration (1.0.7 memory-recall-hydration D3): the nodes of a tool check, and the search's own hydration limit as
   * its time (search.ts recallHydrationLimitMs), so the search stops on its own limit, partial with what it proved, never on a stricter
   * hidden one (TOOL_LINEAGE_MS is charged for each WHOLE record read: a hundred candidates outlast it). */
  static search(ms: number): LineageAllowance { return new LineageAllowance("tool", LineageAllowance.nodes(), undefined, defaultMs(ms)); }
  /** A steer folded into a running turn. */
  static steer(nodes?: number): LineageAllowance { return new LineageAllowance("steer", LineageAllowance.nodes(nodes), undefined, nodes === undefined ? untimed() : Infinity); }
  /** One slice of the warmer; `ms` is its wall-clock budget (r14 1E: the confirm's turn-shaped half; none by default). */
  static warm(nodes: number, ms = Infinity): LineageAllowance { return new LineageAllowance("warm", nodes, undefined, ms); }
  /** For the writers that record what a turn was shown: they read ONE stored root set whole, and a stored set is never past the
   * root ceiling, so `nodes` (replay-lineage.ts writerAllowance: what a set at the ceiling costs) bounds the read by construction.
   * There is no unlimited allowance: every read of the history is paid for (grep `writerAllowance(`). */
  static writer(reason: string, nodes: number): LineageAllowance { return new LineageAllowance("writer", nodes, reason); }

  /** Runs a lineage read, its time counted against the wall-clock budget (nested reads count once). */
  timed<T>(work: () => T): T {
    if (this.depth++ === 0) this.sectionAt = performance.now();
    try { return work(); }
    finally { if (--this.depth === 0) this.msUsed += performance.now() - this.sectionAt; }
  }
  /** The wall-clock ms the timed reads have used so far, the read in progress included (r14 1E: CLEAN needs <= TURN_LINEAGE_MS / 2). */
  spentMs(): number { return this.msUsed + (this.depth > 0 ? performance.now() - this.sectionAt : 0); }
  /** Pays `count` nodes with no read behind them (r14.1 X2: the confirm's RECALL_RESERVE charge standing in for the turn's recall). Stops
   * with the limit error, as a read would, when the allowance cannot pay; no thread is named, so no warming is asked for. */
  spend(count: number): void { this.spendNodes("", count); }
  /** Whether the timed reads have used the wall-clock budget. */
  overTime(): boolean {
    if (this.msBudget === Infinity) return false;
    return this.msUsed + (this.depth > 0 ? performance.now() - this.sectionAt : 0) >= this.msBudget;
  }
  /** Stops the allowance: whatever spends on it later is refused, never free. */
  close(): void { this.closed = true; }
  /** 1.0.3 resume race (RESUME-RACE-DESIGN.md Part A): a turn whose resumed session was just reset (fail closed) rebuilds its replay and
   * memory block on this allowance. When recall or the check spent it first, that rebuild withheld everything it could not pay for and
   * the bot forgot the conversation. Renewing gives the rebuild a fresh budget, ONCE per allowance (a loop of resets cannot refill it),
   * so a turn's lineage work is at most two allowances, the second only on the reset path. It decides nothing about resuming: every
   * revoke and forget check still runs, and a line that cannot be paid for is still withheld. A closed allowance (setup over) and one
   * renewed before are refused: false. */
  renew(): boolean {
    if (this.closed || this.renewals >= 1 || this.depth > 0) return false;
    this.renewals++;
    this.remaining = this.nodesAtStart;
    this.debt = 0; this.msUsed = 0; this.hitNow = false;
    return true;
  }

  /** The allowance of a resume check's second look (designs/RESUME-SECOND-LOOK-1013.md): the same scope and nodes, its own time. Null unless
   * this allowance ran out of time with nodes left: a read too big for its nodes stays too big, and a closed allowance is over. A turn
   * makes up to three checks, so every look of this allowance draws on this ONE allowance: looks add at most one allowance in all. */
  secondLook(): LineageAllowance | null {
    if (this.closed || this.depth > 0 || this.remaining <= 0 || !this.overTime()) return null;
    return this.second ??= new LineageAllowance(this.scope, this.nodesAtStart, this.reason, defaultMs(RESUME_SECOND_LOOK_MS));
  }
  /** The second look finished and passed: the cold read that stopped the first look says nothing about the rest of the turn. */
  restartClock(): void { this.msUsed = 0; this.hitNow = false; }
  /** An allowance for reads that must not starve the reads still to come on this one (search.ts: the add-ons of a ranked word list). The final
   * read of an answer pays again for every hit it answers, a word hit and an add-on hit alike, so the add-ons may spend at most half of what
   * is left after the room (`nodes`, `ms`) the word list's own final read needs. What the fork spent is charged here by `absorb`. */
  forkAfterReserve(nodes: number, ms: number): LineageAllowance {
    const fork = new LineageAllowance(this.scope, Math.max(0, Math.floor((this.remaining - nodes) / 2)), this.reason,
      this.msBudget === Infinity ? Infinity : Math.max(0, Math.floor((this.msBudget - this.spentMs() - ms) / 2)));
    fork.closed = this.closed;
    return fork;
  }
  /** Charges what a fork spent (never more than it was given, so this never runs the allowance out). */
  absorb(fork: LineageAllowance): void {
    this.spent += fork.spent; this.remaining -= fork.spent; this.msUsed += fork.msUsed;
  }
  /** What may still be spent (0: closed or spent). */
  room(): number { return this.closed || this.overTime() ? 0 : Math.max(0, this.remaining); }
  /** Whether nothing more can be paid for. */
  spentOut(): boolean { return this.closed || this.remaining <= 0 || this.overTime(); }

  private exhaust(thread: string): never {
    this.hit = true;
    if (thread) allowanceHooks.exhausted(thread);
    throw new Error("MEMORY_REPLAY_LIMIT");
  }
  /** Notes that work was refused because it could not be paid for (the caller decides what it does next). */
  refuse(thread: string): void { this.hit = true; if (thread) allowanceHooks.wanted(thread); }
  /** Pays `count` nodes; stops with the limit error when it cannot. */
  spendNodes(thread: string, count: number): void {
    chargeReleaseWork(count);
    if (this.closed || this.overTime()) this.exhaust(thread);
    // what is charged never passes what the allowance held: a charge that does not fit is paid up to the room left, and the read it was for is not made
    this.spent += Math.min(count, Math.max(0, this.remaining)); this.remaining -= count;
    if (this.remaining < 0) this.exhaust(thread);
  }
  /** Pays for `rows` index rows read outside a judge. With no room left nothing is read: it stops first. */
  spendRows(thread: string, rows: number): void {
    chargeReleaseWork(rows);
    if (this.closed || this.overTime()) this.exhaust(thread);
    if (this.remaining <= 0) this.exhaust(thread);
    this.debt += rows;
    const nodes = Math.floor(this.debt / ROWS_PER_NODE);
    if (!nodes) return;
    this.debt -= nodes * ROWS_PER_NODE;
    this.spendNodes(thread, nodes);
  }
  /** Reserves a read BEFORE it is made: stops (the limit error) unless what is left can pay for up to `rows` rows. The read then pays
   * for the rows it actually read (spendRows), so a bounded read is never started that the allowance could not cover, and a small
   * read is not charged as a large one. */
  reserveRows(thread: string, rows: number): void {
    chargeReleaseWork();
    if (this.closed || this.overTime() || this.remaining * ROWS_PER_NODE - this.debt < rows) this.exhaust(thread);
  }
  /** How many rows a read of `want` rows may take now: the most the room left can pay for. With no room left nothing is read. */
  rowRoom(thread: string, want: number): number {
    chargeReleaseWork();
    if (this.closed || this.overTime()) this.exhaust(thread);
    if (this.remaining <= 0) this.exhaust(thread);
    return Math.min(want, this.remaining * ROWS_PER_NODE);
  }
  /** Stops as an allowance does: a read found more rows than the allowance could pay for. */
  readTooBig(thread: string): never { this.exhaust(thread); }
  /** The reads of a stored root set's chain (root-set-handles.ts), paid for from this allowance. */
  meter(thread: string): ReadMeter {
    return {
      room: () => this.room() * ROWS_PER_NODE,
      take: rows => { this.spendRows(thread, rows); allowanceHooks.progress(); },
    };
  }
}

/** A resume check, timed against its allowance, with one second look when it stopped on the clock (designs/RESUME-SECOND-LOOK-1013.md). A
 * reason other than these two is a real answer and stands. Not finishing is not a pass: a second look that does not finish clean resets
 * the session as the first would have, with its own reason. */
export function withSecondLook(allowance: LineageAllowance, why: { reason?: string }, check: (allowance: LineageAllowance) => boolean): boolean {
  if (!allowance.timed(() => check(allowance))) return false;
  if (why.reason !== "lineage-warming" && why.reason !== "checking" && !why.reason?.startsWith("checking:")) return true;
  const second = allowance.secondLook();
  if (!second) return true;
  delete why.reason;
  if (second.timed(() => check(second))) return true;
  allowance.restartClock();
  return false;
}
