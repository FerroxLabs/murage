// Grouping a transcript's tool rows into steps (1.0.28 design lock, spec/STEPS.md).
//
// One turn of one bot has ONE steps item, whatever the bot said in between. It stands where the turn's newest step is, so a
// longer text written mid-turn stays a normal bubble above it and the answer comes below it. Text before the first step stays
// a bubble too. A one-line note between two steps moves into the item. Everything here reads the rows the transcript already
// has; the words and the drawing load with the first steps line (components/StepsLine.tsx).
import type { Message } from "@/state/store";
import { hostStoppedReason, isStoppedMidDesktopAction } from "../../shared/host-stop";
import { folderTrustNotice } from "../../shared/folder-trust";
import { browserUnavailableReason } from "../../shared/browser-unavailable";
import { readBrowserNote } from "../../shared/browser-note";
import { imagesLeftOutCount } from "../../shared/images-left-out";
import { imagesNotSent } from "../../shared/turn-image-note";
import { TURN_STOPPED_NOTE } from "../../server/turn-outcome";
import { isBackupFailure } from "../../server/limit-backup-gate";
import type { Subtask } from "@/lib/subtasks";
import { settledTurnHelpers } from "../../shared/turn-helpers";
import { routineRunMarker } from "../../shared/routine-run-marker";
import { hasDoneWhenLine } from "@/lib/done-when-line";
import { FOLDER_TRUST_PROCESS_NAME } from "../../shared/folder-trust";

export interface StepsItem {
  kind: "steps";
  id: string;
  /** when the newest row of the item was written: the day line and the row above read it */
  at: number;
  turnId?: string;
  /** the turn's steps and one-line notes, oldest first */
  messages: Message[];
  /** false: older rows of this turn are not loaded, so no total may be claimed */
  complete: boolean;
  /** undefined: not known, nothing is shown */
  elapsedMs?: number;
  helpers?: Subtask[];
}
export type TranscriptItem = { kind: "message"; message: Message } | StepsItem;

export interface GroupOptions {
  /** every loaded row, when `messages` is only the mounted window of it */
  transcript?: Message[];
  /** the server holds rows older than `transcript` */
  hasMore?: boolean;
  helperRuns?: Subtask[][];
}

/** A notice the transcripts render as their own row: a stop, a folder-trust notice, a turn that ran without its browser or with
 * only some of its images, a routine marker, a call the engine never ran, a reply without remembered context. Never a step. */
function isQuietNote(name: string, message: Message): boolean {
  if (routineRunMarker(message) || message.folderPrompt || message.tool?.notRun || staleWrite(message.tool)) return true;
  if (message.memoryNote === "without-memory" || message.memoryNote === "resend") return true;
  if (hostStoppedReason(name) || name === TURN_STOPPED_NOTE || isStoppedMidDesktopAction(name)) return true;
  return Boolean(folderTrustNotice(name)) || Boolean(browserUnavailableReason(name)) || Boolean(readBrowserNote(message)) || imagesLeftOutCount(name) !== undefined || Boolean(imagesNotSent(name));
}

/** Lines Murage itself puts in a tool row while an engine starts or waits. They are no work the bot did. */
const HOST_LINE = /^(?:Preparing .+\.\.\.|Waking up: |Waiting for |Loading |compact$|auto-approved |generated image could not be attached)/;

/** A row Murage wrote into the chat itself. */
function fromMurage(message: Message): boolean {
  return Boolean(message.murage || message.actorKind === "murage" || (message as { murageLine?: boolean }).murageLine);
}

/** One tool call of the engine: running, finished, failed or without a result. Not a bot⇄bot chip, a hand-off, a Murage line, a
 * failed turn, an image record or a notice: those keep their own visible row. */
export function isStep(message: Message): boolean {
  const tool = message.tool;
  if (message.role !== "bot" || message.kind !== "activity" || !tool) return false;
  if (message.comm || fromMurage(message) || isBackupFailure(tool)) return false;
  if (message.delegationWait || message.delegationHeld || message.routineRunAgain) return false;
  if (Array.isArray(tool.steps) || tool.imageRecord || tool.handoff || tool.continuation || tool.notice || tool.busy || hasDoneWhenLine(tool.doneWhen)) return false;
  return !tool.name.startsWith("error:") && !HOST_LINE.test(tool.name) && !isQuietNote(tool.name, message);
}

export function staleWrite(tool: Message["tool"]): boolean {
  return tool?.ok === false && !!tool.errorDetails?.trimEnd().endsWith(" changed since you last read or wrote it. Read it again before overwriting it.");
}

export const NOTE_MAX = 160;
/** A line the bot wrote on the way: one line, short, words only. The turn's own answer is never one, nor what the bot handed over
 * (a voice note, a saved file, an output card: `artifactIds`) or a line of Murage's. */
function isNote(message: Message): boolean {
  const text = message.text?.trim();
  return message.role === "bot" && message.kind === "text" && Boolean(message.turnId) && !message.turnTerminal && Boolean(text)
    && text!.length <= NOTE_MAX && !/[\r\n]/.test(text!) && !/^(?:```|!\[)/.test(text!)
    && !message.widget && !message.triage && !message.attachments?.length && !message.artifactIds?.length && !message.replyToId && !message.card && !fromMurage(message);
}

/** A turn-less row that closed an earlier turn: the walk back never crosses it (GROK-STOPPED F5). */
function closesTurn(row: Message): boolean {
  const name = row.kind === "activity" ? row.tool?.name : undefined;
  return Boolean(hostStoppedReason(name)) || isStoppedMidDesktopAction(name) || name === TURN_STOPPED_NOTE;
}

/** What came right before the turn whose first loaded row is at `first`: the owner's message (and when), another turn's row or
 * the row that closed one, or nothing that is loaded. A turn nobody typed into here never counts the gap back to an older message. */
function beforeTurn(rows: readonly Message[], first: number): { userAt?: number; found: boolean } {
  for (let i = first - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.role === "user") return { userAt: row.at, found: true };
    if (row.turnId || (row.role === "bot" && row.kind === "text") || closesTurn(row)) return { found: true };
  }
  return { found: false };
}

interface Group { id: string; key: string; turnId?: string; rows: Message[]; first: number }

function speakerKey(message: Message): string {
  return `${message.turnId}:${message.from?.botId ?? ""}`;
}

function collect(rows: readonly Message[]): { groups: Map<string, Group>; ownerOf: Map<string, Group>; firstOfTurn: Map<string, number>; endOfTurn: Map<string, number> } {
  const groups = new Map<string, Group>();
  const ownerOf = new Map<string, Group>();
  const firstOfTurn = new Map<string, number>(), endOfTurn = new Map<string, number>();
  const notes = new Map<string, Message[]>();
  let loose: Group | undefined;
  rows.forEach((row, index) => {
    if (row.turnId) {
      const key = speakerKey(row);
      if (!firstOfTurn.has(key)) firstOfTurn.set(key, index);
      // the answer, else the newest row of the turn that is not itself a step: a step only says when it began
      if (row.role === "bot" && !isStep(row) && row.kind !== "options") endOfTurn.set(key, row.at);
      else if (isStep(row)) endOfTurn.delete(key);
    }
    if (!isStep(row)) {
      if (!(row.kind === "activity" && row.tool?.name === FOLDER_TRUST_PROCESS_NAME)) loose = undefined;
      if (row.turnId && row.role === "bot" && row.kind === "text") {
        const key = speakerKey(row);
        if (groups.has(key) && isNote(row)) notes.set(key, [...(notes.get(key) ?? []), row]);
        else notes.delete(key);
      }
      return;
    }
    let group: Group;
    if (row.turnId) {
      const key = speakerKey(row);
      group = groups.get(key) ?? { id: `steps:${key}`, key, turnId: row.turnId, rows: [], first: firstOfTurn.get(key)! };
      groups.set(key, group);
      for (const note of notes.get(key) ?? []) { group.rows.push(note); ownerOf.set(note.id, group); }
      notes.delete(key);
      loose = undefined;
    } else {
      // rows an old version stored without a turn: a stretch of one bot on one engine and day
      const last = loose?.rows.at(-1);
      if (!last || last.from?.botId !== row.from?.botId || last.engine?.instanceId !== row.engine?.instanceId || new Date(last.at).toDateString() !== new Date(row.at).toDateString()) {
        loose = { id: `steps:${row.id}`, key: row.id, rows: [], first: index };
        groups.set(row.id, loose);
      }
      group = loose!;
    }
    group.rows.push(row);
    ownerOf.set(row.id, group);
  });
  return { groups, ownerOf, firstOfTurn, endOfTurn };
}

export function groupTranscript(messages: Message[], options: GroupOptions = {}): TranscriptItem[] {
  const transcript = options.transcript ?? messages;
  const { ownerOf, firstOfTurn, endOfTurn } = collect(transcript);
  // the item stands at the newest of its steps that is mounted
  const anchorOf = new Map<Group, string>();
  for (const message of messages) {
    const group = ownerOf.get(message.id);
    if (group && isStep(message)) anchorOf.set(group, message.id);
  }
  const items: TranscriptItem[] = [];
  let reconnecting: string | undefined;
  for (const message of messages) {
    // Codex sends a new activity for each count, including on already saved turns.
    const retry = message.turnId && message.kind === "activity" && /^error: Reconnecting(?:\.\.\.|…) \d+\/\d+$/.test(message.tool?.name ?? "")
      ? speakerKey(message) : undefined;
    if (retry && retry === reconnecting) items.pop();
    reconnecting = retry;
    if (message.kind === "activity" && message.tool?.name === FOLDER_TRUST_PROCESS_NAME) continue;
    const group = ownerOf.get(message.id);
    if (!group || !anchorOf.has(group)) { items.push({ kind: "message", message }); continue; }
    if (anchorOf.get(group) !== message.id) continue;
    const start = beforeTurn(transcript, group.first);
    const end = group.turnId ? endOfTurn.get(group.key) : undefined;
    const complete = start.found || !options.hasMore;
    items.push({
      kind: "steps", id: group.id, at: message.at, ...(group.turnId ? { turnId: group.turnId } : {}), messages: group.rows, complete,
      ...(complete && end !== undefined ? { elapsedMs: Math.max(0, end - (start.userAt ?? transcript[group.first]!.at)) } : {}),
    });
  }
  return attachHelpers(items, transcript, firstOfTurn, options.helperRuns);
}

/** Put each settled turn's helpers (sub agents) into its steps item, or into one of their own right above the closing reply. A
 * run the client watched belongs to the first closing reply at or after its first helper started; what the server kept with the
 * closing message covers every other turn (a reload, another window). */
function attachHelpers(items: TranscriptItem[], transcript: Message[], firstOfTurn: Map<string, number>, runs: Subtask[][] | undefined): TranscriptItem[] {
  if (!runs?.length && !items.some((item) => item.kind === "message" && item.message.turnHelpers?.length)) return items;
  const byReply = new Map<string, Subtask[]>();
  const replies = items.flatMap((item) => (item.kind === "message" && item.message.role === "bot" && item.message.kind === "text" && item.message.turnTerminal ? [item.message] : []));
  for (const run of runs ?? []) {
    if (!run.length) continue;
    const from = Math.min(...run.map((row) => row.startedAt));
    const reply = replies.find((message) => message.at >= from && !byReply.has(message.id));
    if (reply) byReply.set(reply.id, run);
  }
  for (const reply of replies) {
    const kept = byReply.has(reply.id) ? [] : storedHelpers(reply);
    if (kept.length) byReply.set(reply.id, kept);
  }
  const out: TranscriptItem[] = [];
  for (const item of items) {
    const helpers = item.kind === "message" ? byReply.get(item.message.id) : undefined;
    if (item.kind === "message" && helpers) {
      const reply = item.message;
      const at = reply.turnId ? out.findIndex((other) => other.kind === "steps" && other.id === `steps:${speakerKey(reply)}`) : -1;
      if (at >= 0) out[at] = { ...(out[at] as StepsItem), helpers };
      else {
        const first = reply.turnId ? firstOfTurn.get(speakerKey(reply)) : undefined;
        const userAt = beforeTurn(transcript, first ?? transcript.indexOf(reply)).userAt;
        const elapsedMs = userAt !== undefined ? reply.at - userAt : Math.max(...helpers.map((row) => (row.endedAt ?? row.startedAt) - row.startedAt));
        out.push({ kind: "steps", id: `helpers:${reply.id}`, at: reply.at, ...(reply.turnId ? { turnId: reply.turnId } : {}), messages: [], complete: true, elapsedMs: Math.max(0, elapsedMs), helpers });
      }
    }
    out.push(item);
  }
  return out;
}

/** A closing message's stored helper summary as rows the chat can draw. */
function storedHelpers(message: Message): Subtask[] {
  return settledTurnHelpers(message.turnHelpers).map((row, i) => ({
    id: `${message.id}:${i}`,
    label: row.label,
    status: row.status,
    startedAt: 0,
    endedAt: row.durationMs,
    toolCount: row.toolCount,
  }));
}

/** A transcript item's stable key (components/VirtualTranscript.tsx). */
export function transcriptItemKey(item: TranscriptItem): string {
  return item.kind === "message" ? item.message.id : item.id;
}

/** The key of the item that shows `messageId`: the message's own row, or the steps item it is part of. */
export function itemKeyHolding(items: readonly TranscriptItem[], messageId: string | null | undefined): string | null {
  if (!messageId) return null;
  for (const item of items) {
    if (item.kind === "message" ? item.message.id === messageId : item.messages.some((message) => message.id === messageId)) return transcriptItemKey(item);
  }
  return null;
}

/** Is this row still open in a turn that runs? Any other row without an outcome has none to show. */
export function stepIsOpen(message: Message, live: boolean): boolean {
  return live && message.tool?.ok === undefined && message.tool?.unrecorded !== true;
}

/** The steps item of the turn that runs now, if it has a step yet. `turnId` is what the live events named; without it (a page
 * opened mid-turn) it is the newest turn that has no answer. */
export function liveStepsId(messages: readonly Message[], turn: { turnId?: string; ended?: boolean }, busy: boolean): string | undefined {
  if (!busy || turn.ended) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const row = messages[i]!;
    if (row.turnTerminal || (row.role === "user" && !row.steered && !row.queued)) return undefined;
    if (turn.turnId && row.turnId && row.turnId !== turn.turnId) return undefined;
    if (row.turnId && isStep(row)) return `steps:${speakerKey(row)}`;
  }
  return undefined;
}
