import { createRequire, syncBuiltinESMExports } from "node:module";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { flushWindowsFolder, renameWithRetry, syncParentDirectoryStatus, writeFileAtomic } from "./atomic.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

// The builtin module object itself: replacing renameSync here and re-syncing
// the ESM facade is what atomic.ts's named import observes (the same technique
// server/testing/safe-wipe.mjs uses for its guard).
const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");

describe("writeFileAtomic", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "murage-atomic-"));
  });
  afterEach(() => {
    removeTempDirSync(dir);
  });

  it("writes the file", () => {
    const p = join(dir, "x.json");
    writeFileAtomic(p, '{"a":1}');
    expect(readFileSync(p, "utf8")).toBe('{"a":1}');
  });

  it("replaces existing contents in full", () => {
    const p = join(dir, "x.json");
    writeFileAtomic(p, "old-and-longer");
    writeFileAtomic(p, "new");
    expect(readFileSync(p, "utf8")).toBe("new");
  });

  it("leaves no temp files behind", () => {
    const p = join(dir, "x.json");
    writeFileAtomic(p, "a");
    writeFileAtomic(p, "b");
    expect(readdirSync(dir)).toEqual(["x.json"]);
  });

  it("preserves unicode across the write", () => {
    const p = join(dir, "u.json");
    const s = JSON.stringify({ msg: "café — 日本語 — 🚀" });
    writeFileAtomic(p, s);
    expect(readFileSync(p, "utf8")).toBe(s);
    expect(existsSync(p)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("applies the requested mode when replacing a file", () => {
    const p = join(dir, "secret.json");
    writeFileAtomic(p, "old");
    chmodSync(p, 0o644);

    writeFileAtomic(p, "new", { mode: 0o600 });

    expect(statSync(p).mode & 0o777).toBe(0o600);
  });

  it("cleans up the temporary file when replacement fails", () => {
    const p = join(dir, "target");
    mkdirSync(p);
    expect(() => writeFileAtomic(p, "cannot replace a directory")).toThrow();
    expect(readdirSync(dir)).toEqual(["target"]);
  });
});

describe("renameWithRetry", () => {
  const refusing = (times: number, code: string) => {
    let calls = 0;
    return {
      get calls() {
        return calls;
      },
      rename: () => {
        calls += 1;
        if (calls <= times) throw Object.assign(new Error(`${code}: simulated`), { code });
      },
    };
  };

  it("survives a transient Windows EPERM instead of failing the save", () => {
    const stub = refusing(3, "EPERM");
    const slept: number[] = [];
    expect(() => renameWithRetry("a.tmp", "a", stub.rename, "win32", (ms) => slept.push(ms))).not.toThrow();
    expect(stub.calls).toBe(4);
    expect(slept).toEqual([5, 10, 20]);
  });

  it("retries EACCES and EBUSY the same way on Windows", () => {
    for (const code of ["EACCES", "EBUSY"]) {
      const stub = refusing(1, code);
      expect(() => renameWithRetry("a.tmp", "a", stub.rename, "win32", () => {})).not.toThrow();
      expect(stub.calls).toBe(2);
    }
  });

  it("gives up after a bounded schedule and surfaces the original error", () => {
    const stub = refusing(Number.MAX_SAFE_INTEGER, "EPERM");
    const slept: number[] = [];
    expect(() => renameWithRetry("a.tmp", "a", stub.rename, "win32", (ms) => slept.push(ms))).toThrow(/EPERM: simulated/);
    expect(stub.calls).toBe(6);
    expect(slept).toEqual([5, 10, 20, 40, 80]);
  });

  it("does not retry an error that will never clear", () => {
    for (const code of ["ENOENT", "EXDEV", "EISDIR"]) {
      const stub = refusing(Number.MAX_SAFE_INTEGER, code);
      const sleep = vi.fn();
      expect(() => renameWithRetry("a.tmp", "a", stub.rename, "win32", sleep)).toThrow(new RegExp(code));
      expect(stub.calls).toBe(1);
      expect(sleep).not.toHaveBeenCalled();
    }
    const uncoded = vi.fn(() => {
      throw new Error("no code");
    });
    expect(() => renameWithRetry("a.tmp", "a", uncoded, "win32", () => {})).toThrow("no code");
    expect(uncoded).toHaveBeenCalledTimes(1);
  });

  it("never pauses off Windows, where these codes are real permission errors", () => {
    for (const platform of ["darwin", "linux"] as const) {
      for (const code of ["EPERM", "EACCES", "EBUSY"]) {
        const stub = refusing(1, code);
        const sleep = vi.fn();
        expect(() => renameWithRetry("a.tmp", "a", stub.rename, platform, sleep)).toThrow(new RegExp(code));
        expect(stub.calls).toBe(1);
        expect(sleep).not.toHaveBeenCalled();
      }
    }
  });
});

it("a checked rename owns one bounded retry schedule even on native Windows", () => {
  const dir = mkdtempSync(join(tmpdir(), "murage-atomic-checked-"));
  const failure = Object.assign(new Error("locked"), { code: "EPERM" });
  let attempts = 0;
  try {
    expect(() => writeFileAtomic(join(dir, "state"), "new", { platform: "win32", renameHandlesRetry: true,
      rename: (from, to) => renameWithRetry(from, to, () => { attempts++; throw failure; }, "win32", () => {}),
    })).toThrow(failure);
    expect(attempts).toBe(6);
    expect(readdirSync(dir)).toEqual([]);
  } finally { removeTempDirSync(dir); }
});

describe("writeFileAtomic when the replacement is refused", () => {
  let dir: string;
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const realRename = fs.renameSync;
  const asPlatform = (value: NodeJS.Platform) => Object.defineProperty(process, "platform", { ...platform, value });
  const withRename = (rename: typeof fs.renameSync) => {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "murage-atomic-refused-"));
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    withRename(realRename);
    removeTempDirSync(dir);
  });

  it.skipIf(process.platform === "win32")(
    "keeps the old bytes, removes its temp file and keeps the sensitive mode when Windows never releases the target",
    () => {
      const p = join(dir, "secret.json");
      writeFileAtomic(p, "old", { mode: 0o600 });
      const refused = vi.fn(() => {
        throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      });
      withRename(refused);
      asPlatform("win32");
      expect(() => writeFileAtomic(p, "new", { mode: 0o600 })).toThrow(/EPERM/);
      Object.defineProperty(process, "platform", platform);
      withRename(realRename);
      expect(refused).toHaveBeenCalledTimes(6);
      expect(readFileSync(p, "utf8")).toBe("old");
      expect(readdirSync(dir)).toEqual(["secret.json"]);
      expect(statSync(p).mode & 0o777).toBe(0o600);

      // The same refusal off Windows is reported at once, not waited out.
      withRename(refused);
      refused.mockClear();
      asPlatform("darwin");
      expect(() => writeFileAtomic(p, "new", { mode: 0o600 })).toThrow(/EPERM/);
      expect(refused).toHaveBeenCalledTimes(1);
      withRename(realRename);
      expect(readFileSync(p, "utf8")).toBe("old");
      expect(readdirSync(dir)).toEqual(["secret.json"]);

      // A refusal that clears inside the schedule lands the new bytes.
      let refusals = 2;
      const clearing = vi.fn((from: import("node:fs").PathLike, to: import("node:fs").PathLike) => {
        if (refusals-- > 0) throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" });
        realRename(from, to);
      });
      withRename(clearing);
      asPlatform("win32");
      writeFileAtomic(p, "new", { mode: 0o600 });
      Object.defineProperty(process, "platform", platform);
      withRename(realRename);
      expect(clearing).toHaveBeenCalledTimes(3);
      expect(readFileSync(p, "utf8")).toBe("new");
      expect(readdirSync(dir)).toEqual(["secret.json"]);
      expect(statSync(p).mode & 0o777).toBe(0o600);
    },
  );
});

// syncDir (MurageMain #6 ruling): an opt-in parent-directory fsync after the rename. The default
// path must stay exactly as it was: one open (the temp file), one fsync (that file), no directory.
describe("writeFileAtomic directory sync", () => {
  let dir: string;
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const real = { openSync: fs.openSync, fsyncSync: fs.fsyncSync, closeSync: fs.closeSync };
  let calls: string[] = [];
  let fsyncError: string | undefined;
  const install = () => {
    const opened = new Map<number, string>();
    fs.openSync = ((path: import("node:fs").PathLike, ...rest: unknown[]) => {
      const fd = (real.openSync as (...args: unknown[]) => number)(path, ...rest);
      opened.set(fd, String(path));
      calls.push(`open ${String(path) === dir ? "<dir>" : String(path).startsWith(join(dir, "x.json.")) ? "<tmp>" : String(path)}`);
      return fd;
    }) as typeof fs.openSync;
    fs.fsyncSync = ((fd: number) => {
      const path = opened.get(fd);
      calls.push(`fsync ${path === dir ? "<dir>" : "<tmp>"}`);
      if (path === dir && fsyncError) throw Object.assign(new Error(`${fsyncError}: simulated`), { code: fsyncError });
      real.fsyncSync(fd);
    }) as typeof fs.fsyncSync;
    syncBuiltinESMExports();
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "murage-atomic-dirsync-"));
    calls = []; fsyncError = undefined;
    install();
  });
  afterEach(() => {
    Object.assign(fs, real);
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", platform);
    removeTempDirSync(dir);
  });

  it("leaves the default path unchanged: no directory is opened or synced", () => {
    const p = join(dir, "x.json");
    writeFileAtomic(p, "a");
    writeFileAtomic(p, "b", { mode: 0o600 });
    writeFileAtomic(p, "c", { syncDir: false });
    expect(calls).toEqual(["open <tmp>", "fsync <tmp>", "open <tmp>", "fsync <tmp>", "open <tmp>", "fsync <tmp>"]);
    expect(readFileSync(p, "utf8")).toBe("c");
  });

  it.skipIf(process.platform === "win32")("with syncDir, fsyncs the parent directory after the rename", () => {
    const p = join(dir, "x.json");
    writeFileAtomic(p, "a", { syncDir: true });
    expect(calls).toEqual(["open <tmp>", "fsync <tmp>", `open <dir>`, "fsync <dir>"]);
    expect(readFileSync(p, "utf8")).toBe("a");
  });

  it("skips the directory sync on Windows and where the filesystem refuses it, and throws an I/O failure", () => {
    const p = join(dir, "x.json");
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    writeFileAtomic(p, "a", { syncDir: true });
    Object.defineProperty(process, "platform", platform);
    expect(calls).toEqual(["open <tmp>", "fsync <tmp>"]);
    if (process.platform === "win32") return;
    calls = []; fsyncError = "EINVAL";
    writeFileAtomic(p, "b", { syncDir: true });
    expect(calls).toEqual(["open <tmp>", "fsync <tmp>", "open <dir>", "fsync <dir>"]);
    fsyncError = "EIO";
    expect(() => writeFileAtomic(p, "c", { syncDir: true })).toThrow(/EIO/);
    // The file itself is already in place: a failed directory sync never removes it.
    expect(readFileSync(p, "utf8")).toBe("c");
    expect(readdirSync(dir)).toEqual(["x.json"]);
  });
});

describe("the Windows folder flush of a saved skill change", () => {
  const folder = () => mkdtempSync(join(tmpdir(), "murage-folder-flush-"));
  const addon = (over: Record<string, unknown> = {}) => {
    const calls: unknown[] = [], handle = {};
    return { calls, native: { openFile: (path: string, kind: number) => { calls.push([path, kind]); return handle; }, handleSync: () => { calls.push("sync"); }, handleClose: () => { calls.push("close"); }, ...over } as never };
  };
  it("is asked for by name: without it Windows still answers unsupported", () => {
    const dir = folder();
    try {
      expect(syncParentDirectoryStatus(join(dir, "queue.json"), "win32")).toBe("unsupported");
      expect(syncParentDirectoryStatus(join(dir, "queue.json"), "win32", path => path === dir)).toBe("synced");
      expect(syncParentDirectoryStatus(join(dir, "queue.json"), "win32", () => false)).toBe("unsupported");
    } finally { removeTempDirSync(dir); }
  });
  it("counts only a flush that was done, and always closes the folder", () => {
    const done = addon();
    expect(flushWindowsFolder("C:\\fixture", done.native)).toBe(true);
    expect(done.calls).toEqual([["C:\\fixture", 4], "sync", "close"]);
    expect(flushWindowsFolder("C:\\fixture", null)).toBe(false);
    expect(flushWindowsFolder("C:\\fixture", addon({ handleSync: undefined }).native)).toBe(false);
    const held = addon({ openFile: () => null });
    expect(flushWindowsFolder("C:\\fixture", held.native)).toBe(false);
    expect(held.calls).toEqual([]);
    const failed = addon({ handleSync: () => { throw Object.assign(new Error("fixture"), { code: "EIO" }); } });
    expect(() => flushWindowsFolder("C:\\fixture", failed.native)).toThrow("fixture");
    expect(failed.calls.at(-1)).toBe("close");
  });
  it.runIf(process.platform === "win32")("flushes a real folder on Windows", () => {
    const dir = folder();
    try { expect(flushWindowsFolder(dir)).toBe(true); expect(syncParentDirectoryStatus(join(dir, "queue.json"), "win32", flushWindowsFolder)).toBe("synced"); }
    finally { removeTempDirSync(dir); }
  });
});
