// SQLite message-store contract: per-mutation persistence, one-time legacy
// import, deletion, and the LIKE search used by /api/search.
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { database, transaction } from "./database.ts";
import {
  anotherPersonWrote,
  anotherPersonWroteInPieces,
  closeMessageDb,
  deleteThread,
  insertMessage,
  readThread,
  searchMessages,
  setActiveLeaf,
  setAttachmentAdoptionObserver,
  threadsReferencingAttachment,
  updateMessage,
} from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import type { ModelSelection } from "./contracts.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { settleTestHandles } from "./test-handle-registry.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const legacy = (threadId: string) => join(DATA_DIR, `messages-${threadId}.json`);
const msg = (id: string, text: string, extra: Partial<Message> = {}): Message => ({
  id,
  role: "user",
  kind: "text",
  text,
  at: Date.now(),
  ...extra,
});

describe("message-db", () => {
  beforeEach(() => {
    closeMessageDb();
    removeTempDirSync(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it.each([["first", 0], ["at the end of a page", 999], ["at the start of the next page", 1000], ["last", 2499]])("another person's line is found wherever it stands in a long conversation: %s", async (_where, place) => {
    insertMessage("first", msg("first", "hello")); // opens the database
    const add = database().prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES (?,?,?,?,?,?,?)");
    const rows = (threadId: string, other: Partial<Message>) => transaction(() => {
      for (let n = 0; n < 2500; n++) {
        const row = msg(`${threadId}-${n}`, "hello", { role: n % 3 ? "user" : "bot", ...(n === place ? other : {}) });
        add.run(threadId, row.id, row.at, row.role, row.kind, row.text!, JSON.stringify(row));
      }
    });
    rows("unproven", { role: "user", origin: "unproven" }); rows("nameless", { role: "user", senderSubject: "" });
    // a bot's reply to that person is no line of theirs, and neither is the owner's own
    rows("reply", { role: "bot", senderSubject: "" }); rows("owner", { role: "user", senderSubject: "owner" });
    expect(await Promise.all(["unproven", "nameless", "reply", "owner", "empty"].map(anotherPersonWroteInPieces))).toEqual([true, true, false, false, false]);
  });

  it("persists inserts, updates, and the active leaf across a reopen", () => {
    insertMessage("t1", msg("m1", "hello"));
    insertMessage("t1", msg("m2", "world"));
    setActiveLeaf("t1", "m2");
    updateMessage("t1", msg("m1", "hello, edited"));

    closeMessageDb(); // simulate a restart
    const thread = readThread("t1", legacy("t1"));
    expect(thread.messages.map((m) => m.text)).toEqual(["hello, edited", "world"]);
    expect(thread.activeLeafId).toBe("m2");
  });

  it("another person's line in a thread is found wherever it is, and lines already read are not read again", () => {
    const owner = { origin: "desktop", senderSubject: "owner" } as const;
    const raw = (sql: string, ...args: string[]) => expect(database().prepare(sql).run(...args).changes).toBe(1);
    expect(anotherPersonWrote("o1")).toBe(false);
    for (const [thread, other] of [["o1", owner], ["o2", { origin: "unproven" }], ["o3", { senderSubject: "" }]] as const) {
      insertMessage(thread, msg("a", "first", other as Partial<Message>));
      insertMessage(thread, msg("b", "second", owner));
      insertMessage(thread, msg("c", "reply", { role: "bot", senderSubject: "" }));
    }
    expect(["o1", "o2", "o3"].map(anotherPersonWrote)).toEqual([false, true, true]);
    // a line already read is not read again; one written since is
    raw("UPDATE messages SET json=json_set(json,'$.origin','unproven') WHERE thread_id='o1' AND id=?", "a");
    expect(anotherPersonWrote("o1")).toBe(false);
    insertMessage("o1", msg("d", "a guest's line", { origin: "unproven" }));
    insertMessage("o1", msg("e", "the owner's again", owner));
    expect([anotherPersonWrote("o1"), anotherPersonWrote("o1")]).toEqual([true, true]);
  });

  // AUDIENCEBADJSON-1028: this row's old expectation (a damaged line is the owner's) let a room answer as if only the owner had ever written there
  it.each([["not JSON", "{not json"], ["JSON that is no message", "null"],
    ...[[], {}, null, true, 1, "unknown"].map(origin => ["damaged origin " + JSON.stringify(origin), JSON.stringify({ origin })])])("a line whose sender can't be read is not taken for the owner's: %s", async (_name, json) => {
    insertMessage("d1", msg("a", "first", { origin: "desktop" }));
    expect(anotherPersonWrote("d1")).toBe(false);
    database().prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('d1','damaged',1,'user','text','x',?)").run(json);
    expect([anotherPersonWrote("d1"), await anotherPersonWroteInPieces("d1")]).toEqual([true, true]);
  });

  it("another person's line is found after the newest lines were deleted and their places used again, and in a file opened anew", () => {
    insertMessage("p1", msg("a", "first", { origin: "desktop" }));
    insertMessage("p1", msg("b", "second", { origin: "desktop" }));
    expect(anotherPersonWrote("p1")).toBe(false);
    database().prepare("DELETE FROM messages WHERE thread_id='p1'").run();
    insertMessage("p1", msg("c", "a guest's line", { origin: "unproven" }));
    insertMessage("p1", msg("d", "the owner's", { origin: "desktop" }));
    expect(anotherPersonWrote("p1")).toBe(true);
    database().prepare("DELETE FROM messages WHERE id='c'").run();
    expect(anotherPersonWrote("p1")).toBe(false);
    database().prepare("UPDATE messages SET json=json_set(json,'$.origin','unproven') WHERE id='d'").run();
    closeMessageDb();
    expect(anotherPersonWrote("p1")).toBe(true);
  });

  it("imports a legacy JSON thread file exactly once", () => {
    writeFileSync(
      legacy("t2"),
      JSON.stringify({ activeLeafId: "b", messages: [msg("a", "from json"), msg("b", "second")] }),
    );
    const imported = readThread("t2", legacy("t2"));
    expect(imported.messages.map((m) => m.id)).toEqual(["a", "b"]);
    expect(imported.activeLeafId).toBe("b");
    // the file was renamed so wiped rows can never resurrect stale data
    expect(existsSync(legacy("t2"))).toBe(false);
    expect(existsSync(`${legacy("t2")}.imported`)).toBe(true);

    deleteThread("t2");
    expect(readThread("t2", legacy("t2")).messages).toEqual([]);
  });

  it("imports a pre-branching flat array file", () => {
    writeFileSync(legacy("t3"), JSON.stringify([msg("a", "one"), msg("b", "two")]));
    const imported = readThread("t3", legacy("t3"));
    expect(imported.messages).toHaveLength(2);
    expect(imported.activeLeafId).toBeNull(); // Store derives the tail
  });

  it("migrates known legacy transcripts at Store startup so search sees unopened tasks", async () => {
    const initial = new Store(selection);
    const bot = initial.createBot({}, { seedMessages: false });
    // every handle on messages.db, the log checkpointer's included, is closed and gone before the file is removed (Windows refuses an open one)
    await settleTestHandles(DATA_DIR);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(join(DATA_DIR, `messages.db${suffix}`), { force: true });
    writeFileSync(legacy(bot.threadId), JSON.stringify([msg("old", "find this unopened legacy conversation")]));

    new Store(selection);
    expect(searchMessages("unopened legacy")).toMatchObject([{ threadId: bot.threadId, messageId: "old" }]);
    expect(existsSync(`${legacy(bot.threadId)}.imported`)).toBe(true);
  });

  it("stores transcripts with owner-only permissions", () => {
    insertMessage("private", msg("m1", "secret"));
    if (process.platform !== "win32") {
      expect(statSync(join(DATA_DIR, "messages.db")).mode & 0o777).toBe(0o600);
    }
  });

  it("deleteThread removes rows and state", () => {
    insertMessage("t4", msg("m1", "gone soon"));
    setActiveLeaf("t4", "m1");
    deleteThread("t4");
    const thread = readThread("t4", legacy("t4"));
    expect(thread.messages).toEqual([]);
    expect(thread.activeLeafId).toBeNull();
  });

  it("a result line never holds half an emoji, wherever the cut falls", () => {
    for (let shift = 0; shift < 2; shift++) insertMessage("t-emoji", msg(`e${shift}`, `${"a".repeat(shift)}${"\u{1F600}".repeat(80)}needle${"b".repeat(shift)}${"\u{1F600}".repeat(80)}`));
    const hits = searchMessages("needle", 40, "t-emoji");
    expect(hits).toHaveLength(2);
    for (const hit of hits) {
      expect(hit.snippet).not.toMatch(/\p{Cs}/u);
      expect(hit.snippet).toMatch(/^\u2026.*needle.*\u2026$/u);
    }
  });

  it("search is case-insensitive, escapes LIKE wildcards, and snips long text", () => {
    insertMessage("t5", msg("m1", "Deploy with `railway up --service workers` and verify the heartbeat"));
    insertMessage("t5", msg("m2", "totally unrelated"));
    insertMessage("t5", { ...msg("m3", "an activity chip"), kind: "activity" });
    insertMessage("t6", msg("m4", `padding start ${"x".repeat(200)} RAILWAY tail`));

    const hits = searchMessages("railway");
    expect(hits).toHaveLength(2);
    expect(hits.every((hit) => hit.snippet.toLowerCase().includes("railway"))).toBe(true);
    // long text gets windowed around the hit
    const long = hits.find((hit) => hit.threadId === "t6")!;
    expect(long.snippet.length).toBeLessThan(200);
    expect(long.snippet.startsWith("…")).toBe(true);

    // a literal % is a literal, not match-everything
    expect(searchMessages("%")).toHaveLength(0);
    insertMessage("t5", msg("m5", "50% done"));
    expect(searchMessages("%")).toHaveLength(1);
    expect(searchMessages("")).toEqual([]);

    // Current-chat find scopes in SQL before LIMIT, so busy transcripts in
    // other conversations cannot crowd out this thread's matches.
    expect(searchMessages("railway", 40, "t5").map((hit) => hit.threadId)).toEqual(["t5"]);
    expect(searchMessages("railway", 40, "missing")).toEqual([]);
  });

  it("search reports the match offset for highlighting, and finds activity chips by tool name", () => {
    insertMessage("t7", msg("m1", "please\n\n   run   the migration now"));
    insertMessage("t7", { ...msg("m2", ""), kind: "activity", role: "bot", tool: { name: "Bash: alembic upgrade head", ok: true } } as Message);
    insertMessage("t7", { ...msg("m3", "we spoke about it"), from: { botId: "b2", name: "Scout", color: "green" } } as Message);

    const text = searchMessages("the migration")[0];
    expect(text.messageId).toBe("m1");
    // whitespace folded in the snippet, offset points at the folded match
    expect(text.snippet.slice(text.matchStart, text.matchStart + text.matchLength)).toBe("the migration");

    // "which bot ran that migration" — the tool name is searchable
    const chip = searchMessages("alembic")[0];
    expect(chip).toMatchObject({ messageId: "m2", kind: "activity" });
    expect(chip.snippet).toContain("alembic upgrade head");

    // room attribution rides along
    expect(searchMessages("spoke")[0].from).toBe("Scout");
  });

  it("Store round-trips branching through the DB across a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const first = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "original" });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "reply" });
    const fork = store.branchMessage(bot.threadId, first.id, "edited")!;

    closeMessageDb();
    const reloaded = new Store(selection);
    const path = reloaded.activePath(bot.threadId);
    expect(path.at(-1)?.id).toBe(fork.id);
    expect(path.at(-1)?.text).toBe("edited");
    // both branches survive in the tree
    expect(reloaded.messagesFor(bot.threadId).filter((m) => m.parentId === first.parentId)).toHaveLength(2);
  });
});

describe("attachment adoption", () => {
  it("tells the observer which stored pictures a committed message names", () => {
    const seen: string[][] = [];
    setAttachmentAdoptionObserver(paths => seen.push(paths));
    try {
      insertMessage("t-adopt", msg("m1", "hi", { attachments: [{ kind: "image", path: "/data/attachments/a.png", mime: "image/png" }] }));
      insertMessage("t-adopt", msg("m2", "no picture"));
      expect(seen).toEqual([["a.png"]]);
    } finally { setAttachmentAdoptionObserver(null); }
  });
  it("also reports text-only references: attached-image tags, markdown images and edited messages", () => {
    const seen: string[][] = [];
    setAttachmentAdoptionObserver(paths => seen.push(paths));
    try {
      insertMessage("t-adopt2", msg("m1", "<attached-image path=\"/data/attachments/tag-1.png\">"));
      insertMessage("t-adopt2", msg("m2", "see ![x](/api/attachments/md-2.webp)"));
      expect(seen.flat()).toEqual(expect.arrayContaining(["tag-1.png", "md-2.webp"]));
    } finally { setAttachmentAdoptionObserver(null); }
  });
});


describe("attachment adoption uses the visibility definition of a reference", () => {
  beforeEach(() => {
    closeMessageDb();
    removeTempDirSync(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
  });
  it("finds visible owners beyond repeated and substring-only attachment candidates", async () => {
    const { attachmentVisibleToRemote, RemoteUploadGrants } = await import("./attachment-access.ts");
    for (let i = 0; i < 220; i++) {
      insertMessage("a-hidden", msg(`repeat-${i}`, "abc-123.png"));
      insertMessage("a-substring", msg(`tail-${i}`, "prefix-def-456.png"));
    }
    for (const name of ["abc-123.png", "def-456.png"]) {
      insertMessage("z-visible", msg(name, `/api/attachments/${name}`));
      expect(attachmentVisibleToRemote({ visibleThreadIds: () => ["z-visible"], bots: [] }, name, threadsReferencingAttachment, new RemoteUploadGrants(), "companion")).toBe(true);
    }
    expect(threadsReferencingAttachment("abc-123.png")).toEqual(["a-hidden", "z-visible"]);
    expect(threadsReferencingAttachment("def-456.png")).toEqual(["z-visible"]);
  });
  it("consumes both suffix-related grants using the same references as visibility", async () => {
    const { RemoteUploadGrants } = await import("./attachment-access.ts");
    const uploads = new RemoteUploadGrants(), seen: string[] = [];
    for (const name of ["abc-123.png", "prefix-abc-123.png"]) uploads.grant(name, "companion");
    setAttachmentAdoptionObserver(paths => { seen.push(...paths); for (const path of paths) uploads.consume(path); });
    try {
      insertMessage("t-suffix", msg("m1", "abc-123.png ABC-123.PNG", { attachments: [{ kind: "image", path: "/legacy/prefix-abc-123.png", mime: "image/png" }] }));
      for (const name of ["abc-123.png", "prefix-abc-123.png"]) expect(threadsReferencingAttachment(name)).toEqual(["t-suffix"]);
      expect(new Set(seen.map(name => name.toLowerCase()))).toEqual(new Set(["abc-123.png", "prefix-abc-123.png"]));
      deleteThread("t-suffix");
      for (const name of ["abc-123.png", "prefix-abc-123.png"]) {
        expect(threadsReferencingAttachment(name)).toEqual([]);
        expect(uploads.allows(name, "companion")).toBe(false);
      }
    } finally { setAttachmentAdoptionObserver(null); }
  });
  it("a text reference in different case is both visible-owned and consumed, by one function", async () => {
    const { RemoteUploadGrants } = await import("./attachment-access.ts");
    const uploads = new RemoteUploadGrants();
    uploads.grant("abc-123.png", "companion");
    setAttachmentAdoptionObserver(paths => { for (const path of paths) uploads.consume(path); });
    try {
      insertMessage("t-case", msg("m1", "see ![x](/api/attachments/ABC-123.PNG)"));
      expect(threadsReferencingAttachment("abc-123.png")).toEqual(["t-case"]);
      expect(uploads.allows("abc-123.png", "companion")).toBe(false);
    } finally { setAttachmentAdoptionObserver(null); }
  });
  it("a name that is only the tail of a longer filename-shaped token is a reference to neither", () => {
    const seen: string[][] = [];
    setAttachmentAdoptionObserver(paths => seen.push(paths));
    try {
      insertMessage("t-tail", msg("m1", "see xyzabc-123.png"));
      expect(threadsReferencingAttachment("abc-123.png")).toEqual([]);
      expect(seen.flat()).not.toContain("abc-123.png");
    } finally { setAttachmentAdoptionObserver(null); }
  });
  it("a legacy-import message adopts its pictures too", () => {
    const seen: string[][] = [];
    writeFileSync(legacy("t-legacy"), JSON.stringify({ activeLeafId: "a", messages: [msg("a", "![x](/api/attachments/imp-9.png)")] }));
    setAttachmentAdoptionObserver(paths => seen.push(paths));
    try {
      readThread("t-legacy", legacy("t-legacy"));
      expect(seen.flat()).toContain("imp-9.png");
    } finally { setAttachmentAdoptionObserver(null); }
  });
});


it("adopts image paths and ignores attachment labels in stored messages", () => {
  const seen: string[] = [];
  setAttachmentAdoptionObserver(names => seen.push(...names));
  try {
    const text = [
      '<attached-image name="old.png" path="/data/attachments/copy.png" />',
      '<attached-file path="/notes/local.png" name="label.png.txt" />',
      '<pasted-text index="3" name="paste.png.txt">', 'see body.png', '</pasted-text>',
    ].join("\n");
    insertMessage("t-labels", msg("labels", text));
    expect(seen).toEqual(["copy.png", "body.png"]);
  } finally { setAttachmentAdoptionObserver(null); }
});
