// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING r212 (2): Fuigo and Grok name a session folder after the whole working folder, percent-encoded, up to 255 bytes. Murage
// renames a folder before it removes it, and that name plus ".murage-deleting" passed the 255 bytes a name may have, so for a name of
// 240 to 255 bytes no attempt ever finished and the conversation's words stayed on disk. The aside name is now shortened (asideName),
// the same way by the plan, the executor and a plan made after a crash. Also here: names earlier builds left, and the notice for a
// Claude project folder whose name was cut at 200 characters. Everything runs in temp trees; the process list is modelled.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DeletionEngine } from "./conversation-deletion.ts";
import { fuigoSessionKey, rustUrlEncode } from "./engine-keys.ts";
import { executeEnginePlans } from "./engine-exec.ts";
import { exclOps, fsOps, mutOps } from "./engine-fs.ts";
import { cursorProjectSlug, droidCwdKey, qwenProjectKey } from "./engine-history-deletion.ts";
import { planEngineHistory, removeEngineHistoryFiles, runEngineHistoryJob } from "./engine-history-run.ts";
import { homeKey } from "./engine-plan-core.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { proc, useFakeExclusion, type FakeExclusion } from "./testing/engine-exclusion-fake.ts";
import { buildFixture, canaryHits, treeDigest, type Fixture } from "./testing/engine-history-fixtures.ts";

const SUFFIX = ".murage-deleting";
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "ln-")));
afterAll(() => removeTempDirSync(scratch));

let fake: FakeExclusion;
const realFs = { ...fsOps };
beforeEach(() => { fake = useFakeExclusion(); vi.spyOn(console, "info").mockImplementation(() => {}); });
afterEach(() => { fake.restore(); Object.assign(fsOps, realFs); vi.restoreAllMocks(); });

const bytes = (text: string) => Buffer.byteLength(text);
const dump = (value: unknown) => `${JSON.stringify(value)}\n`;
const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const key = (fx: Fixture) => homeKey(fx.homes[0]!.engine, fx.homes[0]!.home);
const job = (fx: Fixture, extra: Record<string, unknown> = {}) => ({ homes: fx.homes, folders: fx.folders, memoryFolders: fx.memoryFolders, sessions: fx.sessions, kind: "plan" as const, ...extra });
const remove = (fx: Fixture, known: Record<string, unknown> = {}) => removeEngineHistoryFiles(fx.homes, fx.folders, fx.memoryFolders, fx.sessions, known as never, true);
const NAMES: Partial<Record<DeletionEngine, (folder: string) => string>> = { droid: droidCwdKey, qwen: qwenProjectKey, cursor: cursorProjectSlug };
const nameOf = (engine: DeletionEngine, folder: string) => (NAMES[engine] ?? rustUrlEncode)(folder);

/** The engine's fixture in a folder whose name in the engine's history (before the engine hashes a too long one) has exactly `want` bytes. `wide`: made longer with letters outside ASCII. */
function fixtureOf(engine: DeletionEngine, want: number, wide = 0): Fixture {
  const probe = join(scratch, "P", `fx-${engine}-XXXXXX`, "data", "workspaces", "0".repeat(36), "threads", "0".repeat(36));
  const start = `${"é".repeat(wide)}p`;
  const left = want - bytes(nameOf(engine, probe.replace("/P/", `/${start}/`)));
  expect(left, "the temp folder is too long for this row").toBeGreaterThanOrEqual(0);
  const base = join(scratch, `${start}${"p".repeat(left)}`);
  mkdirSync(base, { recursive: true });
  const fx = buildFixture(engine, base);
  expect(bytes(nameOf(engine, fx.folders[0]!))).toBe(want);
  return fx;
}
const bucketOf = (fx: Fixture) => fx.gone[0]!; // the engine's folder for this conversation

/** The process ends between the rename and the first removal: nothing is unlinked, and no folder goes. */
function cutBeforeRemoval<T>(run: () => T): T {
  const real = { unlink: mutOps.unlink, rmdir: mutOps.rmdir };
  mutOps.unlink = mutOps.rmdir = (() => { throw Object.assign(new Error("cut"), { code: "EIO" }); }) as never;
  try { return run(); } finally { Object.assign(mutOps, real); }
}
/** Plans and runs up to the cut, in the first removal; the ids the plan found are saved, as the deletion record keeps them. */
function crash(fx: Fixture) {
  const planned = planEngineHistory(job(fx));
  expect(planned.failed).toEqual([]);
  const plan = structuredClone(planned.plans!)[key(fx)]!;
  plan.steps = plan.steps.slice(0, plan.steps.findIndex((step) => step.k === "remove") + 1);
  cutBeforeRemoval(() => executeEnginePlans({ [key(fx)]: plan }));
  return planned.discovery ?? {};
}
/** `name` with the suffix when that fits a name, else its start, the SHA-256 of all of it, and the suffix. Pinned here: a build that changed it would not find what an earlier one left. */
const expectedAside = (name: string) => {
  if (bytes(name + SUFFIX) <= 255) return name + SUFFIX;
  const tail = `-${createHash("sha256").update(name).digest("hex")}${SUFFIX}`;
  let head = "";
  for (const char of name) { if (bytes(head + char + tail) > 255) break; head += char; }
  return head + tail;
};

// 239 (the longest that fits with the suffix) and 256 (hashed by the engine to a short name) already worked: they are the controls.
const ROWS: Array<[DeletionEngine, number, number]> = [
  ...(["fuigo", "grok"] as const).flatMap((engine) => ([[239, 0], [240, 0], [255, 0], [256, 0], [248, 1], [255, 1]] as const).map(([want, wide]): [DeletionEngine, number, number] => [engine, want, wide])),
  ["droid", 239, 8], ["droid", 240, 8], ["droid", 255, 8],
];

describe("a conversation whose engine folder has a long name", () => {
  it.each(ROWS)("%s, %i bytes (%i letters outside ASCII): one deletion removes every word and nothing else", (engine, want, wide) => {
    const fx = fixtureOf(engine, want, wide);
    expect(existsSync(bucketOf(fx))).toBe(true);
    const result = remove(fx);
    expect(result.failed).toEqual([]);
    expect(canaryHits(fx.root, fx.canaries)).toEqual([]);
    expect(fx.checkBystanders()).toEqual([]);
  });

  it.each(ROWS)("%s, %i bytes (%i letters outside ASCII): cut between the rename and the removal, the next attempt finds the folder under its other name and finishes", (engine, want, wide) => {
    const fx = fixtureOf(engine, want, wide);
    const bucket = bucketOf(fx), before = readdirSync(bucket), folder = bucket.slice(dirname(bucket).length + 1);
    const known = crash(fx);
    expect(existsSync(bucket), "the cut came after the rename").toBe(false);
    const away = join(dirname(bucket), expectedAside(folder));
    expect(existsSync(away), away).toBe(true);
    expect(readdirSync(away)).toEqual(before);
    expect(canaryHits(away, fx.canaries).length).toBeGreaterThan(0);
    // first with nothing saved: the folder alone names its sessions
    expect(planEngineHistory(job(fx)).plans![key(fx)]!.steps.some((step) => step.k === "remove" && step.target === bucket && before.every((name) => step.expect?.includes(name)))).toBe(true);
    const result = remove(fx, known);
    expect(result.failed).toEqual([]);
    expect(existsSync(away)).toBe(false);
    expect(canaryHits(fx.root, fx.canaries)).toEqual([]);
    expect(fx.checkBystanders()).toEqual([]);
  });

  it("a new folder the engine made after the cut goes too, with the one left aside", () => {
    const fx = fixtureOf("fuigo", 247);
    const known = crash(fx);
    put(join(bucketOf(fx), "s-2", "chat_history.jsonl"), dump({ text: fx.canaries[0] }));
    expect(remove(fx, known).failed).toEqual([]);
    expect(canaryHits(fx.root, fx.canaries)).toEqual([]);
    expect(fx.checkBystanders()).toEqual([]);
  });

  it("two conversations whose folder names differ only at the end: deleting one leaves the other's folder and what its own cut deletion left aside", () => {
    const fx = fixtureOf("fuigo", 255);
    const mine = fx.folders[0]!, sessions = dirname(bucketOf(fx));
    const cousin = (last: string) => `${mine.slice(0, -1)}${last}`;
    const kept = cousin("8"), cut = cousin("9");
    for (const folder of [kept, cut]) put(join(sessions, fuigoSessionKey(folder), `s-${folder.slice(-1)}`, "chat_history.jsonl"), dump({ text: `words of ${folder.slice(-1)}` }));
    const theirs: Fixture = { ...fx, folders: [cut], memoryFolders: [] };
    const known = crash(theirs);
    const aside = readdirSync(sessions).filter((name) => name.endsWith(SUFFIX));
    expect(aside).toHaveLength(1);
    const away = join(sessions, aside[0]!);
    const before = [treeDigest(away), treeDigest(join(sessions, fuigoSessionKey(kept)))];
    expect(remove(fx).failed).toEqual([]);
    expect(canaryHits(fx.root, fx.canaries)).toEqual([]);
    expect(existsSync(away), "the other conversation's folder left aside").toBe(true);
    expect([treeDigest(away), treeDigest(join(sessions, fuigoSessionKey(kept)))]).toEqual(before);
    // and the other one's own deletion still finishes
    expect(remove(theirs, known).failed).toEqual([]);
    expect(existsSync(away)).toBe(false);
    expect(readFileSync(join(sessions, fuigoSessionKey(kept), "s-8", "chat_history.jsonl"), "utf8")).toContain("words of 8");
  });

  it("the owner's own Fuigo has a file of the folder left aside open: the open-home pass leaves the home whole", () => {
    const fx = fixtureOf("fuigo", 250);
    const known = crash(fx);
    const away = join(dirname(bucketOf(fx)), expectedAside(fuigoSessionKey(fx.folders[0]!)));
    let open: string[] = [];
    Object.assign(exclOps, { procView: "linux", procCwd: () => "/home/x/work", procFiles: () => open, lsofFiles: () => null });
    const cli = { ...proc("/usr/local/bin/fuigo", ["fuigo"], 8100), ppid: 1 };
    fake.processes.push(cli);
    fake.environments.set(cli.pid, { HOME: scratch, FUIGO_HOME: fx.homes[0]!.home });
    const pass = () => Object.keys(runEngineHistoryJob({ ...job(fx), kind: "openPass", known, only: [key(fx)] } as never).plans ?? {});
    expect(pass(), "with nothing of it open the pass takes the home").toEqual([key(fx)]);
    open = [join(away, "s-1", "chat_history.jsonl")];
    expect(pass()).toEqual([]);
  });
});

describe("names an earlier build left, and names that cannot be", () => {
  it.each([["fuigo", 239], ["grok", 239], ["droid", 230]] as Array<[DeletionEngine, number]>)("%s, %i bytes: a folder an earlier build left under its name and the suffix is found and removed", (engine, want) => {
    const fx = fixtureOf(engine, want);
    renameSync(bucketOf(fx), `${bucketOf(fx)}${SUFFIX}`);
    expect(remove(fx).failed).toEqual([]);
    expect(canaryHits(fx.root, fx.canaries)).toEqual([]);
    expect(fx.checkBystanders()).toEqual([]);
  });

  /** The model of a system that counts characters (macOS, Windows): a name over 255 bytes is kept on this disk under a stand-in, and
   * shown in a listing as `listed` spells it. Returns where a path really is on this disk. */
  function countsCharacters(listed: (name: string) => string) {
    const shown = new Map<string, string>();
    const disk = (path: string) => path.split("/").map((name) => {
      if (bytes(name) <= 255) return name;
      const held = `held-${createHash("sha256").update(name).digest("hex")}`;
      shown.set(held, listed(name));
      return held;
    }).join("/");
    const modelled = <T extends object>(ops: T) => {
      for (const [name, fn] of Object.entries(ops)) if (typeof fn === "function") (ops as Record<string, unknown>)[name] = (...args: unknown[]) => {
        const out = (fn as (...a: unknown[]) => unknown)(...args.map((arg) => (typeof arg === "string" && arg.includes("/") ? disk(arg) : arg)));
        return name === "readdir" ? (out as string[]).map((item) => shown.get(item) ?? item) : out;
      };
    };
    modelled(fsOps);
    modelled(mutOps);
    return disk;
  }
  /** The engine's sessions folder becomes a link to a folder elsewhere, as a person's dotfiles or a second disk make it. */
  const linkSessions = (fx: Fixture) => {
    const sessions = dirname(bucketOf(fx)), elsewhere = join(fx.root, "second-disk");
    renameSync(sessions, elsewhere);
    symlinkSync(elsewhere, sessions, process.platform === "win32" ? "junction" : "dir");
  };
  const same = (name: string) => name, other = (name: string) => name.normalize("NFD").toUpperCase();

  it.each([["as it was written", same, false], ["in another Unicode form and letter case", other, false], ["in a linked sessions folder", same, true]] as const)("a system that counts characters: the uncut name an earlier build left there, listed %s, is found and removed", (_how, listed, linked) => {
    const fx = fixtureOf("droid", 250, 20);
    if (linked) linkSessions(fx);
    const disk = countsCharacters(listed);
    const uncut = `${bucketOf(fx)}${SUFFIX}`;
    expect(bytes(uncut.slice(dirname(uncut).length + 1))).toBe(266);
    renameSync(bucketOf(fx), disk(uncut));
    expect(remove(fx).failed).toEqual([]);
    expect(existsSync(disk(uncut))).toBe(false);
    expect(canaryHits(fx.root, fx.canaries)).toEqual([]);
    expect(fx.checkBystanders()).toEqual([]);
  });

  it.each([["real", false], ["linked", true]] as const)("a system that counts characters: a folder whose own name is over 255 bytes goes, in a %s sessions folder", (_how, linked) => {
    const fx = fixtureOf("droid", 250, 20);
    if (linked) linkSessions(fx);
    const disk = countsCharacters(same);
    const folder = join(fx.folders[0]!, "é".repeat(11));
    const long = join(dirname(bucketOf(fx)), droidCwdKey(folder));
    expect(bytes(droidCwdKey(folder))).toBe(273);
    renameSync(bucketOf(fx), disk(long));
    expect(remove({ ...fx, folders: [folder] }).failed).toEqual([]);
    expect(existsSync(disk(long))).toBe(false);
    expect(canaryHits(fx.root, fx.canaries)).toEqual([]);
  });

  it("a name over 255 bytes on a path too long as a whole: the plan stops, it is not called absent", () => {
    const fx = fixtureOf("droid", 230);
    const long = join(fx.root, "w".repeat(120), "w".repeat(120), "threads", "t");
    const most = bytes(join(dirname(bucketOf(fx)), "x".repeat(255)));
    const real = fsOps.lstat;
    fsOps.lstat = ((path: string, ...rest: never[]) => {
      if (bytes(path) > most) throw Object.assign(new Error("ENAMETOOLONG"), { code: "ENAMETOOLONG", path });
      return (real as (...args: unknown[]) => unknown)(path, ...rest);
    }) as never;
    expect(planEngineHistory(job({ ...fx, folders: [...fx.folders, long] })).failedHomes).toEqual([key(fx)]);
  });

  it.each([["droid", false], ["droid", true], ["qwen", false], ["cursor", false]] as const)("%s: a folder name over 255 bytes that this system cannot hold does not hold up the deletion (sessions folder linked: %s)", (engine, linked) => {
    const fx = fixtureOf(engine, 230);
    if (linked) linkSessions(fx);
    const long = join(fx.root, "w".repeat(120), "w".repeat(120), "threads", "t");
    expect(bytes(nameOf(engine, long))).toBeGreaterThan(255);
    const result = remove({ ...fx, folders: [...fx.folders, long] });
    expect(result.failed).toEqual([]);
    expect(canaryHits(fx.root, fx.canaries)).toEqual([]);
    expect(fx.checkBystanders()).toEqual([]);
  });

  it("any other refusal to look, and a path too long as a whole, still stops the plan", () => {
    const fx = fixtureOf("fuigo", 245);
    const real = fsOps.lstat;
    for (const code of ["EACCES", "ENAMETOOLONG"]) {
      fsOps.lstat = ((path: string, ...rest: never[]) => {
        if (path === bucketOf(fx)) throw Object.assign(new Error(code), { code, path });
        return (real as (...args: unknown[]) => unknown)(path, ...rest);
      }) as never;
      const planned = planEngineHistory(job(fx));
      fsOps.lstat = real;
      expect(planned.failedHomes, code).toEqual([key(fx)]);
      expect(planned.plans).toEqual({});
    }
  });
});

describe("Claude Code", () => {
  const NOTICE = { what: "Claude Code's history of this conversation", where: "Claude Code's project history, filed under a name another folder shares" };
  const THEIRS = "words of another folder";
  /** The Claude fixture in a folder whose name passes 200 characters: Claude cuts it there and adds "-" and a hash of its own. */
  function cutProject() {
    // 230 characters: over Claude's 200, and still a name the fixture can make
    const rest = join(scratch, "fx-claude-XXXXXX", "data", "workspaces", "0".repeat(36), "threads", "0".repeat(36)).length + 1;
    const base = join(scratch, "c".repeat(230 - rest));
    mkdirSync(base, { recursive: true });
    const fx = buildFixture("claude", base);
    const projects = join(fx.homes[0]!.home, "projects");
    const full = fx.folders[0]!.replace(/[^a-zA-Z0-9]/g, "-");
    expect(full.length).toBeGreaterThan(200);
    const made = readdirSync(projects).filter((name) => name !== "-other");
    expect(made).toHaveLength(1);
    const project = join(projects, `${full.slice(0, 200)}-1a2b3c`);
    if (join(projects, made[0]!) !== project) renameSync(join(projects, made[0]!), project);
    return { fx, project, foreign: join(project, "foreign.jsonl"), sibling: join(projects, `${full.slice(0, 200)}-9z9z9z`) };
  }
  const theirRow = dump({ type: "user", cwd: "/somebody/elses/folder", sessionId: "sess-foreign", message: THEIRS });

  it("a project name cut at 200 characters that another folder shares: ours goes, theirs stays, and the owner is told", () => {
    const { fx, project, foreign } = cutProject();
    writeFileSync(foreign, theirRow);
    const result = remove(fx);
    expect(result.failed).toEqual([]);
    expect(result.leftovers).toContainEqual(NOTICE);
    expect(readFileSync(foreign, "utf8")).toBe(theirRow);
    expect(readdirSync(project)).toEqual(["foreign.jsonl"]);
    expect(canaryHits(fx.root, fx.canaries)).toEqual([]);
  });

  it("a folder that only starts with the same 200 characters and holds nothing of ours stays, and nothing is said about it", () => {
    const { fx, project, sibling } = cutProject();
    put(join(sibling, "foreign.jsonl"), theirRow);
    const result = remove(fx);
    expect(result.failed).toEqual([]);
    expect(result.leftovers).toEqual([]);
    expect(existsSync(project)).toBe(false);
    expect(readFileSync(join(sibling, "foreign.jsonl"), "utf8")).toBe(theirRow);
  });

  it("a session file with a long name in a shared folder: cut after its rename it is still read as a session file, and goes; theirs stays", () => {
    const { fx, project, foreign } = cutProject();
    writeFileSync(foreign, theirRow);
    const long = `${"s".repeat(240)}.jsonl`;
    renameSync(join(project, "sess-claude-1.jsonl"), join(project, long));
    const known = crash(fx);
    expect(readdirSync(project).filter((name) => name.endsWith(SUFFIX))).toHaveLength(1);
    expect(existsSync(join(project, long))).toBe(false);
    const result = remove(fx, known);
    expect(result.failed).toEqual([]);
    expect(readdirSync(project)).toEqual(["foreign.jsonl"]);
    expect(readFileSync(foreign, "utf8")).toBe(theirRow);
    expect(canaryHits(project, fx.canaries)).toEqual([]);
  });
});
