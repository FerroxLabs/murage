// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterUpdate } from "./branch-store.ts";
import { DATA_DIR } from "./config.ts";
import { database, memoryHoldCode, transaction } from "./database.ts";
import { forgottenForEngine } from "./forget-refs.ts";
import { hiddenLinesOf } from "./memcore/restore-forgets.ts";
import { forgottenMessageSources } from "./memory/replay-lineage.ts";
import { ownerDeletedThread } from "./owner-deletions.ts";
import { currentRestoreGeneration } from "./send-store.ts";
import type { Message } from "./store.ts";
import { rowToMessage } from "./transcript-seq.ts";

/** Older archives could omit a card but keep its children's explicit links. Numbered
 * chats then have a hole in the covering (thread_id,seq) index. A legacy chat
 * numbered after the loss can also have a second root in its branch index. */
export function reconnectRestoredBranches(): void {
  const db = database();
  let candidates;
  try {
    if (!currentRestoreGeneration(db) || memoryHoldCode()) return;
    candidates = db.prepare(`SELECT thread_id FROM messages GROUP BY thread_id
      HAVING max(seq)>count(*) OR count(seq)<count(*)
      UNION SELECT k.thread_id FROM thread_key k JOIN seg s ON s.key=k.key
      WHERE s.parent_seg IS NULL AND s.seg<>k.root_seg`).all();
  } catch {
    console.warn("[startup] Could not check restored conversations. Will retry on next start.");
    return;
  }
  let hidden: Set<string> | undefined;
  for (const { thread_id } of candidates) {
    const thread = String(thread_id);
    try {
      transaction(() => {
        if (ownerDeletedThread(db, thread) || forgottenForEngine(db, thread).any) return;
        const mark = db.prepare(`SELECT reason<>'branch-switch' AS blocked FROM memory_deny_point WHERE thread_id=?
          UNION ALL SELECT reason NOT IN ('branch-switch','branch-switch:until') FROM memory_deny_range WHERE thread_id=?
          ORDER BY blocked DESC LIMIT 1`).get(thread, thread);
        if (mark?.blocked) return;
        const tips = new Map<string, string | undefined>(), seen = new Set<string>();
        const missing = new Map<string, { id: string; turn: string }>();
        const changes: Message[] = [];
        let previous: string | null = null;
        for (const row of db.prepare(`SELECT id,json,json_extract(json,'$.parentId') AS parent
          FROM messages WHERE thread_id=? ORDER BY rowid`).iterate(thread)) {
          if (typeof row.json !== "string") return;
          const m = rowToMessage({ json: row.json });
          if (m.id !== row.id || m.copyOf || m.withheldFromBots || m.insertedBefore || (m.parentId ?? null) !== row.parent) return;
          let parent: string | null = m.parentId === undefined ? previous : m.parentId;
          if (parent !== null && !seen.has(parent)) {
            // A real later parent is a splice. A foreign id is no evidence about this chat.
            if (!/^[\w-]{1,160}$/.test(parent) || db.prepare("SELECT 1 FROM messages WHERE id=? LIMIT 1").get(parent)) return;
            let kept = missing.get(parent);
            if (!kept) {
              // After a switch even the only earlier row may be an abandoned question.
              if (m.role !== "bot" || !m.turnId) return;
              for (const [id, turn] of tips) if (turn === m.turnId || (!mark && seen.size === 1 && !turn)) {
                if (kept) return;
                kept = { id, turn: m.turnId };
              }
              if (!kept) return;
              missing.set(parent, kept);
            } else if (mark && (m.role !== "bot" || m.turnId !== kept.turn)) return;
            parent = kept.id;
            changes.push({ ...m, parentId: parent });
          }
          if (parent !== null) tips.delete(parent);
          tips.set(m.id, m.role === "user" ? m.dispatchedIn : m.turnId);
          seen.add(m.id);
          previous = m.id;
        }
        if (!changes.length) return;
        hidden ??= hiddenLinesOf(DATA_DIR);
        const ids = [...seen, ...missing.keys()];
        if (ids.some(id => hidden!.has(id)) || forgottenMessageSources(thread, ids).size) return;
        const update = db.prepare("UPDATE messages SET json=json_set(json,'$.parentId',?) WHERE thread_id=? AND id=? RETURNING rowid,json");
        for (const m of changes) {
          const saved = update.get(m.parentId!, thread, m.id);
          if (!saved || rowToMessage({ json: String(saved.json) }).parentId !== m.parentId) throw new Error("Unresolved parent");
          afterUpdate(db, thread, m, Number(saved.rowid), true);
        }
      });
    } catch {
      console.warn("[startup] Could not reconnect a restored conversation. Will retry on next start.");
    }
  }
}
