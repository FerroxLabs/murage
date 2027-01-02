// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.27: the ids of sends refused while the database could not say so (refused-sends.ts). The file is written full size when there is room;
// a refusal then overwrites a slot in place, so it needs no new disk space, and a restart reads it back.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const disk = vi.hoisted(() => ({ short: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  // a full disk that takes only part of a write, without an error
  return { ...fs, writeSync: ((fd: number, text: string, at?: number) => fs.writeSync(fd, disk.short ? text.slice(0, 5) : text, at)) as typeof fs.writeSync };
});
import { clearRefusedSend, noteRefusedSend, openRefusedSends, refusalNoted, refusedSends, refusedSendsPath, renewRefusedSends, settleRefusedSendsForStepBack } from "./refused-sends.ts";

let root = "", data = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "refused-sends-")); data = join(root, "home"); mkdirSync(data); });
afterEach(() => { disk.short = false; vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

it("keeps ids across a restart in a file that never grows, beside the data folder", () => {
  openRefusedSends(data);
  const file = refusedSendsPath(data), size = statSync(file).size;
  expect(dirname(file)).toBe(root);
  const ids = ["one", "two", "three"].map(name => `00000000-0000-4000-8000-${name.padEnd(12, "0")}`);
  for (const id of ids) noteRefusedSend(id);
  noteRefusedSend(ids[0]!);
  openRefusedSends(data);
  expect(refusedSends()).toEqual({ ids, complete: true });
  clearRefusedSend(ids[1]!);
  openRefusedSends(data);
  expect(refusedSends().ids).toEqual([ids[0], ids[2]]);
  noteRefusedSend("reused-slot");
  openRefusedSends(data);
  expect(refusedSends().ids.sort()).toEqual([ids[0], ids[2], "reused-slot"].sort());
  expect(statSync(file).size).toBe(size);
});

it("a damaged file never stops a start and never yields a wrong id", () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  writeFileSync(refusedSendsPath(data), "\u0000\u0001 half a line\nid with spaces\n" + "x".repeat(200) + "\n");
  openRefusedSends(data);
  expect(refusedSends(), "damage is told, so the start holds what it cannot tell apart").toEqual({ ids: [], complete: false });
  noteRefusedSend("after-damage");
  expect(readFileSync(refusedSendsPath(data), "utf8")).toContain("after-damage");
  openRefusedSends(data);
  expect(refusedSends().ids).toContain("after-damage");
});

it("a refusal that could not be written says so, and is known in this run until it is let go", () => {
  vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {});
  openRefusedSends(data);
  expect(noteRefusedSend("written")).toBe(true);
  disk.short = true;
  expect(noteRefusedSend("half-written")).toBe(false);
  disk.short = false;
  const file = refusedSendsPath(data);
  rmSync(file); mkdirSync(file);
  expect(noteRefusedSend("nowhere")).toBe(false);
  expect(["written", "half-written", "nowhere", "never"].map(refusalNoted)).toEqual([true, true, true, false]);
  clearRefusedSend("nowhere");
  expect(refusalNoted("nowhere")).toBe(false);
  openRefusedSends(data);
  expect(refusedSends()).toEqual({ ids: [], complete: false });
});

it("a damaged file is replaced once the start has held the sends it could have named", () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  writeFileSync(refusedSendsPath(data), "not an id\n");
  openRefusedSends(data);
  renewRefusedSends();
  expect(noteRefusedSend("after-renewal")).toBe(true);
  openRefusedSends(data);
  expect(refusedSends()).toEqual({ ids: ["after-renewal"], complete: true });
});

it("declines an unsupported record without changing its neighbours", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  openRefusedSends(data);
  const id = "a".repeat(64);
  noteRefusedSend("first");
  noteRefusedSend("next");
  clearRefusedSend("first");
  const saved = noteRefusedSend(id), known = refusalNoted(id);
  openRefusedSends(data);
  expect({ saved, known, reported: error.mock.calls.length, ...refusedSends() }).toEqual({
    saved: false, known: true, reported: 1, ids: ["next"], complete: true,
  });
});

it("hands both original records to the earlier version", () => {
  openRefusedSends(data);
  const id = `answer-00000000-0000-4000-8000-000000000001-${"ab".repeat(16)}`;
  const file = refusedSendsPath(data);
  noteRefusedSend(id);
  noteRefusedSend("next");
  const readable = readFileSync(file, "utf8").split("\n").every(line => !line.trim() || /^[\w-]{1,63}$/.test(line.trim()));
  const held: string[] = [];
  if (readable) settleRefusedSendsForStepBack(data, ids => held.push(...ids));
  openRefusedSends(data);
  expect({ readable, held, left: refusedSends() }).toEqual({ readable: true, held: [id, "next"], left: { ids: [], complete: true } });
});

it("a damaged file keeps the note of approved work until that is saved", () => {
  const path = refusedSendsPath(data), note = "held-" + "a".repeat(40);
  openRefusedSends(data);
  noteRefusedSend("read-page-one"); noteRefusedSend(note);
  writeFileSync(path, readFileSync(path, "utf8").replace("read-page-one", "read page one"));
  expect(openRefusedSends(data)).toBe(false);
  renewRefusedSends();
  expect(openRefusedSends(data)).toBe(true);
  expect(refusedSends()).toEqual({ ids: [note], complete: true });
});
