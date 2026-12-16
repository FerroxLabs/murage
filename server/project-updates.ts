// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The 1.0.26 project update, D1 (design r4 5 rule 5, 7.3 steps 1 to 3). Owners: this boot step and the record = q1026-proj-core;
// the line's buttons (Keep asking / OK / Turn on, Keep / Remove limit) and chooseProjectLimit = q1026-proj-ui; rulings = MAIN.
//
// A 1.0.25 project arrives at work_profile 'ask', which was the product's default and never the owner's choice. The update switches a live
// project at 'ask' with no listed work folders to 'auto-in-roots' and tells the owner once on Main. The owner's answer lives in
// <data>/project-updates.json, a file 1.0.25 never writes, so it survives going back to 1.0.25 and updating again.
// Order: the switch and the line in one transaction, then the entry, then groups.json projectModel: 2 (rows first, files second).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { database, transaction } from "./database.ts";
import { groupDeletionKey, ownerDeletedThread } from "./owner-deletions.ts";
import { budgetPeriodStart } from "./project-budget-period.ts";
import { applyCardWaiting } from "./project-cards.ts";
import { LIVE_IN_1026, pauseProjectGoal } from "./project-goals.ts";
import { periodBudgetForGroup } from "./project-defaults.ts";
import { insertProjectActivity, projectCardById, projectIsClosing, projectLifecycle, projectSettingsFor } from "./project-records.ts";
import { setProjectRunState } from "./project-settings.ts";
import { canonicalProjectRoots, projectFolderRoot } from "./project-work-profile.ts";
import { projectMainThreadId, type Store } from "./store.ts";
import { budgetUsageTotals } from "./usage-ledger.ts";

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

/** Design r4 7.1 / 7.6 A4: a limit the project already has is kept and still stops bot-started work, so the update line names it, with the
 * minutes the budget gate counts (project-budgets.ts usage: the period's settled work since its start, the start rolled to now's period
 * as the gate's evaluate does, since a folder from 1.0.25 can carry a period that ended while it was closed). */
function limitText(groupId: string, now: number): string {
  const budget = periodBudgetForGroup(database(), groupId);
  if (!budget) return "";
  const since = budget.period === "goal" ? budget.periodStart : budgetPeriodStart(budget.period, budget.tz, now);
  const used = Math.floor(budgetUsageTotals(database(), { groupId, since }).workMs / 60000);
  return ` This project has a limit of ${budget.maxWorkMinutes} min (${used} used).`;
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

/** Boot, after reconcileProjectRecords and before any dispatch. Returns the ids it switched. `trusted`: the owner trusted the folder on the desktop. */
// Step 0 (design r4 7 step 0 items 2 and 4), on every start, so a project taken back to 1.0.25 and updated again is drained again: a card
// run or review still queued is cancelled with one fixed code and without the completion path (no return wake, continuation or hook), and
// a goal that is still working is paused, so nothing of the old card machinery starts spending, here or after going back; a goal
// waiting for sign-off queues no card work and stays the owner's to sign off (FABLE :22181). A queued routine
// and the owner's own sends are not touched. The card of a cancelled run waits on the Board as a restart leaves it (Retry step or Skip, 5.6),
// and a goal whose live run the owner started or resumed in this version (LIVE_IN_1026, project-goals.ts) is the owner's choice and is not
// paused again, whatever it did since (FABLE r21). A card whose run was never dispatched stays in To do, where Start runs it again.
// A routine whose card run is cancelled here (6.7 state ii: the routine request is done, its `assign` child is the queued thing) is
// returned, so its bound thread says the run was missed (item 3); Run now is the owner's own trigger (the line carries the routine's id;
// MurageMessageRow, q1026-proj-ui). Every start returns every such run,
// also one cancelled on a start that stopped before its line was written: the line's stable id keeps it to one.
export const UPDATE_CANCEL_NOTE = "project-update-1026";
type MissedRoutine = { childId: string; threadId: string; name: string; routineId?: string };
function drainCardWork(groupId: string, now: number): MissedRoutine[] {
  return transaction((db) => {
    const queued = db.prepare("SELECT id,work_item_id,card_generation FROM room_requests WHERE group_id=? AND state='queued' AND verb IN ('assign','review')").all(groupId) as Array<{ id: string; work_item_id: string | null; card_generation: number | null }>;
    db.prepare("UPDATE room_requests SET state='cancelled',finished_at=?,waiting_since=NULL,outcome_note=? WHERE group_id=? AND state='queued' AND verb IN ('assign','review')").run(now, UPDATE_CANCEL_NOTE, groupId);
    const missed: MissedRoutine[] = [];
    for (const request of db.prepare("SELECT id,parent_id FROM room_requests WHERE group_id=? AND state='cancelled' AND outcome_note=? AND verb='assign' AND parent_id IS NOT NULL").all(groupId, UPDATE_CANCEL_NOTE) as Array<{ id: string; parent_id: string }>) {
      const routine = request.parent_id ? db.prepare("SELECT id,COALESCE(target_thread_id,root_thread_id) AS thread FROM room_requests WHERE id=? AND verb='routine' AND state='done'").get(request.parent_id) as { id: string; thread: string | null } | undefined : undefined;
      if (!routine?.thread || ownerDeletedThread(db, routine.thread)) continue; // never into a thread the owner deleted
      const run = db.prepare("SELECT detail FROM project_activity WHERE group_id=? AND request_id=? AND kind='routine_run' LIMIT 1").get(groupId, routine.id) as { detail: string } | undefined;
      let detail: { routineName?: unknown; routineId?: unknown } | null = null;
      try { detail = run ? JSON.parse(run.detail) : null; } catch { detail = null; } // a damaged row never stops the start
      const name = detail?.routineName, routineId = detail?.routineId;
      missed.push({ childId: request.id, threadId: routine.thread, name: typeof name === "string" && name ? name : "A routine", ...(typeof routineId === "string" && routineId ? { routineId } : {}) });
    }
    for (const request of queued) {
      const card = request.work_item_id ? projectCardById(db, request.work_item_id) : null;
      if (!card || card.generation !== request.card_generation || (card.requestId !== request.id && card.reviewRequestId !== request.id)) continue;
      applyCardWaiting(db, { cardId: card.id, requestId: request.id, actor: { kind: "server" }, waiting: { kind: "restart" }, reason: "This step stopped at a restart", now });
    }
    for (const { id } of db.prepare("SELECT id FROM project_goals WHERE group_id=? AND state IN ('planning','working','awaiting_plan_ok')").all(groupId) as Array<{ id: string }>) {
      const began = db.prepare("SELECT detail FROM project_activity WHERE goal_id=? AND kind='goal_state' AND json_extract(detail,'$.from') IN ('draft','paused') ORDER BY at DESC, rowid DESC LIMIT 1").get(id) as { detail: string } | undefined;
      if (began && JSON.parse(began.detail).app === LIVE_IN_1026) continue;
      pauseProjectGoal(db, { goalId: id, reason: "Paused by the update", actor: { kind: "server" }, now });
    }
    return missed;
  });
}

export function updateProjectsTo1026(store: Store, dir: string = DATA_DIR, now: number = Date.now(), trusted: (cwd: string) => boolean = () => false): string[] {
  // step 0 first, so an unreadable record below never leaves card work queued
  for (const group of store.groups) {
    if (group.dm || !group.channelProject) continue;
    const settings = projectSettingsFor(database(), group.id);
    if (!settings || settings.endedAt !== null) continue;
    for (const missed of drainCardWork(group.id, now)) {
      store.appendMessage(missed.threadId, { role: "bot", kind: "text", actorKind: "murage", murageLine: true, murage: { kind: "status", ...(missed.routineId ? { routineId: missed.routineId } : {}) }, text: `${missed.name} was due during the update and did not run.` } as never, `routine-missed-update-${missed.childId}`);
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
    // the line's Keep / Remove limit stay offered until the owner answers (chooseProjectLimit)
    const limitMark = limit ? { murage: { kind: "budget", state: "open" } } : {};
    if (settings.workProfile === "ask" && !restored) {
      const roots = settings.workRoots.length;
      // 5 rule 5: a switched project offers [Keep asking] [OK], one that lists other folders [Turn on] [Keep asking] (chooseProjectAsk)
      const askMark = { murage: { kind: limit ? "budget" : "status", ...(limit ? { state: "open" } : {}), ask: roots === 0 ? "switched" : "turn-on" } };
      // the same test as the approval (index.ts projectWorkApproval): desktop trust and the pinned folder
      const folderWorks = Boolean(group.cwd && trusted(group.cwd) && projectFolderRoot(group.cwd, dir, store.group(group.id)?.folderId));
      transaction((db) => {
        // A project that lists other folders asked before file work there in 1.0.25 too: it is offered the switch, not switched.
        if (roots === 0) db.prepare("UPDATE project_settings SET work_profile='auto-in-roots',revision=revision+1,updated_at=? WHERE group_id=? AND work_profile='ask'").run(now, group.id);
        store.appendMessage(projectMainThreadId(group) ?? group.threadId, { role: "bot", kind: "text", actorKind: "murage", murageLine: true, text: lineText(roots, folderWorks) + limit, ...askMark } as never, projectUpdateLineId(group.id));
      });
      if (roots === 0) switched.push(group.id);
    } else if (limit) {
      // Not switched, but its limit still stops the bots' own work: the one update line says so.
      store.appendMessage(projectMainThreadId(group) ?? group.threadId, { role: "bot", kind: "text", actorKind: "murage", murageLine: true, text: lineText(0, false) + limit, ...limitMark } as never, projectUpdateLineId(group.id));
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

/** G03 A4 / design r4 7.1: the owner's answer to the update line's limit sentence. The answer is written on the line itself, so the buttons
 * stay answered across restarts and nothing new is stored. Keep only records it. Remove limit deletes the period budget the line names, in
 * the same transaction as the answer (a period budget is made only when a project is created, so nothing adds it back), and lifts the
 * pause that budget set (the budget gate reads only these rows, project-budgets.ts check). Goal budgets are not the line's and stay. A repeated press answers as the first did. */
export function chooseProjectLimit(store: Store, groupId: string, choice: "keep" | "remove", now: number): { ok: true; choice: "kept" | "removed" } | { ok: false; status: number; reason: string } {
  const group = store.group(groupId);
  const settings = group && !group.dm ? projectSettingsFor(database(), groupId) : null;
  if (!group || !settings) return { ok: false, status: 404, reason: "not a project" };
  const threadId = projectMainThreadId(group) ?? group.threadId;
  const line = store.messageById(threadId, projectUpdateLineId(groupId));
  const state = line?.murage?.kind === "budget" ? line.murage.state : undefined;
  if (!line || !state) return { ok: false, status: 404, reason: "This project's update line names no limit." };
  if (state !== "open") return { ok: true, choice: state };
  const answer = choice === "remove" ? "removed" : "kept";
  const patched = store.patchMessage(threadId, line.id, { murage: { ...line.murage!, state: answer } }, () => {
    if (answer !== "removed") return;
    const db = database();
    // the line names the project's period budget (limitText); there is at most one (project_budgets_one_period)
    const budget = periodBudgetForGroup(db, groupId);
    if (!budget) return;
    db.prepare("DELETE FROM project_budgets WHERE id=?").run(budget.id);
    insertProjectActivity(db, { groupId, kind: "settings", actor: "owner", at: now, detail: { budgetRemoved: budget.id } });
    // the pause the gate wrote when this budget was reached (project-budgets.ts evaluate) goes with it; a pause the owner set stays
    if (settings.runState === "paused" && settings.runStateReason?.startsWith("Budget reached:")) setProjectRunState(db, { groupId, runState: "running", reason: null, actor: { kind: "server" }, now });
  });
  if (!patched) return { ok: false, status: 404, reason: "This project's update line names no limit." };
  return { ok: true, choice: answer };
}

/** Design r4 5 rule 5: the owner's answer to the update line's work sentence. Keep asking writes keepAsking: true to the record first, then
 * `ask` and the line's new words in one transaction (boot repair can then only add asking); Turn on writes keepAsking: false first, then the
 * row (so the repair never turns back on asking the owner turned off); OK only answers the line. The answer is written on the line, so its
 * buttons stay answered across restarts. A repeated press answers as the first did. */
export function chooseProjectAsk(store: Store, groupId: string, choice: "keep-asking" | "ok" | "turn-on", now: number, dir: string = DATA_DIR): { ok: true; choice: "keep-asking" | "ok" | "turn-on" } | { ok: false; status: number; reason: string } {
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
