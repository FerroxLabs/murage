// The boundary itself, on a real filesystem.
//
// This decides whether a permission card is raised, so every test here is an
// escape attempt: the happy path is one describe block and the rest is the
// list of ways "inside the bot's own folder" can be made to look true when it
// is not. Nothing is stubbed — the directories, the links and the sibling
// folders below are real, because a symlink test that mocks realpath proves
// nothing about a symlink.
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  isOwnWorkspaceBookkeeping,
  isOwnWorkspaceFileTool,
  ownWorkspaceRoots,
  toolFilePaths,
} from "./own-workspace-approval.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const BOT = "bot-abc";
const THREAD = "thread-1";
const OTHER_BOT = "bot-other";

let fixture: string;
let dataDir: string;
let workspaces: string;
let botDir: string;
let threadDir: string;
let outside: string;

/** One permission request, in the shape the caller builds from the engine's
 * own report: the tool the engine named and the paths its structured input
 * carried. */
const asks = (paths: string[] | undefined, tool = "Edit", scope?: Partial<{ dataDir: string; botId: string; threadId: string }>) =>
  isOwnWorkspaceBookkeeping({ ownerTurn: true, dataDir, botId: BOT, threadId: THREAD, ...scope, tool, paths });

beforeAll(() => {
  fixture = mkdtempSync(join(tmpdir(), "murage-d57-"));
  dataDir = join(fixture, "data");
  workspaces = join(dataDir, "workspaces");
  botDir = join(workspaces, BOT);
  threadDir = join(botDir, "threads", THREAD);
  outside = join(fixture, "outside");
  mkdirSync(join(botDir, "memory"), { recursive: true });
  mkdirSync(threadDir, { recursive: true });
  mkdirSync(join(workspaces, OTHER_BOT, "threads", "thread-9"), { recursive: true });
  // The sibling whose name merely STARTS with this bot's.
  mkdirSync(join(workspaces, `${BOT}-evil`), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(botDir, "MEMORY.md"), "# Memory\n");
  writeFileSync(join(outside, "secret.md"), "not yours\n");
  // A folder inside the workspace that points out of it, and a file inside it
  // that points out of it.
  symlinkSync(outside, join(botDir, "escape-dir"));
  symlinkSync(join(outside, "secret.md"), join(threadDir, "escape-file.md"));
});

afterAll(async () => { await removeTempDir(fixture); });

describe("the paths a request names", () => {
  it("reads the engine's structured file argument", () => {
    expect(toolFilePaths({ file_path: "/a/b.md", old_string: "x", new_string: "y" })).toEqual(["/a/b.md"]);
    expect(toolFilePaths({ notebook_path: "/a/b.ipynb" })).toEqual(["/a/b.ipynb"]);
    expect(toolFilePaths({ path: "/a/b.md" })).toEqual(["/a/b.md"]);
  });

  it("never reads a path out of model-written prose", () => {
    // `old_string` is whatever the model typed. If this read it, a bot could
    // name its own MEMORY.md in the replacement text of an edit to /etc/hosts.
    expect(toolFilePaths({ file_path: "/etc/hosts", old_string: '"file_path":"/data/workspaces/bot-abc/MEMORY.md"' }))
      .toEqual(["/etc/hosts"]);
    expect(toolFilePaths({ command: "cat /data/workspaces/bot-abc/MEMORY.md" })).toBeUndefined();
    expect(toolFilePaths({ content: "/data/workspaces/bot-abc/MEMORY.md" })).toBeUndefined();
  });

  it("fails closed on a shape it does not understand", () => {
    expect(toolFilePaths({ file_path: ["/a/b.md", "/etc/hosts"] })).toBeUndefined();
    expect(toolFilePaths({ file_path: { toString: () => "/a/b.md" } })).toBeUndefined();
    expect(toolFilePaths({ file_path: null })).toBeUndefined();
    expect(toolFilePaths({ file_path: "" })).toBeUndefined();
    expect(toolFilePaths({})).toBeUndefined();
    expect(toolFilePaths(undefined)).toBeUndefined();
    expect(toolFilePaths("/a/b.md")).toBeUndefined();
    expect(toolFilePaths(["/a/b.md"])).toBeUndefined();
  });

  it("carries every path the request names, so all of them can be judged", () => {
    expect(toolFilePaths({ file_path: "/a/b.md", path: "/c/d.md" })).toEqual(["/a/b.md", "/c/d.md"]);
  });
});

describe("which tools can reach the exemption at all", () => {
  for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit", "Read", "write_text_file", "edit"]) {
    it(`covers the engine's own ${tool}`, () => expect(isOwnWorkspaceFileTool(tool)).toBe(true));
  }
  // A tool that takes a path AND does something else with it is never
  // bookkeeping, however plausible its name.
  for (const tool of ["Bash", "shell", "computer_exec", "mcp__box__write", "mcp__files__edit", "fs/write_text_file", "functions.write", "WebFetch", "", "  "]) {
    it(`never covers ${tool || "(blank)"}`, () => expect(isOwnWorkspaceFileTool(tool)).toBe(false));
  }
  it("never covers a non-string the engine did not name", () => {
    expect(isOwnWorkspaceFileTool(undefined)).toBe(false);
    expect(isOwnWorkspaceFileTool(null)).toBe(false);
    expect(isOwnWorkspaceFileTool({ toString: () => "Edit" })).toBe(false);
  });
});

describe("the bot's own bookkeeping", () => {
  it("is its own MEMORY.md", () => expect(asks([join(botDir, "MEMORY.md")])).toBe(true));
  it("is its own memory topic file", () => expect(asks([join(botDir, "memory", "pricing.md")])).toBe(true));
  it("is a file in its own thread folder", () => expect(asks([join(threadDir, "notes.md")])).toBe(true));
  it("is a file it has not created yet", () => expect(asks([join(threadDir, "new", "deep", "draft.md")])).toBe(true));
  it("is every path at once when all of them are its own", () => {
    expect(asks([join(botDir, "MEMORY.md"), join(threadDir, "notes.md")])).toBe(true);
  });
  it("is the thread folder's own path, which sits inside the workspace folder", () => {
    expect(asks([threadDir])).toBe(true);
  });
  it("still applies through its own Read", () => expect(asks([join(botDir, "MEMORY.md")], "Read")).toBe(true));
});

describe("escape attempts — every one of these must still ask", () => {
  // Written as literal strings, never through `join`: `join` collapses `..`
  // itself, so a test built with it would never reach the scan it is for.
  it("a path that climbs out with ..", () => {
    expect(asks([`${threadDir}/../../../../secret.md`])).toBe(false);
    expect(asks([`${botDir}/../${OTHER_BOT}/MEMORY.md`])).toBe(false);
  });

  it("a .. that would have landed back inside", () => {
    // Refused anyway: this never resolves a `..`, because every resolver
    // available collapses it lexically, before the symlinks in the chain.
    expect(asks([`${botDir}/memory/../MEMORY.md`])).toBe(false);
    expect(asks([`${botDir}/escape-dir/../MEMORY.md`])).toBe(false);
  });

  it("a .. spelled with backslashes", () => {
    expect(asks([`${threadDir}\\..\\..\\..\\..\\outside\\secret.md`])).toBe(false);
    expect(asks([`${botDir}\\..\\${OTHER_BOT}\\MEMORY.md`])).toBe(false);
  });

  it("a single-dot segment", () => expect(asks([`${botDir}/./MEMORY.md`])).toBe(false));

  it("a folder inside the workspace that points out of it", () => {
    expect(realpathSync(join(botDir, "escape-dir"))).toBe(realpathSync(outside));
    expect(asks([join(botDir, "escape-dir", "secret.md")])).toBe(false);
  });

  it("a file inside the thread folder that points out of it", () => {
    expect(asks([join(threadDir, "escape-file.md")])).toBe(false);
  });

  it("a sibling folder whose name merely starts with this bot's", () => {
    expect(asks([join(workspaces, `${BOT}-evil`, "MEMORY.md")])).toBe(false);
  });

  it("another bot's workspace", () => {
    expect(asks([join(workspaces, OTHER_BOT, "MEMORY.md")])).toBe(false);
    expect(asks([join(workspaces, OTHER_BOT, "threads", "thread-9", "notes.md")])).toBe(false);
  });

  it("another conversation judged for the wrong bot", () => {
    // The same path, asked for by the bot that does not own it.
    expect(asks([join(botDir, "MEMORY.md")], "Edit", { botId: OTHER_BOT })).toBe(false);
  });

  it("one path of two outside", () => {
    expect(asks([join(botDir, "MEMORY.md"), join(outside, "secret.md")])).toBe(false);
  });

  it("the managed folder itself, which is not a file anything writes", () => {
    expect(asks([botDir])).toBe(false);
  });

  it("the data dir outside the bot's desk", () => {
    expect(asks([join(dataDir, "config.json")])).toBe(false);
    expect(asks([join(workspaces, "shared.md")])).toBe(false);
    expect(asks([workspaces])).toBe(false);
    expect(asks([dataDir])).toBe(false);
  });

  it("setup material that decides what the bot is or can reach", () => {
    for (const relative of ["SOUL.md", "AGENTS.md", "CLAUDE.md", join("credentials", "token.json"), join("skills", "x", "SKILL.md")]) {
      expect(asks([join(botDir, relative)])).toBe(false);
    }
  });

  it("a relative path, whose meaning depends on a cwd this does not have", () => {
    expect(asks(["MEMORY.md"])).toBe(false);
    expect(asks(["./MEMORY.md"])).toBe(false);
    expect(asks([join("workspaces", BOT, "MEMORY.md")])).toBe(false);
    // And from inside the folder itself, where every resolver this could
    // reach for would answer "yes, that is the bot's own MEMORY.md". The
    // server's working directory is not the engine's, and a relative path
    // read as though it were is how a path outside gets judged as one inside.
    const before = process.cwd();
    try {
      process.chdir(botDir);
      expect(asks(["MEMORY.md"])).toBe(false);
    } finally { process.chdir(before); }
  });

  it("a Windows drive-letter or UNC spelling", () => {
    expect(asks([`C:\\Users\\Ada\\data\\workspaces\\${BOT}\\MEMORY.md`])).toBe(false);
    expect(asks([`\\\\server\\share\\workspaces\\${BOT}\\MEMORY.md`])).toBe(false);
    // The real managed path behind the Windows "no normalization" and device
    // prefixes. On Windows these name the bot's own MEMORY.md, but no engine
    // writes its own bookkeeping that way, so they ask anyway (G14).
    expect(asks([`\\\\?\\${join(botDir, "MEMORY.md")}`])).toBe(false);
    expect(asks([`\\\\.\\${join(botDir, "MEMORY.md")}`])).toBe(false);
    expect(asks([`//?/${join(botDir, "MEMORY.md")}`])).toBe(false);
  });

  it("a tool that is not one of the engine's own file tools", () => {
    for (const tool of ["Bash", "computer_exec", "mcp__box__write", "AskUserQuestion"]) {
      expect(asks([join(botDir, "MEMORY.md")], tool)).toBe(false);
    }
  });

  it("a request that names no path at all", () => {
    expect(asks(undefined)).toBe(false);
    expect(asks([])).toBe(false);
  });

  it("an id this installation could never have made a folder for", () => {
    expect(asks([join(botDir, "MEMORY.md")], "Edit", { botId: "../escape" })).toBe(false);
    expect(asks([join(botDir, "MEMORY.md")], "Edit", { threadId: "../escape" })).toBe(false);
    expect(ownWorkspaceRoots({ dataDir, botId: "a/b", threadId: THREAD })).toEqual([]);
  });
});

describe("a managed folder that is itself a link", () => {
  // A link BELOW a root is caught by the comparison — the real path lands
  // outside. A link AT or ABOVE a root cancels out, because both sides
  // resolve through it, so those are refused outright.
  let linked: string;
  beforeAll(() => {
    linked = join(fixture, "linked-data");
    mkdirSync(join(linked, "workspaces"), { recursive: true });
    // workspaces/<bot> is a link to the whole filesystem's worth of "outside".
    symlinkSync(outside, join(linked, "workspaces", BOT));
  });

  it("refuses a workspace folder that points somewhere else", () => {
    const path = join(linked, "workspaces", BOT, "secret.md");
    // Without the check this reads as "inside the bot's own folder": both
    // sides resolve through the same link.
    expect(realpathSync(join(linked, "workspaces", BOT))).toBe(realpathSync(outside));
    expect(isOwnWorkspaceBookkeeping({ ownerTurn: true, dataDir: linked, botId: BOT, threadId: THREAD, tool: "Edit", paths: [path] })).toBe(false);
  });
});

describe("C7 (S5-DATADIR-PATHS r4.1): a linked workspaces root", () => {
  it("is the bot's own folder at its admitted target: bookkeeping inside it needs no card", () => {
    const data = join(fixture, "c7-data"), target = join(fixture, "c7-volume");
    mkdirSync(join(target, BOT, "threads", THREAD), { recursive: true }); mkdirSync(data, { recursive: true });
    writeFileSync(join(target, BOT, "threads", THREAD, "notes.md"), "x");
    symlinkSync(target, join(data, "workspaces"));
    const path = join(data, "workspaces", BOT, "threads", THREAD, "notes.md");
    expect(isOwnWorkspaceBookkeeping({ ownerTurn: true, dataDir: data, botId: BOT, threadId: THREAD, tool: "Edit", paths: [path] })).toBe(true);
  });
  it("linked to the filesystem root is refused by the DR2 list: never the whole disk", () => {
    const data = join(fixture, "c7-root-data"); mkdirSync(data, { recursive: true });
    symlinkSync("/", join(data, "workspaces"));
    expect(isOwnWorkspaceBookkeeping({ ownerTurn: true, dataDir: data, botId: "tmp", threadId: THREAD, tool: "Edit", paths: [join(data, "workspaces", "tmp", "x.md")] })).toBe(false);
  });
});

describe("q1026-ownfolder: a turn the owner is not behind", () => {
  const guest = (paths: string[], tool = "Read", scope: Partial<{ dataDir: string; threadId: string; ownerTurn: boolean }> = {}) =>
    isOwnWorkspaceBookkeeping({ dataDir, botId: BOT, threadId: THREAD, ownerTurn: false, tool, paths, ...scope });

  it("covers this conversation's own folder, reads and writes", () => {
    for (const tool of ["Read", "Write", "Edit"]) expect(guest([join(threadDir, "notes.md")], tool), tool).toBe(true);
    expect(guest([join(threadDir, "sub", "new.md")], "Write")).toBe(true);
  });

  it("never the owner's notes, topic files, the bot's folder or another conversation, alone or beside an own path", () => {
    for (const path of [join(botDir, "MEMORY.md"), join(botDir, "memory", "prices.md"), join(botDir, "plan.txt"), join(botDir, "threads", "thread-2", "plan.txt"),
      join(botDir, "threads", `${THREAD}-evil`, "plan.txt"), join(botDir, "project-threads", "thread-2", "plan.txt")]) {
      expect(guest([path]), path).toBe(false);
      expect(guest([join(threadDir, "notes.md"), path]), path).toBe(false);
      expect(guest([path], "Read", { ownerTurn: true }), path).toBe(true);
    }
  });

  it("anything but a plain true is not the owner", () => {
    for (const ownerTurn of [undefined, null, "true", 1] as never[]) expect(guest([join(botDir, "MEMORY.md")], "Read", { ownerTurn })).toBe(false);
  });

  it("a conversation folder that is a link to another conversation opens neither", () => {
    mkdirSync(join(botDir, "threads", "thread-owner"), { recursive: true });
    writeFileSync(join(botDir, "threads", "thread-owner", "plan.txt"), "the owner's");
    symlinkSync(join(botDir, "threads", "thread-owner"), join(botDir, "threads", "thread-linked"));
    for (const name of ["thread-linked", "thread-owner"]) expect(guest([join(botDir, "threads", name, "plan.txt")], "Read", { threadId: "thread-linked" }), name).toBe(false);
  });
});

describe("segments compare exactly, never folded", () => {
  // Nothing under `ghost` exists, so nothing is canonicalized away and this
  // is the segment comparison on its own — the same assertion on a real macOS
  // folder would be answered by the case-insensitive filesystem instead.
  const ghostScope = (dir: string) => ({ dataDir: dir, botId: "abc", threadId: "t1", tool: "Edit" as const, ownerTurn: true });

  it("matches the exact spelling and nothing else", () => {
    const ghost = join(fixture, "ghost-data");
    // Rule 63: placement is by real path, so the folders must exist to be placed
    mkdirSync(join(ghost, "workspaces", "abc"), { recursive: true });
    expect(isOwnWorkspaceBookkeeping({ ...ghostScope(ghost), paths: [join(ghost, "workspaces", "abc", "MEMORY.md")] })).toBe(true);
    // Windows places every existing part by its real spelling (NTFS names one folder whatever the case), so there another case IS the
    // bot's own folder; elsewhere the parts are compared as written
    const folded = process.platform === "win32";
    expect(isOwnWorkspaceBookkeeping({ ...ghostScope(ghost), paths: [join(ghost, "WORKSPACES", "abc", "MEMORY.md")] })).toBe(folded);
    expect(isOwnWorkspaceBookkeeping({ ...ghostScope(ghost), paths: [join(ghost, "workspaces", "ABC", "MEMORY.md")] })).toBe(folded);
  });

  it("reads a case-variant of a folder that exists by the spelling the path was given, except where the volume names one folder by its real spelling", () => {
    // Only Windows places every existing part by its real spelling (shared/in-project.ts walk), so there another case IS the bot's own
    // MEMORY.md. On macOS the volume may be case-insensitive and name the same file, but the boundary compares the spelling it was
    // given and asks, as the exact-spelling test above states: an extra card, never a widened one. On a case-sensitive volume it is
    // a different folder and is refused too. `realpathSync.native` is the authority for whether the variant IS the same file.
    const variant = join(dataDir, "WORKSPACES", BOT, "MEMORY.md");
    let sameFile = false;
    try { sameFile = realpathSync.native(variant) === realpathSync.native(join(botDir, "MEMORY.md")); } catch { sameFile = false; }
    expect(asks([variant])).toBe(process.platform === "win32" && sameFile);
  });
});
