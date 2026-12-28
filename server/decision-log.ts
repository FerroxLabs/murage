// The authorization DECISION log: one fleet-wide, append-only NDJSON file
// answering "which tool call was allowed, denied, or carded — by which
// rule, when, for which bot".
//
// The per-thread event log (harness/bus.ts) cannot answer that. It records
// that a request opened and later resolved, but the WHY — a grant waved it
// through, a guard held it, an unattended block overrode a grant that
// would otherwise have fired — exists only for a moment at the fold point
// and is gone by the time the event is on disk. So the fold writes the
// reason down here at the moment it is known, and the human-answer path
// writes a second row when a card comes back.
//
// Same discipline as the event tee: 0600 (rows name tools and command
// lines), through redactSecrets (summaries carry whatever the agent typed,
// credentials included), and fire-and-forget — an audit log must never
// take down the decision it is auditing.
//
// Deliberately NOT covered: ask_bot peer-approval cards. They never cross
// the runtime bus (peer-approval.ts appends its cards straight to the
// store), so wiring them here would mean a second, parallel tap — a
// separate change if it earns its keep.
import { readFileSync } from "node:fs";

import { writeFileAtomic } from "./atomic.ts";
import { appendFile } from "./counted-fs-promises.ts";
import { rename, stat } from "node:fs/promises";
import { join } from "node:path";

import type { AutoVerdictSource } from "./auto-approve.ts";
import { redactSecrets } from "./redact.ts";
import { bareToolName, persistedRow, SHELL_ASK_TOOLS, SHELL_LABEL } from "./runtime-event-out.ts";

export type DecisionKind =
  /** Rule 72: a narrowing denial delivered to the engine with its reason */
  | "auto-denied"
  | "auto-approved"
  | "card-shown"
  | "user-approved"
  | "user-denied"
  /** APPROVE-ALL (design 6.4): the owner's Allow once given through Approve all. Kept apart from "user-approved", so
   * bot learning, which reads only user-approved and user-denied, never takes a bulk yes as a lesson. */
  | "user-approved-bulk"
  /** APPROVE-ALL: a card in an Approve all batch that was not approved; nothing was answered. Not an approval. */
  | "bulk-skipped"
  | "review-would-approve"
  | "review-would-deny"
  /** 0.1.52 ASK2: a question the engine stopped waiting on with no answer
   * (timeout, turn end, restart), and one the owner explicitly skipped.
   * An answer itself is conversation, not authorization, and is not logged. */
  | "question-expired"
  | "question-skipped"
  /** 0.1.52 FUIGOTRUST1: the owner's answer to a folder-trust card — an
   * authorization for a folder's own files, remembered by workspace. */
  | "folder-trusted"
  | "folder-untrusted"
  /** The owner forgot one stored folder decision by its exact key. */
  | "folder-forgotten"
  | "log-omitted";

/** Who or what produced the decision. The AutoVerdictSource values carry
 * straight through from auto-approve.ts; `question` marks cards a rule may
 * never answer, `auto-fallback` a card shown after delivery failed, `routine`
 * a durable chat scheduling proposal, `skill` a staged learned-skill card,
 * `user` the human's answer, and auto-review sources the isolated model reviewer. */
export type DecisionSource =
  | AutoVerdictSource
  /** Rule 67: Codex started a call no hook decision allowed (the tripwire) */
  | "observed"
  | "question"
  | "auto-fallback"
  /** An image made with no card because of the bot's Images setting
   * (server/image-approval.ts); by level it is "full-access" or "no-limits". */
  | "image-setting"
  | "routine"
  | "skill"
  | "user"
  | "auto-review"
  | "auto-review-shadow"
  | "logger";

export interface DecisionRow {
  at: string;
  threadId: string;
  requestId?: string;
  botId?: string;
  botName?: string;
  tool?: string;
  summary?: string;
  decision: DecisionKind;
  source: DecisionSource;
  /** which rule decided: a guard's regex source, or the granted key */
  rule?: string;
  /** the turn ran with nobody at the keyboard when this was decided */
  unattended?: boolean;
  /** Diagnostic rows unavailable because of overload, oversize or write failure. */
  omitted?: number;
  /** APPROVE-ALL: the batch this row was answered or skipped in, and how many cards it held */
  batchId?: string;
  batchSize?: number;
}

const FILE_NAME = "decisions.ndjson";

// Rotation is logrotate at its simplest: when the live file crosses the cap
// it becomes `.1` (clobbering the previous `.1`) and a fresh file starts.
// Total disk is bounded at ~2× the cap; at a few hundred bytes per row that
// is years of human-scale approvals, and anything fancier — dated segments,
// compression — is more machinery than an audit trail this size warrants.
const MAX_BYTES = 4 * 1024 * 1024;
export const DECISION_MAX_PENDING_BYTES = 1024 * 1024;
export const DECISION_MAX_PENDING_RECORDS = 256;
export const DECISION_MAX_RECORD_BYTES = 64 * 1024;
interface WriteQueue {
  items: Array<{ encoded: string; bytes: number; maxBytes: number }>;
  bytes: number;
  omitted: number;
  markerBytes: number;
  maxBytes: number;
  running?: Promise<void>;
}
const writeQueues = new Map<string, WriteQueue>();
const addOmissions = (queue: WriteQueue, count = 1) => { queue.omitted = Math.min(Number.MAX_SAFE_INTEGER, queue.omitted + count); };

async function writeDecision(
  dataDir: string,
  encoded: string,
  maxBytes: number,
): Promise<void> {
  const file = join(dataDir, FILE_NAME);
  try {
    if ((await stat(file)).size >= maxBytes) await rename(file, `${file}.1`);
  } catch {
    /* no live file yet — nothing to rotate */
  }
  await appendFile(file, encoded, { mode: 0o600 });
}

async function drain(dataDir: string, queue: WriteQueue): Promise<void> {
  while (queue.items.length || queue.omitted) {
    const item = queue.items[0];
    if (item) {
      try { await writeDecision(dataDir, item.encoded, item.maxBytes); }
      catch {
        // Keep bounded evidence of the gap, not rows or a retry promise chain.
        addOmissions(queue, queue.items.length);
        queue.items = []; queue.bytes = 0;
        return;
      }
      queue.items.shift(); queue.bytes -= item.bytes;
    } else {
      const omitted = queue.omitted;
      queue.omitted = 0;
      const encoded = JSON.stringify({ at: new Date().toISOString(), threadId: "", decision: "log-omitted", source: "logger", omitted,
        summary: "Diagnostic decision rows omitted by queue/record limits or write failure; authorization and transcript records are unchanged." }) + "\n";
      queue.markerBytes = Buffer.byteLength(encoded);
      try { await writeDecision(dataDir, encoded, queue.maxBytes); }
      catch { addOmissions(queue, omitted + queue.items.length); queue.items = []; queue.bytes = 0; return; }
      finally { queue.markerBytes = 0; }
    }
  }
}

/** Watchers of the decision site. A watcher sees every row as it is appended
 * (before redaction and queueing) and can never change or delay it: it runs
 * inside try/catch, and an audit log must not fail because a watcher did.
 * Bot learning uses one to record the owner's own answers (source "user"). */
type DecisionWatcher = (dataDir: string, row: Omit<DecisionRow, "at">) => void;
const decisionWatchers = new Set<DecisionWatcher>();
export function onDecisionAppended(watcher: DecisionWatcher): () => void {
  decisionWatchers.add(watcher);
  return () => { decisionWatchers.delete(watcher); };
}

// Astra r1 H11 (MurageMain ruling 2026-11-06): a decision row is written through the one persisted-row sanitizer
// (runtime-event-out.ts persistedRow), at this one choke point, so every route (card shown, a person's answer, an automatic
// approval, a tripwire, a folder decision) is covered. `summary` and `rule` are fixed labels: a summary is the command or the
// file the agent named, a rule a guard's regex or a granted key built from a command. The tool, the decision, its source and
// the ids stay. Watchers (above) still see the row as given: they run in memory and write none of its text.
const isShellTool = (tool: unknown): boolean => typeof tool === "string" && SHELL_ASK_TOOLS.has(bareToolName(tool));
/** A rule's fixed label: the tool family it names (`shell:echo` -> `shell`, `Bash:git` -> `Bash`), else `rule`. */
const RULE_FAMILY = /^([A-Za-z_][A-Za-z0-9_.-]{0,63})(?=[:(=])/;
/** NOLIMITS-MEANS-IT 2.3: a gate file a clean owner line ran is logged by its row. The row id is Murage's own (ruleRowId), one
 *  word, so the shape is the whole rule; anything else falls back to the family. `held=waived` is Murage's own fixed word: a text
 *  the reader could not follow that ran on a clean owner line. */
const HELD_GATE_ROW = /^held=(?:gate:[A-Za-z0-9_-]{1,64}|waived)$/;
function decisionSummaryLabel(row: Omit<DecisionRow, "at">): string {
  if (isShellTool(row.tool)) return SHELL_LABEL;
  if (row.source === "question") return "question";
  if (row.decision.startsWith("folder-")) return "folder";
  return "tool";
}
/** A decision row as the log keeps it. Exported for tests. */
export function loggedDecision(row: DecisionRow): Record<string, unknown> {
  const family = typeof row.rule === "string" ? RULE_FAMILY.exec(row.rule)?.[1] : undefined;
  return persistedRow(
    { at: row.at, threadId: row.threadId, requestId: row.requestId, botId: row.botId, decision: row.decision, source: row.source, unattended: row.unattended, omitted: row.omitted, batchId: row.batchId, batchSize: row.batchSize },
    {
      // the bot is named by its id: a bot's name is free text the owner typed, and the sink allowlist writes none (no reader of
      // the log reads the name; a caller that shows one looks it up by botId)
      tool: row.tool === undefined ? undefined : typeof row.tool === "string" && /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/.test(row.tool) ? row.tool : "tool",
      summary: row.summary === undefined ? undefined : decisionSummaryLabel(row),
      rule: row.rule === undefined ? undefined : typeof row.rule === "string" && HELD_GATE_ROW.test(row.rule) ? row.rule : family ?? "rule",
    },
  );
}

/** Append one decision row. Fire-and-forget, mirroring the event bus tee:
 * the fold that calls this is delivering approvals and cards, and a full
 * disk must not turn into denied tools. */
export function appendDecision(
  dataDir: string,
  row: Omit<DecisionRow, "at">,
  opts?: { maxBytes?: number },
): void {
  for (const watcher of decisionWatchers) { try { watcher(dataDir, row); } catch { /* a watcher never affects the log */ } }
  let queue = writeQueues.get(dataDir);
  if (!queue) {
    queue = { items: [], bytes: 0, omitted: 0, markerBytes: 0, maxBytes: opts?.maxBytes ?? MAX_BYTES };
    writeQueues.set(dataDir, queue);
  }
  // Encode/redact before retaining anything. The bounds include the current
  // write; already-admitted records stay FIFO. Overload retains only a count.
  try {
    const encoded = JSON.stringify(redactSecrets(loggedDecision({ at: new Date().toISOString(), ...row }))) + "\n";
    const bytes = Buffer.byteLength(encoded);
    if (bytes > DECISION_MAX_RECORD_BYTES || queue.bytes + queue.markerBytes + bytes > DECISION_MAX_PENDING_BYTES || queue.items.length + (queue.markerBytes ? 1 : 0) >= DECISION_MAX_PENDING_RECORDS) addOmissions(queue);
    else {
      queue.items.push({ encoded, bytes, maxBytes: opts?.maxBytes ?? MAX_BYTES });
      queue.bytes += bytes;
    }
  } catch { addOmissions(queue); }
  if (!queue.running) {
    const current = queue;
    current.running = drain(dataDir, current).finally(() => {
      current.running = undefined;
      if (!current.items.length && !current.omitted) writeQueues.delete(dataDir);
    });
  }
}

/** Bounded diagnostic counters; never exposes retained row content. */
export function decisionLogQueueStatus(dataDir: string) {
  const queue = writeQueues.get(dataDir);
  return { pendingBytes: (queue?.bytes ?? 0) + (queue?.markerBytes ?? 0), pendingRecords: (queue?.items.length ?? 0) + (queue?.markerBytes ? 1 : 0), omitted: queue?.omitted ?? 0 };
}

/** Test/shutdown seam: wait until every decision already queued for this
 * directory has reached disk. Normal request paths deliberately do not wait. */
export async function flushDecisionLog(dataDir: string): Promise<void> {
  await writeQueues.get(dataDir)?.running;
}

const isDecisionRow = (value: unknown): value is DecisionRow =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as DecisionRow).at === "string" &&
  typeof (value as DecisionRow).threadId === "string" &&
  typeof (value as DecisionRow).decision === "string" &&
  typeof (value as DecisionRow).source === "string";

/** The newest `limit` rows, oldest first — the same order the inspector
 * uses for thread events. Reads `.1` before the live file so a request
 * right after a rotation still sees history instead of a nearly empty
 * log; whole-file reads are fine here because rotation caps both files,
 * unlike the unbounded per-thread event logs that need a tail walk. */
export function readDecisions(dataDir: string, limit: number): DecisionRow[] {
  const file = join(dataDir, FILE_NAME);
  const rows: DecisionRow[] = [];
  for (const path of [`${file}.1`, file]) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const value: unknown = JSON.parse(line);
        if (isDecisionRow(value)) rows.push(value);
      } catch {
        /* a line torn mid-write — skip the fragment, keep the rest */
      }
    }
  }
  return rows.slice(-limit);
}

/** The thread id a redacted row carries once its conversation is deleted. */
export const DELETED_CONVERSATION = "deleted-conversation";

/** A deleted conversation keeps its audit trail (that an approval happened:
 * when, which bot, which tool, what was decided) but loses what it said and
 * where: summary, rule, request id and thread id go. Both the live file and
 * the rotated `.1` are rewritten atomically after the write queue drains,
 * with no await between the read and the rename, so no queued row is lost. */
export async function redactDecisionsForThreads(dataDir: string, threadIds: readonly string[]): Promise<number> {
  const gone = new Set(threadIds);
  if (!gone.size) return 0;
  await flushDecisionLog(dataDir);
  let changed = 0;
  const failed: unknown[] = [];
  const file = join(dataDir, FILE_NAME);
  for (const path of [file, `${file}.1`]) try {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    let touched = false;
    const lines = text.split("\n").map((line) => {
      if (!line) return line;
      try {
        const value: unknown = JSON.parse(line);
        if (!isDecisionRow(value) || !gone.has(value.threadId)) return line;
        touched = true;
        changed++;
        const { at, botId, botName, tool, decision, source, unattended, batchId, batchSize } = value;
        return JSON.stringify({ at, threadId: DELETED_CONVERSATION, ...(botId ? { botId } : {}), ...(botName ? { botName } : {}), ...(tool ? { tool } : {}), decision, source, ...(unattended ? { unattended } : {}),
          // an Approve all row keeps that it was one, and of how many (APPROVE-ALL 6.4)
          ...(typeof batchId === "string" ? { batchId } : {}), ...(typeof batchSize === "number" ? { batchSize } : {}) });
      } catch {
        return line;
      }
    });
    if (touched) writeFileAtomic(path, lines.join("\n"), { mode: 0o600 });
  } catch (error) { failed.push(error); }
  // a file that is there and could not be read or written still says what was said: never counted as clean
  if (failed.length) throw failed[0];
  return changed;
}
