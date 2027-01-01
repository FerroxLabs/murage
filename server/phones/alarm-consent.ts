// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

// As with the shared-computer mark, older installations can read this schema.
// The device row holds a random pairing generation in two exact SQLite integers.
const prefix = "phone-alarm:";
const runName = prefix + "!run";
const device = (id: string) => prefix + id + ":";
const table = "main.transcript_index_state";

const service = (id: string, providerId: string) => device(id) + createHash("sha256").update(providerId).digest("hex") + ":";

export function clearAlarmConsent(db: DatabaseSync, deviceId?: string, providerId?: string): void {
  if (deviceId === undefined && !db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='transcript_index_state'").get()) return;
  const start = deviceId === undefined ? prefix : providerId === undefined ? device(deviceId) : service(deviceId, providerId);
  const end = start.slice(0, -1) + ";";
  db.prepare(`DELETE FROM ${table} WHERE name>=? AND name<?`).run(start, end);
  if (db.prepare(`SELECT 1 FROM ${table} WHERE name>=? AND name<?`).get(start, end)) throw new Error("Incomplete phone consent removal");
}

// Forget has no service or device scope. Retain only the running server's seal generation.
export function forgetAlarmPairings(db: DatabaseSync): void {
  db.prepare(`DELETE FROM ${table} WHERE name>=? AND name<? AND name<>?`).run(prefix, prefix.slice(0, -1) + ";", runName);
}

function generation(db: DatabaseSync, name: string): string | undefined {
  const row = db.prepare(`SELECT done, cursor, skipped FROM ${table} WHERE name=?`).get(name);
  if (!row) return;
  if (row.done !== 1 || !Number.isSafeInteger(row.cursor) || !Number.isSafeInteger(row.skipped)) throw new Error("Invalid phone generation");
  return [row.cursor, row.skipped].join(":");
}

function newGeneration(db: DatabaseSync, name: string): string {
  const bytes = randomBytes(12);
  const a = bytes.readUIntBE(0, 6), b = bytes.readUIntBE(6, 6);
  db.prepare(`INSERT OR REPLACE INTO ${table}(name,done,cursor,skipped) VALUES(?,1,?,?)`).run(name, a, b);
  return [a, b].join(":");
}

// A copy can have the same location or the same bytes. It must also be the original file.
export function alarmService(db: DatabaseSync, deviceId: string, providerId: string, create: boolean): string | undefined {
  const pair = generation(db, device(deviceId)) ?? (create && newGeneration(db, device(deviceId)));
  if (!pair) return;
  const file = db.prepare("PRAGMA database_list").all().find(r => r.name === "main")?.file;
  if (typeof file !== "string" || !file) return;
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ino || !stat.birthtimeNs) return;
  const identity = [file, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
  return service(deviceId, providerId) + createHash("sha256").update(JSON.stringify([deviceId, providerId, pair, identity])).digest("hex");
}

export function hasAlarmConsent(db: DatabaseSync, name: string): boolean {
  return !!db.prepare(`SELECT 1 FROM ${table} WHERE name=? AND done=1 AND cursor=0 AND skipped=0`).get(name);
}

export function confirmAlarmService(db: DatabaseSync, name: string): void {
  db.prepare(`INSERT OR REPLACE INTO ${table}(name,done,cursor,skipped) VALUES(?,1,0,0)`).run(name);
}

// Read before the boot writer opens the file and after all writers close.
// A stopped-file copy can preserve the inode and mtime, but changes the ctime.
export function closedAlarmStore(file: string): string | undefined {
  try {
    const s = lstatSync(file, { bigint: true });
    if (!s.isFile() || s.nlink !== 1n || !s.ino || !s.birthtimeNs || !s.mtimeNs || s.ctimeNs % 1_000_000_000n === 0n || s.ctimeNs === s.birthtimeNs) return;
    if (lstatSync(file + "-wal", { throwIfNoEntry: false }) || lstatSync(file + "-journal", { throwIfNoEntry: false })) return;
    return JSON.stringify([file, ...[s.dev, s.ino, s.birthtimeNs, s.size, s.ctimeNs, s.mtimeNs].map(String)]);
  } catch { return; }
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export const alarmChat = (threadId: string) => digest(["chat", threadId]);

// A chat's line number follows it in the seal, in the only form outside-store.ts reads there: 64 hex digits, the first ones the chat's own.
const chatPart = 48;

// Only the final seal of the preceding run can carry a pairing into this run.
export function startAlarmRun(db: DatabaseSync, closed: string | undefined, proof?: string[]) {
  let previous: string | undefined;
  try { previous = generation(db, runName); } catch { /* discard unreadable state */ }
  const [stamp, ...saved] = proof ?? [];
  // Each chat with its last line that was judged intact.
  const chats = new Map<string, number>();
  if (previous && closed && stamp === digest([previous, closed, saved])) {
    for (let i = 0; i < saved.length; i++) {
      const chat = saved[i]!, next = saved[i + 1];
      if (next?.startsWith(chat.slice(0, chatPart))) { chats.set(chat, parseInt(next.slice(chatPart), 16)); i++; }
      else chats.set(chat, 0);
    }
  } else clearAlarmConsent(db);
  const current = newGeneration(db, runName);
  return {
    chats,
    seal(file: string) {
      const plain = [...chats].flatMap(([chat, read]) => read ? [chat, chat.slice(0, chatPart) + read.toString(16).padStart(64 - chatPart, "0")] : [chat]);
      return [digest([current, file, plain]), ...plain];
    },
  };
}
