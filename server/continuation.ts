// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from "node:crypto";
import { database, transaction } from "./database.ts";
import { LINE_TEXT } from "./branch-index.ts";
import { readActiveLeafOrNewest, topRowsOnBranch } from "./message-db.ts";
import { ownerDeletedThread } from "./owner-deletions.ts";
import { threadHumanPrincipal } from "./human-principals.ts";
import { isHomePartition, threadPartition } from "./execution-audience.ts";
import { packSourceEligible } from "./delegations.ts";
import { PACK_LENT_MAX } from "./delegation-pack/types.ts";
import { newId } from "./contracts.ts";
import type { BotRecord, Store } from "./store.ts";
import { murageLine } from "./murage-line.ts";

/** F2 S1: "Continue in a new chat". The owner's own request lends the old chat's recent lines to a fresh chat (a `continuation` pack),
 * the way a delegated bot reads a hand-off pack. Producer = this module and its route; consumer = the shipped pack render. */
export type ContinuationPort = Pick<Store, "bot" | "bots" | "groups" | "createTask" | "appendMessage" | "taskByThread" | "botByThread">;

export interface ContinueRequest { threadId: string; nonce: unknown; targetBotId?: unknown }
export interface ContinueHost {
  store: ContinuationPort;
  /** The same closure as answerDelegationPackRoute's isOwnerRequest. */
  isOwnerRequest(): boolean;
  /** The engine kind a bot's new chat would run on (undefined when unknown). */
  driverKindOf(botId: string): string | undefined;
}
export type ContinueAnswer =
  | { status: 200; body: { threadId: string } }
  | { status: 403 | 404 | 410; body: { error: string; code: string } };

export const CONTINUE_COPY = {
  cannot: "This chat can't be continued with its history.",
  target: (bot: string) => `This chat can't be continued with its history in ${bot}.`,
  gone: "That new chat was deleted.",
} as const;

const NONCE = /^[A-Za-z0-9_-]{8,128}$/;
const refuse = (status: 403 | 404 | 410, code: string, error: string): ContinueAnswer => ({ status, body: { error, code } });

/** The partition key `packLoan` computes (policy.ts), for a bot and thread: null = isolated. */
function partitionKey(bot: BotRecord, thread: string): string | null {
  if (bot.partitionedAt === undefined) return "home";
  const partition = threadPartition(bot, thread);
  if (partition.kind === "isolated") return null;
  return isHomePartition(partition) ? "home" : partition.kind === "project" ? `project:${partition.groupId}` : JSON.stringify(partition);
}

/** The target-side `packLoan` predicates, run before anything is created (F-CONT-TARGET). `desk` is the project desk the new chat
 * would carry (the source's, when the target is a member of that project). */
export function continuableTarget(port: ContinuationPort, driverKindOf: ContinueHost["driverKindOf"], source: { bot: BotRecord; threadId: string }, target: BotRecord):
  { ok: true; desk?: { groupId: string } } | { ok: false } {
  if (driverKindOf(target.id) === "antigravity") return { ok: false };
  const sourceKey = partitionKey(source.bot, source.threadId);
  if (sourceKey === null) return { ok: false };
  const sourceTask = port.taskByThread(source.bot.id, source.threadId);
  const deskGroup = sourceTask?.channelProjectDesk?.groupId;
  const desk = deskGroup && port.groups.some(group => group.id === deskGroup && group.memberIds.includes(target.id)) ? { groupId: deskGroup } : undefined;
  // A partitioned target's NEW chat keys as home unless it carries the source's project desk; probe with that chat's record.
  const probeThread = "continuation-probe";
  const probe: BotRecord = { ...target, tasks: [{ threadId: probeThread, title: "", createdAt: 0, ...(desk ? { channelProjectDesk: desk } : {}) } as NonNullable<BotRecord["tasks"]>[number]] };
  const targetKey = partitionKey(probe, probeThread);
  if (targetKey === null || targetKey !== sourceKey) return { ok: false };
  return { ok: true, ...(desk ? { desk } : {}) };
}

/** Whether Continue is offered for a source chat (menu), per target. */
export function continuableSource(port: ContinuationPort, threadId: string): BotRecord | null {
  const bot = port.botByThread(threadId) as BotRecord | null;
  return bot && packSourceEligible(port, bot.id, threadId) ? bot : null;
}

export function continueChat(host: ContinueHost, request: ContinueRequest): ContinueAnswer {
  const { store } = host;
  // F-CONT-AUTH (source side)
  if (!host.isOwnerRequest()) return refuse(403, "cannot_continue", CONTINUE_COPY.cannot);
  const nonce = typeof request.nonce === "string" && NONCE.test(request.nonce) ? request.nonce : null;
  if (!nonce) return refuse(403, "cannot_continue", CONTINUE_COPY.cannot);
  const sourceBot = continuableSource(store, request.threadId);
  if (!sourceBot) return refuse(403, "cannot_continue", CONTINUE_COPY.cannot);
  const targetId = typeof request.targetBotId === "string" && request.targetBotId ? request.targetBotId : sourceBot.id;
  const target = store.bot(targetId);
  if (!target) return refuse(403, "cannot_continue_target", CONTINUE_COPY.cannot);
  // F-CONT-TARGET
  const fit = continuableTarget(store, host.driverKindOf, { bot: sourceBot, threadId: request.threadId }, target as BotRecord);
  if (!fit.ok) return refuse(403, "cannot_continue_target", CONTINUE_COPY.target(target.name));

  const id = createHash("sha256").update(JSON.stringify([threadHumanPrincipal(request.threadId).personId, request.threadId, nonce])).digest("hex").slice(0, 24);
  const deliveryId = `cont-${id}`, destination = deliveryId;
  const db = database();
  const existing = db.prepare("SELECT destination_thread_id FROM delegation_packs WHERE delegation_id=?").get(deliveryId) as { destination_thread_id: string | null } | undefined;
  if (existing?.destination_thread_id) return { status: 200, body: { threadId: existing.destination_thread_id } };
  if (ownerDeletedThread(db, destination)) return refuse(410, "continuation_gone", CONTINUE_COPY.gone);

  const sourceTask = store.taskByThread(sourceBot.id, request.threadId);
  const sourceTitle = sourceTask?.title || sourceBot.name;
  const senderSubject = sourceTask?.titleSenderSubject;
  // The bots-JSON write is outside the SQLite transaction; the existence guard makes a retry after a crash still one chat.
  if (!store.taskByThread(target.id, destination)) {
    if (!store.createTask(target.id, `${sourceTitle} (continued)`.slice(0, 80), true, fit.desk, destination, undefined, undefined, senderSubject)) return refuse(403, "cannot_continue_target", CONTINUE_COPY.target(target.name));
  }
  const cutAt = Date.now();
  const refs = topRowsOnBranch(request.threadId, readActiveLeafOrNewest(request.threadId), LINE_TEXT, PACK_LENT_MAX, row => row.at <= cutAt)
    .rows.map(row => row.message.id);
  const packId = newId();
  transaction(txn => {
    txn.prepare("INSERT INTO delegation_packs (id, delegation_id, source_thread_id, source_bot_id, target_bot_id, destination_thread_id, refs, cut_at, created_at, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'continuation')")
      .run(packId, deliveryId, request.threadId, sourceBot.id, target.id, destination, JSON.stringify(refs), cutAt, cutAt);
    // Anchor rows are role:"bot" (never the owner's lines) and carry stable ids so a retry is a no-op.
    store.appendMessage(destination, {
      senderSubject, role: "bot", kind: "activity", tool: { name: `Continued from ${sourceTitle}`, continuation: true }, automation: { kind: "continuation" },
      ...{ packId },
    } as Parameters<ContinuationPort["appendMessage"]>[1], `cont-from-${id}`);
    // the source chat's turn may still be live (no busy guard above): its anchor is Murage's line, so it keeps that turn's tracking
    store.appendMessage(request.threadId, murageLine({
      senderSubject, role: "bot", kind: "activity", tool: { name: `Continued in ${sourceTitle} (continued)`, continuation: true },
    }) as Parameters<ContinuationPort["appendMessage"]>[1], `cont-to-${id}`);
  }, { op: "continuation-create" });
  return { status: 200, body: { threadId: destination } };
}

/** S1 render: the one indexed read, independent of the replay window (at most one row per T'), then the anchor by its stable id. */
export function continuationAnchor(db: ReturnType<typeof database>, threadId: string): { packId: string; anchor: { messageId: string; mrow: number } } | null {
  const pack = db.prepare("SELECT id, delegation_id FROM delegation_packs WHERE destination_thread_id=? AND kind='continuation'").get(threadId) as { id: string; delegation_id: string } | undefined;
  if (!pack) return null;
  const messageId = `cont-from-${pack.delegation_id.slice("cont-".length)}`;
  const position = db.prepare("SELECT rowid AS mrow FROM messages WHERE thread_id=? AND id=?").get(threadId, messageId) as { mrow: number } | undefined;
  return position ? { packId: pack.id, anchor: { messageId, mrow: Number(position.mrow) } } : null;
}

/** Only the owner's own typed input opens a continuation pack: never a bot's ask, a routine, a room or an unattended chat. */
export function continuationInputIsOwners(input: { role?: string; automation?: unknown }, unattended: boolean): boolean {
  return input.role === "user" && !input.automation && !unattended;
}
