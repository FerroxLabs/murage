// The note a call leaves in the conversation when it ends.
//
// A call is two layers, one bot: the voice host answers what it can and hands
// the rest to the engine. Handed-down work already lands in the thread as
// ordinary messages, but what the host answered on its own, and what it looked
// up, would otherwise exist only in the owner's memory of the call. This note
// is that record, so the next turn (and the owner scrolling back) starts from
// what was actually said.
//
// Deterministic on purpose: built from the call's own log, with no model in
// the loop, so the note cannot claim anything the call did not do.
import type { IncomingMessage, ServerResponse } from "node:http";

export const CALL_NOTE_PATH = /^\/api\/bots\/([\w-]+)\/call-note$/;

export type CallOutcome = "answered" | "looked_up" | "handed_down" | "engine" | "decision" | "not_started";

export interface CallLogEntry {
  said: string;
  outcome: CallOutcome;
  /** What was handed down or looked up, or the host's own answer. */
  detail?: string;
}

const MAX_ENTRIES = 40;
const MAX_CHARS = 400;

function quote(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return `"${flat.length > MAX_CHARS ? `${flat.slice(0, MAX_CHARS - 1)}…` : flat}"`;
}

function wholeMinutes(ms: number): number { return Math.max(1, Math.round(ms / 60_000)); }
function minutes(ms: number): string {
  const m = wholeMinutes(ms);
  return m === 1 ? "1 min" : `${m} min`;
}

/** The note's text, or null when the call had nothing worth recording. */
export function callNoteText(log: CallLogEntry[], durationMs: number): string | null {
  const entries = log.filter((e) => e.said.trim()).slice(-MAX_ENTRIES);
  if (!entries.length) return null;
  const lines = [`**Call notes** (${minutes(durationMs)})`, ""];
  for (const e of entries) {
    const said = quote(e.said);
    if (e.outcome === "answered") lines.push(`- You said ${said}. Answered on the call${e.detail ? `: ${quote(e.detail)}` : "."}`);
    else if (e.outcome === "looked_up") lines.push(`- You said ${said}. Looked it up on the web${e.detail ? `: ${quote(e.detail)}` : "."}`);
    else if (e.outcome === "handed_down") lines.push(`- You said ${said}. Started as a task${e.detail ? `: ${quote(e.detail)}` : "."}`);
    else if (e.outcome === "decision") lines.push(`- You answered an approval: ${said}.`);
    else if (e.outcome === "not_started") lines.push(`- You said ${said}. Couldn't start it${e.detail ? `: ${quote(e.detail)}` : "."}`);
    else lines.push(`- You said ${said}. Sent as a message.`);
  }
  if (entries.some((e) => e.outcome === "handed_down" || e.outcome === "engine")) {
    lines.push("", "Anything started on the call continues in this conversation.");
  }
  return lines.join("\n");
}

export interface CallNoteDeps {
  bot(id: string): { id: string; threadId: string; tasks?: Array<{ threadId: string }> } | null;
  /** Writes what a call leaves (LINEAGE-DESIGN-S6 rule 21): its length as Murage's status line, and the owner's own words as an owner row. */
  record(threadId: string, note: { minutes: number; startedAt: number; said: Array<{ said: string; outcome: CallOutcome; detail?: string }> }): void;
  readBody(req: IncomingMessage): Promise<any>;
}

function parseLog(raw: unknown): CallLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const outcomes = new Set<CallOutcome>(["answered", "looked_up", "handed_down", "engine", "decision", "not_started"]);
  const out: CallLogEntry[] = [];
  for (const entry of raw.slice(-MAX_ENTRIES)) {
    const said = typeof entry?.said === "string" ? entry.said.slice(0, 2_000) : "";
    const outcome = outcomes.has(entry?.outcome) ? (entry.outcome as CallOutcome) : null;
    if (!said.trim() || !outcome) continue;
    out.push({ said, outcome, detail: typeof entry?.detail === "string" ? entry.detail.slice(0, 2_000) : undefined });
  }
  return out;
}

/** Returns true when it handled the request. */
export async function handleCallNoteRoute(
  method: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
  deps: CallNoteDeps,
): Promise<boolean> {
  const match = path.match(CALL_NOTE_PATH);
  if (!match || method !== "POST") return false;
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
    return true;
  };
  const body = await deps.readBody(req).catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return send(400, { error: "body must be a JSON object" });
  const bot = deps.bot(match[1]);
  if (!bot) return send(404, { error: "no such bot" });
  const threadId = typeof body.threadId === "string" && /^[\w-]+$/.test(body.threadId) ? body.threadId : bot.threadId;
  if (threadId !== bot.threadId && !(bot.tasks ?? []).some((t) => t.threadId === threadId)) {
    return send(409, { error: "that task does not belong to this bot" });
  }
  const duration = Number(body.durationMs);
  // only what the owner said: the call's answers are a model's words and never become owner words
  const said = parseLog(body.log).map((entry) => ({ said: entry.said.trim(), outcome: entry.outcome, ...(entry.detail !== undefined ? { detail: entry.detail.trim() } : {}) })).filter((entry) => entry.said);
  if (!said.length) return send(200, { ok: true, written: false });
  // with no usable length the call is taken to have started at 0, so a Forget made at any time still counts (index.ts call-note record)
  deps.record(threadId, { minutes: wholeMinutes(Number.isFinite(duration) ? duration : 0), startedAt: Number.isFinite(duration) && duration > 0 ? Date.now() - duration : 0, said });
  return send(200, { ok: true, written: true });
}
