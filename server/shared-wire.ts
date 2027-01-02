// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a shared bot looks like on the wire (SPEC-X 12.3).
//
// `sharedWith` is an owner-only reach field and `partitionedAt` says when a
// bot started keeping separate work: the desktop sees both. Every other
// surface (the paired phone, the browser door, the local MCP server) gets
// neither. It gets `shared` (is this bot shared with other teams) and, for
// the owner's phone only, `sharedRows`: one row per covered team with the
// work thread when it exists. Both are derived here, never stored.
//
// `wireBot` and `wireTask` in index.ts spread whatever fields a record has,
// so a field is stripped by naming it, here, rather than by forgetting it.
import { database, databaseGeneration, databaseSharedRowsStamp } from "./database.ts";
import type { BotRecord, Store, TaskRecord } from "./store.ts";
import { sectionKey, isIndividualAssistant, isWorkspaceChief } from "./store.ts";
import { sharedWithTeam } from "./execution-audience.ts";
import { teamChangeOpen, teamIdFor, teamLabel } from "./team-identities.ts";

/** `teamId` is null for a team that has no identity yet: an `all`-mode bot
 * covers it by its label, and the owner's first open mints it (3.1). */
export interface SharedRow { teamId: string | null; teamName: string; threadId: string | null; working: boolean; waiting: number }
export interface SharingTeam { id: string; name: string; covered: boolean; selectable: boolean; reason?: "home" | "assistants" }
/** A team as a read sees it: no id until something mints one. */
type TeamView = Omit<SharingTeam, "id"> & { id: string | null };

function liveIdentity(label: string): string | undefined {
  const row = database().prepare("SELECT team_id FROM team_identities WHERE label=? AND retired_at IS NULL").get(label);
  return row ? String(row.team_id) : undefined;
}

/** Every named team a bot could be shared with, in name order: each label a
 * bot or channel carries and each live identity. General is never a team for
 * sharing. With `mint`, a team with no identity yet gets one (SPEC-X 3.1
 * mints when sharing names a team), except while a rename or delete is
 * finishing or when the label is too long to be an identity. Without it,
 * nothing is written: an unminted team keeps a null id and is covered only
 * by `all` mode. */
function teamViews(store: Pick<Store, "bots" | "groups">, bot: BotRecord, mint: boolean): TeamView[] {
  const labels = new Set<string>([
    ...store.bots.map(b => sectionKey(b.section)),
    ...store.groups.filter(g => !g.dm).map(g => sectionKey(g.section)),
    ...database().prepare("SELECT label FROM team_identities WHERE retired_at IS NULL").all().map(row => String(row.label)),
  ]);
  labels.delete("");
  const open = mint && teamChangeOpen();
  return [...labels].sort((a, b) => a.localeCompare(b)).flatMap(label => {
    const id = liveIdentity(label) ?? (mint && !open && label.length <= 60 ? teamIdFor(label) : undefined);
    if (!id && mint) return [];
    const members = store.bots.filter(b => sectionKey(b.section) === label);
    const reason = label === sectionKey(bot.section) ? "home" as const : members.length && members.every(isIndividualAssistant) ? "assistants" as const : undefined;
    const covered = !reason && (id ? sharedWithTeam(bot, id) : bot.sharedWith?.mode === "all" && !isIndividualAssistant(bot) && !isWorkspaceChief(bot));
    return [{ id: id ?? null, name: label, covered, selectable: !reason, ...(reason ? { reason } : {}) }];
  });
}

/** The teams the owner's sharing routes choose from; this is where a named
 * team gets its identity. */
export function sharingTeams(store: Pick<Store, "bots" | "groups">, bot: BotRecord): SharingTeam[] {
  return teamViews(store, bot, true) as SharingTeam[];
}

/** The same teams, read only: for every read and broadcast path (a wire bot,
 * a frame, Team settings), which never mint. */
export function sharingTeamsRead(store: Pick<Store, "bots" | "groups">, bot: BotRecord): TeamView[] {
  return teamViews(store, bot, false);
}

/** The phone's rows for one bot: every team it is shared with right now, and
 * the owner's work thread for that team when one exists (null before the
 * first open, which `all` mode makes the usual case). */
export function sharedRowsFor(store: Pick<Store, "bots" | "groups">, bot: BotRecord): SharedRow[] {
  if (!bot.sharedWith || bot.sharedWith.mode === "none") return [];
  // Built from the records (Store.revision moves on any bot, channel or task write) and the database (its shared-rows stamp moves on any
  // room request or team identity write, whichever file makes it), so an idle broadcast reuses the rows and any such write rebuilds
  // them. Without either counter (a bare record set) nothing is kept.
  const revision = (store as Partial<Store>).revision, stamp = databaseSharedRowsStamp();
  const key = typeof revision === "number" && stamp !== undefined ? `${revision}:${stamp}:${databaseGeneration()}` : undefined;
  const held = key !== undefined ? rowsHeld.get(bot.id) : undefined;
  if (held && key !== undefined && held.key === key && held.bot === bot && held.tasks === bot.tasks && held.store === store) {
    rowsHeld.delete(bot.id); rowsHeld.set(bot.id, held);
    return held.rows;
  }
  sharedRowsWork.builds++;
  sharedRowsWork.itemsVisited += store.bots.length + store.groups.length + (bot.tasks?.length ?? 0);
  const count = database().prepare("SELECT sum(state='queued') AS waiting, sum(state IN ('running','waiting_bot','waiting_owner')) AS working FROM room_requests WHERE to_bot_id=? AND target_thread_id=? AND state IN ('queued','running','waiting_bot','waiting_owner')");
  const rows = sharingTeamsRead(store, bot).filter(team => team.covered).map(team => {
    const task = team.id ? bot.tasks?.find(item => item.sharedWork?.teamId === team.id && !item.sharedWork.quarantined) : undefined;
    const load = task ? count.get(bot.id, task.threadId) : undefined;
    return { teamId: team.id, teamName: team.name, threadId: task?.threadId ?? null, working: Number(load?.working ?? 0) > 0 || task?.busy === true, waiting: Number(load?.waiting ?? 0) };
  });
  // (rows built inside a transaction may rest on room requests that roll back, and a rollback moves no stamp: nothing is kept from there)
  if (key !== undefined && !database().isTransaction) {
    // (the key is read after the build: nothing in it writes, so it is still the state the rows were built from)
    rowsHeld.set(bot.id, { key, bot, tasks: bot.tasks, store, rows });
    if (rowsHeld.size > SHARED_ROWS_CAP) rowsHeld.delete(rowsHeld.keys().next().value as string);
  }
  return rows;
}

/** What building a shared bot's rows costs, counted in builds and in records looked at (bots, channels, tasks): a test reads it to show
 * an idle broadcast does none. */
export const sharedRowsWork = { builds: 0, itemsVisited: 0 };
const SHARED_ROWS_CAP = 4096;
const rowsHeld = new Map<string, { key: string; bot: BotRecord; tasks: BotRecord["tasks"]; store: object; rows: SharedRow[] }>();

/** A task's work-thread marker as any client sees it: the team and whether
 * the thread is closed, never the finishing request's ids. */
export function wireSharedWork(work: NonNullable<TaskRecord["sharedWork"]>) {
  return { teamId: work.teamId, teamName: teamLabel(work.teamId) ?? "", createdAt: work.createdAt,
    ...(work.closedAt !== undefined ? { closedAt: work.closedAt, closedReason: work.closedReason } : {}) };
}

type WireBotShape = { id: string; sharedWith?: unknown; partitionedAt?: unknown };
/** What every wire bot carries about sharing, the desktop's included: is it
 * shared, and the owner's rows. */
export function sharingWire(bot: BotRecord, store: Pick<Store, "bots" | "groups">): { shared: boolean; sharedRows: SharedRow[] } {
  const shared = !!bot.sharedWith && bot.sharedWith.mode !== "none";
  return { shared, sharedRows: shared ? sharedRowsFor(store, bot) : [] };
}

/** A desktop wire bot as a surface that is not the desktop receives it. */
export function remoteWireBot<T extends WireBotShape>(wire: T, store: Pick<Store, "bots" | "groups" | "bot">, owner: boolean): Omit<T, "sharedWith" | "partitionedAt"> & { shared: boolean; sharedRows: SharedRow[] } {
  const { sharedWith: _sharedWith, partitionedAt: _partitionedAt, ...rest } = wire;
  const bot = store.bot(wire.id);
  const shared = !!bot?.sharedWith && bot.sharedWith.mode !== "none";
  return { ...rest, shared, sharedRows: owner && bot && shared ? sharedRowsFor(store, bot) : [] };
}

const isBotShape = (value: Record<string, unknown>) =>
  typeof value.id === "string" && typeof value.threadId === "string" && typeof value.name === "string" && typeof value.modelSelection === "object" && value.modelSelection !== null;

/** Every bot inside a response body, projected for a surface that is not the
 * desktop. Transcripts are passed through untouched (a message is never a
 * bot); the walk is shallow because every route nests bots at most under a
 * list or one wrapper object. */
export function remoteBody(body: unknown, store: Pick<Store, "bots" | "groups" | "bot">, owner: boolean, depth = 0): unknown {
  if (depth > 4 || body === null || typeof body !== "object") return body;
  if (Array.isArray(body)) {
    const items = body.map(item => remoteBody(item, store, owner, depth + 1));
    return items.some((item, index) => item !== body[index]) ? items : body;
  }
  const record = body as Record<string, unknown>;
  if (isBotShape(record)) return remoteWireBot(record as WireBotShape, store, owner);
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    const next = key === "messages" ? value : remoteBody(value, store, owner, depth + 1);
    if (next !== value) changed = true;
    out[key] = next;
  }
  return changed ? out : body;
}

/** A `bot` frame as a scoped stream receives it (live and replay); any other
 * frame as is. A stream that is none of the owner's own surfaces (`foreign`,
 * rosterAudience "other") takes its record frames (`bot`, `group`,
 * `bot.deleted`, `group.deleted`) with the owner's numbering cut, as the JSON
 * boundary cuts its answers (foreignBody). */
export function scopedBotFrame(frame: string, store: Pick<Store, "bots" | "groups" | "bot">, owner: boolean, foreign = false): string {
  const match = /^(id: [^\n]*\n)?data: (.*)\n\n$/s.exec(frame);
  if (!match) return frame;
  const isBot = match[2].startsWith('{"kind":"bot"');
  const isRecord = isBot || (foreign && /^\{"kind":"(group|bot\.deleted|group\.deleted)"/.test(match[2]));
  if (!isRecord) return frame;
  const payload = JSON.parse(match[2]) as { bot?: WireBotShape };
  if (isBot && !payload.bot) return frame;
  const projected = isBot ? { ...payload, bot: remoteWireBot(payload.bot!, store, owner) } : payload;
  return `${match[1] ?? ""}data: ${JSON.stringify(foreign ? foreignBody(projected) : projected)}\n\n`;
}

/** The owner's bookkeeping, never shown to a caller that is not the owner's own surface (a script's grant, a bot's tool call): a
 * bot's stream numbering (`tasksEpoch`, `tasksSeq`), a room's (`recordEpoch`, `recordSeq`), the run's removal ledger, and on
 * transcript rows the turn ids (`turnId`, `dispatchedIn`). Stripped at the response boundary from the body and every nested
 * record and row, wherever they sit. */
const OWNER_ONLY_TOP = ["tasksEpoch", "tasksSeq", "recordEpoch", "recordSeq", "removed", "removedGroups", "roomClock"] as const;
/** The numbering names nothing but the owner's stream order, so it goes wherever it sits (a full bot, a sidebar bot, a room, a wrapper). */
const OWNER_ONLY_ANY = ["tasksEpoch", "tasksSeq", "recordEpoch", "recordSeq"] as const;
const OWNER_ONLY_ROW = ["turnId", "dispatchedIn", "ownerTurnHelpers"] as const;
const isRowShape = (value: Record<string, unknown>) => typeof value.id === "string" && typeof value.role === "string";
export function foreignBody(body: unknown, depth = 0): unknown {
  if (depth > 12 || body === null || typeof body !== "object") return body;
  if (Array.isArray(body)) {
    const items = body.map(item => foreignBody(item, depth + 1));
    return items.some((item, index) => item !== body[index]) ? items : body;
  }
  const record = body as Record<string, unknown>;
  const drop = new Set<string>(depth === 0 ? OWNER_ONLY_TOP : OWNER_ONLY_ANY);
  if (isRowShape(record)) for (const key of OWNER_ONLY_ROW) drop.add(key);
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (drop.has(key)) { changed = true; continue; }
    const next = foreignBody(value, depth + 1);
    if (next !== value) changed = true;
    out[key] = next;
  }
  return changed ? out : body;
}
