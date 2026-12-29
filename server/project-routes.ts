// SPDX-License-Identifier: AGPL-3.0-or-later
import { projectForgetCut } from "./project-forget.ts";
import { beginRead, beginWrite, endWrite, undoWrite } from "./write-tx.ts";
import { afterCommit } from "./tx-scope.ts";
import { scopedTx } from "./tx-scope.ts";
import { cardRequestIsReview } from "./project-card-executor.ts";
import { roomRequest, type CompletionHooks } from "./room-requests.ts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { audienceFingerprint, turnAudienceIsOwner } from "./owner-audience.ts";
import { z } from "zod";
import * as cards from "./project-cards.ts";
import * as goals from "./project-goals.ts";
import * as records from "./project-records.ts";
import { patchProjectBrief } from "./project-briefs.ts";
import { endProjectRows, markProjectViewed, patchProjectSettings } from "./project-settings.ts";
import { projectCloseHeld } from "./project-restore-hold.ts";
import { liveProjectBudgetsForGroup, projectBudgetsForGroup, projectsGoalsEnabled, projectsLeadEnabled, type ProjectFeatureFlags } from "./project-defaults.ts";

import { DATA_DIR } from "./config.ts";
import { canonicalProjectRoots, isRemovedWorkRoot, removedWorkRootPath } from "./project-work-profile.ts";
import { budgetPeriodStart, budgetRatio, createProjectBudgetGate, patchProjectBudget, type ProjectBudgetGate } from "./project-budgets.ts";
import { createDefaultPeriodBudget } from "./project-defaults.ts";
import { projectUsage } from "./usage-ledger.ts";
import { projectUpdateLineId, recordProjectKeepAsking } from "./project-updates.ts";
import { projectMainThreadId, type GroupRecord, type Store } from "./store.ts";
const zone = z.string().refine(value => { try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; } });
const budgetFields = { maxWorkMinutes: z.number().int().min(1).max(100000).optional(), maxTokens: z.number().int().positive().optional(), warnAt: z.number().gt(0).lt(1).optional(), tz: zone.optional() };
const budgetPatch = z.object({ budgetId: z.string(), periodStart: z.number().int(), expectedRevision: z.number().int().nonnegative(), ...budgetFields }).strict();
const budgetCreate = z.object({ ...budgetFields, period: z.enum(["day","week","month"]), tz: zone, maxWorkMinutes: z.number().int().min(1).max(100000) }).strict();
const rootsSchema = z.object({ repicked: z.string().min(1).optional(), expectedRevision: z.number().int().nonnegative(), roots: z.array(z.object({ path: z.string().min(1), label: z.string().max(60).optional() }).strict()).max(8) }).strict();
const profileSchema = z.object({ expectedRevision: z.number().int().nonnegative(), workProfile: z.enum(["ask","auto-in-roots"]) }).strict();
const id = z.string().regex(/^[\w-]+$/);
const revision = z.number().int().nonnegative();
const states = z.enum(["todo", "doing", "waiting", "review", "done", "failed", "cancelled"]);
const briefSchema = z.object({ expectedVersion: revision, summary: z.string().max(200).optional(), doneMeans: z.string().max(4000).optional(), rules: z.string().max(12000).optional(), whereWorkIs: z.array(z.object({ text: z.string().min(1).max(500), path: z.string().max(512).optional(), by: z.string(), at: z.number(), sourceMessageIds: z.array(id).max(20).optional(), lineageSourceMessageIds: z.array(id).max(50).optional() }).strict()).max(20).optional(), restoreVersion: z.number().int().positive().optional() }).strict();
const goalCreateSchema = z.object({ title: z.string().trim().min(1).max(200), description: z.string().max(2000).optional(), criteria: z.array(z.string().trim().min(1).max(300)).max(10).optional(), planFirst: z.boolean().optional(), review: z.boolean().optional(), deadlineAt: z.number().int().nullable().optional() }).strict();
const goalPatchSchema = z.object({ expectedRevision: revision, action: z.enum(["start", "approve_plan", "change_plan", "sign_off", "send_back", "pause", "resume", "stop"]).optional(), note: z.string().max(500).optional(), title: z.string().trim().min(1).max(200).optional(), description: z.string().max(2000).optional(), criteria: z.array(z.object({ id: id.optional(), text: z.string().trim().min(1).max(300) }).strict()).max(10).optional() }).strict();
const settingsSchema = z.object({ expectedRevision: revision, mode: z.enum(["conversation", "ongoing"]).optional(), leadBotId: id.nullable().optional(), parts: z.object({ board: z.boolean().optional(), review: z.boolean().optional(), digest: z.boolean().optional() }).strict().optional(), parallelCards: z.number().int().min(1).max(5).optional() }).strict();
const cardCreateSchema = z.object({ clientId: id, title: z.string().trim().min(1).max(120), description: z.string().max(2000).optional(), assigneeBotId: id.optional(), goalId: id.optional(), columnId: id.optional(), dueAt: z.number().int().optional(), writes: z.boolean().optional(), workRoot: z.number().int().nonnegative().optional() }).strict();
const cardPatchSchema = z.object({ expectedRevision: revision, action: z.enum(["move", "reorder", "reassign", "take_over", "start", "retry", "interrupt", "done", "accept", "cancel", "restore", "reopen", "edit"]), toState: states.optional(), columnId: id.nullable().optional(), beforeCardId: id.optional(), afterCardId: id.optional(), assigneeBotId: id.optional(), confirm: z.boolean().optional(), title: z.string().trim().min(1).max(120).optional(), description: z.string().max(2000).optional(), dueAt: z.number().int().nullable().optional(), writes: z.boolean().optional(), workRoot: z.number().int().nonnegative().nullable().optional() }).strict();
const columnsSchema = z.object({ expectedRevision: revision, columns: z.array(z.object({ id: id.optional(), title: z.string().trim().min(1).max(40), state: states, position: z.number().finite() }).strict()).max(12) }).strict();

export interface ProjectRouteInput {
  workRootsCommitted?: (id:string,paths:readonly string[])=>void;
  botName?: (id: string) => string;
  origin?: "desktop" | "companion" | "unproven";
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  group: { id: string; memberIds: string[]; threadId: string; dm?: boolean; tasks?: GroupRecord["tasks"] } | undefined;
  now: number;
  /** End project: an unsent message of the owner's goes back to them (never called for the rolled-back preview). */
  ownerWords?: CompletionHooks["ownerWords"];
  flags?: ProjectFeatureFlags;
  budgetGate?: ProjectBudgetGate;
  store?: Store;
  openApprovals?: goals.GroupedDecisions["approvals"];
  effectiveProfiles?: Record<string, "ask" | "engine" | "auto-in-roots">;
}
export interface ProjectRouteResult { status: number; body: Record<string, unknown> }
// A stale edit commits just the calendar rollover through both transaction frames.
class BudgetChanged {
  readonly status = 409;
  readonly body: ProjectRouteResult["body"];
  constructor(budget: unknown) { this.body = { error: "changed", budget }; }
}
const rollback = (result: { status: number } | null) => !!result && result.status >= 400 && !(result instanceof BudgetChanged);
const error = (status: number, message: string): ProjectRouteResult => ({ status, body: { error: message } });
const ok = (body: Record<string, unknown>): ProjectRouteResult => ({ status: 200, body });
const refused = (reason: string): ProjectRouteResult => ({ status: 409, body: { error: "not_allowed", reason } });
function outcome(value: { ok: boolean; error?: string; reason?: string; [key: string]: unknown }): ProjectRouteResult {
  const { ok: success, ...body } = value;
  if (success) return ok(body);
  return { status: value.error === "invalid" ? 400 : value.error === "not_found" ? 404 : 409, body };
}
function parse<T>(schema: z.ZodType<T>, body: unknown): T | ProjectRouteResult {
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : error(400, "Invalid project request fields.");
}
function isError(value: unknown): value is ProjectRouteResult { return !!value && typeof value === "object" && "status" in value; }

/** Explicit route patterns are also consumed by the route-policy discovery gate. */
export function handleProjectRoute(db: DatabaseSync, input: ProjectRouteInput): ProjectRouteResult | null {
  const route = projectRouteMatch(input.method, input.path);
  if (!route) return null;
  const { action, recordId } = route;
  const { method } = input;
  const group = input.group;
  if (!group || group.dm) return error(404, "not a project");
  if (["budget-create","budget-patch","work-roots","work-profile"].includes(action) && input.origin !== "desktop") return error(403, "This needs the Murage app on your computer.");
  const settings = records.projectSettingsFor(db, group.id);
  if (!settings && action !== "usage") return error(404, "not a project");
  if (action === "usage") {
    const budgets = projectBudgetsForGroup(db, group.id);
    const period = input.query.get("period"); const goalId = input.query.get("goal") ?? undefined;
    const selected = period ? budgets.find(b => b.id === period || b.period === period) : undefined;
    if (period && !selected) return error(400, "No such budget period.");
    return ok({ ...projectUsage(db, { groupId: group.id, goalId, ...(selected ? { since: selected.periodStart } : {}) }), budgets });
  }
  if (!settings) return error(404, "not a project");
  const lifecycle = records.projectLifecycle(settings);
  if (method !== "GET" && records.projectIsClosing(db,group.id)) return refused("This project is closing.");
  if (method !== "GET" && lifecycle !== "open") return refused(lifecycle === "ended" ? "This is a channel now" : "This project is closed");
  const { now, query } = input;
  const groupId = group.id;
  // P01b: an owner's board action belongs to the project's Main, never to the thread a screen has open (group.threadId)
  const root = projectMainThreadId(group) ?? group.threadId;
  const audience = { origin: input.origin, rootThreadId: root };
  const owner: cards.ProjectActor = { kind: "owner", ...(input.origin === "desktop" || input.origin === "companion" ? {
    lineage: { origin: input.origin, rootThreadId: root, audienceFingerprint: audienceFingerprint(root, audience), notOwnerAudience: !turnAudienceIsOwner(root, audience) },
  } : {}) };
  const memberIds = group.memberIds;
  const before = query.has("before") ? Number(query.get("before")) : undefined;
  const limit = query.has("limit") ? Number(query.get("limit")) : action === "activity" ? 100 : 50;
  if ((before !== undefined && (!Number.isFinite(before) || before < 0)) || !Number.isInteger(limit) || limit < 1 || limit > (action === "activity" ? 100 : 50)) return error(400, "Invalid page bounds.");
  if (method === "GET") {
    if (action === "project") {
      const forgetCut = projectForgetCut(db);
      const savedGoal = goalsForRead(db, groupId);
      const goal = savedGoal && savedGoal.createdAt > forgetCut ? savedGoal : null;
      const brief = records.currentReadableProjectBrief(db, groupId, forgetCut);
      const decisions = goals.deriveGroupedDecisions(db, { groupId, openApprovals: input.openApprovals ?? [], now });
      const live = new Set(liveProjectBudgetsForGroup(db, groupId).map(b => b.id));
      const gate = input.budgetGate ?? createProjectBudgetGate(db);
      const update = live.size && input.origin === "desktop" ? input.store?.messageById(root, projectUpdateLineId(groupId))?.murage : undefined;
      const budgets = projectBudgetsForGroup(db, groupId).map(b => {
        if (!live.has(b.id)) return b;
        // A read can precede the timer. Project the new period without writing or resuming work.
        const periodStart = b.period === "goal" ? b.periodStart : budgetPeriodStart(b.period, b.tz, now);
        const used = gate.usage({ ...b, periodStart }, now);
        const ratio = budgetRatio(b, used);
        const state = ratio >= 1 ? "paused" : ratio >= b.warnAt ? "warned" : "ok";
        const removable = update?.kind === "budget" && update.state === "open" && (update.budgetId ? update.budgetId === b.id : b.period !== "goal");
        return { ...b, periodStart, ...used, state, removable, active: input.flags?.projectsBudgets !== false };
      });
      const activeGoal=records.activeProjectGoal(db,groupId);
      const period=budgets.find(budget=>budget.period!=="goal");
      const usageRead = projectUsage(db, { groupId, ...(activeGoal ? { goalId: activeGoal.id } : period ? {since:period.periodStart} : {}) });
      const usage = { ...usageRead.totals, notReported: usageRead.notReported, interrupted: usageRead.interrupted };
      const viewed = settings.ownerViewedAt ?? 0;
      const changedCards = db.prepare("SELECT COUNT(*) AS n FROM project_work_items WHERE group_id=? AND updated_at>?").get(groupId, viewed)?.n ?? 0;
      const changedDecisions = db.prepare("SELECT COUNT(*) AS n FROM project_activity WHERE group_id=? AND at>? AND kind='criteria'").get(groupId, viewed)?.n ?? 0;
      const messages = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='messages'").get()
        ? db.prepare("SELECT COUNT(*) AS n FROM messages INDEXED BY messages_at WHERE at>? AND thread_id=?").get(viewed, group.threadId)?.n ?? 0 : 0;
      const reason = settings.runState === "paused" ? settings.runStateReason ?? "Paused"
        : goal?.state === "planning" ? `Waiting for ${settings.leadBotId && input.botName ? input.botName(settings.leadBotId) : "the lead"}'s plan`
        : goal?.state === "awaiting_plan_ok" ? "Waiting for your OK on the plan"
        : goal?.state === "paused" ? goal.stateReason ?? "Paused" : goal?.stateReason ?? null;
      const queuedCards = db.prepare("SELECT work_item_id AS cardId, refusal FROM room_requests WHERE group_id=? AND state='queued' AND work_item_id IS NOT NULL").all(groupId)
        .map(row => ({ cardId: String(row.cardId), reason: row.refusal === "plan_not_approved" ? reason : queuedCardReason(String(row.refusal ?? "")) }));
      const waitingSlots = (db.prepare("SELECT id FROM room_requests WHERE group_id=? AND state='waiting_owner' AND work_item_id IS NOT NULL AND verb IN ('assign','wake')").all(groupId) as Array<{ id: string }>).filter(({ id }) => !cardRequestIsReview(db, roomRequest(db, id)!)).length;
      const parallelCards = input.flags?.projectsParallelCards === false ? 1 : settings.parallelCards;
      const closeStep = records.currentProjectClose(db,groupId);
      return ok({ lifecycle, closing: records.projectIsClosing(db,groupId), closeStep: closeStep?.step ?? null, ...(closeStep && closeStep.step < 3 && projectCloseHeld(db,groupId,closeStep.closeSeq) ? { closeHeld: true } : {}), settings: { ...settings, effectiveProfiles: input.effectiveProfiles ?? {} }, brief, goal, ...((savedGoal && !goal || !brief && records.currentProjectBrief(db, groupId)) ? { legacyTextWithheld: records.LEGACY_PROJECT_TEXT_WITHHELD } : {}), budgets, strip: { reason, queuedCards, line: !projectsLeadEnabled(input.flags) || !settings.leadBotId ? "Paused: the lead is off" : !projectsGoalsEnabled(input.flags) ? "Paused: goals are off" : settings.runState === "paused" ? "Paused" : waitingSlots ? `${waitingSlots} of ${Math.max(parallelCards, waitingSlots)} slots waiting on you` : goal?.title ?? "", needsYou: decisions.count, usage }, sinceYouLeft: { messages, cards: changedCards, decisions: changedDecisions }, revision: settings.revision });
    }
    if (action === "board") {
      const all = records.projectCardsForGroup(db, groupId, query.get("archived") === "1");
      const usage = new Map<string, { workMs: number; tokens: number; tokensReported: boolean }>();
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='usage_ledger'").get()) {
        for (const row of db.prepare(`SELECT work_item_id, SUM(work_ms) AS work_ms,
          SUM(COALESCE(input,0)+COALESCE(output,0)) AS tokens, MIN(tokens_reported) AS reported
          FROM usage_ledger WHERE group_id=? AND work_item_id IS NOT NULL GROUP BY work_item_id`).all(groupId)) {
          usage.set(String(row.work_item_id), { workMs: Number(row.work_ms), tokens: Number(row.tokens), tokensReported: row.reported === 1 });
        }
      }
      return ok({ lifecycle, columns: [...canonicalColumns, ...records.projectBoardColumnsForGroup(db, groupId)], columnsRevision: settings.revision, cards: all.filter(card => (!query.get("goal") || card.goalId === query.get("goal")) && (!query.get("bot") || card.assigneeBotId === query.get("bot"))).map(card => ({
        ...cardForRead(card),
        usage: usage.get(card.id) ?? { workMs: 0, tokens: 0, tokensReported: false },
      })) });
    }
    if (action === "activity") {
      const cardId = query.get("card");
      if (cardId !== null && !id.safeParse(cardId).success) return error(400, "Invalid card id.");
      return ok({ lifecycle, items: records.listProjectActivity(db, groupId, { before, limit, cardId: cardId ?? undefined }) });
    }
    if (action === "versions") return ok({ lifecycle, versions: db.prepare("SELECT version, updated_by AS updatedBy, change, updated_at AS updatedAt FROM project_briefs WHERE group_id=? AND version<? ORDER BY version DESC LIMIT ?").all(groupId, before ?? Number.MAX_SAFE_INTEGER, limit) });
    const brief = records.projectBriefVersion(db, groupId, Number(recordId));
    if (!brief) return error(404, "no such brief version");
    if (brief.updatedAt <= projectForgetCut(db)) return refused(records.LEGACY_PROJECT_TEXT_WITHHELD);
    return ok({ lifecycle, brief: records.projectBriefForRead(brief) });
  }
  return scopedTx<ProjectRouteResult>(() => {
    beginWrite(db, "project_route");
    try {
      const result = write();
      if (rollback(result)) db.exec("ROLLBACK TO project_route");
      endWrite(db, "project_route");
      return result;
    } catch (cause) {
      undoWrite(db, "project_route");
      throw cause;
    }
  }, rollback);
  function write(): ProjectRouteResult {
    if (action === "viewed") {
      const body = parse(z.object({}).strict(), input.body); if (isError(body)) return body;
      markProjectViewed(db, { groupId, now }); return ok({ ok: true });
    }
    if (action === "brief") {
      const body = parse(briefSchema, input.body); if (isError(body)) return body;
      return outcome(patchProjectBrief(db, { ...body, groupId, now }));
    }
    if (action === "budget-create" || action === "budget-patch") {
      const gate = input.budgetGate ?? createProjectBudgetGate(db);
      if (action === "budget-create") {
        const body = parse(budgetCreate,input.body); if (isError(body)) return body;
        if (projectBudgetsForGroup(db,groupId).some(b => b.period !== "goal")) return refused("A period budget already exists. Change it instead.");
        const budget = createDefaultPeriodBudget(db,{groupId,period:body.period,tz:body.tz,now});
        const result = patchProjectBudget(db,{...body,budgetId:budget.id,periodStart:budget.periodStart,expectedRevision:budget.revision,now},gate);
        return result.ok ? ok({budget:result.budget}) : refused("The budget changed.");
      }
      const body = parse(budgetPatch,input.body); if (isError(body)) return body;
      if (!projectBudgetsForGroup(db,groupId).some(b => b.id === body.budgetId)) return error(404,"no such budget");
      const result = patchProjectBudget(db,{...body,now},gate);
      return result.ok ? ok({budget:result.budget}) : new BudgetChanged(result.budget);
    }
    if (action === "work-roots" || action === "work-profile") {
      const body = action === "work-roots" ? parse(rootsSchema,input.body) : parse(profileSchema,input.body);
      if (isError(body)) return body;
      if (body.expectedRevision !== settings!.revision) return {status:409,body:{error:"changed",settings}};
      if (action === "work-profile" && input.flags?.projectsWorkProfile === false) return refused("Project work profiles are off.");
      if ("roots" in body) {
        try {
          // A folder already in the list keeps the device and file number it was picked with: re-sending the list (Sources
          // adds by appending) must never re-aim a slot at whatever now sits at that path (writer-roots.ts fails closed on it).
          const stored = new Map(settings!.workRoots.map(root => [root.path,root]));
          if (body.roots.length > 8) throw new Error("Choose up to eight work folders.");
          const sent = body.roots.map((root, index) => {
            const kept = stored.get(root.path);
            const renew = index === 0 && root.path === settings!.workRoots[0]?.path && root.path === body.repicked;
            const label = root.label ?? kept?.label ?? "Work folder";
            if (kept && !renew) return { ...kept, label };
            const picked = canonicalProjectRoots([root], { dataDir: DATA_DIR })[0]!;
            if (renew && picked.path !== root.path) throw new Error("Pick the project folder itself.");
            return { ...picked, label, addedAt: now };
          });
          // Two slots on one folder (an alias of a kept one) would let a later list hand the old slot the new folder.
          if (new Set(sent.map(root => root.path)).size !== sent.length) throw new Error("That folder is already in the list.");
          // While any card holds a folder index, removing a folder never shifts a slot (design r4 6.4): every stored folder
          // keeps its place, a removed one becomes a path that does not exist, new ones append, and unheld removed tails drop.
          const held = new Set((db.prepare("SELECT DISTINCT work_root_index AS slot FROM project_work_items WHERE group_id=? AND work_root_index IS NOT NULL").all(groupId) as Array<{slot:number}>).map(row => row.slot));
          const removed = (slot:number) => ({path:removedWorkRootPath(DATA_DIR,slot,now),dev:"0",ino:"0",label:"Removed",addedAt:now});
          const roots = !held.size ? sent : settings!.workRoots.map((old,slot) => sent.find(root => root.path === old.path) ?? (isRemovedWorkRoot(old.path,DATA_DIR) ? old : removed(slot)));
          // A card may hold a slot already past the end (a 1.0.25 Remove or the boot repair shortened the list): it stays
          // pointing nowhere, so a new folder appends after it and never lands in that card's slot.
          if (held.size) { for (const slot of held) while (slot < 8 && roots.length <= slot) roots.push(removed(roots.length)); roots.push(...sent.filter(root => !stored.has(root.path))); }
          while (roots.length && isRemovedWorkRoot(roots.at(-1)!.path,DATA_DIR) && !held.has(roots.length-1)) roots.pop();
          if (roots.length > 8) throw new Error("Remove one first.");
          db.prepare("UPDATE project_settings SET work_roots=?,revision=revision+1,updated_at=? WHERE group_id=?").run(JSON.stringify(roots),now,groupId);
          // A writer needs the missing slot to refuse on rollback. A non-writer loses its obsolete reference.
          const same = (x: { path: string; dev?: unknown; ino?: unknown } | undefined, y: { path: string; dev?: unknown; ino?: unknown }) => x?.path === y.path && x.dev === y.dev && x.ino === y.ino;
          const kept = settings!.workRoots.flatMap((old,index) => same(roots[index],old) ? [index] : []);
          db.prepare(`UPDATE project_work_items SET work_root_index=NULL WHERE group_id=? AND writes=0 AND work_root_index IS NOT NULL AND work_root_index NOT IN (${kept.map(() => "?").join(",")})`).run(groupId,...kept);
          afterCommit(()=>input.workRootsCommitted?.(groupId,roots.map(root=>root.path).filter(path => !isRemovedWorkRoot(path,DATA_DIR))));
        } catch (cause) { return error(400,cause instanceof Error ? cause.message : "Choose a work folder."); }
      } else {
        // the owner's choice goes to project-updates.json first (design r4 5 rule 5), so a boot repair can only add asking, never undo an Off
        try { recordProjectKeepAsking(groupId,body.workProfile === "ask",now); }
        catch { return error(500,"Murage could not save this choice. Nothing was changed."); }
        db.prepare("UPDATE project_settings SET work_profile=?,revision=revision+1,updated_at=? WHERE group_id=?").run(body.workProfile,now,groupId);
      }
      records.insertProjectActivity(db,{groupId,kind:action === "work-roots" ? "work_roots" : "settings",actor:"owner",at:now,detail:{field:action}});
      return ok({settings:records.projectSettingsFor(db,groupId)});
    }
    if (action === "settings") {
      const body = parse(settingsSchema, input.body); if (isError(body)) return body;
      return outcome(patchProjectSettings(db, { ...body, groupId, memberIds, now }));
    }
    // Design r4 8.2 table (MAIN :31675, :31739, :31925): goal writes are retired. No screen makes or changes a goal in 1.0.26, so the
    // create, edit and every action (start, sign-off, pause, resume, stop...) are refused with the one line and change nothing;
    // GET keeps old goals readable.
    if (action === "goal-create") {
      const body = parse(goalCreateSchema, input.body); if (isError(body)) return body;
      return refused(cards.BOARDS_REPLACED);
    }
    if (action === "goal-patch") {
      const body = parse(goalPatchSchema, input.body); if (isError(body)) return body;
      const goal = records.projectGoalById(db, recordId!);
      if (!goal || goal.groupId !== groupId) return error(404, "no such goal");
      if (goal.createdAt <= projectForgetCut(db)) return refused(records.LEGACY_PROJECT_TEXT_WITHHELD);
      return refused(cards.BOARDS_REPLACED);
    }
    if (action === "columns") {
      const body = parse(columnsSchema, input.body); if (isError(body)) return body;
      if (body.expectedRevision !== settings!.revision) return { status: 409, body: { error: "changed", settings } };
      const ids = body.columns.map(column => column.id ?? randomUUID());
      if (new Set(ids).size !== ids.length || ids.some(value => canonicalColumns.some(column => column.id === value))) return error(400, "Column ids must be distinct custom ids.");
      for (let i = 0; i < body.columns.length; i++) {
        const held = db.prepare("SELECT state FROM project_board_columns WHERE group_id=? AND id=?").get(groupId, ids[i]!);
        if (held && held.state !== body.columns[i]!.state) return refused("A column's state cannot change.");
      }
      db.prepare("DELETE FROM project_board_columns WHERE group_id=?").run(groupId);
      for (let i = 0; i < body.columns.length; i++) {
        const column = body.columns[i]!;
        db.prepare("INSERT INTO project_board_columns (group_id,id,title,state,position) VALUES (?,?,?,?,?)").run(groupId, ids[i]!, column.title, column.state, column.position);
      }
      db.prepare("UPDATE project_work_items SET column_id=NULL, revision=revision+1, updated_at=? WHERE group_id=? AND column_id IS NOT NULL AND column_id NOT IN (SELECT id FROM project_board_columns WHERE group_id=?)").run(now, groupId, groupId);
      db.prepare("UPDATE project_settings SET revision=revision+1, updated_at=? WHERE group_id=?").run(now, groupId);
      records.insertProjectActivity(db, { groupId, kind: "settings", actor: "owner", at: now, detail: { columns: true } });
      return ok({ columns: records.projectBoardColumnsForGroup(db, groupId), columnsRevision: settings!.revision + 1 });
    }
    if (action === "card-create") {
      const body = parse(cardCreateSchema, input.body); if (isError(body)) return body;
      if (body.goalId && records.projectGoalById(db, body.goalId)?.groupId !== groupId) return error(400, "No such goal in this project.");
      const created = cards.createProjectCard(db, { ...body, createKey: `card:${groupId}:${body.clientId}`, groupId, memberIds, actor: owner, now });
      return outcome(created.ok ? { ...created, card: cardForRead(created.card) } : created);
    }
    const body = parse(cardPatchSchema, input.body); if (isError(body)) return body;
    const card = records.projectCardById(db, recordId!);
    if (!card || card.groupId !== groupId) return error(404, "no such card");
    if (card.stale) return refused(cards.FORGOTTEN_CARD_TEXT);
    if (body.expectedRevision !== card.revision) return { status: 409, body: { error: "changed", card } };
    if ((body.action === "move" || body.action === "reorder") && body.toState !== card.state
      && (body.toState === "doing" || (body.toState === "todo" && ["review", "waiting", "failed"].includes(card.state)))) {
      return refused(cards.BOARDS_REPLACED);
    }
    const base = { cardId: card.id, actor: owner, memberIds, now };
    switch (body.action) {
      case "move": case "reorder": return outcome(cards.moveProjectCard(db, { ...body, ...base }));
      case "reassign": case "start": case "retry": return refused(cards.BOARDS_REPLACED);
      case "take_over": return outcome(cards.takeOverProjectCard(db, base));
      case "done": return outcome(cards.finishProjectCardByOwner(db, { ...base, confirm: body.confirm, ...(card.waitingOn?.kind === "restart" ? {reason:"Skipped by you"} : {}) }));
      case "accept": return outcome(cards.acceptProjectCard(db, base));
      case "cancel": return outcome(cards.cancelProjectCard(db, base));
      case "restore": return outcome(cards.restoreProjectCard(db, base));
      case "reopen": return outcome(cards.reopenProjectCard(db, base));
      case "edit": return outcome(cards.editProjectCard(db, { ...body, ...base }));
      case "interrupt": {
        if (!card.requestId) return refused("This card has no current run.");
        const failed = cards.applyCardRunFailed(db, { cardId: card.id, requestId: card.requestId, reason: "Interrupted by you", interrupted: true, now });
        if (!failed.ok) return outcome(failed);
        db.prepare("UPDATE room_requests SET state='cancelled', finished_at=?, waiting_since=NULL WHERE (id=? OR parent_id=?) AND state IN ('queued','running','waiting_owner','waiting_bot')").run(now, card.requestId, card.requestId);
        return outcome(failed);
      }
    }
  }
}
function goalsForRead(db: DatabaseSync, groupId: string) {
  const active = records.activeProjectGoal(db, groupId);
  if (active) return active;
  const latest = db.prepare("SELECT id FROM project_goals WHERE group_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(groupId);
  return latest ? records.projectGoalById(db, String(latest.id)) : null;
}
function cardForRead(card: records.ProjectCard): records.ProjectCard {
  return card.stale ? {
    ...card, title: cards.FORGOTTEN_CARD_TEXT, description: "", waitingOn: null, reason: null,
    needs: [], touches: [], sourceMessageIds: [], resultMessageId: null, deskThreadId: null, createKey: null,
  } : card;
}
const canonicalColumns = [
  { id: "todo", title: "To do", state: "todo", position: 0 },
  { id: "doing", title: "In progress", state: "doing", position: 1 },
  { id: "waiting", title: "Waiting", state: "waiting", position: 2 },
  { id: "review", title: "Review", state: "review", position: 3 },
  { id: "done", title: "Done", state: "done", position: 4 },
];

export function projectRouteMatch(method: string, path: string): { action: string; recordId?: string } | null {
  let match: RegExpMatchArray | null;
  let action: string | undefined;
  let recordId: string | undefined;
  match = path.match(/^\/api\/groups\/([\w-]+)\/usage$/);
  if (match && method === "GET") action = "usage";
  match = path.match(/^\/api\/groups\/([\w-]+)\/project\/budget$/);
  if (match && method === "POST") action = "budget-create";
  if (match && method === "PATCH") action = "budget-patch";
  match = path.match(/^\/api\/groups\/([\w-]+)\/project\/work-roots$/);
  if (match && method === "PUT") action = "work-roots";
  match = path.match(/^\/api\/groups\/([\w-]+)\/project\/work-profile$/);
  if (match && method === "PATCH") action = "work-profile";
  match = path.match(/^\/api\/groups\/([\w-]+)\/project$/);
  if (match && method === "GET") action = "project";
  match = path.match(/^\/api\/groups\/([\w-]+)\/project\/viewed$/);
  if (match && method === "POST") action = "viewed";
  match = path.match(/^\/api\/groups\/([\w-]+)\/project\/brief$/);
  if (match && method === "PATCH") action = "brief";
  match = path.match(/^\/api\/groups\/([\w-]+)\/project\/brief\/versions$/);
  if (match && method === "GET") action = "versions";
  match = path.match(/^\/api\/groups\/([\w-]+)\/project\/brief\/versions\/([0-9]+)$/);
  if (match && method === "GET") { action = "version"; recordId = match[2]; }
  match = path.match(/^\/api\/groups\/([\w-]+)\/project\/goals$/);
  if (match && method === "POST") action = "goal-create";
  match = path.match(/^\/api\/groups\/([\w-]+)\/project\/goals\/([\w-]+)$/);
  if (match && method === "PATCH") { action = "goal-patch"; recordId = match[2]; }
  match = path.match(/^\/api\/groups\/([\w-]+)\/project\/settings$/);
  if (match && method === "PATCH") action = "settings";
  match = path.match(/^\/api\/groups\/([\w-]+)\/board$/);
  if (match && method === "GET") action = "board";
  match = path.match(/^\/api\/groups\/([\w-]+)\/board\/cards$/);
  if (match && method === "POST") action = "card-create";
  match = path.match(/^\/api\/groups\/([\w-]+)\/board\/cards\/([\w-]+)$/);
  if (match && method === "PATCH") { action = "card-patch"; recordId = match[2]; }
  match = path.match(/^\/api\/groups\/([\w-]+)\/board\/columns$/);
  if (match && method === "PUT") action = "columns";
  match = path.match(/^\/api\/groups\/([\w-]+)\/activity$/);
  if (match && method === "GET") action = "activity";
  return action ? { action, recordId } : null;
}

/** The HTTP boundary stops the current engine before applying live-card actions.
 * A rolled-back preview validates every field and transition before that effect. */
export type ProjectInterruptTarget = Pick<records.ProjectCard, "id" | "assigneeBotId" | "deskThreadId"> & { requestId?: string | null; backoff?: boolean };

export interface PreparedProjectInterrupt { commit(): void; abort(): void }
export type ProjectInterrupt = ((target: ProjectInterruptTarget) => Promise<void | PreparedProjectInterrupt>) & {
  prepare?: (target: ProjectInterruptTarget) => PreparedProjectInterrupt | undefined;
};

export async function handleProjectRouteWithInterrupt(db: DatabaseSync, input: ProjectRouteInput, interrupt: ProjectInterrupt): Promise<ProjectRouteResult | null> {
  const route = projectRouteMatch(input.method, input.path);
  const end = input.method === "PATCH" && input.path === `/api/groups/${input.group?.id}` &&
    !!input.body && typeof input.body === "object" && "channelProject" in input.body && input.body.channelProject === null;
  const apply = (final = false): ProjectRouteResult | null => {
    if (route?.action === "budget-patch") return handleProjectRoute(db, { ...input, now: Date.now() });
    if (!end) return handleProjectRoute(db, input);
    if (!input.group || input.group.dm) return error(404, "not a project");
    return outcome(endProjectRows(db, { groupId: input.group.id, now: input.now, ...(final ? { ownerWords: input.ownerWords } : {}) }));
  };
  const goalPatch = route?.action === "goal-patch" ? goalPatchSchema.safeParse(input.body) : null;
  const stopping = end || (goalPatch?.success && goalPatch.data.action === "stop");
  let liveCard: records.ProjectCard | null = null;
  let cardAction = false;
  if (route?.action === "card-patch") {
    const parsed = cardPatchSchema.safeParse(input.body);
    const card = route.recordId ? records.projectCardById(db, route.recordId) : null;
    const effectiveAction = parsed.success && ["move", "reorder"].includes(parsed.data.action)
      ? parsed.data.toState === "cancelled" ? "cancel" : parsed.data.toState === "done" ? "done" : parsed.data.action
      : parsed.success ? parsed.data.action : undefined;
    cardAction = !!(parsed.success && card && card.groupId === input.group?.id && ["interrupt", "cancel", "take_over", "done"].includes(effectiveAction!));
    if (cardAction && card?.requestId && ["doing", "waiting"].includes(card.state)) liveCard = card;
  }
  // A GET (project, board, activity, versions, usage) only reads: it keeps one snapshot without the writer lock, so it never
  // waits behind an owner write or a search-index merge slice (DBBUSY-1018).
  const readOnly = input.method === "GET" && !end;
  return applyProjectChangeWithInterrupt(db, apply, interrupt, { stopping: !readOnly && (stopping || cardAction), liveCard, roomThreadId: input.group?.threadId, readOnly });
}

export async function applyProjectChangeWithInterrupt<T extends { status: number } | null>(db: DatabaseSync, apply: (final?: boolean) => T,
  interrupt: ProjectInterrupt, options: { stopping: boolean; liveCard?: ProjectInterruptTarget | null; roomThreadId?: string; readOnly?: boolean }): Promise<T> {
  const prepared: PreparedProjectInterrupt[] = [];
  let committed = false;
  try {
    const liveCard = options.liveCard;
    if (options.stopping) {
      const requests = db.prepare("SELECT * FROM room_requests WHERE state IN ('running','waiting_owner') OR (state='queued' AND dispatched_at IS NOT NULL)").all();
      const targets: ProjectInterruptTarget[] = [];
      const liveRevision = liveCard ? records.projectCardById(db, liveCard.id)?.revision : undefined;
      let liveChanged = false;
      // Preview every row effect, including descendant cancellations, then roll
      // back before touching engines. Failed validation never interrupts a run.
      beginWrite(db, "project_preview");
      let preview: T;
      try {
        preview = apply();
        if (preview && preview.status < 400) {
          liveChanged = !!liveCard && records.projectCardById(db, liveCard.id)?.revision !== liveRevision;
          for (const request of requests) {
            if (records.roomRequestById(db, String(request.id))?.state !== "cancelled") continue;
            const card = request.work_item_id ? records.projectCardById(db, String(request.work_item_id)) : null;
            targets.push({ id: card?.id ?? String(request.id), requestId: String(request.id), backoff: request.state === "queued", assigneeBotId: request.to_bot_id as string | null,
              deskThreadId: request.target_thread_id as string | null ?? (request.verb === "assign" ? card?.deskThreadId ?? null : null) ?? options.roomThreadId ?? null });
          }
        }
      } finally { undoWrite(db, "project_preview"); }
      if (!preview || preview.status >= 400) return preview;
      if (liveChanged && liveCard && !targets.some(target => target.deskThreadId === liveCard!.deskThreadId && target.assigneeBotId === liveCard!.assigneeBotId)) {
        const request = liveCard.requestId ? records.roomRequestById(db, liveCard.requestId) : null;
        if (request) targets.push({ ...liveCard, backoff: request.state === "queued" && request.dispatched_at !== null });
      }
      // Acquire every dormant retry before the first engine await. Each route
      // owns its holds independently, including when another route aborts.
      for (const target of targets) if (target.backoff) {
        const pending = interrupt.prepare?.(target);
        if (pending) prepared.push(pending);
      }
      const stopped = new Set<string>();
      for (const target of targets) {
        const key = JSON.stringify([target.assigneeBotId, target.deskThreadId, target.requestId]);
        if (stopped.has(key)) continue;
        const pending = await interrupt(target);
        if (pending) prepared.push(pending);
        stopped.add(key);
      }
    }
    return scopedTx<T>(() => {
      if (options.readOnly) beginRead(db, "project_interrupt_apply"); else beginWrite(db, "project_interrupt_apply");
      try {
        const result = apply(true);
        if (rollback(result)) db.exec("ROLLBACK TO project_interrupt_apply");
        endWrite(db, "project_interrupt_apply");
        committed = !!result && result.status < 400;
        return result;
      } catch (cause) {
        undoWrite(db, "project_interrupt_apply");
        throw cause;
      }
    }, rollback);
  } finally {
    for (const pending of prepared) { if (committed) pending.commit(); else pending.abort(); }
  }
}

function queuedCardReason(refusal: string): string {
  const reasons: Record<string, string> = {
    project_paused: "Paused", dependency: "Waiting for another card", writer_root_busy: "Waiting for the folder",
    project_card_cap: "Waiting for a free slot", install_card_cap: "Waiting for a free slot", stagger: "Starting soon",
    bot_card_in_project: "Waiting for this member's current card", thread_running: "Waiting for the current turn",
    bot_thread_ceiling: "Waiting for this member", speaking_in_room: "Waiting for this member to finish speaking",
    budget_reached: "Waiting for budget", autonomy_off: "Projects work on their own is off", restore_review: "Waiting for you to finish checking the restore",
    not_reachable: "This member cannot be reached", deadlock: "Waiting for a teammate's answer", root_cap: "Waiting for you to continue",
  };
  return reasons[refusal] ?? "Queued";
}

/** Owner goal transitions that issue a wake commit both effects together. */
export function handleProjectGoalRouteWithWake(db: DatabaseSync, input: ProjectRouteInput, wake: () => void): ProjectRouteResult | null {
  return scopedTx(() => {
    beginWrite(db, "project_goal_wake");
    try {
      const result = handleProjectRoute(db,input);
      if (result && result.status < 400) wake();
      endWrite(db, "project_goal_wake");
      return result;
    } catch (error) { undoWrite(db, "project_goal_wake"); throw error; }
  });
}
