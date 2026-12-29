// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Stream boundaries on real files. Restart and the two publication crash points use the booted server in sidebar-projects-1029.server.dom.test.ts.
import { randomUUID } from "node:crypto";
import fs, { closeSync, existsSync, fsync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dropRoot, ProjectDrops } from "./project-drops.ts";
import { __setFreeDiskProbeForTests, outstandingBytes } from "./disk-space.ts";

const full = "Your computer is almost out of disk space, so Murage could not save this. Free up some space, then try again.";
const drive = vi.hoisted(() => ({ path: "" }));
vi.mock("node:crypto", async original => {
  const crypto = await original<typeof import("node:crypto")>();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, fsync: vi.fn(fs.fsync), closeSync: vi.fn(fs.closeSync),
    lstatSync(path: string, options: { bigint: true }) {
      const stat = fs.lstatSync(path, options);
      if (path === drive.path) stat.dev += 1n;
      return stat;
    },
  };
});

let work: string, folder: string, drops: ProjectDrops;
const read = (file: string) => readFileSync(join(folder, file), "utf8");
const put = (path: string, text: string, id = "new", left = 0, sources = false) =>
  drops.put("p1", id, path, Readable.from([text]), { bytes: text.length, left, sources });
const scratch = (parent = folder) => readdirSync(parent).find(name => name.startsWith(".murage-drop-"));
const link = (to: string, at: string) => symlinkSync(to, at, process.platform === "win32" ? "junction" : "dir");

beforeEach(() => {
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "copies-")));
  folder = join(work, "Book"); mkdirSync(folder);
  drops = new ProjectDrops(() => dropRoot(folder));
});
afterEach(() => { drive.path = ""; __setFreeDiskProbeForTests(undefined); vi.useRealTimers(); rmSync(work, { recursive: true, force: true }); });

it.each(["fsync", "close"])("a last-write time finalized at %s still gives a whole copy and Undo", async stage => {
  const file = join(folder, "note.md");
  if (stage === "fsync") vi.mocked(fsync).mockImplementationOnce((fd, done) => {
    fs.fsync(fd, error => { if (!error) fs.futimesSync(fd, 1, 1); done(error); });
  });
  else vi.mocked(closeSync).mockImplementationOnce(fd => { fs.closeSync(fd); fs.utimesSync(file, 1, 1); });
  const result = await put("note.md", "notes").catch((error: Error) => error.message);
  expect(result).toMatchObject({ path: "note.md", bytes: 5 });
  expect(read("note.md")).toBe("notes");
  expect(typeof result !== "string" && drops.undo("p1", result.drop)).toEqual({ removed: 1 });
});

it("a destination on a different drive refuses the copy without leaving any bytes", async () => {
  drive.path = join(folder, "Drive");
  mkdirSync(drive.path);
  await expect(put("Drive/note.md", "notes")).rejects.toMatchObject({ status: 409, message: "Murage couldn't write into this folder." });
  expect([readdirSync(folder), readdirSync(drive.path), outstandingBytes()]).toEqual([["Drive"], [], 0]);
});

it("a finished file has the project upload mode under the current umask", async () => {
  writeFileSync(join(work, "reference"), "text", { mode: 0o644 });
  await put("Brief/a", "text");
  expect(fs.statSync(join(folder, "Brief/a")).mode).toBe(fs.statSync(join(work, "reference")).mode);
});

it("Undo is confined to the drop's unchanged files, not folders or another drop", async () => {
  const { drop } = await put("a.txt", "a", "new", 1);
  await put("Brief/b.md", "b", drop);
  await put("Brief/c.md", "other");
  expect(drops.undo("p1", drop)).toEqual({ removed: 2 });
  expect([readdirSync(folder), readdirSync(join(folder, "Brief")), read("Brief/c.md")]).toEqual([["Brief"], ["c.md"], "other"]);
  expect(() => drops.undo("p1", drop)).toThrow("can't take this drop back");
});

it("a deletion that is tried again while the stopped upload still drains closes nothing of anybody else", async () => {
  const body = new Readable({ read() {} });
  const sent = drops.put("p1", "new", "big.bin", body, { left: 1 }).catch((cause: Error) => cause.message);
  body.push("half");
  await vi.waitFor(() => expect(read(scratch()!)).toBe("half"));
  await expect(drops.deletingOwner("p1", async () => { throw new Error("not now"); })).rejects.toThrow("not now");
  const mine = openSync(join(work, "mine.txt"), "w");
  writeSync(mine, "mine");
  await drops.deletingOwner("p1", async () => undefined);
  body.push("more"); body.push(null);
  expect(await sent).toBe("The project was deleted, so copying stopped.");
  writeSync(mine, " still"); closeSync(mine);
  expect([readFileSync(join(work, "mine.txt"), "utf8"), readdirSync(folder), outstandingBytes()]).toEqual(["mine still", [], 0]);
});

it("deletion ends a batch at a whole file and refuses late PUT and Undo", async () => {
  const { drop } = await put("a", "one", "new", 2);
  await drops.deletingOwner("p1", async () => {
    await expect(put("b", "two", drop)).rejects.toThrow("deleted");
    expect(() => drops.undo("p1", drop)).toThrow();
  });
  await expect(put("c", "three", drop)).rejects.toThrow("no longer knows");
  expect([readdirSync(folder), read("a")]).toEqual([["a"], "one"]);
});

it("a restart and an expired receipt never publish, remove or re-open a completed drop", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { drop } = await put("a.txt", "done");
  const next = new ProjectDrops(() => dropRoot(folder));
  expect(() => next.undo("p1", drop)).toThrow();
  vi.advanceTimersByTime(26 * 3600000);
  expect(() => drops.undo("p1", drop)).toThrow();
  expect([readdirSync(folder), read("a.txt")]).toEqual([["a.txt"], "done"]);
});

it("the folder changes between two files and a cut Sources batch never returns unrelated names", async () => {
  const { drop, sources } = await put("a.txt", "copy", "new", 1, true);
  expect(sources).toBeUndefined();
  const first = folder;
  folder = join(work, "Other"); mkdirSync(folder); writeFileSync(join(folder, "a.txt"), "unrelated");
  await expect(put("b.txt", "b", drop, 0, true)).rejects.toMatchObject({ code: "drop_ended" });
  expect([readdirSync(first), readdirSync(folder), read("a.txt")]).toEqual([["a.txt"], ["a.txt"], "unrelated"]);
});

it("a substituted Sources file in the same folder cannot be registered", async () => {
  const { drop } = await put("a", "old", "new", 1, true);
  renameSync(join(folder, "a"), join(folder, "saved"));
  writeFileSync(join(folder, "a"), "new");
  await expect(put("b", "next", drop, 0, true)).rejects.toThrow("changed");
  expect([read("a"), existsSync(join(folder, "b"))]).toEqual(["new", false]);
});

it("another folder at the same path, and a link in its place, get nothing", async () => {
  const a = await put("a.txt", "a", "new", 1), b = await put("b.txt", "b", "new", 1);
  renameSync(folder, folder + "-away"); mkdirSync(folder);
  await expect(put("c", "c", a.drop)).rejects.toThrow("changed");
  expect(readdirSync(folder)).toEqual([]);
  rmSync(folder, { recursive: true }); link(folder + "-away", folder);
  await expect(put("d", "d", b.drop)).rejects.toThrow("missing");
  expect(readdirSync(folder).sort()).toEqual(["a.txt", "b.txt"]);
});

it("a linked subfolder, and a file where a folder should be, take nothing", async () => {
  mkdirSync(join(work, "Else")); link(join(work, "Else"), join(folder, "Out")); writeFileSync(join(folder, "Taken"), "mine");
  for (const path of ["Out/a.md", "Taken/a.md"]) await expect(put(path, "a")).rejects.toThrow("Choose a file inside the project folder.");
  expect([readdirSync(join(work, "Else")), read("Taken"), readdirSync(folder).sort()]).toEqual([[], "mine", ["Out", "Taken"]]);
});

it("only the destination needs room, and a full disk between files leaves the first copy whole", async () => {
  let free = 1024 ** 3 + 5;
  __setFreeDiskProbeForTests(path => path === folder ? free : 0);
  await expect(put("a", "123456")).rejects.toMatchObject({ status: 507, message: full });
  expect([readdirSync(folder), outstandingBytes()]).toEqual([[], 0]);
  free++;
  const { drop } = await put("a", "123456", "new", 1);
  free = 0;
  await expect(put("b", "1", drop)).rejects.toMatchObject({ status: 507, message: full });
  expect([read("a"), readdirSync(folder), outstandingBytes()]).toEqual(["123456", ["a"], 0]);
});

it("time passing never publishes a partial upload, including a nested file", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const body = new Readable({ read() {} });
  const slow = drops.put("p1", "new", "Brief/b", body);
  vi.advanceTimersByTime(16 * 60000);
  const pending = [scratch(), scratch(join(folder, "Brief")), existsSync(join(folder, "Brief", "b"))];
  body.push("b"); body.push(null);
  expect([(await slow).bytes, read("Brief/b"), scratch(), scratch(join(folder, "Brief"))]).toEqual([1, "b", undefined, undefined]);
  expect(pending).toEqual([expect.any(String), undefined, false]);
});

it.each(["replace", "edit"])("temporary file owner change (%s) is neither published nor cleaned by name", async action => {
  const body = new Readable({ read() {} });
  const sent = drops.put("p1", "new", "a", body);
  const hidden = scratch()!;
  body.push("first");
  await vi.waitFor(() => expect(read(hidden)).toBe("first"));
  if (action === "replace") renameSync(join(folder, hidden), join(folder, "moved"));
  writeFileSync(join(folder, hidden), "owner");
  body.push("second"); body.push(null);
  await expect(sent).rejects.toThrow("changed");
  expect([read(hidden), existsSync(join(folder, "a"))]).toEqual(["owner", false]);
});

it("a full destination also stops an upload without a content length", async () => {
  __setFreeDiskProbeForTests(() => 1);
  await expect(drops.put("p1", "new", "a", Readable.from(["aa"]))).rejects.toMatchObject({ status: 507, message: full });
  expect([readdirSync(folder), outstandingBytes()]).toEqual([[], 0]);
});

it("every name in a batch is validated, and old temporary names are left alone", async () => {
  const { drop } = await put("a", "new", "new", 1);
  const mine = ".murage-drop-" + drop + "-0";
  writeFileSync(join(folder, mine), "owner");
  await expect(put("../a.txt", "b", drop)).rejects.toMatchObject({ status: 400 });
  expect([existsSync(join(work, "a.txt")), read(mine)]).toEqual([false, "owner"]);
});

it("a real temporary name clash leaves the existing file intact", async () => {
  const { drop } = await put("a", "new", "new", 1);
  const id = randomUUID(), mine = ".murage-drop-" + id;
  writeFileSync(join(folder, mine), "owner");
  vi.mocked(randomUUID).mockReturnValueOnce(id);
  await expect(put("b", "copy", drop)).rejects.toMatchObject({ status: 409 });
  expect([read(mine), read("a"), existsSync(join(folder, "b"))]).toEqual(["owner", "new", false]);
});
