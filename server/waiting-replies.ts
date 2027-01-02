// SPDX-License-Identifier: AGPL-3.0-or-later
// A terminal reply can arrive while messages.db cannot accept a single byte. Keep only the owner's
// text rows until the normal fold commits. The event graph, tools and send authority never leave RAM.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterCommit } from "./tx-scope.ts";
import { writeFileAtomic } from "./atomic.ts";
import { decryptEngineData, encryptEngineData } from "./browser-restore-store.ts";
import { forgetStamp, readForgetStampForPage } from "./memory/forget-stamp.ts";
import { denyGeneration } from "./memory/deny-read.ts";
import type { TurnLineage } from "./memory/lineage-types.ts";
import type { Message } from "./store.ts";

type WaitingReply = {
  threadId: string; parentId: string; turnId: string; botId: string; requestId?: string;
  parents: TurnLineage["parents"]; began: number; deny: number;
  rows: Array<Pick<Message, "id" | "at"> & { text: string }>;
};
const prefix = "waiting_reply:";
const range = "name > 'waiting_reply:' AND name < 'waiting_reply;'";
let secret: string | undefined;
const directory = (root: string) => join(root, "tmp", "waiting-replies");
const pending = new Map<string, { threadId: string; botId: string; db: DatabaseSync; clear(): void }>();

function discard(path: string) {
  try { unlinkSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[turn] could not retire a temporary reply");
  }
}
export function retireWaitingReply(generation: string) {
  const entry = pending.get(generation);
  if (!entry) return;
  pending.delete(generation);
  entry.clear();
  // A sibling may still need the database part of the key on restart.
  if (!pending.size) afterCommit(() => {
    if (pending.size || !secret) return;
    const next = randomBytes(32).toString("hex");
    try {
      if (entry.db.prepare("UPDATE main.transcript_index_state SET name=? WHERE name=?").run(prefix + next, prefix + secret).changes) secret = next;
    } catch { console.warn("[turn] could not rotate the temporary reply key"); }
  });
}

export function discardWaitingReplies(owner?: string) {
  for (const [generation, entry] of pending) {
    if (owner === undefined || owner === entry.threadId || owner === `bot:${entry.botId}`) retireWaitingReply(generation);
  }
}

export function keepWaitingReply(root: string, db: DatabaseSync, generation: string, reply: WaitingReply, waitingLine: (thread: string) => (() => void) | undefined) {
  const stamp = forgetStamp(() => db);
  if (pending.has(generation) || !secret || !stamp || reply.deny < 0 || reply.deny !== denyGeneration(db)) return;
  const dir = directory(root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The file's own part of the key goes with it even when other replies still wait.
  const part = randomBytes(32).toString("hex");
  const path = join(dir, part);
  writeFileAtomic(path, encryptEngineData(Buffer.from(JSON.stringify(reply)), secret + stamp + part), { mode: 0o600, syncDir: true });
  let clear: (() => void) | undefined;
  const timer = setTimeout(() => { clear = waitingLine(reply.threadId); }, 5_000);
  timer.unref();
  pending.set(generation, { threadId: reply.threadId, botId: reply.botId, db,
    clear() { clearTimeout(timer); discard(path); clear?.(); } });
}

// One word-free value in the existing index state. Both database replacement and Forget invalidate
// the encrypted temporary copies. Rotate only after all matching rows have committed.
export function recoverWaitingReplies(root: string, db: DatabaseSync, recover: (reply: WaitingReply) => void) {
  const stamp = readForgetStampForPage(db);
  if (!stamp) return;
  const old = db.prepare(`SELECT name FROM main.transcript_index_state WHERE ${range}`).get()?.name;
  const dir = directory(root);
  let files: string[] = [];
  try { files = readdirSync(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  for (const file of files) {
    const part = /^[a-f0-9]{64}$/.test(file) ? file : "";
    if (!part && !/^[a-f0-9-]{36}$/.test(file)) continue; // earlier UUID files used only the database secret and stamp
    const path = join(dir, file);
    if (typeof old === "string") {
      const bytes = readFileSync(path);
      let reply: WaitingReply;
      try { reply = JSON.parse(decryptEngineData(bytes, old.slice(prefix.length) + stamp + part).toString()); }
      catch { discard(path); continue; }
      if (reply.deny === denyGeneration(db)) recover(reply);
    }
    discard(path);
  }
  secret = randomBytes(32).toString("hex");
  db.prepare(`DELETE FROM main.transcript_index_state WHERE ${range}`).run();
  db.prepare("INSERT INTO main.transcript_index_state(name,done,cursor,skipped) VALUES(?,1,0,0)").run(prefix + secret);
}
