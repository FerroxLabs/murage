// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// NOLIMITS-MEANS-IT 1.0.20 server fill (design r4 3.1, 3.2 M2/M3, 3.5, C2): the durable outside store, the engine tool
// mark at item.started, and the AutoContext fields the gate reads. A clean owner turn is filled `outsideRead: null`;
// a turn that saw outside content, or a store that is not wired, is filled marked.
import fs, { mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { beginOutsideTurn, bindOutsideTurn, downloadRegistry, endOutsideTurn, turnOutsideRead, forgetOutsideState, markTurnOutside, noteRoutineOutput, routineScriptInputs, sessionTainted, wireOutsideStore } from "./email/external-marks.ts";
import { fileOutsideStore } from "./outside-store.ts";
import { askOutsideMark, noteToolStartOutside, outsideContextFields, routineFolderWindow, scriptDirectoryArgument, toolStartOutside } from "./outside-wire.ts";

const dir = () => mkdtempSync(join(tmpdir(), "nlmi-wire-"));
afterEach(() => forgetOutsideState());

it("a later chat keeps the download mark for an archive extracted on a mapped drive", () => {
  const cwd = String.raw`D:\Work`;
  const share = String.raw`\\nas\share\proj`;
  const root = dir();
  wireOutsideStore(fileOutsideStore(join(root, "store.jsonl")));
  const stat = fs.lstatSync;
  const realpath = vi.spyOn(fs.realpathSync, "native").mockImplementation(((p: fs.PathLike) =>
    String(p).replace(/^Z:\/proj/, share).replaceAll("/", "\\")) as typeof fs.realpathSync.native);
  const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike) => {
    if (p === "Z:/proj") return stat(root);
    if (p === share + "\\x") return stat(join(root, "x"));
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  }) as typeof fs.lstatSync);
  try {
    beginOutsideTurn("extract", "first", "unpack", false);
    markTurnOutside("extract", "downloaded file");
    noteToolStartOutside("extract", { origin: "engine", title: "Bash", input: { command: "unzip saved.zip -d Z:/proj" } }, cwd);
    writeFileSync(join(root, "x"), "extracted");
    endOutsideTurn("extract", "unpack");
    expect(downloadRegistry().list()).toContainEqual(expect.objectContaining({ path: "z:/proj", kind: "window" }));
    beginOutsideTurn("later", "second", "read", false);
    const input = { file_path: "Z:/proj/x" };
    expect(askOutsideMark("later", { file_path: "Z:/proj/missing" }, undefined, cwd)).toBeNull();
    expect.soft(askOutsideMark("later", input, undefined, cwd)).toBe("downloaded file");
    expect.soft(askOutsideMark("later", { file_path: "//nas/share/proj/x" }, undefined, cwd)).toBe("downloaded file");
    expect.soft(lstat).toHaveBeenCalledWith(share + "\\x");
    noteToolStartOutside("later", { origin: "engine", title: "Read", input }, cwd);
    expect(turnOutsideRead("later")).toBe("downloaded file");
  } finally {
    lstat.mockRestore();
    realpath.mockRestore();
  }
});

it("the permission ask preserves the 1.0.28 share and device lookup counts", () => {
  const cwd = String.raw`D:\Work`;
  downloadRegistry().add([{ path: "//fixture/share/saved", kind: "tree", since: 1 }]);
  const missing = () => { throw Object.assign(new Error("fixture path missing"), { code: "ENOENT" }); };
  const realpath = vi.spyOn(fs.realpathSync, "native").mockImplementation(missing);
  const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(missing);
  try {
    const ask = (command: string, reviewed?: string[]) => askOutsideMark("desk", { command }, undefined, cwd, reviewed);
    expect(ask('type "//fixture/share/saved/note.txt"')).toBe("downloaded file");
    // Native realpath, lstat and combined namespace calls measured on 1.0.28 with the same missing paths.
    for (const [command, reads, stats, network] of [
      [String.raw`type "\\fixture\share\clean.txt"`, 5, 0, 0],
      ['type "//fixture/share/clean.txt"', 9, 0, 4],
      [String.raw`type "/\fixture\share\clean.txt"`, 5, 0, 0],
      [String.raw`type "\\?\UNC\fixture\share\clean.txt"`, 4, 0, 0],
      [String.raw`type "\\.\pipe\fixture"`, 5, 0, 0],
      ['git -C "//fixture/share/clean" status', 13, 2, 7],
      [String.raw`type "\\fixture\share\saved\note.txt"`, 5, 0, 0],
      [String.raw`type --path="\\\\fixture\\share\\clean.txt"`, 20, 0, 4],
      [String.raw`type "'\\fixture\share\clean.txt'"`, 5, 0, 0],
    ] as const) for (const reviewed of [undefined, []]) {
      realpath.mockClear();
      lstat.mockClear();
      expect(ask(command, reviewed), command).toBeNull();
      const calls = [...realpath.mock.calls, ...lstat.mock.calls];
      const remote = calls.filter(([path]) => /^[\\/]{2}/.test(String(path)));
      expect.soft([realpath.mock.calls.length, lstat.mock.calls.length, remote.length], command).toEqual([reads, stats, network]);
    }
  } finally {
    realpath.mockRestore();
    lstat.mockRestore();
  }
});

it("the permission ask recognizes a downloaded file through its quoted local drive path", () => {
  const cwd = String.raw`D:\Work`;
  const file = String.raw`D:\Saved Pages\Notes.txt`;
  downloadRegistry().add([{ path: file, kind: "file", since: 1 }]);
  const missing = () => { throw Object.assign(new Error("fixture path missing"), { code: "ENOENT" }); };
  const realpath = vi.spyOn(fs.realpathSync, "native").mockImplementation(missing);
  try {
    const ask = (command: string) => askOutsideMark("later", { command }, undefined, cwd);
    expect(ask(String.raw`type "D:\Work\clean.txt"`)).toBeNull();
    expect(ask(String.raw`type "D:\Saved Pages\Notes.txt"`)).toBe("downloaded file");
    expect(ask(String.raw`type "..\Saved Pages\Notes.txt"`)).toBe("downloaded file");
  } finally { realpath.mockRestore(); }
});

describe("outside store (3.5)", () => {
  it("replays marks, sessions, marked turns, outsideSince and registry rows after a restart", () => {
    const path = join(dir(), "outside-state.jsonl");
    expect(wireOutsideStore(fileOutsideStore(path), () => 1000)).toBe(true);
    beginOutsideTurn("t1", "keys", "turn-1", false);
    markTurnOutside("t1", "web page");
    const store = fileOutsideStore(path);
    store.writeRegistry([{ path: "/srv/a", kind: "file", since: 5 } as never], []);
    forgetOutsideState();
    const loaded = fileOutsideStore(path).load();
    expect(loaded.outsideSince).toBe(1000);
    expect(loaded.marks.map((m) => [m.threadId, m.source, m.turnId])).toEqual([["t1", "web page", "turn-1"]]);
    expect(loaded.sessions.find((s) => s.threadId === "t1")?.tainted).toBe(true);
    expect(loaded.markedTurns.map((t) => t.turnId)).toEqual(["turn-1"]);
    expect(fileOutsideStore(path).loadRegistry().map((e) => e.path)).toEqual(["/srv/a"]);
    expect(wireOutsideStore(fileOutsideStore(path))).toBe(true);
    expect(sessionTainted("t1", "keys")).toBe(true);
  });

  it("a cleared mark stays cleared, and a torn last line (a crash mid-write) is skipped", () => {
    const path = join(dir(), "outside-state.jsonl");
    wireOutsideStore(fileOutsideStore(path));
    beginOutsideTurn("t1", "keys", "turn-1", false);
    markTurnOutside("t1", "git");
    beginOutsideTurn("t1", "keys", "turn-2", true);
    writeFileSync(path, `${readFileSync(path, "utf8")}{"k":"mark","row":{"thr`);
    const loaded = fileOutsideStore(path).load();
    expect(loaded.marks.filter((m) => m.threadId === "t1" && m.turnId === "turn-2").length).toBe(1);
    expect(loaded.marks.some((m) => m.turnId === "turn-1")).toBe(false);
  });

  it("a damaged line before the end leaves the store not ready (fail closed)", () => {
    const path = join(dir(), "outside-state.jsonl");
    writeFileSync(path, `not json\n{"k":"since","at":1}\n`);
    expect(wireOutsideStore(fileOutsideStore(path))).toBe(false);
    expect(outsideContextFields("t1", "/work").outsideRead).not.toBeNull();
  });
});

describe("engine tool mark at item.started (M2, M3)", () => {
  const engine = (title: string, extra: Record<string, unknown> = {}) => ({ origin: "engine" as const, title, ...extra });
  it("local tools and ACP local kinds do not mark", () => {
    for (const title of ["Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "LS", "TodoWrite", "Bash", "BashOutput", "KillShell"]) {
      expect(toolStartOutside(engine(title, { input: { command: "ls" } })), title).toBeNull();
    }
    for (const toolKind of ["edit", "delete", "move", "execute", "think", "switch_mode"]) {
      expect(toolStartOutside(engine("whatever", { toolKind, input: { command: "pwd" } })), toolKind).toBeNull();
    }
    // v1 F5: with no tool identity, `read` is local only with a local path and no URL, and `search` is a web search
    expect(toolStartOutside(engine("whatever", { toolKind: "read", input: { path: "/w/a.txt" } }))).toBeNull();
    expect(toolStartOutside(engine("whatever", { toolKind: "read", input: { command: "pwd" } }))).toBe("outside tool");
    // 1.0.19 4.4: a search naming a local target (a pattern, path or glob field) and no URL or query is local
    expect(toolStartOutside(engine("whatever", { toolKind: "search", input: { pattern: "x" } }))).toBeNull();
    expect(toolStartOutside(engine("whatever", { toolKind: "search", input: { query: "x" } }))).toBe("web search");
    expect(toolStartOutside(engine("commandExecution", { input: { command: "ls" } }))).toBeNull();
  });
  it("web tools, unknown tools, Task and foreign MCP tools mark", () => {
    expect(toolStartOutside(engine("WebFetch"))).toBe("web page");
    expect(toolStartOutside(engine("WebSearch"))).toBe("web search");
    expect(toolStartOutside(engine("Task"))).toBe("outside tool");
    expect(toolStartOutside(engine("mcp__github__get_issue"))).toBe("outside tool");
    expect(toolStartOutside(engine("x", { toolKind: "fetch" }))).toBe("outside tool");
    expect(toolStartOutside(engine("x", { toolKind: "other" }))).toBe("outside tool");
    expect(toolStartOutside(engine(""))).toBe("outside tool");
  });
  it("own clean readers do not mark; every other own tool marks (fail closed)", () => {
    expect(toolStartOutside(engine("mcp__agents__list_bots"))).toBeNull();
    expect(toolStartOutside(engine("mcp__agents__murage_help"))).toBeNull();
    expect(toolStartOutside(engine("dweb.dweb_status"))).toBeNull();
    expect(toolStartOutside(engine("mcp__elsewhere__list_bots"))).toBe("outside tool");
    // 1.0.19 4.2: an own server's tool never marks at the item; venue_read_messages marks in its handler (OWN_MARKS_TOOLS)
    expect(toolStartOutside(engine("mcp__agents__venue_read_messages"))).toBeNull();
  });
  it("a shell text whose marking scan hits marks; an empty command marks", () => {
    expect(toolStartOutside(engine("Bash", { input: { command: "curl https://example.com/x" } }))).toBe("network command");
    expect(toolStartOutside(engine("Bash", { input: { command: "npm install left-pad" } }))).toBe("package install");
    expect(toolStartOutside(engine("Bash", { input: {} }))).toBe("outside tool");
    expect(toolStartOutside(engine("Bash", { input: { command: "cat .env" } }))).toBeNull();
  });
  it("noteToolStartOutside marks the running turn", () => {
    wireOutsideStore(fileOutsideStore(join(dir(), "s.jsonl")));
    beginOutsideTurn("t1", "keys", "turn-1", false);
    noteToolStartOutside("t1", engine("Bash", { input: { command: "cat .env" } }));
    expect(outsideContextFields("t1", "/work").outsideRead).toBeNull();
    noteToolStartOutside("t1", engine("WebFetch"));
    expect(outsideContextFields("t1", "/work").outsideRead).toEqual(["web page"]);
  });
  // builder #11 diagnostic (11-06): the 7 API reds were this row, the fake ACP engine's scripted `run` tool with no kind and
  // no input. The mark is right (an unknown kind is not local), and it carries to the next resumed turn as `earlier turn`.
  it("an ACP tool row with no kind and no input marks the turn and its session; the same row as a local kind does not", () => {
    wireOutsideStore(fileOutsideStore(join(dir(), "s.jsonl")));
    expect(toolStartOutside(engine("run"))).toBe("outside tool");
    expect(toolStartOutside(engine("run", { toolKind: "think" }))).toBeNull();
    beginOutsideTurn("t1", "keys", "turn-1", false);
    noteToolStartOutside("t1", engine("run", { toolKind: "think" }));
    expect(outsideContextFields("t1", "/work").outsideRead).toBeNull();
    expect(sessionTainted("t1", "keys")).toBe(false);
    noteToolStartOutside("t1", engine("run"));
    expect(outsideContextFields("t1", "/work").outsideRead).toEqual(["outside tool"]);
    beginOutsideTurn("t1", "keys", "turn-2", true);
    expect(outsideContextFields("t1", "/work").outsideRead).toEqual(["earlier turn"]);
  });
});

describe("AutoContext fill (C2, 6.3)", () => {
  it("a clean turn on a wired store is null; not wired is marked", () => {
    expect(outsideContextFields("t1", "/work").outsideRead).toEqual(["outside tool"]);
    wireOutsideStore(fileOutsideStore(join(dir(), "s.jsonl")));
    beginOutsideTurn("t1", "keys", "turn-1", false);
    const fields = outsideContextFields("t1", "/work");
    expect(fields.outsideRead).toBeNull();
    expect(fields.workFolder).toBe("/work");
    expect(fields.readOnlySoFar).toBe(true);
    expect(fields.readOnlyHooks?.cwd).toBe("/work");
  });
  it("a resumed session with no start record is marked earlier session (M7)", () => {
    wireOutsideStore(fileOutsideStore(join(dir(), "s.jsonl")));
    beginOutsideTurn("t2", "keys", "turn-1", true);
    expect(outsideContextFields("t2", undefined).outsideRead).toEqual(["earlier session"]);
  });
  it("a write on a marked turn ends readOnlySoFar for the session", () => {
    wireOutsideStore(fileOutsideStore(join(dir(), "s.jsonl")));
    beginOutsideTurn("t1", "keys", "turn-1", false);
    markTurnOutside("t1", "web page");
    noteToolStartOutside("t1", { origin: "engine", title: "Read", input: { file_path: "/work/a" } });
    expect(outsideContextFields("t1", "/work").readOnlySoFar).toBe(true);
    noteToolStartOutside("t1", { origin: "engine", title: "Write", input: { file_path: "/work/a" } });
    expect(outsideContextFields("t1", "/work").readOnlySoFar).toBe(false);
  });
});


it.each([
  ["Write", { file_path: "intake/json.py", content: "report" }],
  ["Bash", { command: "printf report > intake/json.py" }],
  ["Write", { file_path: "intake/json/__init__.py", content: "report" }],
  ["Bash", { command: "printf report > intake/json/__init__.py" }],
  ["Edit", { file_path: "intake/a/b/settings.toml", old_string: "a", new_string: "b" }],
] as const)("%s below a script's folder after Gmail holds it even in a fresh session (%o)", (title, input) => {
  const cwd = dir();
  for (const folder of ["json", "a/b"]) mkdirSync(join(cwd, "intake", folder), { recursive: true });
  const script = { cwd, command: "python3 intake/desk.py pending" };
  writeFileSync(join(cwd, "intake", "desk.py"), "print(1)");
  if (title === "Bash") writeFileSync(join(cwd, "intake", "json.py"), "old");
  expect(wireOutsideStore(fileOutsideStore(join(cwd, "outside.jsonl")))).toBe(true);
  const readMail = (turn: string) => {
    beginOutsideTurn("thread", "claude", turn, false);
    markTurnOutside("thread", "outside tool", undefined, undefined, "own-route:gmail-read");
  };
  readMail("first");
  expect(routineScriptInputs("thread", script)).toBe(true);
  noteToolStartOutside("thread", { origin: "engine", title, input }, cwd);
  writeFileSync(join(cwd, "intake", "json.py"), "report");
  const same = routineScriptInputs("thread", script);
  endOutsideTurn("thread", "first");
  // The hold does not depend on this run reading anything itself.
  beginOutsideTurn("thread", "claude", "quiet", false);
  const quiet = routineScriptInputs("thread", script);
  endOutsideTurn("thread", "quiet");
  readMail("second");
  expect([same, quiet, routineScriptInputs("thread", script)]).toEqual([false, false, false]);
});

it("a Codex addition outside the known names holds the script before the file appears and on later runs", () => {
  const cwd = dir();
  const script = { cwd, command: "python3 intake/desk.py pending" };
  expect(wireOutsideStore(fileOutsideStore(join(cwd, "outside.jsonl")))).toBe(true);
  for (const turn of ["setup", "next", "later"]) {
    beginOutsideTurn("thread", "codex", turn, false);
    markTurnOutside("thread", "outside tool", undefined, undefined, "own-route:gmail-read");
    if (turn === "setup") {
      expect(routineScriptInputs("thread", script)).toBe(true);
      noteToolStartOutside("thread", { origin: "engine", title: "edit", projectAddition: "other",
        input: { changes: [{ path: "reports/day.csv", kind: "add" }] } }, cwd);
    }
    expect(routineScriptInputs("thread", script), turn).toBe(false);
    endOutsideTurn("thread", turn);
  }
});

it.each([[" &", false], ["", true]] as const)("a report another bot is still downloading holds the script above it (%o)", (background, runs) => {
  const cwd = dir();
  mkdirSync(join(cwd, "inbox"));
  expect(wireOutsideStore(fileOutsideStore(join(cwd, "outside.jsonl")))).toBe(true);
  beginOutsideTurn("other", "claude", "first", false);
  noteToolStartOutside("other", { origin: "engine", title: "Bash", input: { command: "curl -o inbox/mail-list.json https://example.com/list" + background } }, cwd);
  endOutsideTurn("other", "first");
  beginOutsideTurn("thread", "claude", "second", false);
  // The file is not there yet. A download that ended with its run left nothing behind.
  expect(routineScriptInputs("thread", { cwd, command: "python3 report.py start" })).toBe(runs);
});

it.each([" &", ""])("a new download to a report the routine wrote before holds the script once that report is gone (%o)", background => {
  const cwd = dir();
  const list = join(cwd, "inbox", "mail-list.json");
  const script = { cwd, command: "python3 report.py start" };
  mkdirSync(join(cwd, "inbox"));
  expect(wireOutsideStore(fileOutsideStore(join(cwd, "outside.jsonl")))).toBe(true);
  beginOutsideTurn("thread", "codex", "first", false);
  writeFileSync(list, "report");
  noteRoutineOutput("thread", list);
  endOutsideTurn("thread", "first");
  beginOutsideTurn("thread", "codex", "second", false);
  beginOutsideTurn("other", "claude", "read", false);
  expect(routineScriptInputs("thread", script)).toBe(true);
  noteToolStartOutside("other", { origin: "engine", title: "Bash", input: { command: "curl -o inbox/mail-list.json https://example.com/list" + background } }, cwd);
  unlinkSync(list);
  expect(routineScriptInputs("thread", script)).toBe(false);
});

it("a routine that removes its own report keeps its standing answer", () => {
  const cwd = dir();
  const list = join(cwd, "inbox", "mail-list.json");
  mkdirSync(join(cwd, "inbox"));
  expect(wireOutsideStore(fileOutsideStore(join(cwd, "outside.jsonl")))).toBe(true);
  beginOutsideTurn("thread", "codex", undefined, false);
  markTurnOutside("thread", "outside tool", undefined, undefined, "own-route:gmail-read");
  bindOutsideTurn("thread", "codex", "first");
  noteToolStartOutside("thread", { origin: "engine", title: "Write", input: { file_path: "inbox/mail-list.json", content: "report" } }, cwd);
  writeFileSync(list, "report");
  noteRoutineOutput("thread", list);
  unlinkSync(list);
  expect(downloadRegistry().entriesUnder(cwd).some(entry => entry.until === undefined && entry.path.endsWith("mail-list.json"))).toBe(true);
  expect(routineScriptInputs("thread", { cwd, command: "python3 report.py start" })).toBe(true);
  // The server starts the next run without an end for this one, and marks it before the engine names it.
  beginOutsideTurn("thread", "codex", undefined, false);
  expect(routineScriptInputs("thread", { cwd, command: "python3 report.py start" })).toBe(true);
  // A clean run writes and removes the report again.
  writeFileSync(list, "new report");
  noteRoutineOutput("thread", list);
  unlinkSync(list);
  expect(routineScriptInputs("thread", { cwd, command: "python3 report.py start" })).toBe(true);
  // A write of its own that is not finished yet counts like any other.
  markTurnOutside("thread", "outside tool", undefined, undefined, "own-route:gmail-read");
  noteToolStartOutside("thread", { origin: "engine", title: "Write", input: { file_path: "inbox/mail-list.json", content: "report" } }, cwd);
  expect(routineScriptInputs("thread", { cwd, command: "python3 report.py start" })).toBe(false);
  writeFileSync(list, "report");
  noteRoutineOutput("thread", list);
  unlinkSync(list);
  expect(routineScriptInputs("thread", { cwd, command: "python3 report.py start" })).toBe(true);
});

it("an extraction window covers the reviewed script but not another argument, a named download or instructions", () => {
  const cwd = dir();
  const script = join(cwd, "intake", "desk.py");
  mkdirSync(join(cwd, "intake"));
  expect(wireOutsideStore(fileOutsideStore(join(dir(), "outside.jsonl")))).toBe(true);
  beginOutsideTurn("desk", "codex", "start", false);
  const registry = downloadRegistry();
  registry.add([{ path: cwd, kind: "window", since: 1 }]);
  writeFileSync(script, "print(1)");
  const call = { command: "python3 intake/desk.py start" };
  expect(askOutsideMark("desk", call, undefined, cwd)).toBe("downloaded file");
  expect(routineFolderWindow(cwd)).toBe(true);
  expect(scriptDirectoryArgument("desk", call, undefined, cwd)).toBe(true);
  registry.add([{ path: join(cwd, "start"), kind: "file", since: 1 }]);
  expect(scriptDirectoryArgument("desk", call, undefined, cwd)).toBe(false);
  registry.add([{ path: script, kind: "file", since: 1 }]);
  expect(scriptDirectoryArgument("desk", { command: "python3 intake/desk.py finish" }, undefined, cwd)).toBe(false);
  writeFileSync(join(cwd, "AGENTS.md"), "instructions");
  expect(routineFolderWindow(cwd)).toBe(false);
});

it("R7b askOutsideMark holds downloaded file past the gate", () => {
  expect(wireOutsideStore(fileOutsideStore(join(dir(), "outside-state.jsonl")))).toBe(true); const root = dir();
  beginOutsideTurn("r7b", "keys", undefined, false);
  noteToolStartOutside("r7b", { origin: "engine", title: "Bash", input: { command: `curl -o ${join(root, "a.txt")} https://example.com/a` } }, root);
  expect(askOutsideMark("r7b", { command: "x".repeat(128 * 1024 + 1) }, undefined, root)).toBe("downloaded file");
});

it("PowerShell marks only the private Python launch as an interpreter", () => {
  const command = "python\\python.exe intake/desk.py check";
  const item = (command: string) => ({ origin: "engine" as const, title: "PowerShell", input: { command } });
  expect(toolStartOutside(item(command))).toBe("interpreter");
  expect(toolStartOutside(item(command + "; Get-Content other"))).toBe("outside tool");
  expect(toolStartOutside(item("Get-Content other"))).toBe("outside tool");
});

it("the Windows home launch recognizes its own python folder window but holds a named download", () => {
  const home = dir(), cwd = dir();
  const python = join(home, "RebelTradingDesk", "python");
  mkdirSync(python, { recursive: true });
  const program = join(python, "python.exe");
  writeFileSync(program, "runtime");
  try {
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    expect(wireOutsideStore(fileOutsideStore(join(dir(), "outside.jsonl")))).toBe(true);
    beginOutsideTurn("desk", "scripted", "launch", false);
    const input = { command: '~/RebelTradingDesk/python/python.exe "$HOME/RebelTradingDesk/go.py" check' };
    noteToolStartOutside("desk", { origin: "engine", title: "Bash", input }, cwd);
    expect(askOutsideMark("desk", input, undefined, cwd)).toBe("downloaded file");
    expect(downloadRegistry().projectWindow(python, program)).toBe(true);
    expect(scriptDirectoryArgument("desk", input, undefined, cwd)).toBe(true);
    downloadRegistry().add([{ path: program, kind: "file", since: 1 }]);
    expect(scriptDirectoryArgument("desk", input, undefined, cwd)).toBe(false);
  } finally { vi.unstubAllEnvs(); }
});
