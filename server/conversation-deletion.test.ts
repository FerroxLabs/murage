import { Worker } from "node:worker_threads";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawn } from "node:child_process";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { atomicWriteCount } from "./atomic.ts";
import { engineHistoryTestHooks, runEngineHistoryOffThread } from "./engine-history-offthread.ts";
import { executeEnginePlans, type ExecResult } from "./engine-exec.ts";
import { realEngineFs } from "./engine-fs.ts";
import { privateScopeHome, scopeIdOf } from "./engine-closed.ts";
import { keepOut } from "./testing/keep-out.ts";
import { isCleared, JSONL_FORMAT, rowSkeleton, type Step } from "./engine-plan-core.ts";
import { indexAttachmentNamesChunk, notifyAttachmentIndexComplete } from "./transcript-backfill.ts";

import {
  ConversationDeletions,
  claudeProjectKey,
  engineHomeFor,
  engineSlug,
  fuigoMemoryKey,
  fuigoSessionKey,
  insideGitRepository,
  isStrictlyInside,
  removeConfined,
  runConversationDeletion,
  rustUrlEncode,
} from "./conversation-deletion.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-delete-")));
// Every messages.db a test opens is closed before the folder goes: Windows
// refuses to remove a folder with an open file in it.
const openDatabases: DatabaseSync[] = [];
afterAll(() => { for (const db of openDatabases) db.close(); removeTempDirSync(scratch); });
let counter = 0;
const fresh = (name: string) => {
  const dir = join(scratch, `${name}-${++counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const touch = (file: string, text = "x") => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

const MARKER_TEXT = "private-words-8841";

function quietWindowsHistoryWorker(): void {
  if (process.platform !== "win32") return;
  // Model an idle process census while keeping the worker's native file operations.
  const source = `
    import { exclOps } from ${JSON.stringify(new URL("./engine-fs.ts", import.meta.url).href)};
    import idle from ${JSON.stringify(new URL("./testing/engine-exclusion-stub.cjs", import.meta.url).href)};
    exclOps.processes = idle.processes;
  `;
  engineHistoryTestHooks.createWorker = worker => new Worker(worker, {
    execArgv: [...process.execArgv, "--import", "data:text/javascript," + encodeURIComponent(source)],
  });
}

/** The steps a plan lists for Fuigo's session search index, run by the executor (the way a deletion runs them): the rows of these
 * sessions and folders deleted, the index merged, the file vacuumed (always when rows were deleted) and the log checkpointed. */
function scrubSearch(index: string, sessionIds: string[], folders: string[]): { changed: boolean; ran: ExecResult | null } {
  const ids = [...new Set(sessionIds)], cwds = [...new Set(folders)];
  if (!ids.length && !cwds.length) return { changed: false, ran: null };
  const probe = new DatabaseSync(index);
  let tables: Set<string>, before = 0;
  const where = [ids.length ? `session_id IN (${ids.map(() => "?").join(",")})` : "", cwds.length ? `cwd IN (${cwds.map(() => "?").join(",")})` : ""].filter(Boolean).join(" OR ");
  try {
    tables = new Set((probe.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all() as Array<{ name: string }>).map((row) => row.name));
    if (tables.has("session_docs")) before = Number((probe.prepare(`SELECT count(*) AS n FROM session_docs WHERE ${where}`).get(...ids, ...cwds) as { n?: number }).n ?? 0);
  } finally { probe.close(); }
  if (!tables.has("session_docs")) return { changed: false, ran: null };
  const pragmas = "PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;";
  const steps: Step[] = [
    { k: "sqlDelete", cls: "content", group: index, db: index, pragmas, stmts: [{ table: "session_docs", where, params: [...ids, ...cwds] }] },
    ...(tables.has("session_docs_fts") ? [{ k: "ftsOptimize", cls: "hygiene", group: index, db: index } as Step] : []),
    { k: "vacuumIfFree", cls: before > 0 ? "content" : "hygiene", group: index, db: index, ...(before > 0 ? { always: true } : {}) },
    { k: "checkpoint", cls: "content", group: index, db: index },
  ];
  const ran = executeEnginePlans({ x: { engine: "fuigo", home: path.dirname(index), steps } });
  return { changed: before > 0, ran };
}

/** Rows of a Fuigo log that a predicate picks, cleared in place by the executor under the log's own lock. */
function scrubLog(file: string, drop: (row: Record<string, unknown>) => boolean): number {
  const format = JSONL_FORMAT["fuigo-unified"]!;
  const rows: Array<{ off: number; len: number; sha: string }> = [];
  realEngineFs().eachRow(file, [], (row, line, off) => { if (row && drop(row) && !isCleared(line, format)) rows.push({ off, len: line.length, sha: rowSkeleton(line, format)! }); });
  if (!rows.length) return 0;
  const step = { k: "rewrite", cls: "content", path: file, mode: "blank", pred: { any: [] }, needles: [], format: "fuigo-unified", how: "lock", fp: { size: 0, mtimeMs: 0, ino: lstatSync(file).ino }, lines: rows } as Step;
  executeEnginePlans({ x: { engine: "fuigo", home: path.dirname(file), steps: [step] } });
  return rows.length;
}

/** Fuigo's session search index, with its exact schema (fuigo-session-search
 * fts.rs, schema generation current in 1.0.x) and journal mode (WAL). */
function fuigoSearchIndex(file: string, rows: Array<{ id: string; cwd: string; title: string; content: string }>): DatabaseSync {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS session_docs (session_id TEXT PRIMARY KEY, cwd TEXT NOT NULL, updated_at INTEGER NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, content_hash TEXT NOT NULL);
    CREATE VIRTUAL TABLE IF NOT EXISTS session_docs_fts USING fts5(title, content, content='session_docs', content_rowid='rowid');
    CREATE TRIGGER IF NOT EXISTS session_docs_ai AFTER INSERT ON session_docs BEGIN
      INSERT INTO session_docs_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content); END;
    CREATE TRIGGER IF NOT EXISTS session_docs_ad AFTER DELETE ON session_docs BEGIN
      INSERT INTO session_docs_fts(session_docs_fts, rowid, title, content) VALUES ('delete', old.rowid, old.title, old.content); END;
    CREATE TRIGGER IF NOT EXISTS session_docs_au AFTER UPDATE ON session_docs BEGIN
      INSERT INTO session_docs_fts(session_docs_fts, rowid, title, content) VALUES ('delete', old.rowid, old.title, old.content);
      INSERT INTO session_docs_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content); END;`);
  const insert = db.prepare("INSERT INTO session_docs(session_id, cwd, updated_at, title, content, content_hash) VALUES (?,?,?,?,?,?)");
  // one row per statement, as Fuigo writes them, so each lands in its own FTS segment
  for (const row of rows) insert.run(row.id, row.cwd, 1, row.title, row.content, "h");
  return db;
}
const fileHas = (file: string, text: string) => [file, `${file}-wal`].some((name) => existsSync(name) && readFileSync(name).includes(text));
const BOT = "f25024c1-a18e-4251-acf1-0c1713d9b6d9";
const THREAD = "2e9018ee-1f45-46be-8ed1-7a02fc022807";
const OTHER = "9b0e3c1a-0000-4000-8000-000000000001";

describe("engine folder keys", () => {
  it("encodes a Windows folder the way Fuigo named it on the customer machine", () => {
    const cwd = `C:\\cust\\wd\\data\\workspaces\\${BOT}\\threads\\${THREAD}`;
    expect(fuigoSessionKey(cwd)).toBe(`C%3A%5Ccust%5Cwd%5Cdata%5Cworkspaces%5C${BOT}%5Cthreads%5C${THREAD}`);
  });

  it("encodes a POSIX folder with the urlencoding crate's unreserved set", () => {
    expect(rustUrlEncode("/Users/Shared/my notes/data (1)/a~b_c.d-e!*'")).toBe(
      "%2FUsers%2FShared%2Fmy%20notes%2Fdata%20%281%29%2Fa~b_c.d-e%21%2A%27",
    );
    expect(rustUrlEncode("/Users/zoë")).toBe("%2FUsers%2Fzo%C3%AB");
  });

  it("switches to the slug form past 255 encoded bytes", () => {
    const long = `/Users/${"x".repeat(200)}/workspaces/${BOT}/threads/${THREAD}`;
    // blake3 digest from the blake3 crate's C reference for this exact string
    expect(fuigoSessionKey(long)).toBe(`${THREAD}-bf24c475b6ab630d`);
    expect(engineSlug("My Project__Name!!", 40)).toBe("my-project-name");
    expect(engineSlug("---", 40)).toBe("");
  });

  it("keys Claude Code projects by replacing every non letter or digit", () => {
    expect(claudeProjectKey(`C:\\cust\\wd\\data\\workspaces\\${BOT}\\threads\\${THREAD}`)).toEqual({
      exact: `C--cust-wd-data-workspaces-${BOT}-threads-${THREAD}`,
    });
    expect(claudeProjectKey("/Users/a/.murage/x")).toEqual({ exact: "-Users-a--murage-x" });
    const long = `/${"a".repeat(250)}`;
    expect(claudeProjectKey(long)).toEqual({ prefix: `-${"a".repeat(199)}-` });
  });
});

describe("path confinement", () => {
  it("accepts only paths strictly below the root, on both path styles", () => {
    expect(isStrictlyInside("/data/events", "/data/events/a.ndjson")).toBe(true);
    expect(isStrictlyInside("/data/events", "/data/events")).toBe(false);
    expect(isStrictlyInside("/data/events", "/data/events/../bots.json")).toBe(false);
    expect(isStrictlyInside("/data/events", "/data/eventsX/a")).toBe(false);
    expect(isStrictlyInside("/data/events", "/data/events/..a")).toBe(true);
    expect(isStrictlyInside("/data/events", "relative/a")).toBe(false);
    expect(isStrictlyInside("C:\\data\\events", "C:\\data\\events\\a.ndjson")).toBe(true);
    expect(isStrictlyInside("C:\\data\\events", "c:\\DATA\\events\\a.ndjson")).toBe(true);
    expect(isStrictlyInside("C:\\data\\events", "D:\\data\\events\\a")).toBe(false);
    expect(isStrictlyInside("C:\\data\\events", "C:\\data\\events\\..\\config.json")).toBe(false);
  });

  it("removes a folder inside its root and refuses one outside", () => {
    const root = fresh("root");
    touch(join(root, "a", "b.txt"));
    const outside = fresh("outside");
    touch(join(outside, "keep.txt"));
    expect(removeConfined(root, join(root, "a"))).toBe("removed");
    expect(existsSync(join(root, "a"))).toBe(false);
    expect(removeConfined(root, join(root, "..", path.basename(outside)))).toBe("refused");
    expect(removeConfined(root, root)).toBe("refused");
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
    expect(removeConfined(root, join(root, "missing"))).toBe("absent");
  });

  it("never follows a symlink, at the target or on the way to it", () => {
    const root = fresh("root");
    const outside = fresh("outside");
    touch(join(outside, "keep", "file.txt"));
    symlinkSync(join(outside, "keep"), join(root, "link"));
    symlinkSync(outside, join(root, "via"));
    expect(removeConfined(root, join(root, "via", "keep"))).toBe("refused");
    expect(removeConfined(root, join(root, "link"))).toBe("removed");
    expect(existsSync(join(root, "link"))).toBe(false);
    expect(existsSync(join(outside, "keep", "file.txt"))).toBe(true);
  });

  it("CONFINE-ROOT-SYMLINK: refuses a root that is itself a link, and a root replaced by a file", () => {
    const outside = fresh("outside");
    touch(join(outside, "a", "keep.txt"));
    const holder = fresh("holder");
    const linkRoot = join(holder, "root-link");
    symlinkSync(outside, linkRoot);
    expect(removeConfined(linkRoot, join(linkRoot, "a"))).toBe("refused");
    expect(existsSync(join(outside, "a", "keep.txt"))).toBe(true);
    const fileRoot = join(holder, "root-file");
    touch(fileRoot, "x");
    expect(removeConfined(fileRoot, join(fileRoot, "a"))).toBe("refused");
    // a link in an ancestor of the root (a symlinked home) is not the owned tree's own identity: the root is still a real folder
    const real = fresh("real-root");
    touch(join(real, "a", "b.txt"));
    const viaParent = join(holder, "parent-link");
    symlinkSync(path.dirname(real), viaParent);
    expect(removeConfined(join(viaParent, path.basename(real)), join(viaParent, path.basename(real), "a"))).toBe("removed");
  });

  it("CONFINE-ROOT-SYMLINK: a conversation delete whose events root was swapped for a link removes nothing outside and stays pending", async () => {
    const data = fresh("data");
    const outside = fresh("outside");
    touch(join(outside, `${THREAD}.ndjson`), "victim");
    const db = messagesDb(data);
    rmSync(join(data, "events"), { recursive: true, force: true });
    symlinkSync(outside, join(data, "events"));
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineKinds: [], engineHomes: [] }, () => true, async () => {});
    expect(existsSync(join(outside, `${THREAD}.ndjson`))).toBe(true);
    expect(report.failed.some((p) => p.includes(`${THREAD}.ndjson`))).toBe(true);
  });

  it("CONFINE-ROOT-SYMLINK: an attachments root swapped for a link is never unlinked through the injected attachment deleter", async () => {
    const data = fresh("data");
    const outside = fresh("outside");
    const image = "0b7c1f2e-1111-4222-8333-444455556666.png";
    touch(join(outside, image), "victim");
    const db = messagesDb(data);
    db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)").run(THREAD, "m1", 1, "bot", "text", "hi", JSON.stringify({ attachments: [{ kind: "image", path: join(data, "attachments", image) }] }));
    rmSync(join(data, "attachments"), { recursive: true, force: true });
    symlinkSync(outside, join(data, "attachments"));
    // the production callback (attachments.deleteAttachment) checks the lexical parent only, then unlinks through the root
    const deleteAttachment = (path: string) => unlinkSync(path);
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db, deleteAttachment });
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineKinds: [], engineHomes: [] }, () => true, async () => {});
    expect(existsSync(join(outside, image))).toBe(true);
    expect(report.failed.some((p) => p.includes(image))).toBe(true);
  });
});

function messagesDb(dir: string) {
  const db = new DatabaseSync(join(dir, "messages.db"));
  openDatabases.push(db);
  db.exec("CREATE TABLE IF NOT EXISTS messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id))");
  return db;
}

function seed(data: string, fuigoHome: string, claudeHome: string, codexHome: string, db: DatabaseSync) {
  const desk = join(data, "workspaces", BOT, "threads", THREAD);
  touch(join(desk, "notes", "pipeline.md"), "mail");
  touch(join(data, "workspaces", THREAD, "agy-notes.md"), "mail");
  touch(join(data, "workspaces", BOT, "MEMORY.md"), "bot memory");
  touch(join(data, "workspaces", BOT, "threads", OTHER, "keep.md"));
  touch(join(data, "events", `${THREAD}.ndjson`));
  touch(join(data, "native", `${THREAD}.ndjson`));
  touch(join(data, "native", `${THREAD}.previous.ndjson`));
  touch(join(data, "events", `${OTHER}.ndjson`));
  touch(join(data, "skill-state", BOT, "task-bundles", THREAD, "a.json"));
  touch(join(data, "skill-state", BOT, "skills.json"));
  const image = "0b7c1f2e-1111-4222-8333-444455556666.png";
  const shared = "0b7c1f2e-1111-4222-8333-777788889999.png";
  touch(join(data, "attachments", image));
  touch(join(data, "attachments", shared));
  db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)").run(THREAD, "m1", 1, "bot", "text", "hi", JSON.stringify({ attachments: [{ kind: "image", path: join(data, "attachments", image) }, { kind: "image", path: join(data, "attachments", shared) }] }));
  db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)").run(OTHER, "m2", 1, "bot", "text", "hi", JSON.stringify({ attachments: [{ kind: "image", path: join(data, "attachments", shared) }] }));
  const fuigoSession = join(fuigoHome, "sessions", rustUrlEncode(desk), "01a0d905", "chat_history.jsonl");
  touch(fuigoSession);
  touch(join(fuigoHome, "sessions", rustUrlEncode(join(data, "workspaces", BOT)), "s", "chat_history.jsonl"));
  const claudeDir = join(claudeHome, "projects", desk.replace(/[^a-zA-Z0-9]/g, "-"));
  touch(join(claudeDir, "s1.jsonl"), `${JSON.stringify({ type: "user", cwd: desk })}\n`);
  touch(join(codexHome, "sessions", "2026", "09", "25", "rollout-2026-09-25T10-00-00-abc.jsonl"), `${JSON.stringify({ type: "session_meta", payload: { id: "abc", cwd: desk } })}\n`);
  touch(join(codexHome, "sessions", "2026", "09", "25", "rollout-2026-09-25T11-00-00-def.jsonl"), `${JSON.stringify({ type: "session_meta", payload: { id: "def", cwd: join(data, "workspaces", BOT) } })}\n`);
  return { desk, image, shared, fuigoSession, claudeDir };
}

describe("ConversationDeletions", () => {
  afterEach(() => { delete engineHistoryTestHooks.createWorker; });
  it("removes every file of the conversation and keeps what other conversations use", async () => {
    const data = fresh("data");
    const fuigoHome = fresh("fuigo");
    const claudeHome = fresh("claude");
    const codexHome = fresh("codex");
    const db = messagesDb(data);
    const seeded = seed(data, fuigoHome, claudeHome, codexHome, db);
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const order: string[] = [];
    const { report } = await runConversationDeletion(deletions, {
      threadIds: [THREAD],
      engineKinds: ["fuigoAgent", "customAcp", "grok", "piAgent", "openclawAgent"],
      engineHomes: [{ engine: "fuigo", home: fuigoHome }, { engine: "claude", home: claudeHome }, { engine: "codex", home: codexHome }],
    }, () => {
      db.prepare("DELETE FROM messages WHERE thread_id=?").run(THREAD);
      order.push("commit");
      return true;
    }, async () => {
      // settled after the commit, before any file goes
      order.push(existsSync(seeded.desk) ? "settle-before-files" : "settle-late");
    });
    expect(order).toEqual(["commit", "settle-before-files"]);

    expect(existsSync(seeded.desk)).toBe(false);
    expect(existsSync(join(data, "workspaces", THREAD))).toBe(false);
    expect(existsSync(join(data, "events", `${THREAD}.ndjson`))).toBe(false);
    expect(existsSync(join(data, "native", `${THREAD}.ndjson`))).toBe(false);
    expect(existsSync(join(data, "native", `${THREAD}.previous.ndjson`))).toBe(false);
    expect(existsSync(join(data, "skill-state", BOT, "task-bundles", THREAD))).toBe(false);
    expect(existsSync(join(data, "attachments", seeded.image))).toBe(false);
    expect(existsSync(path.dirname(path.dirname(seeded.fuigoSession)))).toBe(false);
    expect(existsSync(seeded.claudeDir)).toBe(false);
    expect(existsSync(join(codexHome, "sessions", "2026", "09", "25", "rollout-2026-09-25T10-00-00-abc.jsonl"))).toBe(false);
    // what belongs to the bot or another conversation stays
    expect(existsSync(join(data, "workspaces", BOT, "MEMORY.md"))).toBe(true);
    expect(existsSync(join(data, "workspaces", BOT, "threads", OTHER, "keep.md"))).toBe(true);
    expect(existsSync(join(data, "events", `${OTHER}.ndjson`))).toBe(true);
    expect(existsSync(join(data, "skill-state", BOT, "skills.json"))).toBe(true);
    expect(existsSync(join(data, "attachments", seeded.shared))).toBe(true);
    expect(existsSync(join(fuigoHome, "sessions", rustUrlEncode(join(data, "workspaces", BOT))))).toBe(true);
    expect(existsSync(join(codexHome, "sessions", "2026", "09", "25", "rollout-2026-09-25T11-00-00-def.jsonl"))).toBe(true);

    expect(report.failed).toEqual([]);
    expect(report.leftovers.map((item) => item.what)).toContain("your custom engine's own copy of this conversation");
    expect(report.leftovers.some((item) => item.what.includes("Grok"))).toBe(false);
    // OpenClaw is handled like the custom engine: its own sessions are named
    // honestly as left alone, never silently skipped and never guessed at.
    expect(report.leftovers).toContainEqual({ what: "OpenClaw's own copy of this conversation", where: "OpenClaw's history on this computer" });
    expect(deletions.pending()).toEqual([]);
    for (const item of report.leftovers) expect(`${item.what} ${item.where}`).not.toMatch(/\u2014|\bsafe(ly)?\b|\//i);
  });

  it("removes only this conversation's lines and side files from Claude Code's and Codex's shared history", async () => {
    const data = fresh("data");
    const claudeHome = fresh("claude");
    const codexHome = fresh("codex");
    const db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"), "x");
    const sid = "5f0c7f4e-1111-4222-8333-444455556666", otherSid = "5f0c7f4e-9999-4222-8333-444455556666";
    const project = join(claudeHome, "projects", desk.replace(/[^a-zA-Z0-9]/g, "-"));
    touch(join(project, `${sid}.jsonl`), `${JSON.stringify({ sessionId: sid, cwd: desk, slug: "quiet-river" })}\n`);
    touch(join(project, sid, "tool-results", "r.txt"), MARKER_TEXT);
    touch(join(claudeHome, "history.jsonl"), [
      JSON.stringify({ display: MARKER_TEXT, pastedContents: { 1: { contentHash: "aaaaaaaaaaaaaaaa" } }, timestamp: 1, project: desk, sessionId: sid }),
      JSON.stringify({ display: "older line, no session id", timestamp: 2, project: desk }),
      JSON.stringify({ display: "another project", pastedContents: { 1: { contentHash: "bbbbbbbbbbbbbbbb" } }, timestamp: 3, project: "/elsewhere", sessionId: otherSid }),
      "",
    ].join("\n"));
    touch(join(claudeHome, "paste-cache", "aaaaaaaaaaaaaaaa.txt"), MARKER_TEXT);
    touch(join(claudeHome, "paste-cache", "bbbbbbbbbbbbbbbb.txt"), "kept");
    for (const [dir, name] of [["file-history", `${sid}/abc@v1`], ["debug", `${sid}.txt`], ["tasks", `${sid}/1.json`], ["session-env", `${sid}/hook.sh`], ["image-cache", `${sid}/1.png`], ["uploads", `${sid}/f.pdf`], ["plans", "quiet-river.md"], ["plans", "quiet-river-agent-1.md"]]) touch(join(claudeHome, dir!, name!), MARKER_TEXT);
    touch(join(claudeHome, "file-history", otherSid, "x@v1"), "kept");
    touch(join(claudeHome, "plans", "loud-sea.md"), "kept");
    const tid = "019a0000-aaaa-7bbb-8ccc-000000000001";
    touch(join(codexHome, "sessions", "2026", "09", "25", `rollout-2026-09-25T10-00-00-${tid}.jsonl`), `${JSON.stringify({ type: "session_meta", payload: { id: tid, cwd: desk } })}\n`);
    touch(join(codexHome, "history.jsonl"), `${JSON.stringify({ session_id: tid, ts: 1, text: MARKER_TEXT })}\n${JSON.stringify({ session_id: "other", ts: 2, text: "kept" })}\n`);
    touch(join(codexHome, "session_index.jsonl"), `${JSON.stringify({ id: tid, thread_name: MARKER_TEXT })}\n${JSON.stringify({ id: "other", thread_name: "kept" })}\n`);
    touch(join(codexHome, "shell_snapshots", `${tid}.abc.sh`), "env");
    touch(join(codexHome, "shell_snapshots", "other.abc.sh"), "env");
    const state = new DatabaseSync(join(codexHome, "state_5.sqlite"));
    state.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, cwd TEXT, first_user_message TEXT); CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT);");
    state.prepare("INSERT INTO threads VALUES(?,?,?)").run(tid, desk, MARKER_TEXT);
    state.prepare("INSERT INTO threads VALUES(?,?,?)").run("other", "/elsewhere", "kept");
    state.close();
    const logs = new DatabaseSync(join(codexHome, "logs_2.sqlite"));
    logs.exec("CREATE TABLE logs(thread_id TEXT, feedback_log_body TEXT)");
    logs.prepare("INSERT INTO logs VALUES(?,?)").run(tid, MARKER_TEXT);
    logs.close();

    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "claude", home: claudeHome }, { engine: "codex", home: codexHome }] }, () => true);
    expect(report.failed).toEqual([]);
    expect(existsSync(project)).toBe(false);
    const history = readFileSync(join(claudeHome, "history.jsonl"), "utf8");
    expect(history).not.toContain(MARKER_TEXT);
    expect(history).not.toContain("older line");
    expect(history).toContain("another project");
    expect(existsSync(join(claudeHome, "history.jsonl.lock"))).toBe(false);
    expect(existsSync(join(claudeHome, "paste-cache", "aaaaaaaaaaaaaaaa.txt"))).toBe(false);
    expect(existsSync(join(claudeHome, "paste-cache", "bbbbbbbbbbbbbbbb.txt"))).toBe(true);
    for (const [dir, name] of [["file-history", sid], ["debug", `${sid}.txt`], ["tasks", sid], ["session-env", sid], ["image-cache", sid], ["uploads", sid], ["plans", "quiet-river.md"], ["plans", "quiet-river-agent-1.md"]]) expect(existsSync(join(claudeHome, dir!, name!)), `${dir}/${name}`).toBe(false);
    expect(existsSync(join(claudeHome, "file-history", otherSid))).toBe(true);
    expect(existsSync(join(claudeHome, "plans", "loud-sea.md"))).toBe(true);
    for (const file of ["history.jsonl", "session_index.jsonl"]) {
      const text = readFileSync(join(codexHome, file), "utf8");
      expect(text).not.toContain(MARKER_TEXT);
      expect(text).toContain("kept");
    }
    expect(existsSync(join(codexHome, "shell_snapshots", `${tid}.abc.sh`))).toBe(false);
    expect(existsSync(join(codexHome, "shell_snapshots", "other.abc.sh"))).toBe(true);
    const after = new DatabaseSync(join(codexHome, "state_5.sqlite"));
    expect(after.prepare("SELECT id FROM threads").all().map((row) => row.id)).toEqual(["other"]);
    after.close();
    for (const file of ["state_5.sqlite", "logs_2.sqlite"]) expect(readFileSync(join(codexHome, file)).includes(MARKER_TEXT), file).toBe(false);
  });

  it("leaves a Claude Code folder whose sessions name another folder", async () => {
    const data = fresh("data");
    const claudeHome = fresh("claude");
    const db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    const dir = join(claudeHome, "projects", desk.replace(/[^a-zA-Z0-9]/g, "-"));
    touch(join(dir, "s1.jsonl"), `${JSON.stringify({ cwd: desk.replace(/threads/, "threads-") })}\n`);
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "claude", home: claudeHome }] }, () => true);
    expect(existsSync(dir)).toBe(true);
    expect(report.leftovers.some((item) => item.what === "Claude Code's history of this conversation")).toBe(true);
  });

  it("removes a shrunk session's full backup with the session when the folder name is shared with another folder", async () => {
    quietWindowsHistoryWorker();
    const data = fresh("data");
    const claudeHome = fresh("claude");
    const db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    const dir = join(claudeHome, "projects", desk.replace(/[^a-zA-Z0-9]/g, "-"));
    const sid = "0f3a2b1c-0000-4000-8000-00000000aaaa";
    touch(join(dir, `${sid}.jsonl`), `${JSON.stringify({ cwd: desk, message: { content: "shrunk" } })}\n`);
    touch(join(dir, `${sid}.jsonl.pre-shrink`), `${JSON.stringify({ cwd: desk, message: { content: MARKER_TEXT } })}\n`);
    touch(join(dir, "other.jsonl"), `${JSON.stringify({ cwd: `${desk}-other` })}\n`);
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "claude", home: claudeHome }] }, () => true);
    expect(report.failed).toEqual([]);
    expect(existsSync(join(dir, `${sid}.jsonl`))).toBe(false);
    expect(existsSync(join(dir, `${sid}.jsonl.pre-shrink`))).toBe(false);
    expect(existsSync(join(dir, "other.jsonl"))).toBe(true);
  });

  it("removes a shrunk session's full backup that outlived its session file, and keeps another folder's backup", async () => {
    quietWindowsHistoryWorker();
    const data = fresh("data");
    const claudeHome = fresh("claude");
    const db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    const dir = join(claudeHome, "projects", desk.replace(/[^a-zA-Z0-9]/g, "-"));
    const sid = "0f3a2b1c-0000-4000-8000-00000000bbbb";
    touch(join(dir, `${sid}.jsonl.pre-shrink`), `${JSON.stringify({ cwd: desk, message: { content: MARKER_TEXT } })}\n`);
    touch(join(dir, "other.jsonl"), `${JSON.stringify({ cwd: `${desk}-other` })}\n`);
    touch(join(dir, "other.jsonl.pre-shrink"), `${JSON.stringify({ cwd: `${desk}-other`, message: { content: "kept" } })}\n`);
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "claude", home: claudeHome }] }, () => true);
    expect(report.failed).toEqual([]);
    expect(existsSync(join(dir, `${sid}.jsonl.pre-shrink`))).toBe(false);
    expect(existsSync(join(dir, "other.jsonl.pre-shrink"))).toBe(true);
  });

  it("removes the temporary copy a killed shrink left beside a shared folder's sessions", async () => {
    const data = fresh("data");
    const claudeHome = fresh("claude");
    const db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    const dir = join(claudeHome, "projects", desk.replace(/[^a-zA-Z0-9]/g, "-"));
    const sid = "0f3a2b1c-0000-4000-8000-00000000cccc";
    touch(join(dir, `${sid}.jsonl.shrinking`), `${JSON.stringify({ cwd: desk, message: { content: MARKER_TEXT } })}\n`);
    touch(join(dir, "other.jsonl"), `${JSON.stringify({ cwd: `${desk}-other` })}\n`);
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "claude", home: claudeHome }] }, () => true);
    expect(report.failed).toEqual([]);
    expect(existsSync(join(dir, `${sid}.jsonl.shrinking`))).toBe(false);
    expect(existsSync(join(dir, "other.jsonl"))).toBe(true);
  });

  it("keeps a plan file that only another folder's shrink backup still names", async () => {
    const data = fresh("data");
    const claudeHome = fresh("claude");
    const db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    const dir = join(claudeHome, "projects", desk.replace(/[^a-zA-Z0-9]/g, "-"));
    touch(join(dir, "mine.jsonl"), `${JSON.stringify({ cwd: desk, slug: "quiet-river" })}\n`);
    touch(join(dir, "other.jsonl"), `${JSON.stringify({ cwd: `${desk}-other` })}\n`);
    touch(join(dir, "other.jsonl.pre-shrink"), `${JSON.stringify({ cwd: `${desk}-other`, slug: "quiet-river" })}\n`);
    touch(join(claudeHome, "plans", "quiet-river.md"), "kept");
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "claude", home: claudeHome }] }, () => true);
    expect(report.failed).toEqual([]);
    expect(existsSync(join(dir, "mine.jsonl"))).toBe(false);
    expect(existsSync(join(claudeHome, "plans", "quiet-river.md"))).toBe(true);
  });

  it("names Fuigo's memory folder the way Fuigo does, outside a git repository", () => {
    // blake3 of the customer's folder, from the blake3 crate's C reference
    expect(fuigoMemoryKey(`C:\\cust\\wd\\data\\workspaces\\${BOT}\\threads\\${THREAD}`)).toBe(`${THREAD}-175c01e3`);
    expect(fuigoMemoryKey("/Users/a/My Project")).toMatch(/^my-project-[0-9a-f]{8}$/);
    const repo = fresh("repo");
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, "sub", "deeper"), { recursive: true });
    expect(insideGitRepository(join(repo, "sub", "deeper"))).toBe(true);
    expect(insideGitRepository(fresh("plain"))).toBe(false);
  });

  it("removes only the deleted sessions' lines from Fuigo's shared log, keeping its inode", () => {
    const dir = fresh("log");
    const log = join(dir, "unified.jsonl");
    writeFileSync(log, [JSON.stringify({ sid: "gone", msg: MARKER_TEXT }), JSON.stringify({ sid: "kept", msg: "other" }), "{torn", JSON.stringify({ msg: "no session" }), ""].join("\n"));
    const inode = lstatSync(log).ino;
    expect(scrubLog(log, (row) => row.sid === "gone")).toBe(1);
    expect(lstatSync(log).ino).toBe(inode);
    const text = readFileSync(log, "utf8");
    expect(text).not.toContain(MARKER_TEXT);
    expect(text).toContain("\"kept\"");
    expect(text).toContain("{torn");
    expect(text).toContain("no session");
  });

  it("Windows deletion removes the session and search row under lower-case fuigo_home", async () => {
    const data = fresh("data"), home = fresh("home"), scoped = fresh("fuigo"), db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "notes.md"));
    const session = join("sessions", fuigoSessionKey(desk), "01a0d905", "chat_history.jsonl");
    touch(join(scoped, session), MARKER_TEXT);
    touch(join(home, ".fuigo", session), "other account");
    const index = join(scoped, "sessions", "session_search.sqlite");
    fuigoSearchIndex(index, [{ id: "01a0d905", cwd: desk, title: "Test", content: MARKER_TEXT }]).close();
    const env = { HOME: home, fuigo_home: scoped };
    const platform = process.platform;
    let engineHomes;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      engineHomes = engineHomeFor("fuigo", env);
    } finally { Object.defineProperty(process, "platform", { value: platform }); }
    await runConversationDeletion(new ConversationDeletions({ dataDir: data, database: () => db }), { threadIds: [THREAD], engineHomes }, () => true);
    expect(existsSync(join(scoped, session))).toBe(false);
    expect(fileHas(index, MARKER_TEXT)).toBe(false);
    expect(readFileSync(join(home, ".fuigo", session), "utf8")).toBe("other account");
  });

  it("finds a long Fuigo folder by its hashed name, and its log lines and memory notes", async () => {
    quietWindowsHistoryWorker();
    const data = join(fresh("data"), "d".repeat(120));
    mkdirSync(data, { recursive: true });
    const fuigoHome = fresh("fuigo");
    const db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    const key = fuigoSessionKey(desk);
    expect(key).toMatch(new RegExp(`^${THREAD}-[0-9a-f]{16}$`));
    const ours = join(fuigoHome, "sessions", key);
    const theirs = join(fuigoHome, "sessions", `${THREAD}-fedcba9876543210`);
    touch(join(ours, ".cwd"), desk);
    touch(join(ours, "01a0d905", "chat_history.jsonl"), MARKER_TEXT);
    touch(join(theirs, ".cwd"), `${desk}-other`);
    touch(join(fuigoHome, "logs", "unified.jsonl"), `${JSON.stringify({ sid: "01a0d905", msg: MARKER_TEXT })}\n${JSON.stringify({ sid: "other", msg: "kept" })}\n`);
    const memory = join(fuigoHome, "memory", fuigoMemoryKey(realpathSync.native(desk)));
    const otherMemory = join(fuigoHome, "memory", "project-0123abcd");
    touch(join(memory, "notes.md"), MARKER_TEXT);
    touch(join(otherMemory, "notes.md"), "kept");
    // 0.1.60 Linux D5: the search index kept the conversation's words
    const index = join(fuigoHome, "sessions", "session_search.sqlite");
    fuigoSearchIndex(index, [
      { id: "01a0d905", cwd: desk, title: "Copy bot setup", content: `${MARKER_TEXT} xylophonequartz` },
      { id: "01a0ffff", cwd: realpathSync.native(desk), title: "Earlier session of this conversation", content: MARKER_TEXT },
      { id: "01a0aaaa", cwd: `${desk}-other`, title: "Another conversation", content: "kept words" },
    ]).close();
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "fuigo", home: fuigoHome }] }, () => true);
    const after = new DatabaseSync(index);
    expect(after.prepare("SELECT session_id FROM session_docs").all().map((row) => row.session_id)).toEqual(["01a0aaaa"]);
    expect(after.prepare("SELECT rowid FROM session_docs_fts WHERE session_docs_fts MATCH 'xylophonequartz'").all()).toEqual([]);
    expect(after.prepare("SELECT count(*) AS n FROM session_docs_fts WHERE session_docs_fts MATCH 'kept'").get()).toEqual({ n: 1 });
    after.close();
    expect(fileHas(index, MARKER_TEXT)).toBe(false);
    expect(fileHas(index, "xylophonequartz")).toBe(false);
    expect(existsSync(ours)).toBe(false);
    expect(existsSync(theirs)).toBe(true);
    expect(existsSync(memory)).toBe(false);
    expect(existsSync(otherMemory)).toBe(true);
    const log = readFileSync(join(fuigoHome, "logs", "unified.jsonl"), "utf8");
    expect(log).not.toContain(MARKER_TEXT);
    expect(log).toContain("kept");
  });

  it("scrubs Fuigo's search index while Fuigo has it open, and waits out a writer holding it", async () => {
    const dir = fresh("fuigo-index");
    const index = join(dir, "session_search.sqlite");
    // Fuigo holds the database open (WAL, idle between writes)
    const open = fuigoSearchIndex(index, [
      { id: "gone-1", cwd: "/w/threads/t", title: "zzqqgone", content: `${MARKER_TEXT} xylophonequartz` },
      { id: "kept-1", cwd: "/w/threads/u", title: "zzqqkept", content: "kept words" },
    ]);
    // and another Fuigo process is in the middle of a write for 800 ms
    const writer = spawn(process.execPath, ["-e", `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(${JSON.stringify(index)});
      db.exec("BEGIN IMMEDIATE"); console.log("locked");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
      db.exec("COMMIT"); db.close();`], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve) => writer.stdout!.once("data", () => resolve()));
    const started = Date.now();
    expect(scrubSearch(index, ["gone-1"], []).changed).toBe(true);
    expect(Date.now() - started).toBeGreaterThan(300);
    await new Promise((resolve) => writer.once("exit", resolve));
    expect(open.prepare("SELECT session_id FROM session_docs").all().map((row) => row.session_id)).toEqual(["kept-1"]);
    open.close();
    expect(fileHas(index, MARKER_TEXT)).toBe(false);
    expect(fileHas(index, "xylophonequartz")).toBe(false);
    // nothing of ours: nothing changed
    expect(scrubSearch(index, ["absent"], ["/nowhere"]).changed).toBe(false);
    expect(scrubSearch(index, [], []).changed).toBe(false);
  });

  // 0.1.60 low (Windows RE-TEST 3/4 L6): Fuigo rewrites a session's search
  // row as the conversation grows, without secure_delete, so earlier copies
  // of its text sit in the file's free pages. Deleting the conversation
  // removed the live row and left those copies readable in a raw scan.
  it("leaves no earlier copy of the conversation's text in Fuigo's free pages", () => {
    const dir = fresh("fuigo-freed");
    const index = join(dir, "session_search.sqlite");
    const db = fuigoSearchIndex(index, [
      { id: "gone-1", cwd: "/w/threads/t", title: "zzqqgone", content: "first draft quetzalmarmot" },
      { id: "kept-1", cwd: "/w/threads/u", title: "zzqqkept", content: "kept words" },
    ]);
    // Fuigo's own later writes: the row grows, the old pages are freed as-is.
    for (let i = 0; i < 4; i++) db.prepare("UPDATE session_docs SET content = ? WHERE session_id = 'gone-1'").run(`first draft quetzalmarmot and more ${"x".repeat(3000 * (i + 1))}`);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    expect(scrubSearch(index, ["gone-1"], []).changed).toBe(true);
    expect(fileHas(index, "quetzalmarmot")).toBe(false);
    expect(fileHas(index, "kept words")).toBe(true);
  });

  // Audit: a conversation deleted on 0.1.60 left copies in free pages, and a
  // later scrub found no rows to delete, so it never vacuumed them away.
  it("clears free-page copies a scrub finds even when no row is left to delete", () => {
    const dir = fresh("fuigo-old-residue");
    const index = join(dir, "session_search.sqlite");
    const db = fuigoSearchIndex(index, [
      { id: "old-1", cwd: "/w/threads/o", title: "zzqqold", content: `earlier words okapiheron ${"y".repeat(8000)}` },
      { id: "kept-1", cwd: "/w/threads/u", title: "zzqqkept", content: "kept words" },
    ]);
    db.exec("DELETE FROM session_docs WHERE session_id = 'old-1'");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    expect(fileHas(index, "okapiheron")).toBe(true);
    expect(scrubSearch(index, ["old-1"], []).changed).toBe(false);
    expect(fileHas(index, "okapiheron")).toBe(false);
    expect(fileHas(index, "kept words")).toBe(true);
  });

  it("reports a folder shared with other conversations instead of removing it", async () => {
    const data = fresh("data");
    const picked = fresh("picked");
    touch(join(picked, "work.md"));
    const db = messagesDb(data);
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], sharedFolders: [picked] }, () => true);
    expect(existsSync(join(picked, "work.md"))).toBe(true);
    expect(report.leftovers).toContainEqual({ what: "Files this conversation made there, and the engine's history for that folder", where: `the folder "${path.basename(picked)}" you chose` });
  });

  it("drops the record and removes nothing when the delete is refused", async () => {
    const data = fresh("data");
    const db = messagesDb(data);
    touch(join(data, "events", `${THREAD}.ndjson`));
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { result } = await runConversationDeletion(deletions, { threadIds: [THREAD] }, () => null);
    expect(result).toBeNull();
    expect(existsSync(join(data, "events", `${THREAD}.ndjson`))).toBe(true);
    expect(deletions.pending()).toEqual([]);
    await expect(runConversationDeletion(deletions, { threadIds: [THREAD] }, () => { throw new Error("roster write failed"); })).rejects.toThrow("roster write failed");
    expect(existsSync(join(data, "events", `${THREAD}.ndjson`))).toBe(true);
    expect(deletions.pending()).toEqual([]);
  });

  it("finishes an interrupted delete at boot and drops one that never committed", async () => {
    const data = fresh("data");
    const db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "notes.md"));
    touch(join(data, "events", `${THREAD}.ndjson`));
    touch(join(data, "events", `${OTHER}.ndjson`));
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    // a crash after the record and before any file was removed
    deletions.begin({ threadIds: [THREAD] });
    deletions.begin({ threadIds: [OTHER] });
    expect(deletions.pending()).toHaveLength(2);
    const rowsDeleted: string[] = [];
    const restarted = new ConversationDeletions({ dataDir: data, database: () => db });
    expect(await restarted.reconcile((threadId) => threadId === OTHER, (threadId) => rowsDeleted.push(threadId))).toBe(1);
    expect(rowsDeleted).toEqual([THREAD]);
    expect(existsSync(desk)).toBe(false);
    expect(existsSync(join(data, "events", `${THREAD}.ndjson`))).toBe(false);
    expect(existsSync(join(data, "events", `${OTHER}.ndjson`))).toBe(true);
    expect(restarted.pending()).toEqual([]);
  });

  it.each([["after startup", false], ["after a manual try while indexing", true]] as const)("index completion settles a live attachment debt and keeps an interrupted record missed at triage %s", async (_label, manuallyTried) => {
    const data = fresh("attachment-recovery"), db = messagesDb(data);
    db.exec(`CREATE TABLE transcript_index_state(name TEXT PRIMARY KEY, done INTEGER, cursor INTEGER, skipped INTEGER);
      CREATE TABLE attachment_name(name TEXT, thread_id TEXT, id TEXT, PRIMARY KEY(name,thread_id,id));`);
    const put = db.prepare("INSERT INTO messages VALUES(?, 'message', 1, 'user', 'text', '', ?)");
    const drop = db.prepare("DELETE FROM messages WHERE thread_id=?");
    const interruptedFile = join(data, "attachments", `${THREAD}.txt`), liveFile = join(data, "attachments", `${OTHER}.txt`);
    touch(interruptedFile, "interrupted attachment"); touch(liveFile, "live attachment");
    put.run(THREAD, JSON.stringify({ text: basename(interruptedFile) }));
    put.run(OTHER, JSON.stringify({ text: basename(liveFile) }));
    const before = new ConversationDeletions({ dataDir: data, database: () => db });
    const interrupted = before.begin({ threadIds: [THREAD] });
    expect(interrupted.deferredAttachments).toEqual([basename(interruptedFile)]);
    drop.run(THREAD);
    before.dispose();
    const resumed = new ConversationDeletions({ dataDir: data, database: () => db });
    try {
      const saved = `${resumed.journal}.held`;
      renameSync(resumed.journal, saved);
      mkdirSync(resumed.journal);
      const bootIds = resumed.triage(() => false, () => {});
      expect(bootIds).toEqual([]);
      renameSync(resumed.journal, `${resumed.journal}.blocked`);
      renameSync(saved, resumed.journal);
      await resumed.resumeAfterBoot(bootIds);
      if (manuallyTried) expect((await resumed.retryNow()).started).toBe(1);
      await runConversationDeletion(resumed, { threadIds: [OTHER] }, () => { drop.run(OTHER); return true; });
      expect(existsSync(liveFile)).toBe(true);
      expect(indexAttachmentNamesChunk(db)).toBe(false);
      notifyAttachmentIndexComplete();
      await expect.poll(() => existsSync(liveFile)).toBe(false);
      expect(resumed.pending().map(entry => entry.id)).toEqual([interrupted.id]);
      expect(readFileSync(interruptedFile, "utf8")).toBe("interrupted attachment");
    } finally { resumed.dispose(); }
  });

  // W-D8 (0.1.60 Windows): a workspace keeps read-only skill files in
  // .murage-procedures. The Node inside Electron could not remove them on
  // Windows (EPERM), so Delete left the folder and the boot retry failed the
  // same way. A read-only folder does the same to rmSync on macOS and Linux.
  it("removes a workspace holding read-only skill files, at delete and on the boot retry (W-D8)", async () => {
    const readOnlyDesk = (data: string, threadId: string) => {
      const desk = join(data, "workspaces", BOT, "threads", threadId), skill = join(desk, ".murage-procedures", "skills", "research");
      touch(join(skill, "SKILL.md"), "procedure");
      chmodSync(join(skill, "SKILL.md"), 0o444); chmodSync(skill, 0o555); chmodSync(join(desk, ".murage-procedures"), 0o555);
      return desk;
    };
    const data = fresh("data");
    const db = messagesDb(data);
    const desk = readOnlyDesk(data, THREAD);
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const report = await deletions.finish(deletions.begin({ threadIds: [THREAD] }));
    expect(report.failed).toEqual([]);
    expect(existsSync(desk)).toBe(false);
    expect(deletions.pending()).toEqual([]);
    // Interrupted before the files went: the next start finishes it.
    const other = readOnlyDesk(data, OTHER);
    deletions.begin({ threadIds: [OTHER] });
    const restarted = new ConversationDeletions({ dataDir: data, database: () => db });
    expect(await restarted.reconcile(() => false, () => {})).toBe(1);
    expect(existsSync(other)).toBe(false);
    expect(restarted.pending()).toEqual([]);
  });

  it("gives write permission back without following a link out of the folder (W-D8)", () => {
    const root = fresh("ro"), outside = fresh("ro-outside");
    touch(join(outside, "keep.txt")); chmodSync(join(outside, "keep.txt"), 0o444);
    touch(join(root, "target", "inner", "f.txt")); chmodSync(join(root, "target", "inner", "f.txt"), 0o444); chmodSync(join(root, "target", "inner"), 0o555);
    symlinkSync(outside, join(root, "target", "link"));
    expect(removeConfined(root, join(root, "target"))).toBe("removed");
    expect(lstatSync(join(outside, "keep.txt")).mode & 0o777).toBe(0o444);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });

  it("ignores ids that are not plain ids", async () => {
    const data = fresh("data");
    const db = messagesDb(data);
    touch(join(data, "bots.json"), "{}");
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const entry = deletions.begin({ threadIds: ["../bots", ".."] });
    expect(entry.threadIds).toEqual([]);
    await deletions.finish({ ...entry, threadIds: ["../bots"], desks: [{ botId: "..", threadId: "../x" }], attachments: ["../bots.json"], artifactBlobs: ["../bots.json"] });
    expect(existsSync(join(data, "bots.json"))).toBe(true);
  });
});

// 1.0.2: the engines' own files are rewritten in a worker thread, one deletion at a time, and a job that cannot finish keeps
// the pending record so the next start runs it again.
describe("engine history off the main thread", () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  afterEach(() => { process.off("unhandledRejection", onUnhandled); for (const key of Object.keys(engineHistoryTestHooks)) delete (engineHistoryTestHooks as Record<string, unknown>)[key]; });

  it("a worker that dies mid-job fails every home, keeps the pending record and raises no rejection", async () => {
    process.on("unhandledRejection", onUnhandled);
    const data = fresh("data"), claudeHome = fresh("claude"), dir = fresh("silent");
    const db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    touch(join(claudeHome, "projects", desk.replace(/[^a-zA-Z0-9]/g, "-"), "s1.jsonl"), `${JSON.stringify({ type: "user", cwd: desk })}\n`);
    const silent = join(dir, "silent-worker.mjs");
    writeFileSync(silent, 'import { parentPort } from "node:worker_threads"; parentPort.once("message", () => { setInterval(() => {}, 1000); });\n');
    engineHistoryTestHooks.createWorker = () => new Worker(silent);
    engineHistoryTestHooks.onWorker = (worker) => { setTimeout(() => { void worker.terminate(); }, 100); };
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "claude", home: claudeHome }] }, () => true);
    expect(report.failed).toEqual([claudeHome]);
    expect(deletions.pending()).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(unhandled).toEqual([]);
    // the boot retry, on a healthy worker, finishes it
    for (const key of Object.keys(engineHistoryTestHooks)) delete (engineHistoryTestHooks as Record<string, unknown>)[key];
    expect(await new ConversationDeletions({ dataDir: data, database: () => db }).reconcile(() => false, () => {})).toBe(1);
    expect(existsSync(join(claudeHome, "projects", desk.replace(/[^a-zA-Z0-9]/g, "-")))).toBe(false);
  });

  it("a worker that cannot be started does NOT run the removal on the calling thread: the job fails with a reason and the files are untouched", async () => {
    const claudeHome = fresh("claude"), desk = join(fresh("data"), "workspaces", BOT, "threads", THREAD);
    const project = join(claudeHome, "projects", desk.replace(/[^a-zA-Z0-9]/g, "-"));
    touch(join(project, "s1.jsonl"), `${JSON.stringify({ type: "user", cwd: desk })}\n`);
    const result = await runEngineHistoryOffThread({ homes: [{ engine: "claude", home: claudeHome }], folders: [desk], memoryFolders: [], sessions: {} }, { createWorker: () => { throw new Error("no thread"); } });
    expect(result.failed).toEqual([claudeHome]);
    expect(result.homeReasons).toEqual({ [`claude\0${claudeHome}`]: "worker-unavailable" });
    expect(existsSync(project)).toBe(true);
  });

  /** Rewrites a 100 MB Fuigo search index through a deletion and checks everything that is correctness: the work ran in a worker thread, the
   * journal was not written while it ran, and the deleted conversation is gone from the index. Returns the longest main-loop stall in ms. */
  const rewriteBigFuigoIndex = async (): Promise<number> => {
    const data = fresh("data"), fuigoHome = fresh("fuigo"), db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    const index = join(fuigoHome, "sessions", "session_search.sqlite");
    const rows = Array.from({ length: 40 }, (_, i) => ({ id: i === 0 ? "gone-1" : `kept-${i}`, cwd: i === 0 ? desk : `/w/threads/${i}`, title: `t${i}`, content: i === 0 ? "first draft quetzalmarmot" : "x" }));
    const seeded = fuigoSearchIndex(index, rows);
    seeded.exec("BEGIN");
    const bulk = seeded.prepare("UPDATE session_docs SET content = ? WHERE session_id = ?");
    for (let i = 1; i < 40; i++) bulk.run(Array.from({ length: 2600 }, (_, j) => `w${(i * 7919 + j * 104729) % 99991}`).join(" ").repeat(150).slice(0, 2_600_000), `kept-${i}`);
    seeded.exec("COMMIT");
    seeded.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    seeded.close();
    expect(statSync(index).size).toBeGreaterThan(100 * 1024 * 1024);
    let threadId = -1;
    // the pending record is written (and fsynced) on this thread only between jobs, never while a worker rewrites the engine's files: an
    // fsync then waits behind that worker's writes on the same drive and stalls the loop
    const journal = join(data, "pending-deletions.json");
    const writesWhileRunning: string[] = [];
    quietWindowsHistoryWorker();
    engineHistoryTestHooks.onWorker = (worker) => {
      threadId = worker.threadId;
      const atStart = atomicWriteCount(journal);
      worker.on("message", (message: { type?: string; key?: string; index?: number }) => { if (atomicWriteCount(journal) !== atStart) writesWhileRunning.push(`${message.type} ${message.index ?? ""}`); });
    };
    const histogram = monitorEventLoopDelay({ resolution: 5 });
    histogram.enable();
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    touch(join(fuigoHome, "sessions", rustUrlEncode(desk), "s1", "chat_history.jsonl"));
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "fuigo", home: fuigoHome }] }, () => true);
    histogram.disable();
    expect(report.failed).toEqual([]);
    expect(threadId).toBeGreaterThan(0); // it ran in a worker thread, not the main one (thread id 0)
    expect(writesWhileRunning).toEqual([]);
    expect(fileHas(index, "quetzalmarmot")).toBe(false);
    return histogram.max / 1e6;
  };

  it("rewrites a 100 MB Fuigo search index in a worker thread and removes the conversation from it", { timeout: 180_000 }, async () => {
    await rewriteBigFuigoIndex();
  });

  // The main loop's longest stall is a wall-clock budget: the 7 GB hosted macOS runner measured 93 ms against 50 on a loaded shard (CI 39372090335),
  // so it is asserted where the hardware is dedicated (nightly.yml); correctness above stays in per-push CI everywhere. The budget is per OS, as in
  // perf-budgets 27e3b79fa: the nightly macOS runner measured 93 and 58 ms, so macOS gets 150 and Windows 200; Linux keeps 50.
  const STALL_BUDGET_MS = process.platform === "darwin" ? 150 : process.platform === "win32" ? 200 : 50;
  it(`keeps the main loop free while a 100 MB Fuigo search index is rewritten (longest stall under ${STALL_BUDGET_MS} ms)`, { timeout: 180_000, tags: ["perf-budget"] }, async () => {
    expect(await rewriteBigFuigoIndex()).toBeLessThan(STALL_BUDGET_MS);
  });

  it("two deletions at once run one after the other, and both rewrites of the shared history survive", async () => {
    const data = fresh("data"), codexHome = fresh("codex"), db = messagesDb(data);
    const second = "thread-two";
    const tidA = "019a0000-aaaa-7bbb-8ccc-00000000000a", tidB = "019a0000-aaaa-7bbb-8ccc-00000000000b";
    const deskA = join(data, "workspaces", BOT, "threads", THREAD), deskB = join(data, "workspaces", BOT, "threads", second);
    touch(join(deskA, "a.md")); touch(join(deskB, "b.md"));
    for (const [tid, desk] of [[tidA, deskA], [tidB, deskB]]) touch(join(codexHome, "sessions", "2026", "09", "25", `rollout-2026-09-25T10-00-00-${tid}.jsonl`), `${JSON.stringify({ type: "session_meta", payload: { id: tid, cwd: desk } })}\n`);
    const lines = (n: number) => Array.from({ length: n }, (_, i) => [JSON.stringify({ session_id: tidA, ts: i, text: `a${i}` }), JSON.stringify({ session_id: tidB, ts: i, text: `b${i}` }), JSON.stringify({ session_id: "other", ts: i, text: `k${i}` })].join("\n")).join("\n") + "\n";
    touch(join(codexHome, "history.jsonl"), lines(2000));
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const run = (id: string) => runConversationDeletion(deletions, { threadIds: [id], engineHomes: [{ engine: "codex", home: codexHome }] }, () => true);
    const [one, two] = await Promise.all([run(THREAD), run(second)]);
    expect(one.report.failed).toEqual([]); expect(two.report.failed).toEqual([]);
    const history = readFileSync(join(codexHome, "history.jsonl"), "utf8");
    expect(history).not.toMatch(/"text":"[ab]\d/); // the words of both conversations are gone (their ids stay: an id is not their words)
    expect(history).toContain(tidA); expect(history).toContain(tidB);
    const rows = history.split("\n").filter(Boolean);
    expect(rows).toHaveLength(6000); // the rows of the two conversations are blanked in place, not cut
    for (const row of rows) expect(() => JSON.parse(row)).not.toThrow();
    expect(rows.filter((row) => row.includes('"other"'))).toHaveLength(2000); // the bystander's rows are all there
  }, 60_000);
});

// r9: what an interrupted or incomplete engine cleanup must not lose, and what must not count as done.
describe("engine cleanup survives an interruption and is never reported done while text remains (r9)", () => {
  afterEach(() => {
    for (const key of Object.keys(engineHistoryTestHooks)) delete (engineHistoryTestHooks as Record<string, unknown>)[key];
  });
  const noRows = () => undefined;

  it("finding 1 (Codex): a history rewrite that fails after the rollouts are gone is finished by the replay from the saved thread ids", async () => {
    const data = fresh("data"), codexHome = fresh("codex"), sqliteHome = fresh("codex-sql"), db = messagesDb(data);
    const tid = "019a0000-aaaa-7bbb-8ccc-0000000000c1";
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    const rollout = join(codexHome, "sessions", "2026", "09", "25", `rollout-2026-09-25T10-00-00-${tid}.jsonl`);
    touch(rollout, `${JSON.stringify({ type: "session_meta", payload: { id: tid, cwd: desk } })}\n`);
    touch(join(codexHome, "history.jsonl"), `${JSON.stringify({ session_id: tid, text: "private-codex-words" })}\n${JSON.stringify({ session_id: "other", text: "keep" })}\n`);
    const state = new DatabaseSync(join(sqliteHome, "state_1.sqlite"));
    state.exec("PRAGMA journal_mode=WAL; CREATE TABLE threads(id TEXT, title TEXT); CREATE TABLE logs(thread_id TEXT, body TEXT);");
    state.prepare("INSERT INTO threads VALUES(?,?)").run(tid, "private-codex-title");
    state.prepare("INSERT INTO logs VALUES(?,?)").run(tid, "private-codex-log");
    state.close();
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    chmodSync(join(codexHome, "history.jsonl"), 0o444); // history.jsonl cannot be opened for writing, after the rollouts are removed
    try {
      const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "codex", home: codexHome, sqliteHome }] }, () => true);
      expect(report.failed).toContain(join(codexHome, "history.jsonl"));
    } finally { chmodSync(join(codexHome, "history.jsonl"), 0o644); }
    expect(existsSync(rollout)).toBe(false); // the thread id can no longer be found by looking
    const [saved] = deletions.pending();
    expect(saved).toBeDefined();
    expect(Object.values(saved!.engineDiscovery ?? {}).some((home) => home.threadIds?.includes(tid))).toBe(true);
    expect(await new ConversationDeletions({ dataDir: data, database: () => db }).reconcile(() => false, noRows)).toBe(1);
    expect(readFileSync(join(codexHome, "history.jsonl"), "utf8")).not.toContain("private-codex-words");
    expect(readFileSync(join(codexHome, "history.jsonl"), "utf8")).toContain("keep");
    const after = new DatabaseSync(join(sqliteHome, "state_1.sqlite"));
    expect(after.prepare("SELECT count(*) AS n FROM threads").get()?.n).toBe(0);
    expect(after.prepare("SELECT count(*) AS n FROM logs").get()?.n).toBe(0);
    after.close();
    expect(fileHas(join(sqliteHome, "state_1.sqlite"), "private-codex-title")).toBe(false);
    expect(new ConversationDeletions({ dataDir: data, database: () => db }).pending()).toEqual([]);
  });

  it("finding 1 (Fuigo): session folders removed before the shared log is scrubbed; the replay still scrubs it by the saved session ids", async () => {
    quietWindowsHistoryWorker();
    const data = fresh("data"), fuigoHome = fresh("fuigo"), db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    touch(join(fuigoHome, "sessions", fuigoSessionKey(desk), "s-private-1", "chat_history.jsonl"));
    const log = join(fuigoHome, "logs", "unified.jsonl");
    touch(log, `${JSON.stringify({ sid: "s-private-1", text: "private-fuigo-words" })}\n${JSON.stringify({ sid: "s-other", text: "keep" })}\n`);
    const index = join(fuigoHome, "sessions", "session_search.sqlite");
    const seeded = fuigoSearchIndex(index, [{ id: "s-private-1", cwd: desk, title: "t", content: "private-fuigo-index" }, { id: "s-other", cwd: "/w/x", title: "k", content: "keep" }]);
    seeded.exec("PRAGMA wal_checkpoint(TRUNCATE)"); seeded.close();
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    chmodSync(log, 0o444); // the in-place scrub of the shared log cannot open it for writing
    try {
      const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "fuigo", home: fuigoHome }] }, () => true);
      expect(report.failed).toEqual([log]);
    } finally { chmodSync(log, 0o644); }
    expect(existsSync(join(fuigoHome, "sessions", fuigoSessionKey(desk)))).toBe(false);
    expect(await new ConversationDeletions({ dataDir: data, database: () => db }).reconcile(() => false, noRows)).toBe(1);
    expect(readFileSync(log, "utf8")).not.toContain("private-fuigo-words");
    expect(readFileSync(log, "utf8")).toContain("keep");
    expect(fileHas(index, "private-fuigo-index")).toBe(false);
  });

  it("finding 1 (Hermes): child sessions whose rows are already gone still have their transcripts removed on the replay", async () => {
    const data = fresh("data"), hermesHome = fresh("hermes"), db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    const parent = "parent-session-0001", child = "child-session-00002";
    const state = new DatabaseSync(join(hermesHome, "state.db"));
    state.exec("PRAGMA journal_mode=WAL; CREATE TABLE sessions(id TEXT PRIMARY KEY, parent_session_id TEXT); CREATE TABLE messages(session_id TEXT, content TEXT);");
    state.prepare("INSERT INTO sessions VALUES(?,?)").run(parent, null);
    state.prepare("INSERT INTO sessions VALUES(?,?)").run(child, parent);
    state.prepare("INSERT INTO messages VALUES(?,?)").run(child, "private-hermes-child-words");
    state.close();
    touch(join(hermesHome, "sessions", `${parent}.json`)); touch(join(hermesHome, "sessions", `${child}.jsonl`), "private-hermes-child-words");
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const letIn = keepOut(join(hermesHome, "sessions"), 0o555); // transcripts cannot be removed after the rows are deleted (Windows: held open)
    try {
      const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "hermes", home: hermesHome }], sessionIds: { hermesAgent: [parent] } }, () => true);
      expect(report.failed.length).toBeGreaterThan(0);
    } finally { letIn(); }
    const rows = new DatabaseSync(join(hermesHome, "state.db"));
    expect(rows.prepare("SELECT count(*) AS n FROM sessions").get()?.n).toBe(0); // the child can no longer be found in the database
    rows.close();
    expect(await new ConversationDeletions({ dataDir: data, database: () => db }).reconcile(() => false, noRows)).toBe(1);
    expect(existsSync(join(hermesHome, "sessions", `${parent}.json`))).toBe(false);
    expect(existsSync(join(hermesHome, "sessions", `${child}.jsonl`))).toBe(false);
  });

  // q1026-ftskeys S-HERMES (MAIN-RULER r173, TIER A): Hermes 0.14's real schema is not available offline, so this is the shape the
  // ruling names, with the assumption in the lane's SITES.md: FTS5 tables with external content kept by delete triggers, FTS5
  // secure-delete off (its default). A delete of the rows only adds delete markers; the words stay in the index segments.
  it("S-HERMES: a chat delete leaves none of the conversation's words in the full-text tables of Hermes's state.db", async () => {
    quietWindowsHistoryWorker();
    const data = fresh("data"), hermesHome = fresh("hermes"), db = messagesDb(data);
    touch(join(data, "workspaces", BOT, "threads", THREAD, "a.md"));
    const sid = "hermes-fts-session-01", other = "hermes-fts-session-02";
    // first letters all differ, so no index page stores a word only as a suffix of its neighbour
    const said = ["qbaltrinvex", "wcorsepulm", "ekravidonu", "rmistolfane", "tglenvoruq", "yspardikumo", "uflonterax", "ihexmabrion", "ojuvetrasp", "pnodrilfex"];
    const titled = ["avelquorin", "sdrumptalix"], kept = "xkeptlornival", keptTitle = "zkepttitlemo";
    const state = new DatabaseSync(join(hermesHome, "state.db"));
    state.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE sessions(id TEXT PRIMARY KEY, parent_session_id TEXT, title TEXT);
      CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT);
      CREATE VIRTUAL TABLE messages_fts USING fts5(content, content=messages, content_rowid=id);
      CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content); END;
      CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content); END;
      CREATE VIRTUAL TABLE sessions_title_fts USING fts5(title, content=sessions, content_rowid=rowid);
      CREATE TRIGGER sessions_title_insert AFTER INSERT ON sessions BEGIN INSERT INTO sessions_title_fts(rowid, title) VALUES (new.rowid, new.title); END;
      CREATE TRIGGER sessions_title_delete AFTER DELETE ON sessions BEGIN INSERT INTO sessions_title_fts(sessions_title_fts, rowid, title) VALUES ('delete', old.rowid, old.title); END;`);
    state.prepare("INSERT INTO sessions VALUES(?,?,?)").run(sid, null, titled.join(" "));
    state.prepare("INSERT INTO sessions VALUES(?,?,?)").run(other, null, keptTitle);
    for (const word of said) state.prepare("INSERT INTO messages(session_id, role, content) VALUES(?,?,?)").run(sid, "user", `the owner said ${word}`);
    state.prepare("INSERT INTO messages(session_id, role, content) VALUES(?,?,?)").run(other, "user", `the owner said ${kept}`);
    state.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    state.close();
    const file = join(hermesHome, "state.db");
    const inFile = (words: string[]) => words.filter((word) => fileHas(file, word));
    expect(inFile([...said, ...titled]).length).toBeGreaterThan(6); // control: the index holds the words before the delete
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "hermes", home: hermesHome }], sessionIds: { hermesAgent: [sid] } }, () => true);
    expect(report.failed).toEqual([]);
    const after = new DatabaseSync(file);
    expect(after.prepare("SELECT session_id FROM messages").all().map((row) => row.session_id)).toEqual([other]);
    // the other conversation is still found by Hermes's own search
    expect(after.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?").all(kept).length).toBe(1);
    expect(after.prepare("SELECT rowid FROM sessions_title_fts WHERE sessions_title_fts MATCH ?").all(keptTitle).length).toBe(1);
    after.close();
    expect(inFile([...said, ...titled])).toEqual([]);
  });

  it("S-HERMES: text Hermes itself already removed from the conversation (its free pages) is gone from state.db after the chat delete", async () => {
    const data = fresh("data"), hermesHome = fresh("hermes"), db = messagesDb(data);
    touch(join(data, "workspaces", BOT, "threads", THREAD, "a.md"));
    const sid = "hermes-fts-session-03", other = "hermes-fts-session-04", gone = "gqwundorivant", kept = "xkeptlornival";
    const file = join(hermesHome, "state.db");
    const state = new DatabaseSync(file);
    state.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE sessions(id TEXT PRIMARY KEY, parent_session_id TEXT);
      CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_output TEXT);
      CREATE VIRTUAL TABLE messages_fts USING fts5(content, content=messages, content_rowid=id);
      CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content); END;
      CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content); END;`);
    state.prepare("INSERT INTO sessions VALUES(?,?)").run(sid, null);
    state.prepare("INSERT INTO sessions VALUES(?,?)").run(other, null);
    // a message of the conversation with a long tool output (overflow pages), which Hermes itself then removes (an undo or a
    // compaction) without SQLite secure_delete: its pages go to the free list with the text still in them
    const long = state.prepare("INSERT INTO messages(session_id, role, content, tool_output) VALUES(?,?,?,?)").run(sid, "tool", "a tool ran", Array.from({ length: 2000 }, (_, i) => `${gone}${i}`).join(" ")).lastInsertRowid;
    state.prepare("INSERT INTO messages(session_id, role, content) VALUES(?,?,?)").run(sid, "user", "a short line");
    state.prepare("INSERT INTO messages(session_id, role, content) VALUES(?,?,?)").run(other, "user", `the owner said ${kept}`);
    state.prepare("DELETE FROM messages WHERE id = ?").run(long);
    state.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    expect(Number(state.prepare("PRAGMA freelist_count").get()?.freelist_count)).toBeGreaterThan(0);
    state.close();
    expect(fileHas(file, gone)).toBe(true); // control: the removed text is still in the file
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "hermes", home: hermesHome }], sessionIds: { hermesAgent: [sid] } }, () => true);
    expect(report.failed).toEqual([]);
    const after = new DatabaseSync(file);
    expect(after.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?").all(kept).length).toBe(1);
    after.close();
    expect(fileHas(file, gone)).toBe(false);
  });

  // q1026-ftskeys H289d (MAIN-RULING :43986 on r173 :43901): the VACUUM is part of the Hermes cleanup a chat delete owes, and the
  // obligation clears only after it. Same fixture shape as above (SITES.md ASSUMPTION), FTS5 secure-delete off.
  const hermesFts = (file: string) => {
    const state = new DatabaseSync(file);
    state.exec(`PRAGMA journal_mode=WAL; PRAGMA secure_delete=OFF;
      CREATE TABLE sessions(id TEXT PRIMARY KEY, parent_session_id TEXT);
      CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_output TEXT);
      CREATE VIRTUAL TABLE messages_fts USING fts5(content, content=messages, content_rowid=id);
      CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content); END;
      CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content); END;`);
    return state;
  };
  const said = ["qbaltrinvex", "wcorsepulm", "ekravidonu", "rmistolfane", "tglenvoruq", "yspardikumo", "uflonterax", "ihexmabrion", "ojuvetrasp", "pnodrilfex"];
  const freePages = (file: string) => { const db = new DatabaseSync(file); try { return Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count); } finally { db.close(); } };

  it("S-HERMES H289d: after Hermes merged its own index, a chat delete leaves none of the conversation's words in state.db, though its own merge frees no page", async () => {
    const data = fresh("data"), hermesHome = fresh("hermes"), db = messagesDb(data);
    touch(join(data, "workspaces", BOT, "threads", THREAD, "a.md"));
    const sid = "hermes-fts-session-05", other = "hermes-fts-session-06";
    const file = join(hermesHome, "state.db");
    const state = hermesFts(file);
    state.prepare("INSERT INTO sessions VALUES(?,?)").run(sid, null);
    state.prepare("INSERT INTO sessions VALUES(?,?)").run(other, null);
    // the two conversations written turn by turn, as Hermes writes them (q1026-ftsrace W-HERMES2 shape)
    said.forEach((word, k) => {
      state.prepare("INSERT INTO messages(session_id, role, content) VALUES(?,?,?)").run(sid, "user", `line ${word}`);
      state.prepare("INSERT INTO messages(session_id, role, content) VALUES(?,?,?)").run(other, "user", `keptftsword${k} stays`);
    });
    // Hermes merges its own index (secure-delete off): the old segments' text stays in the pages the next merge reuses
    state.exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize')");
    state.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    state.close();
    expect(freePages(file)).toBe(0); // control: no page is free, so a VACUUM gated on free pages has nothing to start it
    expect(said.filter((word) => fileHas(file, word)).length).toBeGreaterThan(6); // control: the words are in the file
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "hermes", home: hermesHome }], sessionIds: { hermesAgent: [sid] } }, () => true);
    expect(report.failed).toEqual([]);
    const after = new DatabaseSync(file);
    expect([sid, other].map((id) => after.prepare("SELECT count(*) AS n FROM messages WHERE session_id = ?").get(id)?.n)).toEqual([0, said.length]);
    expect(after.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?").all("keptftsword3").length).toBe(1);
    after.close();
    expect(said.filter((word) => fileHas(file, word))).toEqual([]);
  });

  it("S-HERMES H289d: a VACUUM that failed keeps the chat delete owed, a retry that yields to a waiting turn does not count it done, and the next retry removes the words", async () => {
    const data = fresh("data"), hermesHome = fresh("hermes"), db = messagesDb(data);
    touch(join(data, "workspaces", BOT, "threads", THREAD, "a.md"));
    const sid = "hermes-fts-session-07", other = "hermes-fts-session-08", gone = "gqwundorivant", kept = "xkeptlornival";
    const file = join(hermesHome, "state.db");
    const state = hermesFts(file);
    // a table of Hermes's own that no step of the delete reads, only the VACUUM copies it
    state.exec("CREATE TABLE kv(v TEXT); INSERT INTO kv VALUES('hermes setting');");
    state.prepare("INSERT INTO sessions VALUES(?,?)").run(sid, null);
    state.prepare("INSERT INTO sessions VALUES(?,?)").run(other, null);
    // text of the conversation Hermes itself removed (free pages with the text in them), as in the test above
    const long = state.prepare("INSERT INTO messages(session_id, role, content, tool_output) VALUES(?,?,?,?)").run(sid, "tool", "a tool ran", Array.from({ length: 2000 }, (_, i) => `${gone}${i}`).join(" ")).lastInsertRowid;
    for (const word of said) state.prepare("INSERT INTO messages(session_id, role, content) VALUES(?,?,?)").run(sid, "user", `the owner said ${word}`);
    state.prepare("INSERT INTO messages(session_id, role, content) VALUES(?,?,?)").run(other, "user", `the owner said ${kept}`);
    state.prepare("DELETE FROM messages WHERE id = ?").run(long);
    state.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const pageSize = Number(state.prepare("PRAGMA page_size").get()?.page_size);
    const kvPage = Number(state.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'kv'").get()?.rootpage);
    state.close();
    expect(freePages(file)).toBeGreaterThan(0); // control: a VACUUM is due on every build
    // the fault: kv's page is unreadable, so the VACUUM fails while the merge and the checkpoint succeed
    const fd = openSync(file, "r+"), at = (kvPage - 1) * pageSize, good = Buffer.alloc(1);
    readSync(fd, good, 0, 1, at); writeSync(fd, Buffer.from([0x00]), 0, 1, at); closeSync(fd);
    const repair = () => { const w = openSync(file, "r+"); writeSync(w, good, 0, 1, at); closeSync(w); };
    const input = { threadIds: [THREAD], engineHomes: [{ engine: "hermes" as const, home: hermesHome }], sessionIds: { hermesAgent: [sid] } };
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, input, () => true);
    expect(report.failed).toEqual([file]);
    expect(deletions.pending()).toHaveLength(1);
    expect(fileHas(file, gone)).toBe(true); // control: the VACUUM did not run, the removed text is still there
    deletions.dispose();
    repair();
    // the retry: a turn waiting on the engine asks it to yield once the plan is made (safe point 2), before any step runs
    let asks = 0;
    const yielding = new ConversationDeletions({ dataDir: data, database: () => db, holdHomes: async () => ({ release: () => {}, skipped: [], yieldAsked: () => ++asks >= 2, yielded: Promise.resolve() }) });
    await yielding.reconcile(() => false, noRows);
    expect(asks).toBeGreaterThanOrEqual(2); // control: the yield was asked after the plan
    expect(fileHas(file, gone)).toBe(true); // control: nothing ran in the yielded retry
    expect(yielding.pending()).toHaveLength(1);
    yielding.dispose();
    const next = new ConversationDeletions({ dataDir: data, database: () => db });
    await next.reconcile(() => false, noRows);
    expect(next.pending()).toEqual([]);
    expect([gone, ...said].filter((word) => fileHas(file, word))).toEqual([]);
    const after = new DatabaseSync(file);
    expect(after.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?").all(kept).length).toBe(1);
    after.close();
    next.dispose();
  });

  // The same order on Fuigo's session index (MAIN-RULING :44105): the VACUUM that removes the conversation's earlier text runs
  // before the checkpoint that settles the delete, and runs even when no page is free.
  const fuigoChat = (fuigoHome: string, desk: string, sid: string) => {
    touch(join(fuigoHome, "sessions", fuigoSessionKey(desk), sid, "chat_history.jsonl"), "{}");
    return join(fuigoHome, "sessions", "session_search.sqlite");
  };
  it.each(["fuigo", "grok"] as const)("S-FUIGO (%s): after Fuigo merged its own index, a chat delete leaves none of the conversation's words in its search index, though the merge frees no page", async (engine) => {
    quietWindowsHistoryWorker();
    const data = fresh("data"), fuigoHome = fresh("fuigo"), db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    const index = fuigoChat(fuigoHome, desk, "fuigo-sess-01");
    const search = fuigoSearchIndex(index, [
      { id: "fuigo-sess-01", cwd: realpathSync.native(desk), title: "zzqqgone", content: "start" },
      { id: "fuigo-sess-02", cwd: `${desk}-other`, title: "zzqqkept", content: "start" },
    ]);
    // the two conversations written turn by turn: Fuigo rewrites each session's row as it grows
    const grow = search.prepare("UPDATE session_docs SET content = content || ' ' || ? WHERE session_id = ?");
    said.forEach((word, k) => { grow.run(`line ${word}`, "fuigo-sess-01"); grow.run(`keptftsword${k} stays`, "fuigo-sess-02"); });
    // Fuigo merges its own index (secure-delete off): the old segments' text stays in the pages the next merge reuses
    search.exec("INSERT INTO session_docs_fts(session_docs_fts) VALUES('optimize')");
    search.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    search.close();
    expect(freePages(index)).toBe(0); // control: no page is free, so a VACUUM gated on free pages has nothing to start it
    expect(said.filter((word) => fileHas(index, word)).length).toBeGreaterThan(6); // control: the words are in the file
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine, home: fuigoHome }] }, () => true);
    expect(report.failed).toEqual([]);
    expect(deletions.pending()).toEqual([]);
    const after = new DatabaseSync(index);
    expect(after.prepare("SELECT session_id FROM session_docs").all().map((row) => row.session_id)).toEqual(["fuigo-sess-02"]);
    expect(after.prepare("SELECT rowid FROM session_docs_fts WHERE session_docs_fts MATCH ?").all("keptftsword3").length).toBe(1);
    after.close();
    expect(said.filter((word) => fileHas(index, word))).toEqual([]);
  });

  it.each(["fuigo", "grok"] as const)("S-FUIGO (%s): a VACUUM of the search index that failed keeps the chat delete owed, a retry that yields to a waiting turn does not count it done, and the next start removes the words", async (engine) => {
    quietWindowsHistoryWorker();
    const data = fresh("data"), fuigoHome = fresh("fuigo"), db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    const gone = "gqwundofuigo", kept = "xkeptlornfuigo";
    const index = fuigoChat(fuigoHome, desk, "fuigo-sess-03");
    const search = fuigoSearchIndex(index, [
      { id: "fuigo-sess-03", cwd: realpathSync.native(desk), title: "zzqqgone", content: "start" },
      { id: "fuigo-sess-04", cwd: `${desk}-other`, title: "zzqqkept", content: `the owner said ${kept}` },
    ]);
    // Fuigo's own table, which no step of the delete reads; only the VACUUM copies it
    search.exec("INSERT INTO meta VALUES('schema', 'fuigo setting')");
    // an earlier draft of the conversation Fuigo itself rewrote (free pages with the text in them), then its later turns
    search.prepare("UPDATE session_docs SET content = ? WHERE session_id = 'fuigo-sess-03'").run(Array.from({ length: 2000 }, (_, i) => `${gone}${i}`).join(" "));
    search.prepare("UPDATE session_docs SET content = ? WHERE session_id = 'fuigo-sess-03'").run(said.map((word) => `the owner said ${word}`).join(" "));
    search.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const pageSize = Number(search.prepare("PRAGMA page_size").get()?.page_size);
    const metaPage = Number(search.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'meta'").get()?.rootpage);
    search.close();
    expect(freePages(index)).toBeGreaterThan(0); // control: a VACUUM is due on every build
    // the fault: meta's page is unreadable, so the VACUUM fails while the delete, the merge and the checkpoint succeed
    const fd = openSync(index, "r+"), at = (metaPage - 1) * pageSize, good = Buffer.alloc(1);
    readSync(fd, good, 0, 1, at); writeSync(fd, Buffer.from([0x00]), 0, 1, at); closeSync(fd);
    const repair = () => { const w = openSync(index, "r+"); writeSync(w, good, 0, 1, at); closeSync(w); };
    const input = { threadIds: [THREAD], engineHomes: [{ engine, home: fuigoHome }] };
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    const { report } = await runConversationDeletion(deletions, input, () => true);
    expect(report.failed).toEqual([index]);
    expect(deletions.pending()).toHaveLength(1);
    expect(fileHas(index, gone)).toBe(true); // control: the VACUUM did not run, the rewritten text is still there
    deletions.dispose();
    repair();
    // the retry: a turn waiting on the engine asks it to yield once the plan is made (safe point 2), before any step runs
    let asks = 0;
    const yielding = new ConversationDeletions({ dataDir: data, database: () => db, holdHomes: async () => ({ release: () => {}, skipped: [], yieldAsked: () => ++asks >= 2, yielded: Promise.resolve() }) });
    await yielding.reconcile(() => false, noRows);
    expect(asks).toBeGreaterThanOrEqual(2); // control: the yield was asked after the plan
    expect(fileHas(index, gone)).toBe(true); // control: nothing ran in the yielded retry
    expect(yielding.pending()).toHaveLength(1);
    yielding.dispose();
    const next = new ConversationDeletions({ dataDir: data, database: () => db });
    await next.reconcile(() => false, noRows);
    expect(next.pending()).toEqual([]);
    expect([gone, ...said].filter((word) => fileHas(index, word))).toEqual([]);
    const after = new DatabaseSync(index);
    expect(after.prepare("SELECT session_id FROM session_docs").all().map((row) => row.session_id)).toEqual(["fuigo-sess-04"]);
    expect(after.prepare("SELECT rowid FROM session_docs_fts WHERE session_docs_fts MATCH ?").all(kept).length).toBe(1);
    after.close();
    next.dispose();
  });

  // H289e (MAIN-RULER r176): a chat an earlier build counted deleted (its rows gone, nothing pending, no page free) left its words in
  // pages the index reuses. The first start of this build runs the merge, VACUUM and checkpoint once over every engine index file.
  const PASS_MARK = "engine-index-pass-1026";
  const residueSaid = ["vbrolqentix", "kzumarfoldy", "qespintrovu", "hgaldurmexo", "ytroskavenil", "pwilmordaxe"];
  /** Fills the free pages the way the owner's other chat would, so no VACUUM gated on free pages has anything to start it. */
  const fillFree = (db: DatabaseSync, write: (k: number) => void) => {
    for (let k = 0; k < 4000 && Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count) > 0; k++) write(k);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  };
  /** Fuigo/Grok's index as an earlier build left it after deleting the chat `gone`: rows gone, the words still in the file. */
  const fuigoResidue = (home: string, desk: string) => {
    const index = join(home, "sessions", "session_search.sqlite");
    const search = fuigoSearchIndex(index, [
      { id: "old-gone-01", cwd: `${desk}-deleted`, title: "zzqqgone", content: "start" },
      { id: "old-kept-02", cwd: `${desk}-other`, title: "zzqqkept", content: "start xkeptresidue" },
    ]);
    // the two chats written turn by turn: Fuigo rewrites each session's row as it grows, so earlier copies sit in pages still in use
    const grow = search.prepare("UPDATE session_docs SET content = content || ' ' || ? WHERE session_id = ?");
    residueSaid.forEach((word, k) => { grow.run(`line ${word}`, "old-gone-01"); grow.run(`keptline${k} stays`, "old-kept-02"); });
    search.exec("INSERT INTO session_docs_fts(session_docs_fts) VALUES('optimize')");
    // the earlier build's delete: the rows, a merge, a checkpoint; no VACUUM ran, or the owner's chat refilled what one would have freed
    search.prepare("DELETE FROM session_docs WHERE session_id = ?").run("old-gone-01");
    search.exec("INSERT INTO session_docs_fts(session_docs_fts) VALUES('optimize')");
    const add = search.prepare("INSERT INTO session_docs(session_id, cwd, updated_at, title, content, content_hash) VALUES (?,?,?,?,?,?)");
    fillFree(search, (k) => add.run(`old-kept-fill-${k}`, `${desk}-other`, 1, "kept", `kept filler ${k}`, "h"));
    search.close();
    return index;
  };
  /** Hermes's state.db as an earlier build left it after deleting the session `gone`. */
  const hermesResidue = (home: string) => {
    const file = join(home, "state.db");
    const state = hermesFts(file);
    state.exec("INSERT INTO sessions VALUES('old-hermes-gone-01', NULL); INSERT INTO sessions VALUES('old-hermes-kept-02', NULL);");
    const msg = state.prepare("INSERT INTO messages(session_id, role, content) VALUES(?,?,?)");
    msg.run("old-hermes-kept-02", "user", "the owner said xkeptresidue");
    // the two chats written turn by turn, as Hermes writes them
    residueSaid.forEach((word, k) => { msg.run("old-hermes-gone-01", "user", `line ${word}`); msg.run("old-hermes-kept-02", "user", `keptline${k} stays`); });
    state.exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize')");
    state.exec("DELETE FROM messages WHERE session_id = 'old-hermes-gone-01'; DELETE FROM sessions WHERE id = 'old-hermes-gone-01';");
    state.exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize')");
    fillFree(state, (k) => msg.run("old-hermes-kept-02", "user", `kept filler ${k}`));
    state.close();
    return file;
  };
  const residueRows = [
    { engine: "fuigo" as const, make: (home: string, desk: string) => fuigoResidue(home, desk), kept: (file: string) => { const db = new DatabaseSync(file); try { return [db.prepare("SELECT count(*) AS n FROM session_docs WHERE session_id = 'old-kept-02'").get()?.n, db.prepare("SELECT rowid FROM session_docs_fts WHERE session_docs_fts MATCH ?").all("xkeptresidue").length]; } finally { db.close(); } } },
    { engine: "grok" as const, make: (home: string, desk: string) => fuigoResidue(home, desk), kept: (file: string) => { const db = new DatabaseSync(file); try { return [db.prepare("SELECT count(*) AS n FROM session_docs WHERE session_id = 'old-kept-02'").get()?.n, db.prepare("SELECT rowid FROM session_docs_fts WHERE session_docs_fts MATCH ?").all("xkeptresidue").length]; } finally { db.close(); } } },
    { engine: "grok-scope" as const, make: (home: string, desk: string) => fuigoResidue(home, desk), kept: (file: string) => { const db = new DatabaseSync(file); try { return [db.prepare("SELECT count(*) AS n FROM session_docs WHERE session_id = 'old-kept-02'").get()?.n, db.prepare("SELECT rowid FROM session_docs_fts WHERE session_docs_fts MATCH ?").all("xkeptresidue").length]; } finally { db.close(); } } },
    { engine: "hermes" as const, make: (home: string) => hermesResidue(home), kept: (file: string) => { const db = new DatabaseSync(file); try { return [db.prepare("SELECT count(*) AS n FROM messages WHERE content = 'the owner said xkeptresidue'").get()?.n, db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?").all("xkeptresidue").length]; } finally { db.close(); } } },
  ];
  const residueStart = (engine: (typeof residueRows)[number]["engine"]) => {
    const data = fresh("data"), db = messagesDb(data);
    let home = fresh(engine);
    let homes = () => [{ engine: engine as "fuigo" | "grok" | "hermes", home }];
    if (engine === "grok-scope") {
      // a bot's Grok turns run in Murage's private scope of that bot (drivers/acp/grok-scope.ts); the configured Grok home has no index
      const owner = fresh("grok-owner");
      home = join(data, "native", "grok-scope", scopeIdOf(owner, BOT));
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, ".murage-scope.json"), JSON.stringify({ realHome: owner, botId: BOT }));
      homes = () => [{ engine: "grok", home: owner }];
    }
    const row = residueRows.find((item) => item.engine === engine)!;
    const file = row.make(home, join(data, "workspaces", BOT, "threads", "old-thread"));
    return { data, home, db, file, row, homes };
  };

  it.each(residueRows.map((row) => row.engine))("W-OLD1/W-OLD2 (%s): the first start of this build removes from the engine's index the words of a chat an earlier build counted deleted", async (engine) => {
    quietWindowsHistoryWorker();
    const { data, db, file, row, homes } = residueStart(engine);
    expect(freePages(file)).toBe(0); // control: no page is free, so a VACUUM gated on free pages has nothing to start it
    expect(residueSaid.filter((word) => fileHas(file, word)).length).toBeGreaterThan(2); // control: the words are in the file
    expect(row.kept(file)).toEqual([1, 1]); // control: the kept chat's row and its MATCH
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db, engineHomes: homes });
    expect(deletions.pending()).toEqual([]); // control: nothing is pending, the earlier build counted the delete done
    await deletions.reconcile(() => false, noRows);
    expect(residueSaid.filter((word) => fileHas(file, word))).toEqual([]);
    expect(deletions.pending()).toEqual([]);
    expect(row.kept(file)).toEqual([1, 1]);
    expect(existsSync(join(data, PASS_MARK)) ? readFileSync(join(data, PASS_MARK), "utf8") : null).toBe(""); // the mark holds no words
    deletions.dispose();
  });

  it.each(residueRows.map((row) => row.engine))("W-OLD3 (%s): a second start of this build rewrites no engine index", async (engine) => {
    quietWindowsHistoryWorker();
    const { data, db, file, row, homes } = residueStart(engine);
    const first = new ConversationDeletions({ dataDir: data, database: () => db, engineHomes: homes });
    await first.reconcile(() => false, noRows);
    first.dispose();
    expect(residueSaid.filter((word) => fileHas(file, word))).toEqual([]); // control: the first start ran its pass
    const bytes = readFileSync(file), mtime = statSync(file).mtimeMs;
    const second = new ConversationDeletions({ dataDir: data, database: () => db, engineHomes: homes });
    await second.reconcile(() => false, noRows);
    expect(second.pending()).toEqual([]);
    expect(statSync(file).mtimeMs).toBe(mtime);
    expect(readFileSync(file).equals(bytes)).toBe(true);
    expect(row.kept(file)).toEqual([1, 1]);
    second.dispose();
  });

  it.each(residueRows.map((row) => row.engine))("W-OLD4 (%s): a VACUUM that fails keeps the index pass owed, and the next start cleans the file", async (engine) => {
    quietWindowsHistoryWorker();
    const { data, db, file, row, homes } = residueStart(engine);
    // a table of the engine's own that no step reads, only the VACUUM copies it: its page made unreadable, the VACUUM fails
    const own = new DatabaseSync(file);
    own.exec("CREATE TABLE IF NOT EXISTS owntab(v TEXT); INSERT INTO owntab VALUES('engine setting'); PRAGMA wal_checkpoint(TRUNCATE);");
    const pageSize = Number(own.prepare("PRAGMA page_size").get()?.page_size);
    const page = Number(own.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'owntab'").get()?.rootpage);
    own.close();
    const fd = openSync(file, "r+"), at = (page - 1) * pageSize, good = Buffer.alloc(1);
    try { readSync(fd, good, 0, 1, at); writeSync(fd, Buffer.from([0x00]), 0, 1, at); fsyncSync(fd); }
    finally { closeSync(fd); }
    expect(residueSaid.filter((word) => fileHas(file, word)).length).toBeGreaterThan(2); // control: the words are in the file
    const first = new ConversationDeletions({ dataDir: data, database: () => db, engineHomes: homes });
    await first.reconcile(() => false, noRows);
    const owed = first.pending().filter((entry) => entry.indexPass);
    expect(owed).toHaveLength(1);
    expect(owed[0]!.owed).toBeUndefined(); // never told to the owner
    expect(residueSaid.filter((word) => fileHas(file, word)).length).toBeGreaterThan(2); // control: the VACUUM did not run
    first.dispose();
    const w = openSync(file, "r+");
    try { writeSync(w, good, 0, 1, at); fsyncSync(w); }
    finally { closeSync(w); }
    const repaired = new DatabaseSync(file, { readOnly: true });
    try { expect(repaired.prepare("SELECT v FROM owntab").get()).toEqual({ v: "engine setting" }); }
    finally { repaired.close(); }
    const next = new ConversationDeletions({ dataDir: data, database: () => db, engineHomes: homes });
    await next.reconcile(() => false, noRows);
    expect(next.pending()).toEqual([]);
    expect(residueSaid.filter((word) => fileHas(file, word))).toEqual([]);
    expect(row.kept(file)).toEqual([1, 1]);
    next.dispose();
  });

  // MAIN-RULING r176 addendum 2 (07:44Z): the pass must not hold the server's event loop for a whole-file rewrite. Its steps run in the
  // engine-history worker thread (engine-history-offthread.ts), so the main thread keeps serving while the VACUUM of a large index runs.
  it("W-OLD5: during the start pass over a large index, the server's thread keeps running (a turn can start) while the VACUUM rewrites the file", async () => {
    const { data, db, file, homes } = residueStart("fuigo");
    const big = new DatabaseSync(file);
    // a large table of the engine's own (its cache), so the file is large without touching the pages that hold the old words
    big.exec("CREATE TABLE engine_cache(v TEXT)");
    const add = big.prepare("INSERT INTO engine_cache VALUES (?)");
    const filler = "kept text ".repeat(2000);
    big.exec("BEGIN"); for (let k = 0; k < 3000; k++) add.run(`${filler}${k}`); big.exec("COMMIT");
    big.exec("PRAGMA wal_checkpoint(TRUNCATE)"); big.close();
    expect(statSync(file).size).toBeGreaterThan(50_000_000); // control: a large index
    expect(residueSaid.filter((word) => fileHas(file, word)).length).toBeGreaterThan(2); // control: the words are in the file
    const ticks: number[] = [];
    const timer = setInterval(() => ticks.push(Date.now()), 20);
    const histogram = monitorEventLoopDelay({ resolution: 5 });
    histogram.enable();
    const started = Date.now();
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db, engineHomes: homes });
    await deletions.reconcile(() => false, noRows);
    const took = Date.now() - started;
    histogram.disable(); clearInterval(timer);
    expect(residueSaid.filter((word) => fileHas(file, word))).toEqual([]); // the pass ran
    const gaps = ticks.slice(1).map((at, i) => at - ticks[i]!);
    console.log(`W-OLD5 index=${statSync(file).size}B pass=${took}ms loopDelayMax=${(histogram.max / 1e6).toFixed(1)}ms maxTickGap=${Math.max(...gaps)}ms ticks=${ticks.length}`);
    expect(ticks.length).toBeGreaterThan(took / 100); // the server's thread ran timers all through the pass
    expect(histogram.max / 1e6).toBeLessThan(500);
    deletions.dispose();
  }, 120_000);

  // Astra BLOCK on e3809f779f (turn stalls): an attempt holds its homes until its execute job ends, so each index file is its own record
  it("W-OLD6: the start queues one record per engine index file, so a waiting turn waits for one file's rewrite at most", () => {
    const fuigo = residueStart("fuigo"), hermesHome = fresh("hermes");
    hermesResidue(hermesHome);
    const deletions = new ConversationDeletions({ dataDir: fuigo.data, database: () => fuigo.db, engineHomes: () => [{ engine: "fuigo", home: fuigo.home }, { engine: "hermes", home: hermesHome }] });
    deletions.triage(() => false, noRows);
    const queued = deletions.pending().filter((entry) => entry.indexPass);
    expect(queued.map((entry) => entry.engineHomes.map((home) => home.engine))).toEqual([["fuigo"], ["hermes"]]);
    deletions.dispose();
  });

  // MAIN-RULING r158 (2) on :44215 (laptop MAIN, after away hb r659 and MAIN-RULER r177 :44231 had kept option B): a Grok scope with login
  // generations is queued as its own owed record, retried at each start, never counted done and never shown. r177's reading stands for how
  // it is retried: such a home is never planned (held), so the start takes no hold on it and rewrites not one byte (the :39056(2)
  // boundary); a start that finds the scope private again runs the pass. The private scope beside it is cleaned, and an owner's chat
  // delete still tells the copy that stays there (H282).
  it("W-GEN1: a scope with login generations stays owed by the start pass with no hold and no rewrite, and is cleaned once it is private; the owner is still told its copy stays", async () => {
    const GEN_BOT = "0b6f1d2e-3c4a-4b5d-8e6f-7a8b9c0d1e2f", GEN_THREAD = "5e4d3c2b-1a09-4f8e-9d7c-6b5a49382716";
    const data = fresh("data"), db = messagesDb(data), owner = fresh("grok-owner");
    const scope = (bot: string, marker: Record<string, unknown>) => {
      const home = join(data, "native", "grok-scope", scopeIdOf(owner, bot));
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, ".murage-scope.json"), JSON.stringify({ realHome: owner, botId: bot, ...marker }));
      return { home, file: fuigoResidue(home, join(data, "workspaces", bot, "threads", "old-thread")) };
    };
    const own = scope(BOT, {}), gen = scope(GEN_BOT, { generation: 1 });
    const keptRow = residueRows.find((row) => row.engine === "grok-scope")!.kept;
    expect([privateScopeHome("grok", own.home, join(data, "native")), privateScopeHome("grok", gen.home, join(data, "native"))]).toEqual([true, false]); // control: one private, one with login generations
    for (const file of [own.file, gen.file]) expect(residueSaid.filter((word) => fileHas(file, word)).length).toBeGreaterThan(2); // control
    const genBytes = readFileSync(gen.file), genMtime = statSync(gen.file).mtimeMs;
    const heldHomes: string[] = [];
    const start = () => new ConversationDeletions({ dataDir: data, database: () => db, engineHomes: () => [{ engine: "grok", home: owner }],
      holdHomes: async (homes) => { heldHomes.push(...homes.map((home) => home.home)); return { release: () => {}, skipped: [] }; } });
    const genPass = (deletions: ConversationDeletions) => deletions.pending().filter((entry) => entry.indexPass && entry.engineHomes.some((home) => home.home === gen.home));
    let deletions = start();
    await deletions.reconcile(() => false, noRows);
    expect(residueSaid.filter((word) => fileHas(own.file, word))).toEqual([]); // the ordinary private scope is cleaned
    expect(keptRow(own.file)).toEqual([1, 1]);
    expect(heldHomes).toContain(own.home); // control: the private scope's pass was held
    expect(genPass(deletions)).toHaveLength(1); // the generation scope is owed by its own record, not counted done
    expect(heldHomes).not.toContain(gen.home); // ...and no hold was taken on it
    expect(readFileSync(gen.file).equals(genBytes)).toBe(true); // not one byte of the generation scope rewritten
    expect(statSync(gen.file).mtimeMs).toBe(genMtime);
    expect(deletions.notices()).toEqual([]); // never shown
    expect(readFileSync(join(data, PASS_MARK), "utf8")).toBe(""); // the mark: the pass was queued
    // H282 control: the owner deletes a chat of that bot; the copy in the generation scope is told, and still nothing in it is touched
    mkdirSync(join(data, "workspaces", GEN_BOT, "threads", GEN_THREAD), { recursive: true });
    const report = await deletions.finish(deletions.begin({ threadIds: [GEN_THREAD] }));
    expect(report.leftovers).toContainEqual({ what: "Grok's own copy of this conversation", where: "Murage's private Grok folder for this bot" });
    expect(readFileSync(gen.file).equals(genBytes)).toBe(true);
    expect(deletions.pending().filter((entry) => !entry.indexPass && entry.engineHomes.some((home) => home.home === gen.home))).toEqual([]);
    deletions.dispose();
    // the next start: still owed, still no hold, still untouched
    deletions = start();
    await deletions.reconcile(() => false, noRows);
    expect(genPass(deletions)).toHaveLength(1);
    expect(heldHomes).not.toContain(gen.home);
    expect(readFileSync(gen.file).equals(genBytes)).toBe(true);
    deletions.dispose();
    // the scope loses its login generations: the start after that holds it, cleans it and the record goes
    writeFileSync(join(gen.home, ".murage-scope.json"), JSON.stringify({ realHome: owner, botId: GEN_BOT }));
    expect(privateScopeHome("grok", gen.home, join(data, "native"))).toBe(true); // control
    deletions = start();
    await deletions.reconcile(() => false, noRows);
    expect(residueSaid.filter((word) => fileHas(gen.file, word))).toEqual([]); // retried at a start, and erased
    expect(heldHomes).toContain(gen.home);
    expect(genPass(deletions)).toEqual([]);
    deletions.dispose();
  });

  // Fable NOTE on 38c1d90677: the start pass tested a non-private scope by its path only, so a record for a scope folder that was later
  // removed was kept owed at every start, never tried and never dropped (and listed on Health). A removed folder took its index with it;
  // the record goes. A folder whose marker is no longer valid still holds its index: it stays owed, never tried (fail closed); so does one
  // the scope housekeeping parked whole under .quarantine (drivers/scoped-cli-home.ts quarantine, Opus self-review High on 6d706d7ea7).
  it("W-GEN2: an index pass owed on a scope folder that was removed is dropped at the next start; one with a broken marker or parked in quarantine stays owed", async () => {
    const GONE_BOT = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f", BROKEN_BOT = "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a", PARKED_BOT = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6a7b";
    const data = fresh("data"), db = messagesDb(data), owner = fresh("grok-owner");
    const scope = (bot: string) => {
      const home = join(data, "native", "grok-scope", scopeIdOf(owner, bot));
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, ".murage-scope.json"), JSON.stringify({ realHome: owner, botId: bot, generation: 1 }));
      fuigoResidue(home, join(data, "workspaces", bot, "threads", "old-thread"));
      return home;
    };
    const gone = scope(GONE_BOT), broken = scope(BROKEN_BOT), parked = scope(PARKED_BOT);
    const heldHomes: string[] = [];
    const start = () => new ConversationDeletions({ dataDir: data, database: () => db, engineHomes: () => [{ engine: "grok", home: owner }],
      holdHomes: async (homes) => { heldHomes.push(...homes.map((home) => home.home)); return { release: () => {}, skipped: [] }; } });
    const passFor = (deletions: ConversationDeletions, home: string) => deletions.pending().filter((entry) => entry.indexPass && entry.engineHomes.some((each) => each.home === home));
    let deletions = start();
    await deletions.reconcile(() => false, noRows);
    expect([gone, broken, parked].map((home) => passFor(deletions, home).length)).toEqual([1, 1, 1]); // control: all owed (W-GEN1)
    deletions.dispose();
    rmSync(gone, { recursive: true, force: true });
    writeFileSync(join(broken, ".murage-scope.json"), "{");
    mkdirSync(join(dirname(parked), ".quarantine"));
    renameSync(parked, join(dirname(parked), ".quarantine", `${basename(parked)}-${Date.now()}`)); // as quarantine() parks a scope it cannot place
    deletions = start();
    await deletions.reconcile(() => false, noRows);
    expect(passFor(deletions, gone)).toEqual([]); // the removed folder's record is dropped
    expect(passFor(deletions, broken)).toHaveLength(1); // control: a folder still there stays owed
    expect(passFor(deletions, parked)).toHaveLength(1); // a folder parked in quarantine still holds its index: it stays owed
    expect(heldHomes).toEqual([]); // and neither was held or tried
    expect(deletions.notices()).toEqual([]);
    deletions.dispose();
  });

  it("finding 2 (Fuigo): an engine reader that pins the log keeps the deletion unfinished; the record stays and the next start finishes it", async () => {
    quietWindowsHistoryWorker();
    const data = fresh("data"), fuigoHome = fresh("fuigo"), db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    const index = join(fuigoHome, "sessions", "session_search.sqlite");
    const seeded = fuigoSearchIndex(index, [{ id: "gone-1", cwd: desk, title: "t", content: MARKER_TEXT }, { id: "kept-1", cwd: "/w/x", title: "k", content: "keep" }]);
    seeded.exec("PRAGMA wal_checkpoint(TRUNCATE)"); seeded.close();
    const reader = new DatabaseSync(index); // the engine's own connection, mid-read
    reader.exec("BEGIN"); reader.prepare("SELECT count(*) FROM session_docs").get();
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    try {
      const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "fuigo", home: fuigoHome }] }, () => true);
      expect(report.failed).toEqual([index]); // not a successful deletion
      expect(deletions.pending()).toHaveLength(1);
      expect(fileHas(index, MARKER_TEXT)).toBe(true); // it really is still readable in the log
    } finally { reader.exec("COMMIT"); reader.close(); }
    deletions.dispose();
    // delsimple: nothing retries it while this process runs; the next start's pass does
    const next = new ConversationDeletions({ dataDir: data, database: () => db });
    await next.reconcile(() => false, () => {});
    expect(next.pending()).toEqual([]);
    expect(fileHas(index, MARKER_TEXT)).toBe(false);
    next.dispose();
  });

  it("finding 2 (ACP engine database): a log that cannot be checkpointed is reported failed, saved as owed, and replayed to completion", async () => {
    quietWindowsHistoryWorker();
    const data = fresh("data"), home = fresh("opencode"), db = messagesDb(data);
    const desk = join(data, "workspaces", BOT, "threads", THREAD);
    touch(join(desk, "a.md"));
    const file = join(home, "opencode.db");
    const engineDb = new DatabaseSync(file);
    engineDb.exec("PRAGMA journal_mode=WAL; CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT); CREATE TABLE message(session_id TEXT, data TEXT);");
    engineDb.prepare("INSERT INTO session VALUES(?,?,?)").run("ses_private_1", desk, null);
    engineDb.prepare("INSERT INTO message VALUES(?,?)").run("ses_private_1", MARKER_TEXT);
    engineDb.exec("PRAGMA wal_checkpoint(TRUNCATE)"); engineDb.close();
    const reader = new DatabaseSync(file);
    reader.exec("BEGIN"); reader.prepare("SELECT count(*) FROM session").get();
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db });
    try {
      const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "opencode", home }] }, () => true);
      expect(report.failed).toEqual([file]);
      expect(fileHas(file, MARKER_TEXT)).toBe(true);
    } finally { reader.exec("COMMIT"); reader.close(); }
    const [saved] = deletions.pending();
    expect(Object.values(saved!.engineDiscovery ?? {}).some((entry) => entry.dirtyDbs?.includes(file))).toBe(true);
    // the rows are already gone, so only the saved list says this database is still owed a checkpoint
    expect(await new ConversationDeletions({ dataDir: data, database: () => db }).reconcile(() => false, noRows)).toBe(1);
    expect(fileHas(file, MARKER_TEXT)).toBe(false);
    expect(new ConversationDeletions({ dataDir: data, database: () => db }).pending()).toEqual([]);
  });

  it("finding 2: the search index step fails instead of reporting success when its log cannot be checkpointed", () => {
    const dir = fresh("fuigo-blocked");
    const index = join(dir, "session_search.sqlite");
    const seeded = fuigoSearchIndex(index, [{ id: "gone-1", cwd: "/w/a", title: "t", content: MARKER_TEXT }]);
    seeded.exec("PRAGMA wal_checkpoint(TRUNCATE)"); seeded.close();
    const reader = new DatabaseSync(index);
    reader.exec("BEGIN"); reader.prepare("SELECT count(*) FROM session_docs").get();
    try { const blocked = scrubSearch(index, ["gone-1"], []).ran!; expect(blocked.failed).toEqual([index]); expect(blocked.reasons[index]).toBe(`the log of ${index} could not be checkpointed yet`.slice(0, 160)); }
    finally { reader.exec("COMMIT"); reader.close(); }
    expect(scrubSearch(index, ["gone-1"], []).changed).toBe(false); // nothing left to delete, and now the log is clean
    expect(fileHas(index, MARKER_TEXT)).toBe(false);
  });
});
