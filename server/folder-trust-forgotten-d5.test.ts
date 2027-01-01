// H261 D5 Forget of a Trust, Part A (_small/DESIGN-D5-FORGETTRUST-1026.md section 3, witness W22 and the store rules A1-A7): the
// forgotten mark lives in the store file Murage already has, lands in the same atomic write as the record removal, and is cleared
// only by an explicit card Trust. Real FolderTrustStore on a real file.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTempDirSync } from "./testing/cleanup.ts";

// Recovery (page rev5 section 6, after K8): an I/O fault in the one write that carries a given text, before the rename (the temp file
// is never written, so the store file keeps its old bytes). Every other write passes through to the real atomic write.
let failWriteHolding: string | undefined;
vi.mock("./atomic.ts", async (original) => {
  const actual = await original<typeof import("./atomic.ts")>();
  return { ...actual, writeFileAtomic: (...args: Parameters<typeof actual.writeFileAtomic>) => {
    if (failWriteHolding !== undefined && String(args[1]).includes(failWriteHolding)) throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
    return actual.writeFileAtomic(...args);
  } };
});
// the test setup already loaded the store through message-db.ts, so load it again with the fault in place
vi.resetModules();
const { FolderTrustStore } = await import("./folder-trust.ts");

const digest = (key: string) => createHash("sha256").update(key, "utf8").digest("hex");
let dir: string;
let file: string;
const onDisk = () => JSON.parse(readFileSync(file, "utf8")) as { folders: Record<string, unknown>; forgotten?: string[] };
const card = (folder: string, decision: "trust" | "reject" = "trust") => ({ decision, decidedAt: 1, source: "card", folder, consent: 2 });

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "folder-trust-forgotten-")));
  file = join(dir, "folder-trust.json");
});
afterEach(() => { failWriteHolding = undefined; chmodSync(dir, 0o700); removeTempDirSync(dir); });

/** The folder takes no new file. Windows ignores mode bits on a folder, so there an access rule says it. */
const noNewFiles = (on: boolean) => {
  if (process.platform !== "win32") return chmodSync(dir, on ? 0o500 : 0o700);
  execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), [dir, ...(on ? ["/deny", "*S-1-1-0:(WD)"] : ["/remove:d", "*S-1-1-0"])], { windowsHide: true, stdio: "pipe" });
};

describe("H261 D5 Part A: the forgotten mark in folder-trust.json", () => {
  it("A1/A2 W22: Forget of a Trust removes the record and writes the key's digest in one file; Forget of a no marks nothing", () => {
    const yes = join(dir, "yes"), no = join(dir, "no");
    writeFileSync(file, JSON.stringify({ version: 1, folders: { [yes]: card(yes), [no]: card(no, "reject") } }));
    const store = new FolderTrustStore(file);
    expect(store.forgetKey(yes)).toBe(true);
    expect(onDisk()).toMatchObject({ folders: { [no]: card(no, "reject") }, forgotten: [digest(yes)] });
    expect(onDisk().folders[yes]).toBeUndefined();
    expect(store.forgetKey(no)).toBe(true);
    expect(onDisk().forgotten).toEqual([digest(yes)]);
    expect(store.forgottenFor(yes)).toBe(true);
    expect(store.forgottenFor(no)).toBe(false);
    // the folder form of Forget marks too (the picker route)
    const picked = join(dir, "picked");
    store.remember(picked, "trust", "picker");
    expect(store.forget(picked)).toBe(true);
    expect(new FolderTrustStore(file).forgottenFor(picked)).toBe(true);
  });

  it.each(["directory", "mark"] as const)("W22 (%s fault): a write that fails before the rename leaves the old record and no mark", (fault) => {
    const yes = join(dir, "yes");
    writeFileSync(file, JSON.stringify({ version: 1, folders: { [yes]: card(yes) } }));
    const store = new FolderTrustStore(file);
    if (fault === "directory") noNewFiles(true);
    else failWriteHolding = digest(yes);
    try { expect(() => store.forgetKey(yes)).toThrow(); }
    finally { if (fault === "directory") noNewFiles(false); }
    const reloaded = new FolderTrustStore(file);
    expect(reloaded.decision(yes)).toBe("trust");
    expect(reloaded.forgottenFor(yes)).toBe(false);
    expect(store.forgottenFor(yes)).toBe(false);
  });

  it("A3/A3b: only a card Trust clears the mark; auto, picker and upgrade save no Trust for a marked key, a no is saved", () => {
    const key = join(dir, "k");
    writeFileSync(file, JSON.stringify({ version: 1, folders: { [key]: card(key) } }));
    const store = new FolderTrustStore(file);
    store.forgetKey(key);
    for (const source of ["auto", "picker", "upgrade"] as const) {
      expect(store.remember(key, "trust", source, { key, consent: 2 })).toBe(key);
      expect(store.decision(key)).toBeUndefined();
    }
    expect(store.seedOnce([key], "1.0.26")).toBe(0);
    expect(store.decision(key)).toBeUndefined();
    expect(store.forgottenFor(key)).toBe(true);
    store.remember(key, "reject", "card", { key, consent: 2 });
    expect(store.decision(key)).toBe("reject");
    store.forgetKey(key);
    expect(store.forgottenFor(key), "forgetting the no leaves the mark").toBe(true);
    store.remember(key, "trust", "card", { key, consent: 2 });
    expect(store.forgottenFor(key)).toBe(false);
    expect(onDisk().forgotten).toEqual([]);
    expect(store.decision(key)).toBe("trust");
  });

  it("A4: setting or clearing a mark changes the snapshot revision", () => {
    const key = join(dir, "k");
    writeFileSync(file, JSON.stringify({ version: 1, folders: { [key]: card(key) } }));
    const store = new FolderTrustStore(file);
    const before = store.snapshot().revision;
    store.forgetKey(key);
    const marked = store.snapshot().revision;
    expect(marked).not.toBe(before);
    expect(new FolderTrustStore(file).snapshot().revision).toBe(marked);
  });

  it("A6: an unreadable store counts every folder as forgotten", () => {
    writeFileSync(file, JSON.stringify({ version: 1, folders: [] }));
    expect(new FolderTrustStore(file).forgottenFor(join(dir, "any"))).toBe(true);
  });

  it("A7: the 1.0.25 import marks sent keys with no Trust now, never a key still trusted, and stamps the field once", () => {
    const k1 = join(dir, "k1"), k3 = join(dir, "k3");
    writeFileSync(file, JSON.stringify({ version: 1, folders: { [k3]: card(k3) } }));
    const store = new FolderTrustStore(file);
    expect(store.importForgottenOnce([digest(k1), digest(k3), "not-a-digest"])).toBe(1);
    expect(onDisk().forgotten).toEqual([digest(k1)]);
    expect(store.forgottenFor(k1)).toBe(true);
    expect(store.forgottenFor(k3)).toBe(false);
    expect(new FolderTrustStore(file).importForgottenOnce([digest(join(dir, "later"))])).toBe(-1);
    const empty = join(dir, "empty.json");
    writeFileSync(empty, JSON.stringify({ version: 1, folders: {} }));
    expect(new FolderTrustStore(empty).importForgottenOnce([])).toBe(0);
    expect(JSON.parse(readFileSync(empty, "utf8")).forgotten).toEqual([]);
  });

  // Page rev5 section 6 recovery, on a copy of K5 (the picker record removed by Forget, the seed stamp kept, no `forgotten` field): the
  // import write fails before the rename. The failure reaches bootStep (read-only-start.ts:196-203), which stops the start (or, on low
  // disk, makes it read-only, where every write route is refused, index.ts:35975, and routines do not start, :49361), so no turn launches
  // trusted. The old file is unchanged, and the next writable boot imports again and marks the key. M-STAMP-FIRST (the empty stamp
  // committed before the marks) and SWALLOW-IMPORT (the failure not passed to the boot) must fail here.
  it("A7 recovery: an import write that fails before the rename leaves the 1.0.25 file unchanged, reaches the boot, and the next boot retries", () => {
    const picked = join(dir, "k5-lane");
    writeFileSync(file, JSON.stringify({ version: 1, folders: {}, seededFrom: "1.0.20" }));
    const k5 = readFileSync(file);
    failWriteHolding = digest(picked);
    const boot1 = new FolderTrustStore(file);
    expect(() => boot1.importForgottenOnce([digest(picked)]), "the failed import write reaches the boot step").toThrow(/EIO/);
    const afterFailure = readFileSync(file);
    failWriteHolding = undefined;
    const boot2 = new FolderTrustStore(file);
    expect(boot2.importForgottenOnce([digest(picked)]), "the next writable boot imports again").toBe(1);
    expect(boot2.forgottenFor(picked), "the retry marks the forgotten pick").toBe(true);
    expect(onDisk().forgotten).toEqual([digest(picked)]);
    expect(afterFailure.equals(k5), "the failed write left the 1.0.25 file unchanged").toBe(true);
  });

  it("W22: 1000 marks load and look up", () => {
    const keys = Array.from({ length: 1000 }, (_, i) => join(dir, `k${i}`));
    writeFileSync(file, JSON.stringify({ version: 1, folders: {}, forgotten: keys.map(digest) }));
    const store = new FolderTrustStore(file);
    expect(keys.every(key => store.forgottenFor(key))).toBe(true);
    expect(store.forgottenFor(join(dir, "other"))).toBe(false);
  });
});
