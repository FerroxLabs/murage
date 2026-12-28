// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, type writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IngressJournal } from "./bridge.ts";
import type { JournalRow } from "./core/journal.ts";
import { wipeTargets, wipeWhatsAppData } from "./wipe.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";

let data: string;
beforeEach(() => { data = mkdtempSync(join(tmpdir(), "murage-wa-wipe-")); });
afterEach(() => { removeTempDirSync(data); });

function seed(connectionId: string) {
  for (const dir of ["whatsapp/auth", `whatsapp/media/${connectionId}`, `channels/whatsapp/${connectionId}`, "whatsapp/ingress", "whatsapp/outbound"]) mkdirSync(join(data, dir), { recursive: true });
  for (const file of ["whatsapp/auth/creds.bin", `whatsapp/media/${connectionId}/a.jpg`, `channels/whatsapp/${connectionId}/chat.json`,
    `whatsapp/ingress/${connectionId}.ndjson`, `whatsapp/ingress/${connectionId}.ndjson.bak`, `whatsapp/outbound/${connectionId}.json`]) writeFileSync(join(data, file), "x");
}

it("auth scope removes the bridge directories of one connection and keeps ledgers, other connections and the key", async () => {
  seed("conn-1"); seed("conn-2");
  writeFileSync(join(data, "whatsapp", "auth-key"), "k");
  await wipeWhatsAppData(data, "conn-1", "auth");
  expect(existsSync(join(data, "whatsapp/auth"))).toBe(false);
  expect(existsSync(join(data, "whatsapp/media/conn-1"))).toBe(false);
  expect(existsSync(join(data, "whatsapp/ingress/conn-1.ndjson"))).toBe(false);
  expect(existsSync(join(data, "whatsapp/ingress/conn-1.ndjson.bak"))).toBe(false);
  expect(existsSync(join(data, "whatsapp/outbound/conn-1.json"))).toBe(false);
  expect(existsSync(join(data, "channels/whatsapp/conn-1/chat.json"))).toBe(true);
  expect(existsSync(join(data, "whatsapp/media/conn-2/a.jpg"))).toBe(true);
  expect(existsSync(join(data, "whatsapp/ingress/conn-2.ndjson"))).toBe(true);
  expect(existsSync(join(data, "whatsapp/auth-key"))).toBe(true);
});

it("auth scope keeps the messages that still wait, before it removes anything; all scope removes those too", async () => {
  seed("conn-1");
  const row = (seq: number, done = false) => JSON.stringify({ seq, receivedAt: 1, remoteJid: "1@s.whatsapp.net", id: `M${seq}`, done }) + "\n";
  const journal = join(data, "whatsapp/ingress/conn-1.ndjson"), aside = join(data, "whatsapp/ingress/conn-1.aside.ndjson");
  writeFileSync(journal, row(1) + row(2) + row(2, true));
  mkdirSync(aside); // it cannot be written: nothing may go
  await expect(wipeWhatsAppData(data, "conn-1", "auth")).rejects.toThrow();
  expect(existsSync(journal)).toBe(true); expect(existsSync(join(data, "whatsapp/auth/creds.bin"))).toBe(true);
  rmSync(aside, { recursive: true });
  await wipeWhatsAppData(data, "conn-1", "auth");
  expect(existsSync(journal)).toBe(false);
  expect(readFileSync(aside, "utf8")).toBe(row(1));
  await wipeWhatsAppData(data, "conn-1", "auth");
  expect(readFileSync(aside, "utf8")).toBe(row(1));
  // A write cut short does not swallow the next message.
  writeFileSync(aside, "{\"seq\":7,\"rece"); writeFileSync(journal, row(3));
  await wipeWhatsAppData(data, "conn-1", "auth");
  expect(readFileSync(aside, "utf8").split("\n")).toContain(row(3).trim());
  await wipeWhatsAppData(data, "conn-1", "all");
  expect(existsSync(aside)).toBe(false);
});

/** The write every Murage file goes through (counted-fs.ts), as a disk that is slow or nearly full answers it. */
const disk = (globalThis as unknown as Record<symbol, { writeSync: typeof writeSync }>)[Symbol.for("murage.io.raw-fs")];
const pieces = (data: unknown, args: unknown[]): Buffer => typeof data === "string" ? Buffer.from(data) : Buffer.from(data as Uint8Array).subarray(Number(args[0] ?? 0), Number(args[0] ?? 0) + Number(args[1] ?? (data as Uint8Array).byteLength));
function writesAs(answer: (fd: number, bytes: Buffer, real: (bytes: Buffer) => number) => number) {
  const real = disk.writeSync;
  return vi.spyOn(disk, "writeSync").mockImplementation(((fd: number, data: unknown, ...args: unknown[]) => answer(fd, pieces(data, args), bytes => real(fd, bytes))) as typeof writeSync);
}
const waiting = (seq: number): JournalRow => ({ seq, receivedAt: 1, remoteJid: "1@s.whatsapp.net", id: `M${seq}`, done: false, payload: { text: "Grüße 👋 ".repeat(20) } });

it("a disk that takes a few bytes at a time still keeps every waiting message", async () => {
  seed("conn-1");
  const rows = [1, 2, 3].map(seq => JSON.stringify(waiting(seq)) + "\n").join(""), folder = join(data, "whatsapp/ingress");
  writeFileSync(join(folder, "conn-1.ndjson"), rows);
  const slow = writesAs((_fd, bytes, real) => real(bytes.subarray(0, 7)));
  try { await wipeWhatsAppData(data, "conn-1", "auth"); } finally { slow.mockRestore(); }
  expect(readFileSync(join(folder, "conn-1.aside.ndjson"), "utf8")).toBe(rows);
});

it.each([
  ["stops taking bytes", (count: number, bytes: Buffer, real: (bytes: Buffer) => number) => (count === 1 ? real(bytes.subarray(0, 50)) : 0)],
  ["is full after a part", (count: number, bytes: Buffer, real: (bytes: Buffer) => number) => { if (count === 1) return real(bytes.subarray(0, 50)); throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); }],
  ["says it took everything and kept a part", (_count: number, bytes: Buffer, real: (bytes: Buffer) => number) => { real(bytes.subarray(0, 50)); return bytes.length; }],
])("a disk that %s: the originals stay, by a new link and by the bridge", async (_name, answer) => {
  seed("conn-1");
  const journal = join(data, "whatsapp/ingress/conn-1.ndjson"), rows = [1, 2].map(seq => JSON.stringify(waiting(seq)) + "\n").join("");
  writeFileSync(journal, rows);
  const open = IngressJournal.open(journal, () => 2);
  let count = 0;
  const bad = writesAs((_fd, bytes, real) => answer(++count, bytes, real));
  try {
    await expect(wipeWhatsAppData(data, "conn-1", "auth")).rejects.toThrow();
    count = 0;
    expect(() => open.moveAside(join(data, "whatsapp/ingress/conn-1.aside.ndjson"), open.pending())).toThrow();
  } finally { bad.mockRestore(); open.close(); }
  expect(readFileSync(journal, "utf8")).toBe(rows);
  expect(existsSync(join(data, "whatsapp/auth/creds.bin"))).toBe(true);
  expect(open.pending()).toHaveLength(2);
});

it("a message that a full disk cut short does not swallow the next one", () => {
  mkdirSync(join(data, "whatsapp/ingress"), { recursive: true });
  const file = join(data, "whatsapp/ingress/conn-1.ndjson"), journal = IngressJournal.open(file, () => 2);
  let count = 0;
  const full = writesAs((_fd, bytes, real) => { if (++count === 1) return real(bytes.subarray(0, 20)); throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); });
  try { expect(() => journal.append("1@s.whatsapp.net", "CUT", { type: "notify", msg: "cut" })).toThrow("ENOSPC"); } finally { full.mockRestore(); }
  const row = journal.append("1@s.whatsapp.net", "NEXT", { type: "notify", msg: "next" })!; journal.close();
  const again = IngressJournal.open(file, () => 2);
  expect(again.pending()).toEqual([row]); again.close();
});

it("the journal itself is stored and rewritten whole on a disk that takes a few bytes at a time", () => {
  mkdirSync(join(data, "whatsapp/ingress"), { recursive: true });
  const file = join(data, "whatsapp/ingress/conn-1.ndjson"), slow = writesAs((_fd, bytes, real) => real(bytes.subarray(0, 7)));
  try {
    const journal = IngressJournal.open(file, () => 2);
    const row = journal.append("1@s.whatsapp.net", "A", { type: "notify", msg: "Grüße 👋" })!;
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(row);
    journal.compact(); journal.close();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(row);
  } finally { slow.mockRestore(); }
});

it("all scope also removes the connection's receipt ledgers", async () => {
  seed("conn-1");
  await wipeWhatsAppData(data, "conn-1", "all");
  expect(existsSync(join(data, "channels/whatsapp/conn-1"))).toBe(false);
  expect(wipeTargets(data, "conn-1", "all")).toContain(join(data, "channels", "whatsapp", "conn-1"));
});

it("a missing tree is not an error", async () => {
  await expect(wipeWhatsAppData(data, "conn-1", "all")).resolves.toBeUndefined();
});

it("refuses a connection id that could name another path", async () => {
  for (const bad of ["..", "../x", "a/b", "", "conn.1", "a".repeat(101)]) await expect(wipeWhatsAppData(data, bad, "all")).rejects.toThrow("Invalid WhatsApp connection id");
});

it("refuses to cross a symbolic link and never deletes through it", async () => {
  const outside = mkdtempSync(join(tmpdir(), "murage-wa-outside-"));
  try {
    writeFileSync(join(outside, "keep.txt"), "keep");
    mkdirSync(join(data, "channels"), { recursive: true });
    symlinkSync(outside, join(data, "channels", "whatsapp"));
    await expect(wipeWhatsAppData(data, "conn-1", "all")).rejects.toThrow("symbolic link");
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  } finally { removeTempDirSync(outside); }
});

it("a symbolic link at the leaf is removed as a link, not followed", async () => {
  const outside = mkdtempSync(join(tmpdir(), "murage-wa-outside-"));
  try {
    writeFileSync(join(outside, "keep.txt"), "keep");
    mkdirSync(join(data, "whatsapp"), { recursive: true });
    symlinkSync(outside, join(data, "whatsapp", "auth"));
    await wipeWhatsAppData(data, "conn-1", "auth");
    expect(existsSync(join(data, "whatsapp", "auth"))).toBe(false);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  } finally { removeTempDirSync(outside); }
});
