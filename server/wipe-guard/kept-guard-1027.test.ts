// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The guard folder of a kept process: every write and removal in it first proves that folder and file are still Murage's.
// Real guards in made-up folders. Only what one Linux user cannot make is a stand-in: another owner, and a Mac's link.
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { startWipeGuardTurn } from "./server.ts";

const pretend = vi.hoisted(() => ({ foreign: "", link: undefined as undefined | ((from: string, to: string) => void) }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs,
    lstatSync: ((path: string, ...rest: []) => { const row = fs.lstatSync(path, ...rest); return path === pretend.foreign ? Object.assign(row, { uid: row.uid + 1 }) : row; }) as typeof fs.lstatSync,
    linkSync: (from: string, to: string) => { pretend.link?.(from, to); fs.linkSync(from, to); } };
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => { pretend.foreign = ""; pretend.link = undefined; for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
/** The guard of turn 1, kept, and the one of turn 2. */
async function fixture() {
  // a guard's socket path has at most 103 bytes; a Mac test run's own temp folder is already too long for it
  const top = mkdtempSync(join(process.platform === "darwin" ? realpathSync("/tmp") : tmpdir(), "wg-kept-")), directory = join(top, "private"), theirs = join(top, "theirs");
  cleanups.push(() => removeTempDirSync(top));
  mkdirSync(directory, { mode: 0o700 }); mkdirSync(theirs); writeFileSync(join(theirs, "note"), "theirs");
  const start = async () => {
    const guard = await startWipeGuardTurn({ directory, threadId: "t", roots: [theirs], client: [process.execPath, process.execPath], realTools: {},
      context: { cwd: top, home: join(top, "home"), dataDir: join(top, "data") }, isLive: () => true, askWipe: async () => "deny" });
    cleanups.push(() => guard.end().catch(() => {}));
    return guard;
  };
  const first = await start(), kept = first.keep(), second = await start();
  const file = first.file, folder = dirname(file);
  const token = () => (JSON.parse(readFileSync(file, "utf8")) as { token: string }).token;
  await first.end();
  expect(readdirSync(folder)).toEqual(["guard.json"]);
  return { directory, theirs, kept, second, file, folder, token, start };
}

it("the next turn's guard takes the place of the one before, private and without a second name, and goes with the process", async () => {
  const f = await fixture();
  for (let again = 0; again < 2; again++) {
    f.kept.arm(f.second.written); // the second time both names are one file already
    expect(f.token()).toBe(f.second.written.token);
    expect(readdirSync(f.folder)).toEqual(["guard.json"]);
    expect(lstatSync(f.file).mode & 0o777).toBe(0o600);
  }
  await f.second.end();
  expect(f.token()).toBe(f.second.written.token);
  f.kept.drop();
  expect(existsSync(f.folder)).toBe(false);
});

it("a turn without a guard takes the file away, and a later turn puts its own there", async () => {
  const f = await fixture();
  f.kept.arm(undefined);
  expect(readdirSync(f.folder)).toEqual([]);
  f.kept.arm(f.second.written);
  expect(f.token()).toBe(f.second.written.token);
});

it("two processes of one turn: the guard stays while the turn runs and while either process does", async () => {
  const f = await fixture(), old = f.second.keep(), folder = dirname(f.second.file);
  old.drop(); // before the next process of the turn starts
  expect(readdirSync(folder)).toContain("guard.json");
  const gone = f.second.keep(), late = f.second.keep(), stays = f.second.keep();
  gone.drop(); gone.drop();
  await f.second.end();
  late.drop();
  expect(readdirSync(folder)).toEqual(["guard.json"]);
  const next = await f.start();
  stays.arm(next.written);
  expect((JSON.parse(readFileSync(f.second.file, "utf8")) as { token: string }).token).toBe(next.written.token);
  stays.drop();
  expect(existsSync(folder)).toBe(false);
});

it("every process of a turn ended before the turn: its guard goes with the turn", async () => {
  const f = await fixture();
  f.second.keep().drop();
  expect(existsSync(f.second.file)).toBe(true);
  await f.second.end();
  expect(existsSync(dirname(f.second.file))).toBe(false);
});

const somebodyElse: Array<[string, (f: Awaited<ReturnType<typeof fixture>>) => void]> = [
  ["the folder has another owner", f => { pretend.foreign = f.folder; }],
  ["the file has another owner", f => { pretend.foreign = f.file; }],
  ["the folder is open to others and the file is not Murage's", f => { rmSync(f.file); writeFileSync(f.file, "{}"); chmodSync(f.folder, 0o755); }],
  ["the folder is an empty one of somebody else", f => { renameSync(f.folder, `${f.folder}.own`); mkdirSync(f.folder, { mode: 0o700 }); }],
  ["the folder is a file", f => { renameSync(f.folder, `${f.folder}.own`); writeFileSync(f.folder, "theirs"); }],
];
for (const [name, change] of somebodyElse) {
  it(`${name}: nothing is written and nothing is deleted`, async () => {
    const f = await fixture();
    change(f);
    const state = () => { const row = lstatSync(f.folder); return [row.ino, row.isDirectory() ? readdirSync(f.folder).map(entry => [entry, readFileSync(join(f.folder, entry), "utf8")]) : readFileSync(f.folder, "utf8")]; };
    const before = state();
    expect(() => f.kept.arm(f.second.written)).toThrow("wipe-guard-folder-replaced");
    expect(() => f.kept.arm(undefined)).toThrow("wipe-guard-folder-replaced");
    f.kept.sweep(); f.kept.drop();
    expect(state()).toEqual(before);
  });
}

it("a folder others may enter is not armed, and still goes with its process", async () => {
  const f = await fixture(), own = f.token();
  chmodSync(f.folder, 0o755);
  expect(() => f.kept.arm(f.second.written)).toThrow("wipe-guard-folder-replaced");
  expect(f.token()).toBe(own);
  f.kept.drop();
  expect(existsSync(f.folder)).toBe(false);
});

it("a name in use beside the file is left alone", async () => {
  const f = await fixture(), own = f.token(), next = join(f.folder, "guard.json.next");
  writeFileSync(next, "theirs");
  expect(() => f.kept.arm(f.second.written)).toThrow(/EEXIST/);
  expect([readFileSync(next, "utf8"), f.token()]).toEqual(["theirs", own]);
});

it("a deleted folder is made again, but never through a link where the folder above was", async () => {
  const f = await fixture();
  rmSync(f.folder, { recursive: true });
  f.kept.arm(f.second.written);
  expect(f.token()).toBe(f.second.written.token);
  expect(lstatSync(f.folder).mode & 0o777).toBe(0o700);
  rmSync(f.folder, { recursive: true });
  renameSync(f.directory, `${f.directory}.own`); symlinkSync(f.theirs, f.directory);
  expect(() => f.kept.arm(f.second.written)).toThrow("wipe-guard-folder-replaced");
  f.kept.drop();
  expect(readdirSync(f.theirs)).toEqual(["note"]);
});

// link(2) on a Mac makes a second name for what a link points to, on Linux for the link itself.
for (const mac of [false, true]) {
  it(`this turn's own file is swapped for a link just before it is put in place (${mac ? "as a Mac links" : "as here"}): it never goes in, and no name stays behind`, async () => {
    const f = await fixture(), own = f.token(), note = join(f.theirs, "note"), current = f.second.file;
    const { linkSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
    pretend.link = (from, to) => {
      rmSync(from); symlinkSync(note, from);
      if (mac) { rmSync(from); linkSync(note, from); }
      expect(existsSync(to)).toBe(false);
    };
    expect(() => f.kept.arm(f.second.written)).toThrow("wipe-guard-folder-replaced");
    pretend.link = undefined;
    expect([readdirSync(f.folder), f.token(), readFileSync(note, "utf8"), existsSync(current)]).toEqual([["guard.json"], own, "theirs", true]);
    f.kept.drop();
    expect(existsSync(f.folder)).toBe(false);
  });
}

it("a disk without links: the turn is told, and the folder is as it was", async () => {
  const f = await fixture(), own = f.token();
  pretend.link = () => { throw Object.assign(new Error("no links here"), { code: "ENOTSUP" }); };
  expect(() => f.kept.arm(f.second.written)).toThrow("no links here");
  expect([readdirSync(f.folder), f.token()]).toEqual([["guard.json"], own]);
});
