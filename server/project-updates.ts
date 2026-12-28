// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The 1.0.26 project update, D1 (design r4 5 rule 5, 7.3 steps 1 to 3). Owners: this boot step and the record = q1026-proj-core;
// the line's buttons (Keep asking / OK / Turn on, Keep / Remove limit) and chooseProjectLimit = q1026-proj-ui; rulings = MAIN.
//
// A 1.0.25 project arrives at work_profile 'ask', which was the product's default and never the owner's choice. The update switches a live
// project at 'ask' with no listed work folders to 'auto-in-roots' and tells the owner once on Main. The owner's answer lives in
// <data>/project-updates.json, a file 1.0.25 never writes, so it survives going back to 1.0.25 and updating again.
// Order: the switch and the line in one transaction, then the entry, then groups.json projectModel: 2 (rows first, files second).
import type { DatabaseSync } from "node:sqlite";
import { cancelRoomRequest, roomRequest, type RoomRequest } from "./room-requests.ts";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { flushCoalesced, writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { database, transaction } from "./database.ts";
import { groupDeletionKey, ownerDeletedThread } from "./owner-deletions.ts";
import { budgetPeriodStart } from "./project-budget-period.ts";
import { CARD_RUN_UNAVAILABLE } from "./project-card-executor.ts";
import { applyCardWaiting } from "./project-cards.ts";
import { LIVE_IN_1026, pauseProjectGoal } from "./project-goals.ts";
import { liveProjectBudgetsForGroup, periodBudgetForGroup } from "./project-defaults.ts";
import { checkBudgetEdit, projectBudgetUsage, removeProjectBudget } from "./project-budgets.ts";
import { insertProjectActivity, projectCardById, projectIsClosing, projectLifecycle, projectSettingsFor, RETIRED_GOAL } from "./project-records.ts";
import { setProjectRunState } from "./project-settings.ts";
import { canonicalProjectRoots, currentWorkRoot, isRemovedWorkRoot, projectFolderRoot, type ProjectWorkRoot } from "./project-work-profile.ts";
import { projectUpdateCopyDir } from "./project-update-copy.ts";
import { openSqlite } from "./sqlite-open.ts";
import { projectMainThreadId, type GroupRecord, type Store } from "./store.ts";

export const PROJECT_UPDATES_FILE = "project-updates.json";
export interface ProjectUpdateEntry { updatedAt: number; keepAsking: boolean }
type Entries = Record<string, ProjectUpdateEntry>;

const file = (dir: string) => join(dir, PROJECT_UPDATES_FILE);
/** The update's line on Main has one id per project, so a rerun finds it and adds nothing. */
export const projectUpdateLineId = (groupId: string) => `project-update-${groupId}`;

/** A missing file is no entries; an unreadable one throws (the boot step then updates nothing, the route refuses). */
export function readProjectUpdates(dir: string = DATA_DIR): Entries {
  if (!existsSync(file(dir))) return {};
  const parsed = JSON.parse(readFileSync(file(dir), "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("project-updates.json is not an object");
  // an entry that is not one is a damaged record, never "no entry" (which would switch the project)
  for (const entry of Object.values(parsed)) if (!entry || typeof entry !== "object" || typeof (entry as ProjectUpdateEntry).keepAsking !== "boolean") throw new Error("project-updates.json holds a damaged entry");
  return parsed as Entries;
}
function writeProjectUpdates(entries: Entries, dir: string): void {
  writeFileAtomic(file(dir), `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
}
/** The owner's choice, written BEFORE the row changes (5 rule 5): Keep asking first records keepAsking, so boot repair can only add asking. */
export function recordProjectKeepAsking(groupId: string, keepAsking: boolean, now: number, dir: string = DATA_DIR): void {
  const entries = readProjectUpdates(dir);
  if (entries[groupId]?.keepAsking === keepAsking) return;
  entries[groupId] = { updatedAt: entries[groupId]?.updatedAt ?? now, keepAsking };
  writeProjectUpdates(entries, dir);
}

// A folder with no pin keeps asking, so its line ends before "without asking" (MAIN-RULING :20813 (3), removal only).
const lineText = (roots: number, folderWorks: boolean) => roots === 0
  ? folderWorks ? "This project now uses the new layout. Your old board is listed under Threads, your files are in one folder, and the bots now work in the project folder without asking."
    : "This project now uses the new layout. Your old board is listed under Threads and your files are in one folder."
  : `This project now uses the new layout. Your old board is listed under Threads and your files are in one folder. Bots can work in this folder and your ${roots} other folder${roots === 1 ? "" : "s"} without asking once you turn it on.`;

/** Display and acceptance use the same registered paths and pins, including an offline drive. */
export function projectFolderFacts(group: GroupRecord, roots: ProjectWorkRoot[], trusted: (cwd: string) => boolean, dir = DATA_DIR) {
  const folderTrusted = Boolean(group.cwd && trusted(group.cwd));
  const folder = projectFolderRoot(group.cwd, dir, group.folderId);
  const workFolders = roots.filter(root => !isRemovedWorkRoot(root.path, dir)).map(root => ({
    path: root.path, identity: currentWorkRoot(root) ? `${root.dev}:${root.ino}` : null,
  }));
  if (group.cwd) workFolders.unshift({ path: group.cwd, identity: folder ? group.folderId! : null });
  return { folderTrusted, folderWorks: Boolean(folderTrusted && folder), workFolders };
}

/** Design r4 7.1 / 7.6 A4: a limit the project already has is kept and still stops bot-started work, so the update line names it, with the
 * minutes the budget gate counts (project-budgets.ts usage: the period's settled work since its start, the start rolled to now's period
 * as the gate's evaluate does, since a folder from 1.0.25 can carry a period that ended while it was closed). */
function limitText(groupId: string, now: number) {
  // MAIN-RULING :23911 (2): an open goal's budget is a limit the project has as well, and its minutes are the gate's own (projectBudgetUsage)
  const budget = periodBudgetForGroup(database(), groupId) ?? liveProjectBudgetsForGroup(database(), groupId).find(b => b.goalId !== null) ?? null;
  if (!budget) return null;
  const counted = budget.period === "goal" ? budget : { ...budget, periodStart: budgetPeriodStart(budget.period, budget.tz, now) };
  const used = Math.floor(projectBudgetUsage(database(), counted, now).workMs / 60000);
  return { budgetId: budget.id, period: budget.period, maxWorkMinutes: budget.maxWorkMinutes, text: ` This project has a limit of ${budget.maxWorkMinutes} min (${used} used).` };
}

/** MAIN-RULING :20813: 1.0.25 never wrote group.folderId, and projectFolderRoot needs it. Pin the project folder (store.ts patchGroup's pin) for a
 * folder the owner trusted on the desktop that exists now and passes projectFolderRoot's own refusals; a pin already there is never moved, so a
 * folder swapped in at the same path keeps asking. Called by the update below (once, with the entry) and by a later desktop Trust (index.ts). */
export function pinProjectFolder(store: Store, groupId: string, dataDir: string, trusted: (cwd: string) => boolean): void {
  const group = store.group(groupId);
  if (!group?.cwd || group.folderId || !trusted(group.cwd)) return;
  let root; try { root = canonicalProjectRoots([{ path: group.cwd }], { dataDir })[0]!; } catch { return; }
  if (root.path === group.cwd) store.pinGroupFolder(group.id, `${root.dev}:${root.ino}`);
}

// LEDGER P10b (ASTRA :19489 H1): card work is what the executor runs as card work (isCardRequest: a wake with a card id too), and a queued
// routine that already made its card (project-routines.ts, before queueRoutineCardRun queues its run) would queue that card's run: both are
// cancelled with the rest. The routine's thread gets the missed line, as for state ii; its card stays in To do, where Start runs it.
// A routine with no card (6.7 state i) is not card work and runs once.
const CARD_WORK = "(verb IN ('assign','review') OR (verb IN ('wake','routine') AND work_item_id IS NOT NULL))";
const KEPT_CARD_WORK = "(verb IN ('assign','review') OR (verb='wake' AND work_item_id IS NOT NULL))";

/** Boot, after reconcileProjectRecords and before any dispatch. Returns the ids it switched. `trusted`: the owner trusted the folder on the desktop. */
// Step 0 (design r4 7 step 0 items 2 and 4), on every start, so a project taken back to 1.0.25 and updated again is drained again: a card
// run or review still queued stays queued (P04d, MAIN-RULING 18:35Z; one with no readable card fails with the executor's note), and
// a goal that is still working is paused, so nothing of the old card machinery starts spending, here or after going back; a goal
// waiting for sign-off queues no card work and stays the owner's to sign off (FABLE :22181). A queued routine
// with no card and the owner's own sends are not touched. The card of a cancelled run waits on the Board as a restart leaves it (Retry step or Skip, 5.6),
// and a goal whose live run the owner started or resumed in this version (LIVE_IN_1026, project-goals.ts) is the owner's choice and is not
// paused again, whatever it did since (FABLE r21). A card whose run was never dispatched stays in To do, where Start runs it again.
// A routine whose card run is cancelled here (6.7 state ii: the routine request is done, its `assign` child is the queued thing) is
// returned, so its bound thread says the run was missed (item 3); Run now is the owner's own trigger (the line carries the routine's id;
// MurageMessageRow, q1026-proj-ui). Every start returns every such run,
// also one cancelled on a start that stopped before its line was written: the line's stable id keeps it to one.
export const UPDATE_CANCEL_NOTE = "project-update-1026";

function retireCardAttempt(db: DatabaseSync, id: string, verb: string, workItemId: string | null, generation: number | null, now: number): void {
  const card = workItemId ? projectCardById(db, workItemId) : null;
  if (!card || card.generation !== generation || (verb !== "wake" && card.requestId !== id && card.reviewRequestId !== id)) return;
  applyCardWaiting(db, { cardId: card.id, requestId: id, actor: { kind: "server" }, waiting: { kind: "restart" }, reason: "This step stopped at a restart", now });
}

export function retireQueuedProjectRequest(request: Pick<RoomRequest, "id" | "verb" | "workItemId" | "cardGeneration">, now: number): void {
  transaction(db => {
    const stopped = db.prepare("UPDATE room_requests SET state='cancelled',finished_at=?,waiting_since=NULL,outcome_note=? WHERE id=? AND state='queued'")
      .run(now, UPDATE_CANCEL_NOTE, request.id);
    if (stopped.changes) retireCardAttempt(db, request.id, request.verb, request.workItemId, request.cardGeneration, now);
  });
}

/** Design r4 8.2: queued work that names a retired goal (an old goal's wake) never runs, and is cancelled with the update's code instead of
 *  waiting in the queue for a goal that cannot go on. The decision is per request tree, never per row (MAIN :32304), so no parent is left
 *  waiting_bot on a child that will never answer: a tree the owner started (an owner send, an owner room turn, a routine; 1.0.25 tagged them
 *  with its goal, activeRoomGoal, project-routines.ts, and their bot children inherit the tag, room-requests.ts:478) loses the tag whole and
 *  runs as ordinary work (MAIN :31739, :32088); any other tree is the old goal's own bot work and is cancelled through the tree path from its
 *  topmost open request, so the request above it finishes and its thread can archive. Caller owns the transaction (boot step 0 and owner Resume). */
export function cancelRetiredGoalWork(db: DatabaseSync, groupId: string, now: number): void {
  const retired = "project_goal_id IN (SELECT g.id FROM project_goals g WHERE g.group_id=? AND " + RETIRED_GOAL + ")";
  const queued = db.prepare(`SELECT id,root_id FROM room_requests WHERE group_id=? AND state='queued' AND ${retired} ORDER BY created_at,id`).all(groupId, groupId) as Array<{ id: string; root_id: string }>;
  for (const { id, root_id } of queued) {
    const root = roomRequest(db, root_id);
    if (root && (root.verb === "owner_send" || root.verb === "routine" || (root.verb === "room_turn" && root.fromKind === "owner"))) {
      db.prepare(`UPDATE room_requests SET project_goal_id=NULL WHERE group_id=? AND root_id=? AND state IN ('queued','running','waiting_owner','waiting_bot') AND ${retired}`).run(groupId, root_id, groupId);
      continue;
    }
    let top = roomRequest(db, id);
    if (top?.state !== "queued") continue; // an earlier tree cancel in this pass took it
    for (let hops = 0, parent = top.parentId ? roomRequest(db, top.parentId) : null; hops < 50 && parent && (parent.state === "queued" || parent.state === "waiting_bot");
      hops += 1, parent = parent.parentId ? roomRequest(db, parent.parentId) : null) top = parent;
    // P04d (MAIN-RULING 18:35Z): a queued card run, review or card wake is kept, and the tree cancel would take it with the rest, so a tree that
    // holds any stays as it is (held by its paused goal)
    if (db.prepare(`SELECT 1 FROM room_requests WHERE root_id=? AND state='queued' AND ${KEPT_CARD_WORK} LIMIT 1`).get(top.rootId)) continue;
    cancelRoomRequest(db, top.id, { now, note: UPDATE_CANCEL_NOTE });
  }
}

/** The project was made by 1.0.26 or later: its making wrote LIVE_IN_1026 (project-settings.ts channelToProjectRows), which 1.0.25 never writes. */
const madeIn1026 = (db: DatabaseSync, groupId: string) => Boolean(db.prepare("SELECT 1 FROM project_activity WHERE group_id=? AND kind='settings' AND json_valid(detail) AND json_extract(detail,'$.project')=1 AND json_extract(detail,'$.app')=? LIMIT 1").get(groupId, LIVE_IN_1026));

type MissedRoutine = { failed: boolean; childId: string; threadId: string; name: string; routineId?: string };
function drainCardWork(groupId: string, now: number, updating: boolean): MissedRoutine[] {
  return transaction((db) => {
    // P04d (MAIN-RULING 18:35Z): legacy card runs, reviews and card wakes stay queued (the executor's paused-project admission holds them where
    // the project needs it); one whose card cannot be read is failed with the executor's own note, never dropped. A routine is retired as before.
    for (const row of db.prepare(`SELECT id,work_item_id FROM room_requests WHERE group_id=? AND state='queued' AND ${KEPT_CARD_WORK}`).all(groupId) as Array<{ id: string; work_item_id: string | null }>) {
      let card; try { card = row.work_item_id ? projectCardById(db, row.work_item_id) : null; } catch { card = null; }
      if (!card) db.prepare("UPDATE room_requests SET state='failed',finished_at=?,waiting_since=NULL,outcome_note=? WHERE id=? AND state='queued'").run(now, CARD_RUN_UNAVAILABLE, row.id);
    }
    const queued = db.prepare(`SELECT id,verb,work_item_id,card_generation FROM room_requests WHERE group_id=? AND state='queued' AND verb='routine' AND ${CARD_WORK}`).all(groupId) as Array<{ id: string; verb: string; work_item_id: string | null; card_generation: number | null }>;
    db.prepare(`UPDATE room_requests SET state='cancelled',finished_at=?,waiting_since=NULL,outcome_note=? WHERE group_id=? AND state='queued' AND verb='routine' AND ${CARD_WORK}`).run(now, UPDATE_CANCEL_NOTE, groupId);
    const missed: MissedRoutine[] = [];
    for (const request of db.prepare(`SELECT id,verb,parent_id,state FROM room_requests WHERE group_id=? AND (
      (state='cancelled' AND outcome_note=? AND ((verb='assign' AND parent_id IS NOT NULL) OR verb='routine'))
      OR (state='failed' AND outcome_note=? AND verb='assign' AND parent_id IS NOT NULL AND work_item_id IS NULL))`).all(groupId, UPDATE_CANCEL_NOTE, CARD_RUN_UNAVAILABLE) as Array<{ id: string; verb: string; parent_id: string | null; state: string }>) {
      const routineRequestId = request.verb === "routine" ? request.id : request.parent_id;
      const routine = routineRequestId ? db.prepare(`SELECT id,COALESCE(target_thread_id,root_thread_id) AS thread FROM room_requests WHERE id=? AND verb='routine' AND state=?`).get(routineRequestId, request.verb === "routine" ? "cancelled" : "done") as { id: string; thread: string | null } | undefined : undefined;
      if (!routine?.thread || ownerDeletedThread(db, routine.thread)) continue; // never into a thread the owner deleted
      const run = db.prepare("SELECT detail FROM project_activity WHERE group_id=? AND request_id=? AND kind='routine_run' LIMIT 1").get(groupId, routine.id) as { detail: string } | undefined;
      let detail: { routineName?: unknown; routineId?: unknown } | null = null;
      try { detail = run ? JSON.parse(run.detail) : null; } catch { detail = null; } // a damaged row never stops the start
      const name = detail?.routineName, routineId = detail?.routineId;
      missed.push({ failed: request.state === "failed", childId: request.id, threadId: routine.thread, name: typeof name === "string" && name ? name : "A routine", ...(typeof routineId === "string" && routineId ? { routineId } : {}) });
    }
    for (const request of queued) retireCardAttempt(db, request.id, request.verb, request.work_item_id, request.card_generation, now);
    for (const { id } of db.prepare("SELECT id FROM project_goals WHERE group_id=? AND state IN ('planning','working','awaiting_plan_ok')").all(groupId) as Array<{ id: string }>) {
      const began = db.prepare("SELECT detail FROM project_activity WHERE goal_id=? AND kind='goal_state' AND json_extract(detail,'$.from') IN ('draft','paused') ORDER BY at DESC, rowid DESC LIMIT 1").get(id) as { detail: string } | undefined;
      if (began && JSON.parse(began.detail).app === LIVE_IN_1026) continue;
      pauseProjectGoal(db, { goalId: id, reason: "Paused by the update", actor: { kind: "server" }, now });
    }
    cancelRetiredGoalWork(db, groupId, now);
    // MAIN-RULING 18:45Z: kept card work with no goal has no paused goal to wait behind, so the start that updates the project pauses it
    // (project_paused, as for the rest); it never starts at boot, and the owner's Resume is what lets it run. After the retired-goal pass,
    // which takes the old goal off an owner-started tree's card work (ASTRA r7); a project already paused keeps its own reason (OPUS r7 M1).
    // Only a 1.0.25 project is paused: one made by 1.0.26 (channelToProjectRows stamps LIVE_IN_1026) is never, also on its first restart,
    // when it has no projectModel yet (MAIN-RULING r8 19:45Z, OPUS r7 H1).
    if (updating && !madeIn1026(db, groupId) && projectSettingsFor(db, groupId)?.runState !== "paused"
      && db.prepare(`SELECT 1 FROM room_requests WHERE group_id=? AND state='queued' AND project_goal_id IS NULL AND ${KEPT_CARD_WORK} LIMIT 1`).get(groupId)) {
      setProjectRunState(db, { groupId, runState: "paused", reason: "Paused by the update", actor: { kind: "server" }, now });
    }
    return missed;
  });
}

// P04b (MAIN-RULING :41623 (1)): the copy holds only the prior values of what this start-up pass writes, for the projects that still need
// the update: the id and the columns the pass sets, never owner or bot words. A column that can hold free text (a goal's state_reason, the
// owner's plan-change note; a run_state_reason; a card's reason and waiting detail; a request's outcome_note) is recorded only as had_*.
// The tables and columns, and every write of the pass, are listed in the lane's SITES.md. room_requests.payload_text is never read.
const PRIOR: Record<string, string> = {
  project_settings: "SELECT group_id,work_profile,run_state,run_state_reason IS NOT NULL AS had_run_state_reason,revision,updated_at FROM project_settings WHERE group_id IN (SELECT value FROM json_each(?))",
  project_goals: "SELECT id,group_id,state,state_reason IS NOT NULL AS had_state_reason,revision FROM project_goals WHERE group_id IN (SELECT value FROM json_each(?))",
  room_requests: "SELECT id,group_id,state,finished_at,waiting_since,owner_wait_ms,refusal,parked_refusal,project_goal_id,outcome_note IS NOT NULL AS had_outcome_note FROM room_requests WHERE group_id IN (SELECT value FROM json_each(?)) AND state IN ('queued','running','waiting_owner','waiting_bot')",
  // ASTRA p04backup 6d5ee27d67: a parked queued request's next-look time; the start-up cancel removes it with the queued state
  // (room-request-owed.ts room_request_retry_left), and a rollback without it leaves the request neither runnable nor due
  room_request_retry: "SELECT t.request_id,r.group_id,t.retry_at,t.attempts FROM room_request_retry t JOIN room_requests r ON r.id=t.request_id WHERE r.group_id IN (SELECT value FROM json_each(?)) AND r.state='queued'",
  project_work_items: "SELECT id,group_id,state,column_id,CASE WHEN json_valid(waiting_on) THEN json_extract(waiting_on,'$.kind') END AS waiting_kind,waiting_on IS NOT NULL AS had_waiting_on,reason IS NOT NULL AS had_reason,source_message_ids,request_id,revision,updated_at FROM project_work_items WHERE group_id IN (SELECT value FROM json_each(?))",
};
// ASTRA p04backup r1: a start whose copy failed changed no row, so nothing paused the old card machinery; work admission holds every
// project's own work as paused until a start makes the copy (index.ts createWorkAdmission projectUpdateHeld)
let heldForCopy = false;
export const projectUpdateHeld = () => heldForCopy;
/** P04b: the copy of what the update changes, made once before its first row change; a copy that is there already is kept as it is. */
function backupProjects(store: Store, dir: string, ids: readonly string[]): boolean {
  const target = projectUpdateCopyDir(dir);
  if (existsSync(target)) return true;
  // written into a side folder and renamed whole, so a copy cut short is never taken for the finished one
  const partial = `${target}.partial`;
  try {
    flushCoalesced();
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true, mode: 0o700 });
    // one read snapshot on the live connection
    const rows = transaction(db => Object.fromEntries(Object.entries(PRIOR).map(([table, sql]) => {
      const statement = db.prepare(sql);
      return [table, { columns: statement.columns().map(column => column.name), rows: statement.all(JSON.stringify(ids)) as Array<Record<string, unknown>> }];
    })));
    const copy = openSqlite(join(partial, "projects.db"));
    try {
      copy.exec("BEGIN");
      for (const [table, { columns, rows: list }] of Object.entries(rows)) {
        copy.exec(`CREATE TABLE ${table} (${columns.join(",")})`);
        const insert = copy.prepare(`INSERT INTO ${table} VALUES (${columns.map(() => "?").join(",")})`);
        for (const row of list) insert.run(...columns.map(column => row[column] as never));
      }
      copy.exec("COMMIT");
    } finally { copy.close(); }
    // from groups.json only the id with the fields the update sets (projectModel, the folder pin); never a name, task or bulletin
    const groups = ids.map(id => store.group(id)).filter(group => group !== undefined && group !== null)
      .map(group => ({ id: group.id, ...(group.projectModel === undefined ? {} : { projectModel: group.projectModel }), ...(group.folderId === undefined ? {} : { folderId: group.folderId }) }));
    writeFileSync(join(partial, "groups.json"), `${JSON.stringify(groups, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    if (existsSync(join(dir, PROJECT_UPDATES_FILE))) copyFileSync(join(dir, PROJECT_UPDATES_FILE), join(partial, PROJECT_UPDATES_FILE), constants.COPYFILE_EXCL);
    renameSync(partial, target);
    return true;
  } catch (error) {
    try { rmSync(partial, { recursive: true, force: true }); } catch { /* the next start clears it */ }
    console.warn(`[project-updates] Murage could not copy the project data to ${target}, so no project is updated on this start (${(error as NodeJS.ErrnoException).code ?? String(error)})`);
    heldForCopy = true;
    return false;
  }
}

/** P04b (MAIN-RULING :41623 (2)): a live project the one-time update still has to change: not at projectModel 2, no entry (an unreadable
 *  record counts as none) and not made by 1.0.26 (one made by 1.0.26 has no projectModel on its first restart). */
function projectsToUpdate(store: Store, dir: string): string[] {
  let entries: Entries;
  try { entries = readProjectUpdates(dir); } catch { entries = {}; }
  return store.groups.filter(group => !group.dm && group.channelProject && group.projectModel !== 2 && !Object.hasOwn(entries, group.id)
    && projectSettingsFor(database(), group.id)?.endedAt === null && !madeIn1026(database(), group.id)).map(group => group.id);
}

export function updateProjectsTo1026(store: Store, dir: string = DATA_DIR, now: number = Date.now(), trusted: (cwd: string) => boolean = () => false, whenRoutineExists?: (id: string, post: () => void) => void): string[] {
  // P04b: the copy comes before any row changes, and a copy that fails changes none
  const pending = projectsToUpdate(store, dir);
  if (pending.length && !backupProjects(store, dir, pending)) return [];
  // step 0 first, so an unreadable record below never leaves card work queued
  for (const group of store.groups) {
    if (group.dm || !group.channelProject) continue;
    const settings = projectSettingsFor(database(), group.id);
    if (!settings || settings.endedAt !== null) continue;
    for (const missed of drainCardWork(group.id, now, group.projectModel !== 2)) {
      const post = () => store.appendMessage(missed.threadId, { role: "bot", kind: "text", actorKind: "murage", murageLine: true, murage: { kind: "status", ...(missed.routineId ? { routineId: missed.routineId } : {}) }, text: `${missed.name} was due during the update and did not run.` } as never, `routine-missed-update-${missed.childId}`);
      // A missing card still fails. Only offer a fresh run if its routine survived the update.
      if (!missed.failed) post();
      else if (missed.routineId) whenRoutineExists?.(missed.routineId, post);
    }
  }
  let entries: Entries;
  // an unreadable record must not stop the app from starting (bootStep rethrows): nothing is switched or repaired until it reads again
  try { entries = readProjectUpdates(dir); } catch (error) { console.warn(`[project-updates] ${PROJECT_UPDATES_FILE} could not be read; no project is updated on this start (${String(error)})`); return []; }
  const switched: string[] = [];
  let changed = false;
  for (const groupId of Object.keys(entries)) {
    // A project's entry goes when the owner deleted the project.
    if (!store.group(groupId) && ownerDeletedThread(database(), groupDeletionKey(groupId))) { delete entries[groupId]; changed = true; }
  }
  for (const group of store.groups) {
    if (group.dm || !group.channelProject) continue;
    const settings = projectSettingsFor(database(), group.id);
    if (!settings || settings.endedAt !== null) continue; // an ended project is an ordinary room and is not touched
    const entry = entries[group.id];
    if (entry) {
      // Boot repair: the owner chose Keep asking and the row does not say so (a crash between the entry and the row, or 1.0.25 wrote it).
      if (entry.keepAsking && settings.workProfile !== "ask") {
        transaction(db => db.prepare("UPDATE project_settings SET work_profile='ask',revision=revision+1,updated_at=? WHERE group_id=?").run(now, group.id));
      }
      if (group.projectModel !== 2) store.setGroupProjectModel(group.id);
      continue;
    }
    // The record is lost but the project was updated already: it is never switched again.
    if (group.projectModel === 2) continue;
    // A restored project (the restore fence writes one 'restore' activity row per project) asks until the owner says otherwise.
    const restored = Boolean(database().prepare("SELECT 1 FROM project_activity WHERE group_id=? AND kind='restore' LIMIT 1").get(group.id));
    // Pinned in the pass that first writes the entry, switched or not; the entry is the once-guard, so no later start pins (MAIN-RULING :20813 (1)).
    pinProjectFolder(store, group.id, dir, trusted);
    const limit = limitText(group.id, now);
    const mark = limit ? { kind: "budget", state: "open", budgetId: limit.budgetId, maxWorkMinutes: limit.maxWorkMinutes, period: limit.period } : { kind: "status" };
    if (settings.workProfile === "ask" && !restored) {
      const { folderWorks, workFolders } = projectFolderFacts(group, settings.workRoots, trusted, dir);
      const roots = workFolders.length - Number(!!group.cwd);
      const switchProfile = settings.workRoots.length === 0;
      // 5 rule 5: a switched project offers [Keep asking] [OK], one that lists other folders [Turn on] [Keep asking] (chooseProjectAsk)
      const askMark = { ...mark, ask: switchProfile ? "switched" : "turn-on" };
      transaction((db) => {
        // A project that lists other folders asked before file work there in 1.0.25 too: it is offered the switch, not switched.
        if (switchProfile) db.prepare("UPDATE project_settings SET work_profile='auto-in-roots',revision=revision+1,updated_at=? WHERE group_id=? AND work_profile='ask'").run(now, group.id);
        store.appendMessage(projectMainThreadId(group) ?? group.threadId, { role: "bot", kind: "text", actorKind: "murage", murageLine: true, text: lineText(folderWorks && workFolders.every(f => f.identity) ? roots : 0, switchProfile && folderWorks) + (limit?.text ?? ""), murage: { ...askMark, folderWorks, otherFolders: roots } } as never, projectUpdateLineId(group.id));
      });
      if (switchProfile) switched.push(group.id);
    } else if (limit) {
      // Not switched, but its limit still stops the bots' own work: the one update line says so.
      store.appendMessage(projectMainThreadId(group) ?? group.threadId, { role: "bot", kind: "text", actorKind: "murage", murageLine: true, text: lineText(0, false) + limit.text, murage: { ...mark, otherFolders: settings.workRoots.filter(root => !isRemovedWorkRoot(root.path, dir)).length, folderWorks: Boolean(group.cwd && trusted(group.cwd) && projectFolderRoot(group.cwd, dir, store.group(group.id)?.folderId)) } } as never, projectUpdateLineId(group.id));
    }
    // After a crash between the transaction and the entry the row is no longer at 'ask', so this run switches nothing and writes the entry.
    // keepAsking only for a restored project still at 'ask': one the owner set to work without asking after a restore stays as the owner set it
    entries[group.id] = { updatedAt: now, keepAsking: restored && settings.workProfile === "ask" };
    changed = true;
    writeProjectUpdates(entries, dir);
    changed = false;
    store.setGroupProjectModel(group.id);
  }
  if (changed) writeProjectUpdates(entries, dir);
  return switched;
}

/** Remove only the budget shown at upgrade. A later period limit and its pause belong to a separate decision. */
export function chooseProjectLimit(store: Store, groupId: string, input: { choice: "keep" | "remove"; budgetId: string; expectedRevision: number; periodStart?: number }, now: number): { ok: true; choice: "kept" | "removed" } | { ok: false; status: number; reason: string } {
  const group = store.group(groupId);
  const settings = group && !group.dm ? projectSettingsFor(database(), groupId) : null;
  if (!group || !settings) return { ok: false, status: 404, reason: "not a project" };
  const threadId = projectMainThreadId(group) ?? group.threadId;
  const line = store.messageById(threadId, projectUpdateLineId(groupId));
  const state = line?.murage?.kind === "budget" ? line.murage.state : undefined;
  if (!line || !state) return { ok: false, status: 404, reason: "This project's update line names no limit." };
  if (state !== "open") return { ok: true, choice: state };
  const db = database();
  const budget = liveProjectBudgetsForGroup(db, groupId).find(b => line.murage?.budgetId ? b.id === line.murage.budgetId : b.period !== "goal");
  if (!budget || budget.id !== input.budgetId) return { ok: false, status: 409, reason: "changed" };
  if (input.choice === "remove") {
    if (input.periodStart === undefined) return { ok: false, status: 400, reason: "Check the project action fields." };
    if (!checkBudgetEdit(db, budget, { expectedRevision: input.expectedRevision, periodStart: input.periodStart }, now).ok) return { ok: false, status: 409, reason: "changed" };
  } else if (budget.revision !== input.expectedRevision) return { ok: false, status: 409, reason: "changed" };
  const answer = input.choice === "remove" ? "removed" : "kept";
  const patched = store.patchMessage(threadId, line.id, { murage: { ...line.murage!, state: answer } }, () => {
    if (answer === "removed") removeProjectBudget(db, groupId, budget.id, now);
  });
  if (!patched) return { ok: false, status: 404, reason: "This project's update line names no limit." };
  return { ok: true, choice: answer };
}

/** Design r4 5 rule 5: the owner's answer to the update line's work sentence. Keep asking writes keepAsking: true to the record first, then
 * `ask` and the line's new words in one transaction (boot repair can then only add asking); Turn on writes keepAsking: false first, then the
 * row (so the repair never turns back on asking the owner turned off); OK only answers the line. The answer is written on the line, so its
 * buttons stay answered across restarts. A repeated press answers as the first did. */
export function chooseProjectAsk(store: Store, groupId: string, choice: "keep-asking" | "ok" | "turn-on", now: number, trusted: (cwd: string) => boolean, folders?: { path: string; identity: string }[], dir: string = DATA_DIR): { ok: true; choice: "keep-asking" | "ok" | "turn-on" } | { ok: false; status: number; reason: string } {
  const group = store.group(groupId);
  const settings = group && !group.dm ? projectSettingsFor(database(), groupId) : null;
  if (!group || !settings) return { ok: false, status: 404, reason: "not a project" };
  const threadId = projectMainThreadId(group) ?? group.threadId;
  const line = store.messageById(threadId, projectUpdateLineId(groupId));
  const offer = line?.murage?.ask;
  if (!line || !offer) return { ok: false, status: 404, reason: "This project's update line offers no choice." };
  if (line.murage!.answered) return { ok: true, choice: line.murage!.answered };
  if (choice !== "keep-asking" && choice !== (offer === "switched" ? "ok" : "turn-on")) return { ok: false, status: 409, reason: "This line does not offer that choice." };
  // as PATCH work-profile (project-routes.ts lifecycle refusals): nothing turns asking off on a project that is closing, closed or ended
  if (choice === "turn-on" && (projectIsClosing(database(), groupId) || projectLifecycle(settings) !== "open")) return { ok: false, status: 409, reason: "This project is not open." };
  if (choice === "turn-on") {
    const { folderWorks, workFolders } = projectFolderFacts(group, settings.workRoots, trusted, dir);
    if (settings.workProfile !== "ask" || !folderWorks || workFolders.length < 2 || folders?.length !== workFolders.length ||
        workFolders.some((root, i) => !root.identity || root.path !== folders[i]!.path || root.identity !== folders[i]!.identity)) {
      return { ok: false, status: 409, reason: "changed" };
    }
  }
  if (choice !== "ok") {
    try { recordProjectKeepAsking(groupId, choice === "keep-asking", now, dir); } catch { return { ok: false, status: 500, reason: "Murage could not save this choice. Nothing was changed." }; }
  }
  // the limit sentence, if the line has one, stays: its own buttons answer it
  const text = choice === "keep-asking" ? `Bots ask before every change in this project.${/ This project has a limit of .*$/.exec(line.text ?? "")?.[0] ?? ""}` : line.text;
  const patched = store.patchMessage(threadId, line.id, { text, murage: { ...line.murage!, answered: choice } }, () => {
    if (choice === "ok") return;
    const db = database();
    db.prepare("UPDATE project_settings SET work_profile=?,revision=revision+1,updated_at=? WHERE group_id=?").run(choice === "keep-asking" ? "ask" : "auto-in-roots", now, groupId);
    insertProjectActivity(db, { groupId, kind: "settings", actor: "owner", at: now, detail: { field: "work-profile" } });
  });
  if (!patched) return { ok: false, status: 404, reason: "This project's update line offers no choice." };
  return { ok: true, choice };
}
