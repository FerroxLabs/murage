// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SP07: Files pane writes through the real write route (POST /api/workspace-files/write). A project folder on
// exFAT/FAT or a share without hard links answers link() with EPERM/ENOTSUP, so "new file" failed every time; a save over an
// existing file failed on one short Windows lock (EBUSY from an antivirus or indexer). The OS answers are the only thing
// replaced: node:fs link/rename refuse exactly as those drives do, everything else is the real file system.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports, createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { linkMoves } from "./link-removal.ts";
import { initializeArtifacts } from "./artifacts.ts";
import { ProjectFolderLeases } from "./project-folder-leases.ts";
import { WORKSPACE_SAVE_TEMP_PREFIX, readWorkspaceFile, workspaceFilesRoute, type WorkspaceFilesDeps } from "./workspace-files.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const os = vi.hoisted(() => ({ linkRefusal: null as string | null, busyRenames: 0, busyTarget: "", renames: 0, whileLocked: null as (() => void) | null }));
// rename: patched on node:fs itself and synced into every module's live binding (server/atomic.ts is loaded by the setup
// files, before a vi.mock of this file could reach it)
const fsModule = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
const realRename = fsModule.renameSync;
fsModule.renameSync = (from, to) => {
  if (!os.busyTarget || !String(to).endsWith(os.busyTarget)) return realRename(from, to);
  os.renames += 1;
  if (os.busyRenames > 0) { os.busyRenames -= 1; os.whileLocked?.(); throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" }); }
  return realRename(from, to);
};
syncBuiltinESMExports();
afterAll(() => { fsModule.renameSync = realRename; syncBuiltinESMExports(); });
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const refuse = (code: string) => Object.assign(new Error(`${code}: operation refused by the drive`), { code });
  const linkSync: typeof real.linkSync = (from, to) => { if (os.linkRefusal) throw refuse(os.linkRefusal); return real.linkSync(from, to); };
  // rename goes to node:fs itself (patched below), so a module importing it directly and one that went through atomic.ts meet the same lock
  const cjs = (await import("node:module")).createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const renameSync: typeof real.renameSync = (from, to) => cjs.renameSync(from, to);
  return { ...real, linkSync, renameSync, default: { ...real, linkSync, renameSync } };
});

const roots: string[] = [];
const databases: DatabaseSync[] = [];
afterEach(() => {
  os.linkRefusal = null; os.busyRenames = 0; os.busyTarget = ""; os.renames = 0; os.whileLocked = null;
  vi.unstubAllGlobals();
  for (const db of databases.splice(0)) db.close();
  for (const root of roots.splice(0)) removeTempDirSync(root);
});

function fixture(mount?: string) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-workspace-nolink-"))); roots.push(base);
  const dataDir = join(base, "data"), taskRoot = mount ? mkdtempSync(join(mount, "murage-copy-")) : join(dataDir, "workspaces", "bot", "threads", "thread");
  if (mount) roots.push(taskRoot);
  else mkdirSync(taskRoot, { recursive: true });
  const task = { threadId: "thread", cwd: taskRoot, resumeCursors: {} };
  const bot = { id: "bot", name: "Research bot", threadId: "thread", resumeCursors: {}, tasks: [task] };
  const db = new DatabaseSync(join(base, "messages.db")); initializeArtifacts(db); databases.push(db);
  const deps: WorkspaceFilesDeps = {
    dataDir, database: () => db, store: { bots: [bot], groups: [] } as never,
    artifactScopes: () => bot.tasks.map(item => ({ botId: bot.id, botName: bot.name, threadId: item.threadId, workspaceRoot: item.cwd })),
    projectFolders: new ProjectFolderLeases(),
  };
  const scope = { botId: "bot", threadId: "thread" };
  const write = (body: Record<string, unknown>) => {
    const url = new URL("http://127.0.0.1/api/workspace-files/write");
    return workspaceFilesRoute({ method: "POST", path: url.pathname, url, headers: {}, desktop: true, readBody: async () => ({ scope, requestId: "r", bom: false, ...body }) }, deps);
  };
  const leftovers = () => readdirSync(taskRoot).filter(name => name.startsWith(WORKSPACE_SAVE_TEMP_PREFIX));
  return { deps, scope, taskRoot, write, leftovers };
}

describe("SP07 Files pane on a drive without hard links, and a short Windows lock", () => {
  it("Save a copy publishes on exFAT without either atomic operation", async () => {
    const mount = process.env.MURAGE_TEST_EXFAT;
    const f = fixture(mount);
    const move = vi.spyOn(linkMoves, "moveNoReplace");
    if (!mount) {
      os.linkRefusal = "ENOTSUP";
      move.mockReturnValue("unsupported");
    }
    try {
      const copy = { relativePath: "copy.md", baseRevision: null, content: "# Copy\n" };
      const answer = await f.write(copy);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(move).toHaveReturnedWith("unsupported");
      expect((await f.write({ ...copy, content: "other" })).body).toMatchObject({ code: "already-exists" });
      expect(readFileSync(join(f.taskRoot, "copy.md"), "utf8")).toBe(copy.content);
      expect(f.leftovers()).toEqual([]);
    } finally { move.mockRestore(); }
  });

  it("Save a copy keeps a competing file created at the final move", async () => {
    os.linkRefusal = "ENOTSUP";
    const f = fixture(), destination = join(f.taskRoot, "new.md");
    const compete = () => {
      fsModule.rmSync(destination, { force: true });
      writeFileSync(destination, "theirs", { flag: "wx" });
    };
    const rename = fsModule.renameSync, move = linkMoves.moveNoReplace;
    const oldMove = vi.spyOn(fsModule, "renameSync").mockImplementation((from, to) => { if (to === destination) compete(); rename(from, to); });
    const newMove = vi.spyOn(linkMoves, "moveNoReplace").mockImplementation((from, to) => { if (to === destination) compete(); return move(from, to); });
    try {
      const answer = await f.write({ relativePath: "new.md", baseRevision: null, content: "ours" });
      expect(fsModule.existsSync(destination) && readFileSync(destination, "utf8")).toBe("theirs");
      expect(answer.body).toMatchObject({ code: "already-exists" });
      expect(f.leftovers()).toEqual([]);
    } finally { oldMove.mockRestore(); newMove.mockRestore(); }
  });

  it.each(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EISDIR", "UNKNOWN"])(
    "creates a new file where link() is refused as on exFAT/FAT or a share (%s)", async (code) => {
      os.linkRefusal = code;
      const f = fixture();
      const answer = await f.write({ relativePath: "new.md", baseRevision: null, content: "# New\n" });
      expect(answer.status, `${code} ${JSON.stringify(answer.body)}`).toBe(200);
      expect(readFileSync(join(f.taskRoot, "new.md"), "utf8")).toBe("# New\n");
      expect(f.leftovers()).toEqual([]);
      // never over an existing file
      const again = await f.write({ relativePath: "new.md", baseRevision: null, content: "# Other\n" });
      expect(again.body).toMatchObject({ code: "already-exists" });
      expect(readFileSync(join(f.taskRoot, "new.md"), "utf8")).toBe("# New\n");
    });

  it("saves over a file on Windows when the first rename meets a short lock (EBUSY)", async () => {
    const f = fixture();
    expect((await f.write({ relativePath: "a.md", baseRevision: null, content: "# Old\n" })).status).toBe(200);
    const opened = readWorkspaceFile(f.deps, { scope: f.scope, relativePath: "a.md" });
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      os.busyRenames = 1; os.busyTarget = sep + "a.md"; os.renames = 0;
      const answer = await f.write({ relativePath: "a.md", baseRevision: opened.revision, content: "# New\n" });
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    } finally { Object.defineProperty(process, "platform", platform); }
    expect(os.renames).toBe(2);
    expect(readFileSync(join(f.taskRoot, "a.md"), "utf8")).toBe("# New\n");
    expect(f.leftovers()).toEqual([]);
  });
  // ASTRA b869a92c49 High: the lock is often another program saving the same file. The retry must not replace that edit.
  it("on Windows, an edit saved while the file was locked is kept: the retried save refuses as a conflict", async () => {
    const f = fixture();
    expect((await f.write({ relativePath: "a.md", baseRevision: null, content: "# Old\n" })).status).toBe(200);
    const opened = readWorkspaceFile(f.deps, { scope: f.scope, relativePath: "a.md" });
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    let answer: Awaited<ReturnType<typeof f.write>>;
    try {
      os.busyRenames = 1; os.busyTarget = sep + "a.md"; os.renames = 0;
      os.whileLocked = () => writeFileSync(join(f.taskRoot, "a.md"), "# Editor\n");
      answer = await f.write({ relativePath: "a.md", baseRevision: opened.revision, content: "# New\n" });
    } finally { Object.defineProperty(process, "platform", platform); }
    expect(readFileSync(join(f.taskRoot, "a.md"), "utf8"), "the other program's edit is kept").toBe("# Editor\n");
    expect(answer.body, JSON.stringify(answer.body)).toMatchObject({ code: "revision-conflict" });
    expect(f.leftovers()).toEqual([]);
  });
});
