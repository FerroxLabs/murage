// Grouping a transcript's tool chips into runs.
//
// A bot working through a task emits one chip per tool call, and a long
// stretch of them buries the thing you actually came to read: what the bot
// SAID. Consecutive finished steps fold into a single row that names them;
// text between two stretches breaks the run, so the bot's words always
// separate one run from the next.
import type { Message } from "@/state/store";
import { formatElapsed } from "@/lib/working-time";
import { hostStoppedReason, isStoppedMidDesktopAction } from "../../shared/host-stop";
import { FOLDER_TRUST_PROCESS_NAME, folderTrustNotice } from "../../shared/folder-trust";
import { browserUnavailableReason } from "../../shared/browser-unavailable";
import { imagesLeftOutCount } from "../../shared/images-left-out";
import { imagesNotSent } from "../../shared/turn-image-note";
import { TURN_STOPPED_NOTE } from "../../server/turn-outcome";
import type { Subtask } from "@/lib/subtasks";
import { settledTurnHelpers } from "../../shared/turn-helpers";
import { t } from "@/lib/i18n";
import { toolStepLabel } from "@/lib/tool-step-label";
import { routineRunMarker } from "../../shared/routine-run-marker";
import { hasDoneWhenLine } from "@/lib/done-when-line";

export type ActivityTranscriptItem =
  | { kind: "message"; message: Message }
  | { kind: "run"; id: string; messages: Message[] };

/** A settled turn's helpers (sub agents), shown as their own summary row when
 * the turn has no "Worked for" fold to join. */
export type HelpersItem = { kind: "helpers"; id: string; at: number; label: string; helpers: Subtask[] };

export type TranscriptItem =
  | ActivityTranscriptItem
  | { kind: "turn"; id: string; turnId: string; label: string; messages: Message[]; helpers?: Subtask[] }
  | HelpersItem;

/** A step that may be folded away: finished, a real tool, and not a
 * bot⇄bot chip (those are navigation, not work) or a failed turn (that
 * renders as an error). A step still running stays out, so live progress
 * is never hidden behind a fold. */
function foldable(message: Message): boolean {
  const tool = message.tool;
  if (message.kind !== "activity" || !tool) return false;
  if (message.comm || message.actorKind === "murage") return false;
  if (tool.ok !== true) return false;
  // an image made without an approval card keeps its record on screen: it is
  // the one place the owner reads the prompt that was sent
  if (tool.imageRecord) return false;
  if (isQuietNote(tool.name, message)) return false;
  return !tool.name.startsWith("error:");
}

/** A notice the transcripts render as their own row so it stays visible with
 * Settings → Bot defaults → Tool calls off: a stop, a folder-trust notice, a turn that ran
 * without its browser or with only some of its images. A run is hidden entirely by that same setting, and
 * these notices settle `ok: true` right after the tool calls they follow —
 * so folding one would put it straight back behind the setting its own row
 * exists to escape. A host stop never reached here (it settles `ok: false`);
 * the rest did. */
function isQuietNote(name: string, message?: Message): boolean {
  if (message && routineRunMarker(message)) return true;
  if (message?.folderPrompt || message?.tool?.notRun) return true;
  // DELEGATION-HOLD F5: a reply that ran without remembered context is a notice, never folded into a run Tool calls off hides
  if (message?.memoryNote === "without-memory" || message?.memoryNote === "resend") return true;
  if (name === TURN_STOPPED_NOTE || isStoppedMidDesktopAction(name)) return true;
  return Boolean(folderTrustNotice(name)) || Boolean(browserUnavailableReason(name)) || imagesLeftOutCount(name) !== undefined || Boolean(imagesNotSent(name));
}

function workedLabel(elapsed: number): string {
  return elapsed >= 1_000 ? t("chat.workedFor", { time: formatElapsed(elapsed) }) : t("chat.worked");
}

type TurnFold = Extract<TranscriptItem, { kind: "turn" }>;

/** A turn-less row that closed an earlier turn (a host-stop or stopped note): the walk back never crosses it (GROK-STOPPED F5). */
function closesTurn(row: Message): boolean {
  const name = row.kind === "activity" ? row.tool?.name : undefined;
  return Boolean(hostStoppedReason(name)) || isStoppedMidDesktopAction(name) || name === TURN_STOPPED_NOTE;
}

/** When the turn closing at `closingIndex` began: the owner message that started it, else the turn's own first row.
 * The walk back starts at the turn's first row (any row carrying its turnId) and crosses only rows that belong to no
 * turn (a notice, a card). It stops at another turn's row, a bot reply, or a host-stop notice (that notice closed an
 * earlier turn, GROK-STOPPED F5), so a turn the owner did not start here (a delegation, a queued prompt, a peer's
 * ask) never counts the idle gap back to an unrelated older message. */
function turnStartedAt(messages: readonly Message[], closingIndex: number, turnId: string): number {
  let first = closingIndex;
  for (let i = closingIndex - 1; i >= 0; i -= 1) if (messages[i].turnId === turnId) first = i;
  for (let i = first - 1; i >= 0; i -= 1) {
    const row = messages[i];
    if (row.role === "user") return row.at;
    if (row.turnId || (row.role === "bot" && row.kind === "text")) break;
    if (closesTurn(row)) break;
  }
  return messages[first].at;
}

/** Once a turn has its answer, its finished tool steps go behind one reversible
 * "Worked for 29s" row at the first of them (E34, upstream f807c761a). What the
 * bot SAID on the way (its progress lines, a widget, a file it handed over)
 * stays where it was: the owner just read those lines, and folding them made
 * them vanish. A step still running, a failed one or a quiet note is never
 * foldable, so it stays too. */
function toolStepFolds(messages: Message[]): {
  byAnchorId: Map<string, TurnFold>;
  hiddenIds: Set<string>;
} {
  const byAnchorId = new Map<string, TurnFold>();
  const hiddenIds = new Set<string>();

  messages.forEach((terminal, terminalIndex) => {
    if (
      terminal.role !== "bot" ||
      terminal.kind !== "text" ||
      terminal.widget !== undefined ||
      !terminal.turnId ||
      !terminal.turnTerminal
    ) return;
    const turnId = terminal.turnId;
    const steps = messages.slice(0, terminalIndex).filter((message) => message.turnId === turnId && foldable(message));
    if (!steps.length) return;

    const elapsed = Math.max(0, terminal.at - turnStartedAt(messages, terminalIndex, turnId));
    byAnchorId.set(steps[0].id, { kind: "turn", id: `turn:${turnId}`, turnId, label: workedLabel(elapsed), messages: steps });
    for (const message of steps) hiddenIds.add(message.id);
  });

  return { byAnchorId, hiddenIds };
}

function group(messages: Message[], foldAssistantTurns: boolean): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const folds = foldAssistantTurns
    ? toolStepFolds(messages)
    : { byAnchorId: new Map<string, TurnFold>(), hiddenIds: new Set<string>() };
  let run: Message[] = [];
  const flush = () => {
    // one step on its own is cheaper to read than a fold that hides it
    if (run.length > 1) items.push({ kind: "run", id: `run:${run[0].id}`, messages: run });
    else for (const message of run) items.push({ kind: "message", message });
    run = [];
  };
  for (const message of messages) {
    if (message.kind === "activity" && message.tool?.name === FOLDER_TRUST_PROCESS_NAME) continue;
    const turn = folds.byAnchorId.get(message.id);
    if (turn) {
      flush();
      items.push(turn);
      continue;
    }
    if (folds.hiddenIds.has(message.id)) continue;
    if (foldable(message)) {
      const first = run[0];
      if (
        first &&
        (first.role !== message.role ||
          first.from?.botId !== message.from?.botId ||
          first.engine?.instanceId !== message.engine?.instanceId ||
          new Date(first.at).toDateString() !== new Date(message.at).toDateString())
      ) {
        flush();
      }
      run.push(message);
      continue;
    }
    flush();
    items.push({ kind: "message", message });
  }
  flush();
  return items;
}

/** An engine's own tool step that the transcript can keep out of sight (Tool calls off, or folded into
 * "Worked for"): not a bot⇄bot chip, a Murage line, an error, a Full access line or a quiet note, which all
 * keep their own visible row. Running, finished and failed steps all count. */
function interimStep(message: Message): boolean {
  const tool = message.tool;
  if (message.role !== "bot" || message.kind !== "activity" || !tool) return false;
  if (message.comm || message.actorKind === "murage" || message.folderPrompt) return false;
  if (Array.isArray(tool.steps) || tool.imageRecord || hasDoneWhenLine(tool.doneWhen)) return false;
  if (isQuietNote(tool.name, message)) return false;
  return !tool.name.startsWith("error:");
}

/** 1020 double answer: within ONE turn the bot says something, runs a step, and says more ("Let me verify the
 * latest figure." -> web search -> the answer). With the step out of sight the two texts read as two separate
 * answers. This names, for each such later text, the steps between it and the same turn's earlier text that
 * would not be on screen there, so the chat draws one compact step row ("searched the web") between them.
 * Every engine writes the same rows (an assistant_text item, then an engine tool item, then another assistant_text
 * item of the same turn), so the rule is the same for each. Tool calls on: a running or unfolded step is already
 * on screen as its own chip, and the "Worked for" row stands at the first stretch of its turn; only a later stretch
 * that the fold took away is named. Any other row between the two texts (a card, an owner message, an error, another
 * speaker or turn) is a visible boundary already, so nothing is added. No text is hidden or moved. */
export function interimSteps(messages: Message[], toolCallsShown: boolean): Map<string, Message[]> {
  const out = new Map<string, Message[]>();
  const folds = toolCallsShown ? toolStepFolds(messages) : undefined;
  let said: Message | undefined;
  let steps: Message[] = [];
  for (const message of messages) {
    if (message.kind === "activity" && message.tool?.name === FOLDER_TRUST_PROCESS_NAME) continue;
    if (message.role === "bot" && message.kind === "text" && message.turnId) {
      if (
        said && steps.length && said.turnId === message.turnId && said.from?.botId === message.from?.botId &&
        (!folds || steps.every((step) => folds.hiddenIds.has(step.id) && !folds.byAnchorId.has(step.id)))
      ) out.set(message.id, steps);
      said = message;
      steps = [];
      continue;
    }
    if (said && message.turnId === said.turnId && message.from?.botId === said.from?.botId && interimStep(message)) {
      steps.push(message);
      continue;
    }
    said = undefined;
    steps = [];
  }
  return out;
}

/** The plain words for a stretch of steps between two texts: "searched the web", "read files, ran commands". */
export function describeInterimSteps(messages: Message[]): string {
  const names = [...new Set(messages.map((message) => toolStepLabel(message.tool?.name)))].filter(Boolean);
  const shown = names.slice(0, MAX_NAMES).join(", ");
  return names.length > MAX_NAMES ? `${shown} +${names.length - MAX_NAMES} more` : shown;
}

export function groupActivityRuns(messages: Message[]): ActivityTranscriptItem[];
export function groupActivityRuns(messages: Message[], helperRuns: Subtask[][] | undefined): Array<ActivityTranscriptItem | HelpersItem>;
export function groupActivityRuns(messages: Message[], helperRuns?: Subtask[][]): Array<ActivityTranscriptItem | HelpersItem> {
  return attachHelperRuns(group(messages, false), helperRuns) as Array<ActivityTranscriptItem | HelpersItem>;
}

export function groupTranscript(messages: Message[], helperRuns?: Subtask[][]): TranscriptItem[] {
  return attachHelperRuns(group(messages, true), helperRuns);
}

function isClosingReply(message: Message): boolean {
  return message.role === "bot" && message.kind === "text" && Boolean(message.turnTerminal);
}

/** Put each settled turn's helpers into the transcript: onto the turn's
 * "Worked for" fold when it has one, else as a summary row just before the
 * closing reply. A run belongs to the first closing bot reply at or after
 * its first helper started. */
export function attachHelperRuns(items: TranscriptItem[], runs: Subtask[][] | undefined): TranscriptItem[] {
  if (!runs?.length && !items.some((item) => item.kind === "message" && item.message.turnHelpers?.length)) return items;
  const out = [...items];
  const taken = new Set<string>();
  for (const run of runs ?? []) {
    if (!run.length) continue;
    const from = Math.min(...run.map((row) => row.startedAt));
    const index = out.findIndex((item) => item.kind === "message" && isClosingReply(item.message) && item.message.at >= from && !taken.has(item.message.id));
    if (index < 0) continue;
    const reply = (out[index] as { message: Message }).message;
    taken.add(reply.id);
    const before = out[index - 1];
    if (before?.kind === "turn" && reply.turnId && before.turnId === reply.turnId) {
      out[index - 1] = { ...before, helpers: run };
      continue;
    }
    out.splice(index, 0, { kind: "helpers", id: `helpers:${run[0].id}`, at: reply.at, label: workedLabel(reply.at - from), helpers: run });
  }
  // What the server kept with the closing message covers every turn the live
  // list above does not (a reload, another window): same rows, same place.
  for (let index = 0; index < out.length; index += 1) {
    const item = out[index];
    if (item.kind !== "message" || !isClosingReply(item.message) || taken.has(item.message.id)) continue;
    const reply = item.message;
    const helpers = storedHelpers(reply);
    if (!helpers.length) continue;
    taken.add(reply.id);
    const before = out[index - 1];
    if (before?.kind === "turn" && reply.turnId && before.turnId === reply.turnId) {
      out[index - 1] = { ...before, helpers };
      continue;
    }
    // The owner message that started this turn: the walk crosses this turn's own rows and turn-less rows only, never
    // another turn, so a turn nobody typed into here does not count the gap back to an older message.
    let userAt: number | undefined;
    const ownRow = (message: Message) => message.turnId ? Boolean(reply.turnId) && message.turnId === reply.turnId : !(message.role === "bot" && message.kind === "text") && !closesTurn(message);
    for (let back = index - 1; back >= 0 && userAt === undefined; back -= 1) {
      const prior = out[back];
      if (prior.kind === "message" && prior.message.role === "user") userAt = prior.message.at;
      else if (prior.kind === "message" ? !ownRow(prior.message) : prior.kind !== "run" || !prior.messages.every(ownRow)) break;
    }
    const elapsed = userAt === undefined ? Math.max(...helpers.map((row) => (row.endedAt ?? 0) - row.startedAt)) : reply.at - userAt;
    out.splice(index, 0, { kind: "helpers", id: `helpers:${reply.id}`, at: reply.at, label: workedLabel(elapsed), helpers });
    index += 1;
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

const MAX_NAMES = 3;

/** The raw tool names of a run, counted, in order of first use. Kept for the
 * hover text, so the exact names stay one pointer away. */
export function describeRunRaw(messages: Message[]): string {
  const counts = new Map<string, number>();
  for (const message of messages) {
    const name = message.tool?.name ?? "";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(", ");
}

/** The one line a folded run has to earn its place with: how much work it
 * was and what it did, in plain words ("read files, edited files, ran
 * commands"). Tool names no table knows are shown as they came. Failed steps
 * are never folded. */
export function describeRun(messages: Message[]): string {
  const seen = new Set<string>();
  for (const message of messages) seen.add(toolStepLabel(message.tool?.name));
  const names = [...seen];
  const shown = names.slice(0, MAX_NAMES).join(", ");
  const rest = names.length > MAX_NAMES ? ` +${names.length - MAX_NAMES} more` : "";
  return `${messages.length} steps · ${shown}${rest}`;
}

/** A transcript item's stable key: its message's id, or the run, turn or
 * helpers row's own id (components/VirtualTranscript.tsx). */
export function transcriptItemKey(item: TranscriptItem): string {
  return item.kind === "message" ? item.message.id : item.id;
}

/** The key of the item that shows `messageId`: the message's own row, or the
 * run or turn it is folded into. */
export function itemKeyHolding(items: readonly TranscriptItem[], messageId: string | null | undefined): string | null {
  if (!messageId) return null;
  for (const item of items) {
    if (item.kind === "message" ? item.message.id === messageId : item.kind !== "helpers" && item.messages.some((message) => message.id === messageId)) {
      return transcriptItemKey(item);
    }
  }
  return null;
}
