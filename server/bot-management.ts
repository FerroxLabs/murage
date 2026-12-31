import { BOT_PROFILE_LIMITS } from "../shared/bot-profile.ts";
import { serviceThreadNoLimits } from './service-no-limits.ts';
import { assertHomeMove } from "./team-identities.ts";
import { threadPartition, isHomePartition } from "./execution-audience.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ModelSelection } from "./contracts.ts";
import { canReach, isWorkspaceChief, sectionKey, type BotRecord, type Store } from "./store.ts";

const id = z.string().min(1).max(180);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const requestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("get"), botId: id }).strict(),
  z.object({ action: z.literal("update"), botId: id, revision,
    name: z.string().trim().min(1).max(80).optional(),
    role: z.string().trim().max(120).optional(),
    instructions: z.string().trim().max(BOT_PROFILE_LIMITS.description).optional(),
    modelSelection: z.unknown().optional(),
  }).strict(),
  z.object({ action: z.enum(["archive", "restore"]), botId: id, revision }).strict(),
  z.object({ action: z.literal("move"), botId: id, revision, organizationRevision: revision, section: z.string().trim().min(1).max(60) }).strict(),
  z.object({ action: z.literal("set-lead"), botId: id, revision, organizationRevision: revision }).strict(),
]);

const fail = (message: string, status = 403): never => { throw Object.assign(new Error(message), { status }); };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function mayInspectBot(sender: BotRecord, target: BotRecord, noLimits = false): boolean {
  if (noLimits) return true;
  if (target.staged) return false;
  return sender.id === target.id || isWorkspaceChief(sender)
    || sender.chiefOfStaff === true && sectionKey(sender.section) === sectionKey(target.section)
    || !target.hidden && canReach(sender, target);
}

/** Only profile fields: never credentials, paths, transcripts or approval grants. */
export function managedBotProfile(bot: BotRecord) {
  const profile = {
    id: bot.id, name: bot.name, role: bot.title ?? "", instructions: bot.description ?? "",
    modelSelection: bot.modelSelection, section: bot.section ?? "", archived: Boolean(bot.hidden),
    chief: isWorkspaceChief(bot), lead: bot.chiefOfStaff === true && !isWorkspaceChief(bot),
    individual: Boolean(bot.individual),
  };
  return { ...profile, revision: digest(profile), busy: Boolean(bot.busy) };
}

export function organizationRevision(store: Store, sender: BotRecord, noLimits = false) {
  return digest(store.bots.filter(bot => mayInspectBot(sender, bot, noLimits))
    .map(bot => [bot.id, managedBotProfile(bot).revision]).sort(([a], [b]) => a.localeCompare(b)));
}

/** A name instead of an id: exact, case-insensitive, among the bots this caller may inspect only. Changes stay id-only. */
function botByName(store: Store, sender: BotRecord, name: string, noLimits: boolean, read: boolean): BotRecord {
  const wanted = name.trim();
  const matches = store.bots.filter(bot => bot.name.toLowerCase() === wanted.toLowerCase() && mayInspectBot(sender, bot, noLimits));
  if (!matches.length) return fail(`No bot called ${wanted}`, 404);
  if (!read) return fail(`Read ${matches.length === 1 ? matches[0].name : wanted} first and change it by its id.`, 400);
  if (matches.length > 1) return fail(`${matches.length} bots are called ${wanted}: ${matches.map(bot => `${bot.name} (${bot.section ?? "No team"})`).sort((a, b) => a.localeCompare(b)).join(", ")}. Use the bot's id.`, 409);
  return matches[0];
}

interface ManagementOptions {
  beforeEffect?: () => void;
  threadId?: string;
  stage?: (target: BotRecord, fields: import('./bot-staging-types.ts').PendingBotRevision['fields'], revision: string) => { id: string; pendingReview: boolean; startsWhen: string };
  pendingWork: (bot: BotRecord) => boolean;
  validateSelection: (input: unknown, bot: BotRecord) => ModelSelection;
  validateLeader: (selection: ModelSelection) => void;
  revoke: (id: string) => void;
}

export function manageBot(store: Store, sender: BotRecord, input: { action: 'get'; botId: string }, options: ManagementOptions): { bot: Partial<ReturnType<typeof managedBotProfile>>; organizationRevision?: string };
export function manageBot(store: Store, sender: BotRecord, input: unknown, options: ManagementOptions): { bot: Partial<ReturnType<typeof managedBotProfile>>; organizationRevision?: string } | { id: string; pendingReview: boolean; startsWhen: string };
export function manageBot(store: Store, sender: BotRecord, input: unknown, options: ManagementOptions): { bot: Partial<ReturnType<typeof managedBotProfile>>; organizationRevision?: string; effective?: string } | { id: string; pendingReview: boolean; startsWhen: string } {
  const noLimits = Boolean(options.threadId && serviceThreadNoLimits(options.threadId, sender.id));
  if (!noLimits && options.threadId && sender.partitionedAt !== undefined && !isHomePartition(threadPartition(sender, options.threadId))) return fail(`Manage bots from ${sender.name}'s own team.`);
  if (sender.hidden || sender.staged) return fail("This bot is archived and cannot manage the organization.");
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid bot-management request. Security settings cannot be changed here.", 400);
  const request = parsed.data;
  const target = store.bot(request.botId) ?? botByName(store, sender, request.botId, noLimits, request.action === "get");
  if (!mayInspectBot(sender, target, noLimits)) return fail("That bot is not in your permitted organization.", 404);
  if (!noLimits && target.partitionedAt !== undefined) {
    if (request.action === "move") assertHomeMove(target, request.section);
    if (request.action === "get") return { bot: { id: undefined, name: target.name, busy: Boolean(target.busy) } };
    return fail(`Only you can manage ${target.name}.`);
  }
  const organization = organizationRevision(store, sender, noLimits);
  if (request.action === "get") return { bot: { ...managedBotProfile(target), ...(target.pendingRevision ? { pendingReview: true } : {}) }, organizationRevision: organization };
  if (!noLimits && target.staged) return fail("This bot is waiting for your review.", 409);
  if (!noLimits && (!sender.chiefOfStaff || sender.hidden || isWorkspaceChief(target)
    || !isWorkspaceChief(sender) && (target.chiefOfStaff || sectionKey(sender.section) !== sectionKey(target.section)))) {
    return fail("Only the responsible team lead or Chief of Staff can manage this bot. The owner controls the Chief of Staff.");
  }
  if (managedBotProfile(target).revision !== request.revision) return fail("This bot changed. Read its current profile before applying the update.", 409);
  if ((request.action === "move" || request.action === "set-lead") && request.organizationRevision !== organization) {
    return fail("The organization changed. Read it again before changing teams or leadership.", 409);
  }
  // Instruction-only edits take effect next turn. Structural/model edits wait
  // for all active or admitted work; none of these operations interrupts it.
  const idleRequired = request.action !== "update" || request.modelSelection !== undefined;
  const idle = (bot: BotRecord) => {
    if (bot.busy || options.pendingWork(bot)) fail("This bot has active or pending work. Let it finish before making this change.", 409);
  };
  if (idleRequired) idle(target);
  if (request.action === "update") {
    const patch: Partial<BotRecord> = {};
    if (request.name !== undefined) {
      if (store.bots.some(bot => bot.id !== target.id && !bot.hidden && sectionKey(bot.section) === sectionKey(target.section)
        && bot.name.toLowerCase() === request.name!.toLowerCase())) fail("That name is already used in this team.", 409);
      patch.name = request.name;
    }
    if (request.role !== undefined) patch.title = request.role;
    if (request.instructions !== undefined) patch.description = request.instructions;
    if (request.modelSelection !== undefined) {
      patch.modelSelection = options.validateSelection(request.modelSelection, target);
      if (target.chiefOfStaff) options.validateLeader(patch.modelSelection);
    }
    if (options.stage) return options.stage(target, { ...(patch.name !== undefined ? { name: patch.name } : {}), ...(patch.title !== undefined ? { role: patch.title } : {}), ...(patch.description !== undefined ? { instructions: patch.description } : {}), ...(patch.modelSelection ? { modelSelection: patch.modelSelection } : {}) }, request.revision);
    options.beforeEffect?.();
    if (patch.modelSelection) options.revoke(target.id);
    store.patchBot(target.id, patch);
  } else if (request.action === "archive" || request.action === "restore") {
    if (target.chiefOfStaff) fail("Choose another team lead before archiving or restoring a leadership role.", 409);
    if (request.action === "restore" && store.bots.some(bot => bot.id !== target.id && !bot.hidden
      && sectionKey(bot.section) === sectionKey(target.section) && bot.name.toLowerCase() === target.name.toLowerCase())) fail("That name is already used in this team.", 409);
    if (request.action === 'restore' && options.stage) return options.stage(target, { restore: true }, request.revision);
    options.revoke(target.id);
    store.patchBot(target.id, { hidden: request.action === "archive" });
  } else if (request.action === "move") {
    if (!noLimits && !isWorkspaceChief(sender)) fail("Only the Chief of Staff can move bots between teams.");
    if (target.hidden || target.individual) fail("Restore this bot or have the owner change its individual role before moving it.", 409);
    if (options.stage) return options.stage(target, { section: request.section }, request.revision);
    const moved = store.setBotsSection([target.id], request.section);
    if (!moved.ok) fail("The destination is unavailable or already has a team lead.", 409);
    options.revoke(target.id);
  } else {
    // CHIEF-TRANSFER D4 Authority: set-lead is section-scoped and setChiefOfStaff(.., "section") deletes the Chief's `chiefScope`, so the
    // workspace Chief is refused for EVERY sender (a No-limits one skips the checks above), before anything is staged
    if (isWorkspaceChief(target)) throw Object.assign(new Error("The owner hands over the Chief of Staff role. Choose a new Chief first."), { status: 409, code: "chief-transfer-required" });
    if (!noLimits && (!isWorkspaceChief(sender) || target.id === sender.id)) fail("Only the Chief of Staff can appoint a team lead.");
    if (target.hidden) fail("Restore this bot before appointing it as lead.", 409);
    const affected = store.bots.filter(bot => sectionKey(bot.section) === sectionKey(target.section) && bot.chiefOfStaff && !isWorkspaceChief(bot));
    affected.forEach(idle);
    options.validateLeader(target.modelSelection);
    if (options.stage) return options.stage(target, { lead: true }, request.revision);
    store.setChiefOfStaff(target.id, undefined, "section");
    for (const bot of [...affected, target]) options.revoke(bot.id);
  }
  return { bot: managedBotProfile(store.bot(target.id)!), organizationRevision: organizationRevision(store, sender, noLimits), effective: "next turn" };
}
