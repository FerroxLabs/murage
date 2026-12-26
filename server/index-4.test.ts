// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// API smoke test: boots the real harness server (node server/index.ts)
// against a throwaway home directory and exercises the HTTP surface the
// app depends on. The config pins a local fake engine and inert shadow
// entries so the suite is deterministic with or without agent CLIs installed
// and exercises the shadow-instance behavior end to end.
// This file fires many revokes within a minute (bots, rooms and settings changes). The revoke marker's per-minute write budget and the drain pace
// (server/memory/revoke-budget.ts) have their own tests; here both are lifted in the server child, exactly as index-2.test.ts does, so a turn is not
// held behind marker work they are pacing. Set before the harness module starts the child.
vi.hoisted(() => { process.env.MURAGE_TEST_UNBOUNDED_REVOKE_BUDGET = "1"; });
import { request } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { LEDGER_REFUSAL_LINE } from "./ledger-refusal.ts";

// These cases need connected apps, which run through Flux Router only: the
// harness points its build at a fake broker when this is set.
vi.hoisted(() => { process.env.MURAGE_TEST_FAKE_FLUX_BROKER = "1"; });
import { openSse } from "./testing/sse.ts";
import { BASE, DESKTOP_HEADERS, DESKTOP_QUERY, DESKTOP_SECRET, PORT, indexDisplayApis, home } from "./testing/index-harness.ts";
// MAIN RULING 2026-11-14 INT-CONFLICT-DEFAULT c9db6389b64 a62419d6d5 3ad2b8f428: native execution evidence belongs to durable rows actually displayed; normal actions use their opaque public handles.
const { api, desktopApi } = indexDisplayApis();

describe("section context API", () => {
  it("keeps user-managed briefs isolated by live section and clears them explicitly", async () => {
    const work = (await api("POST", "/api/bots")).body.bot;
    const personal = (await api("POST", "/api/bots")).body.bot;
    try {
      await desktopApi("PATCH", `/api/bots/${work.id}`, { section: "Work" });
      await desktopApi("PATCH", `/api/bots/${personal.id}`, { section: "Personal" });

      const saved = await desktopApi("PUT", "/api/section-context?section=Work", { text: "# Goals\n- Ship Friday" });
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({ section: "Work", label: "Work", text: "# Goals\n- Ship Friday" });
      expect(saved.body.updatedAt).toEqual(expect.any(Number));

      const read = await desktopApi("GET", "/api/section-context?section=%20Work%20");
      expect(read.body.text).toBe("# Goals\n- Ship Friday");
      expect((await desktopApi("GET", "/api/section-context?section=Personal")).body.text).toBe("");
      expect((await desktopApi("GET", "/api/section-context?section=")).body.label).toBe("General");

      const cleared = await desktopApi("PUT", "/api/section-context?section=Work", { text: "  " });
      expect(cleared.body).toMatchObject({ text: "", updatedAt: null });
      expect((await desktopApi("GET", "/api/section-context?section=Work")).body.text).toBe("");
    } finally {
      await desktopApi("DELETE", `/api/bots/${work.id}`);
      await desktopApi("DELETE", `/api/bots/${personal.id}`);
    }
  });

  it("rejects missing, unknown, invalid, and oversized section context writes", async () => {
    expect((await desktopApi("GET", "/api/section-context")).status).toBe(400);
    expect((await desktopApi("PUT", "/api/section-context?section=Missing", { text: "x" })).status).toBe(404);
    expect((await desktopApi("PUT", "/api/section-context?section=", { text: 7 })).status).toBe(400);
    const oversized = await desktopApi("PUT", "/api/section-context?section=", { text: "x".repeat(24_001) });
    expect(oversized.status).toBe(400);
    expect(oversized.body.error).toContain("24KB");
  });

  it("edits a team's instructions after the team was created and keeps the saved copy on reload", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    try {
      expect((await desktopApi("POST", "/api/sidebar-sections", { name: "Creator Studio", botIds: [bot.id] })).status).toBe(200);
      const created = await desktopApi("PUT", "/api/section-context?section=Creator%20Studio", { text: "Draft scripts first." });
      expect(created.status).toBe(200);

      const edited = await desktopApi("PUT", "/api/section-context?section=Creator%20Studio", { text: "Publish on Tuesdays." });
      expect(edited.body).toMatchObject({ section: "Creator Studio", text: "Publish on Tuesdays." });
      expect((await desktopApi("GET", "/api/section-context?section=Creator%20Studio")).body.text).toBe("Publish on Tuesdays.");

      // A failed edit leaves the saved instructions alone.
      expect((await desktopApi("PUT", "/api/section-context?section=Creator%20Studio", {})).status).toBe(400);
      expect((await desktopApi("PUT", `/api/section-context?section=${"S".repeat(61)}`, { text: "x" })).status).toBe(400);
      expect((await desktopApi("PUT", "/api/section-context?section=Creator%20Studio", { text: "x".repeat(24_001) })).status).toBe(400);
      expect((await desktopApi("GET", "/api/section-context?section=Creator%20Studio")).body.text).toBe("Publish on Tuesdays.");
    } finally {
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  });
});

describe("task pin API", () => {
  it("pins and unpins a bot task, keeps it on reload, and rejects a non-boolean", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    try {
      const task = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Quarterly plan" })).body;
      const threadId: string = task.bot?.threadId ?? task.task?.threadId;
      expect(threadId).toEqual(expect.any(String));

      const pinned = await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { pinned: true });
      expect(pinned.status).toBe(200);
      expect(pinned.body.task).toMatchObject({ threadId, pinned: true });
      const reloaded = (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id);
      expect(reloaded.tasks.find((candidate: { threadId: string }) => candidate.threadId === threadId)?.pinned).toBe(true);

      expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { pinned: "yes" })).status).toBe(400);

      const unpinned = await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { pinned: false });
      expect(unpinned.status).toBe(200);
      expect(unpinned.body.task.pinned).toBeUndefined();
    } finally {
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  });
});

// The memory routes expose plain files in the bot's workspace. The
// traversal cases matter more than the happy path here: a topic name in a
// URL is hostile-adjacent input, and the only defensible answer to "../"
// in any coat of encoding is a rejection before the filesystem is touched.
describe("bot memory API", () => {
  /** raw-path GET: fetch() normalizes "../" segments away client-side, and
   * the traversal tests need the wire to carry exactly the bytes shown */
  const rawGet = (rawPath: string): Promise<{ status: number; text: string }> =>
    new Promise((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port: PORT, path: rawPath, headers: DESKTOP_HEADERS }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on("error", reject);
      req.end();
    });

  const workspaceOf = (botId: string) => join(home, ".murage", "workspaces", botId);

  it("reads empty memory for a fresh bot and 404s a bot that does not exist", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    try {
      const fresh = await desktopApi("GET", `/api/bots/${bot.id}/memory`);
      expect(fresh.status).toBe(200);
      expect(fresh.body).toEqual({ text: "", truncated: false, topics: [], lastWrittenAt: null, revision: expect.any(String) });
      expect((await api("GET", "/api/bots/does-not-exist/memory")).status).toBe(404);
    } finally {
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("round-trips a MEMORY.md edit and rejects non-string or oversized text", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    try {
      const opened = await desktopApi("GET", `/api/bots/${bot.id}/memory`);
      // U33 r2: a save that does not name the revision it was edited from is refused, and the file is untouched
      const blind = await desktopApi("PUT", `/api/bots/${bot.id}/memory`, { text: "# Memory\n- a blind save\n" });
      expect(blind.status).toBe(400);
      expect(blind.body.error).toContain("baseRevision");
      const after = await desktopApi("GET", `/api/bots/${bot.id}/memory`);
      expect(after.body.text).toBe(opened.body.text);
      expect(after.body.revision).toBe(opened.body.revision);
      expect((await desktopApi("PUT", `/api/bots/${bot.id}/memory`, { text: "x", baseRevision: "" })).status).toBe(400);
      const saved = await desktopApi("PUT", `/api/bots/${bot.id}/memory`, { text: "# Memory\n- prefers pnpm\n", baseRevision: opened.body.revision });
      expect(saved.status).toBe(200);
      // a second save from the same, now stale, revision is a conflict, not an overwrite
      const stale = await desktopApi("PUT", `/api/bots/${bot.id}/memory`, { text: "# Memory\n- stale\n", baseRevision: opened.body.revision });
      expect(stale.status).toBe(409);
      expect(stale.body.revision).toBe(saved.body.revision);
      expect(saved.body.truncated).toBe(false);
      const read = await desktopApi("GET", `/api/bots/${bot.id}/memory`);
      expect(read.body.text).toBe("# Memory\n- prefers pnpm\n");
      // the write lands in the same file the bot's own tools read
      expect(readFileSync(join(workspaceOf(bot.id), "MEMORY.md"), "utf8")).toContain("prefers pnpm");

      expect((await desktopApi("PUT", `/api/bots/${bot.id}/memory`, { text: 7 })).status).toBe(400);
      expect((await desktopApi("PUT", `/api/bots/${bot.id}/memory`, {})).status).toBe(400);
      const big = await desktopApi("PUT", `/api/bots/${bot.id}/memory`, { text: "x".repeat(256 * 1024 + 1), baseRevision: saved.body.revision });
      expect(big.status).toBe(400);
      expect(big.body.error).toContain("256KB");
      // a rejected write must leave the file exactly as it was
      expect((await desktopApi("GET", `/api/bots/${bot.id}/memory`)).body.text).toBe("# Memory\n- prefers pnpm\n");
      expect((await desktopApi("PUT", "/api/bots/does-not-exist/memory", { text: "x", baseRevision: "none" })).status).toBe(404);
    } finally {
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("lists memory/ topic files and serves one by (possibly encoded) name", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    try {
      const memDir = join(workspaceOf(bot.id), "memory");
      mkdirSync(memDir, { recursive: true });
      writeFileSync(join(memDir, "deploys.md"), "- deploy = pnpm ship\n");
      writeFileSync(join(memDir, "my notes.md"), "spaced");
      writeFileSync(join(memDir, "notes.txt"), "not a topic");
      const listed = await desktopApi("GET", `/api/bots/${bot.id}/memory`);
      expect(listed.body.topics).toEqual([
        { name: "deploys.md", bytes: 21 },
        { name: "my notes.md", bytes: 6 },
      ]);

      const topic = await desktopApi("GET", `/api/bots/${bot.id}/memory/topics/deploys.md`);
      expect(topic.status).toBe(200);
      expect(topic.body).toEqual({ name: "deploys.md", text: "- deploy = pnpm ship\n" });
      // a UI-sent name arrives percent-encoded and must resolve to the same file
      expect((await desktopApi("GET", `/api/bots/${bot.id}/memory/topics/my%20notes.md`)).body.text).toBe("spaced");
      expect((await desktopApi("GET", `/api/bots/${bot.id}/memory/topics/missing.md`)).status).toBe(404);
      expect((await api("GET", "/api/bots/does-not-exist/memory/topics/deploys.md")).status).toBe(404);
    } finally {
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("refuses every coat of path traversal without reading the target", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    try {
      // plant real files where a traversal would land, so a hole would show
      // as leaked content and not depend on what happens to exist
      mkdirSync(workspaceOf(bot.id), { recursive: true });
      writeFileSync(join(workspaceOf(bot.id), "MEMORY.md"), "TOP-SECRET-MARKER memory");
      writeFileSync(join(home, ".murage", "secret.md"), "TOP-SECRET-MARKER sibling");

      for (const name of [
        "..%2F..%2Fsecret.md", // encoded slashes
        "%2e%2e%2fsecret.md", // dots encoded too
        "..%2FMEMORY.md", // one level up, inside the workspace
        "..%5C..%5Csecret.md", // encoded backslashes (Windows separators)
        "secret%00.md", // null byte
      ]) {
        const res = await rawGet(`/api/bots/${bot.id}/memory/topics/${name}`);
        expect(res.status, name).toBe(400);
        expect(res.text, name).not.toContain("TOP-SECRET");
      }
      // a raw ../ segment is normalized away by URL parsing before routing —
      // it can only miss the route, never reach a file
      const raw = await rawGet(`/api/bots/${bot.id}/memory/topics/../../secret.md`);
      expect(raw.status).toBe(404);
      expect(raw.text).not.toContain("TOP-SECRET");
      // malformed percent-encoding is a clean 400, not a crash
      expect((await rawGet(`/api/bots/${bot.id}/memory/topics/%zz.md`)).status).toBe(400);
    } finally {
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  });
});

// Hydration is one call that returns every bot's entire transcript. Over
// loopback that is right; over a phone network it is the whole problem.
describe("message pages", () => {
  /** A room whose default responder is mentions-only, posted to without any
   * mention: the user message lands and nothing answers it. That makes the
   * transcript exactly as long as we asked for — no bot turn racing the
   * assertions. */
  const seedRoom = async (count: number) => {
    const { body } = await api("GET", "/api/bots");
    const created = await api("POST", "/api/groups", { name: "Paging", memberIds: [body.bots[0].id] });
    expect(created.status).toBe(201);
    const groupId = created.body.group.id;
    // finish room setup with a mentions-only responder so no bot answers the probes
    const quiet = await desktopApi("PATCH", `/api/groups/${groupId}/setup`, {
      action: "complete",
      defaultResponder: { kind: "mentions" },
      bulletin: "",
    });
    expect(quiet.status).toBe(200);

    for (let i = 0; i < count; i++) {
      const posted = await desktopApi("POST", `/api/groups/${groupId}/messages`, { text: `page probe ${i}` });
      expect(posted.status).toBe(202);
    }
    const after = await desktopApi("GET", "/api/bots");
    return after.body.groups.find((g: { id: string }) => g.id === groupId);
  };

  it("returns a bounded page when nothing is asked for", async () => {
    const room = await seedRoom(6);
    // a short transcript fits inside the default page, with nothing older to page back to
    expect(room.messages).toHaveLength(6);
    expect(room.hasMore).toBe(false);
  });

  it("returns only the newest n when asked", async () => {
    const full = await seedRoom(6);
    const { status, body } = await desktopApi("GET", "/api/bots?messages=2");
    expect(status).toBe(200);
    const slim = body.groups.find((g: { id: string }) => g.id === full.id);
    expect(slim.messages).toHaveLength(2);
    expect(slim.hasMore).toBe(true);
    // the newest two, not the oldest two
    expect(slim.messages.map((msg: { id: string }) => msg.id)).toEqual(
      full.messages.slice(-2).map((msg: { id: string }) => msg.id),
    );
    // and every 1:1 thread is capped by the same parameter
    expect(body.bots.every((b: { messages: unknown[] }) => b.messages.length <= 2)).toBe(true);
  });

  it("pages backwards from a message the client already holds", async () => {
    const full = await seedRoom(6);
    const fourth = full.messages[3];
    expect(fourth).toBeDefined();

    const { status, body } = await desktopApi("GET", `/api/threads/${full.threadId}/messages?before=${fourth.id}&limit=2`);
    expect(status).toBe(200);
    expect(body.messages.map((msg: { id: string }) => msg.id)).toEqual(
      full.messages.slice(1, 3).map((msg: { id: string }) => msg.id),
    );
    expect(body.hasMore).toBe(true);

    // walking back far enough reaches the top and says so
    const top = await desktopApi("GET", `/api/threads/${full.threadId}/messages?limit=200`);
    expect(top.body.hasMore).toBe(false);
    expect(top.body.messages).toHaveLength(6);
  });

  it("returns a bounded transcript window around a search result", async () => {
    const full = await seedRoom(9);
    const target = full.messages[4];
    expect(target).toBeDefined();
    const result = await desktopApi("GET", `/api/threads/${full.threadId}/messages?around=${target.id}&limit=5`);
    expect(result.status).toBe(200);
    expect(result.body.messages.map((message: { id: string }) => message.id)).toEqual(
      full.messages.slice(2, 7).map((message: { id: string }) => message.id),
    );
    expect(result.body.hasMore).toBe(true);
    expect((await desktopApi("GET", `/api/threads/${full.threadId}/messages?around=nope`)).status).toBe(404);
    expect((await desktopApi("GET", `/api/threads/${full.threadId}/messages?around=${target.id}&before=${target.id}`)).status).toBe(400);
  });

  it("refuses a cursor or size it cannot page from", async () => {
    const full = await seedRoom(1);
    // silently answering with the newest page would paginate in a circle
    expect((await api("GET", `/api/threads/${full.threadId}/messages?before=nope`)).status).toBe(404);
    expect((await api("GET", "/api/threads/not-a-thread/messages")).status).toBe(404);
    expect((await api("GET", "/api/bots?messages=-1")).status).toBe(400);
    expect((await api("GET", "/api/bots?messages=lots")).status).toBe(400);
    expect((await api("GET", `/api/threads/${full.threadId}/messages?limit=1.5`)).status).toBe(400);
  });

  it("404s an image on a message that has none", async () => {
    const full = await seedRoom(1);
    expect(full.messages).toHaveLength(1);
    const res = await fetch(`${BASE}/api/threads/${full.threadId}/messages/${full.messages[0].id}/image`, { headers: DESKTOP_HEADERS });
    expect(res.status).toBe(404);
  });

  it("404s an image on a conversation that does not exist, without inventing one", async () => {
    // `messagesFor` materialises and caches a ThreadState for any id it is
    // given, so an unguarded route lets a client grow that map by asking
    // for threads that were never real. The 404 is the visible half; not
    // creating the thread is the half worth having.
    const before = (await api("GET", "/api/bots")).body.bots.length;
    const res = await fetch(`${BASE}/api/threads/not-a-thread/messages/not-a-message/image`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe("no such conversation");
    // and the phantom thread is not now answerable as an empty conversation
    expect((await api("GET", "/api/threads/not-a-thread/messages")).status).toBe(404);
    expect((await api("GET", "/api/bots")).body.bots.length).toBe(before);
  });
});

// A phone reconnects every time it unlocks, so "what did I miss?" has to
// be answerable without re-downloading every transcript.
describe("resumable event stream", () => {
  /** any request that makes the server broadcast exactly one frame */
  const nudge = async (botId: string) => {
    const res = await desktopApi("PATCH", `/api/bots/${botId}`, { unread: true });
    expect(res.status).toBe(200);
  };

  it("hands out a cursor and numbers every frame", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    const stream = await openSse(`${BASE}/api/events`);
    try {
      const hello = await stream.until((f) => f.kind === "hello");
      expect(hello.cursor).toMatch(/^[0-9a-f]{8}:\d+$/);
      // a cold connection offered no cursor, so there is nothing to resume
      expect(hello.resumed).toBe(false);

      await nudge(botId);
      await nudge(botId);
      // the PATCH response and the SSE frame travel on different sockets —
      // wait for the frames themselves rather than assuming they landed
      await stream.until(() => stream.frames.filter((f) => f.kind === "bot").length >= 2);
      const bots = stream.frames.filter((f) => f.kind === "bot");
      expect(bots[1].seq).toBeGreaterThan(bots[0].seq);
    } finally {
      stream.close();
    }
  });

  it("sends browser-visible heartbeats without moving the replay cursor", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;
    const first = await openSse(`${BASE}/api/events`);
    const hello = await first.until((frame) => frame.kind === "hello");
    let cursorSeq = 0;
    try {
      expect(await first.until((frame) => frame.kind === "ping")).toEqual({ kind: "ping" });
      await nudge(botId);
      const next = await first.until((frame) => frame.kind === "bot" && frame.bot?.id === botId);
      // Other broadcasts (inbox changes, another bot's activity) may take
      // sequence numbers between the hello and our frame on a busy runner,
      // so the frame is later than the hello, not necessarily the next one.
      // What a heartbeat must never do is carry or consume a number: it has
      // no seq (asserted above), and no two numbered frames share one.
      const helloSeq = Number(hello.cursor.split(":")[1]);
      expect(next.seq).toBeGreaterThan(helloSeq);
      const numbered = first.frames.filter((frame) => typeof frame.seq === "number").map((frame) => frame.seq);
      expect(new Set(numbered).size).toBe(numbered.length);
      cursorSeq = next.seq;
    } finally {
      first.close();
    }

    // Heartbeats describe connection health, not application state. A
    // reconnect from the numbered application frame remains fully resumable.
    const cursor = `${hello.cursor.split(":")[0]}:${cursorSeq}`;
    const resumed = await openSse(`${BASE}/api/events?since=${encodeURIComponent(cursor)}`);
    try {
      expect((await resumed.until((frame) => frame.kind === "hello")).resumed).toBe(true);
    } finally {
      resumed.close();
    }
  });

  it("replays exactly what a disconnected client missed", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    // A second client that never disconnects is the ground truth for what was
    // broadcast while the first was away. Sequence numbers are shared by every
    // frame kind, so on a busy runner unrelated frames (inbox changes, other
    // bots) take numbers between our three; "exactly what was missed" is what
    // the witness saw, not seen.seq + 1..3.
    const witness = await openSse(`${BASE}/api/events`);
    try {
      await witness.until((f) => f.kind === "hello");
      const first = await openSse(`${BASE}/api/events`);
      const hello = await first.until((f) => f.kind === "hello");
      await nudge(botId);
      const seen = await first.until((f) => f.kind === "bot");
      first.close();
      // a real client advances its cursor as frames arrive — resume from the
      // last frame it actually saw, not from where it connected
      const cursor = `${hello.cursor.split(":")[0]}:${seen.seq}`;

      // ...three things happen while the phone is asleep...
      const mine = () => witness.frames.filter((f) => f.kind === "bot" && f.bot?.id === botId && f.seq > seen.seq);
      await nudge(botId);
      await nudge(botId);
      await nudge(botId);
      await witness.until(() => mine().length >= 3);
      const cutoff = Math.max(...mine().map((f) => f.seq));

      const resumed = await openSse(`${BASE}/api/events?since=${encodeURIComponent(cursor)}`);
      try {
        // ...and an old cursor still replays them, in order, without a hydrate
        const back = await resumed.until((f) => f.kind === "hello");
        expect(back.resumed).toBe(true);
        await resumed.until(() => resumed.frames.some((f) => typeof f.seq === "number" && f.seq >= cutoff));
        const after = (frames: any[]) =>
          frames.filter((f) => typeof f.seq === "number" && f.seq > seen.seq && f.seq <= cutoff).map((f) => f.seq);
        const replayed = after(resumed.frames);
        expect(replayed.length).toBeGreaterThanOrEqual(3);
        // strictly ascending: in order, nothing twice
        expect(replayed).toEqual([...new Set(replayed)].sort((a, b) => a - b));
        // and it is exactly what the live client saw after the same cursor
        expect(replayed).toEqual(after(witness.frames));
      } finally {
        resumed.close();
      }
    } finally {
      witness.close();
    }
  });

  it("resumes a browser EventSource through Last-Event-ID alone", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    const first = await openSse(`${BASE}/api/events`);
    const hello = await first.until((f) => f.kind === "hello");
    first.close();
    await nudge(botId);

    // the id: field is what a browser echoes back on its own reconnect
    const resumed = await openSse(`${BASE}/api/events`, { "last-event-id": hello.cursor });
    try {
      expect((await resumed.until((f) => f.kind === "hello")).resumed).toBe(true);
      await resumed.until((f) => f.kind === "bot");
    } finally {
      resumed.close();
    }
  });

  it("prefers a newer Last-Event-ID over the EventSource URL's stale cursor", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    // Sequence numbers are shared by every frame kind, so on a busy runner an
    // unrelated broadcast can take the number after seen.seq (CI 39389616168,
    // Windows: [106] for an expected [105]). A witness that never disconnects
    // is the ground truth for what was broadcast while the client was away.
    const witness = await openSse(`${BASE}/api/events`);
    try {
      await witness.until((frame) => frame.kind === "hello");
      const first = await openSse(`${BASE}/api/events`);
      const hello = await first.until((frame) => frame.kind === "hello");
      await nudge(botId);
      const seen = await first.until((frame) => frame.kind === "bot" && frame.bot?.id === botId);
      first.close();
      const mine = () => witness.frames.filter((frame) => frame.kind === "bot" && frame.bot?.id === botId && frame.seq > seen.seq);
      await nudge(botId);
      await witness.until(() => mine().length >= 1);
      const cutoff = mine()[0].seq;

      // Native EventSource reconnects reuse their original URL, including its
      // old query, but add Last-Event-ID for the newest numbered frame seen.
      const resumed = await openSse(
        `${BASE}/api/events?since=${encodeURIComponent(hello.cursor)}`,
        { "last-event-id": `${hello.cursor.split(":")[0]}:${seen.seq}` },
      );
      try {
        expect((await resumed.until((frame) => frame.kind === "hello")).resumed).toBe(true);
        await resumed.until(() => resumed.frames.some((frame) => typeof frame.seq === "number" && frame.seq >= cutoff));
        const upTo = (frames: any[], from: number) =>
          frames.filter((frame) => typeof frame.seq === "number" && frame.seq > from && frame.seq <= cutoff).map((frame) => frame.seq);
        // The replay starts after Last-Event-ID, never at the URL's stale
        // cursor: nothing at or before seen.seq comes back...
        expect(upTo(resumed.frames, -1).every((seq) => seq > seen.seq)).toBe(true);
        // ...only the second nudge's frame for this bot, not the first one seen...
        expect(resumed.frames.filter((frame) => frame.kind === "bot" && frame.bot?.id === botId && frame.seq <= cutoff)
          .map((frame) => frame.seq)).toEqual([cutoff]);
        // ...and exactly what the live witness saw after the same cursor.
        expect(upTo(resumed.frames, seen.seq)).toEqual(upTo(witness.frames, seen.seq));
      } finally {
        resumed.close();
      }
    } finally {
      witness.close();
    }
  });

  it("keeps delivering everything else when a client declines screen frames", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    // a phone on cellular opts out of the live desktop captures; nothing
    // else about its stream changes
    const stream = await openSse(`${BASE}/api/events?screens=off`);
    try {
      expect((await stream.until((f) => f.kind === "hello")).resumed).toBe(false);
      await nudge(botId);
      await stream.until((f) => f.kind === "bot");
      expect(stream.frames.some((f) => f.kind === "screen")).toBe(false);
    } finally {
      stream.close();
    }
  });

  it("refuses a cursor it cannot honour instead of replaying the wrong run", async () => {
    for (const cursor of ["deadbeef:1", "not-a-cursor", "12345678:999999"]) {
      const stream = await openSse(`${BASE}/api/events?since=${encodeURIComponent(cursor)}`);
      try {
        const hello = await stream.until((f) => f.kind === "hello");
        // false is the signal to hydrate — a partial replay would leave a
        // permanent hole in the client's state
        expect(hello.resumed).toBe(false);
      } finally {
        stream.close();
      }
    }
  });
});

describe("instance CLI override API", () => {
  it("engine enablement is desktop-only, typed and reflected by the live registry", async () => {
    try {
      const disabled = await desktopApi("PATCH", "/api/instances/claude", { enabled: false });
      expect(disabled.status).toBe(200);
      expect(disabled.body.instances.find((row: any) => row.instanceId === "claude")).toMatchObject({ enabled: false, snapshot: { state: "unavailable", reason: expect.stringContaining("disabled") } });
      expect((await api("PATCH", "/api/instances/claude", { enabled: true })).status).toBe(404);
      expect((await desktopApi("PATCH", "/api/instances/claude", { enabled: "true" })).status).toBe(400);
      expect((await desktopApi("PATCH", "/api/instances/claude", { enabled: true, cli: "/arbitrary" })).status).toBe(400);
      expect((await desktopApi("PATCH", "/api/instances/missing", { enabled: true })).status).toBe(404);
    } finally {
      const enabled = await desktopApi("PATCH", "/api/instances/claude", { enabled: true });
      expect(enabled.status).toBe(200);
      expect(enabled.body.instances.find((row: any) => row.instanceId === "claude")).toMatchObject({ enabled: true, snapshot: { state: "available" } });
    }
  });
  it("round-trips a set, clear, and rejects bad input", async () => {
    // ghost is a fixture shadow instance (unknown driver)
    const set = await desktopApi("PATCH", "/api/instances/ghost", { cli: "/opt/ghost/wrapper sub" });
    expect(set.status).toBe(200);
    const setRow = set.body.instances.find((i: any) => i.instanceId === "ghost");
    expect(setRow.cli).toBe("/opt/ghost/wrapper sub");

    // persisted for real: the next fleet rebuild reads it back
    const cleared = await desktopApi("PATCH", "/api/instances/ghost", { cli: "" });
    expect(cleared.status).toBe(200);
    const clearedRow = cleared.body.instances.find((i: any) => i.instanceId === "ghost");
    expect(clearedRow.cli).toBeUndefined();

    expect((await desktopApi("PATCH", "/api/instances/nope", { cli: "/x" })).status).toBe(404);
    expect((await desktopApi("PATCH", "/api/instances/ghost", { cli: 42 })).status).toBe(400);
    expect((await desktopApi("PATCH", "/api/instances/ghost", { cli: "/x\ny" })).status).toBe(400);
  });

  it("echoes a path-ish name back as the only cli candidate", async () => {
    const res = await desktopApi("GET", "/api/cli-candidates?name=/opt/definitely/not/here");
    expect(res.status).toBe(200);
    expect(res.body.candidates).toEqual(["/opt/definitely/not/here"]);
    expect((await desktopApi("GET", "/api/cli-candidates?name=")).body.candidates).toEqual([]);
  });

  it("reports a missing binary as a failed probe with install info", async () => {
    const res = await desktopApi("POST", "/api/cli-test", { cli: "/no/such/binary-anywhere", driver: "claudeAgent" });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.message).toContain("isn't installed");
    expect(res.body.install?.docsUrl).toBe("https://claude.com/claude-code");
  });

  it("probes the complete wrapper with fixed arguments and no inherited credentials", async () => {
    const script = join(home, "cli-wrapper-probe.mjs");
    writeFileSync(
      script,
      `if (process.argv.slice(2).join(" ") !== "fixed --version") process.exit(9);\nif (process.env.COMPOSIO_API_KEY) process.exit(8);\nconsole.log("wrapper-ok");\n`,
    );
    const cli = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} fixed`;
    const res = await desktopApi("POST", "/api/cli-test", { cli });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, version: "wrapper-ok" });
  });

  it("reports excessive probe output without presenting install guidance", async () => {
    const script = join(home, "cli-noisy-probe.mjs");
    writeFileSync(script, `process.stdout.write("x".repeat(70 * 1024));\n`);
    const cli = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    const res = await desktopApi("POST", "/api/cli-test", { cli, driver: "claudeAgent" });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.message).toContain("more than 64 KiB");
    expect(res.body.install).toBeUndefined();
  });

  it("rejects overlapping provider configuration writes", async () => {
    const slowConfigWrite = desktopApi("PUT", "/api/config", { box: { token: "box_slow" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const overlapping = await desktopApi("PATCH", "/api/instances/ghost", { cli: "/tmp/ghost-overlap" });
    expect(overlapping.status).toBe(409);
    expect((await slowConfigWrite).status).toBe(200);
  });

  // Choosing the engine binary is choosing what code runs on the machine.
  // Behind the tailnet that is the owner's own decision; through a browser
  // door or a paired phone it is remote code execution in one request, so
  // the harness refuses on its own rather than trusting a list in another
  // package to keep saying no.
  it("refuses both execution-policy routes on every surface but the desktop", async () => {
    // A real, harmless binary: if the gate ever regresses, this test fails by
    // reporting a successful probe rather than by failing to prove anything.
    const probe = await api("POST", "/api/cli-test", { cli: "/bin/echo" });
    expect(probe.status).toBe(404);
    expect(probe.body).toEqual({ error: "no such route" });

    const override = await api("PATCH", "/api/instances/ghost", { cli: "/bin/echo" });
    expect(override.status).toBe(404);
    expect(override.body).toEqual({ error: "no such route" });

    // 404 and not 403: the refusal must not confirm the route exists.
    expect(probe.status).not.toBe(403);
    expect(override.status).not.toBe(403);

    // ...and the refusal was real, not a persisted write reported as denied.
    const instances = await desktopApi("GET", "/api/instances");
    const ghost = instances.body.instances.find((i: any) => i.instanceId === "ghost");
    expect(ghost?.cli).toBeUndefined();
  });

  // EventSource cannot set headers, so `?surface=desktop` travels in the
  // query string. That is fine for a loopback renderer and fatal for a door a
  // browser can type a URL into: the door must stamp `x-murage-companion: 1`,
  // which is checked first and cannot be overridden from the query string —
  // not even by a request that also carries the real secret.
  it("cannot be unlocked from the query string once the door marks the request remote", async () => {
    const forged = await fetch(`${BASE}/api/cli-test?${DESKTOP_QUERY}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-murage-companion": "1" },
      body: JSON.stringify({ cli: "/bin/echo" }),
    });
    expect(forged.status).toBe(404);
  });

  // The attack the desktop secret exists to stop, end to end and over a real
  // socket. `x-murage-surface: desktop` is a string anyone on this machine
  // can type, and every agent this app runs has a shell:
  //
  //   curl -H 'x-murage-surface: desktop' 127.0.0.1:8799/api/cli-test
  //
  // reached a route that spawns a caller-supplied binary. The marker still
  // says what a caller wants; only the per-launch secret says who it is.
  it("refuses a forged desktop marker at every execution-class route", async () => {
    const forgeries: Array<Record<string, string>> = [
      // the exact curl above: the marker, and nothing else
      { "x-murage-surface": "desktop" },
      // a guess at the secret, right shape and wrong bytes
      { "x-murage-surface": "desktop", "x-murage-surface-secret": "f".repeat(64) },
      // the empty proof, which must not compare equal to anything
      { "x-murage-surface": "desktop", "x-murage-surface-secret": "" },
      // a prefix of the real one — the compare is constant-time, not a
      // startsWith, and the length guard is not the only thing deciding
      { "x-murage-surface": "desktop", "x-murage-surface-secret": DESKTOP_SECRET.slice(0, -1) },
    ];
    for (const headers of forgeries) {
      const label = JSON.stringify(headers);

      // the binary prober
      const probe = await fetch(`${BASE}/api/cli-test`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ cli: "/bin/echo" }),
      });
      expect(probe.status, `cli-test ${label}`).toBe(404);

      // the binary installer — deferred execution, same gate
      const install = await fetch(`${BASE}/api/instances/claudeAgent`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ cli: "/bin/echo" }),
      });
      expect(install.status, `instances ${label}`).toBe(404);

      // and the same forgery in the query string, which is the form the
      // door forwards verbatim
      const query = new URLSearchParams({
        surface: "desktop",
        ...(headers["x-murage-surface-secret"] === undefined
          ? {}
          : { surfaceSecret: headers["x-murage-surface-secret"] }),
      });
      const viaQuery = await fetch(`${BASE}/api/cli-test?${query}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cli: "/bin/echo" }),
      });
      expect(viaQuery.status, `cli-test?${query} ${label}`).toBe(404);
    }

    // 404 and never 403, for all of them: a 403 would confirm the route is
    // there and worth attacking, and would turn the secret compare into an
    // oracle a caller could iterate against.
    const withProof = await desktopApi("POST", "/api/cli-test", { cli: "/bin/echo" });
    expect(withProof.status).toBe(200);
  });

  // The dev injection, from the renderer's side. In development the bundle is
  // served by Vite on another port with no Electron bridge to ask through, so
  // it asks the harness. This suite's child is exactly that shape.
  it("hands a dev renderer the secret, and only ever over loopback", async () => {
    const offered = await fetch(`${BASE}/api/desktop-secret`);
    expect(offered.status).toBe(200);
    expect(((await offered.json()) as { secret?: string }).secret).toBe(DESKTOP_SECRET);

    // …and never through the door, whatever the allowlist ever grows to.
    // 404, not 403 — the door learns nothing about what is behind it.
    const throughTheDoor = await fetch(`${BASE}/api/desktop-secret`, {
      headers: { "x-murage-companion": "1" },
    });
    expect(throughTheDoor.status).toBe(404);
  });
});

describe("computer control API (who is driving)", () => {
  let botId = "";

  beforeAll(async () => {
    const created = await desktopApi("POST", "/api/bots", {});
    botId = created.body.bot.id;
  });

  it("starts disengaged", async () => {
    const res = await desktopApi("GET", `/api/bots/${botId}/computer/control`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ held: false, helpReason: null, heldSinceMs: null });
  });

  it("take → held, broadcast on the wire, release → disengaged", async () => {
    const sse = await openSse(`${BASE}/api/events`);
    try {
      const took = await desktopApi("POST", `/api/bots/${botId}/computer/control`, { action: "take" });
      expect(took.status).toBe(200);
      expect(took.body.held).toBe(true);
      const frame = await sse.until(
        (f) => f.kind === "computer-control" && f.botId === botId && f.held === true,
      );
      expect(frame.helpReason).toBeNull();
      const hydrated = await api("GET", "/api/bots");
      expect(hydrated.body.computerControl[botId]).toEqual({ held: true, helpReason: null });
      const released = await desktopApi("POST", `/api/bots/${botId}/computer/control`, { action: "release" });
      expect(released.body.held).toBe(false);
    } finally {
      sse.close();
    }
  });

  it("atomically owns and conditionally releases a workspace lease without returning its id", async () => {
    const owner = "lease_5b6bbbd2-b88b-4c50-a748-ec87f332662f";
    const other = "lease_ed602995-306f-480a-8817-e8d8c8fe7d90";
    const took = await desktopApi("POST", `/api/bots/${botId}/computer/control`, {
      action: "take",
      controlLeaseId: owner,
    });
    expect(took.body).toMatchObject({ held: true, owned: true, acquired: true });
    expect(JSON.stringify(took.body)).not.toContain(owner);

    const blocked = await desktopApi("POST", `/api/bots/${botId}/computer/control`, {
      action: "take",
      controlLeaseId: other,
    });
    expect(blocked.body).toMatchObject({ held: true, owned: false, acquired: false });

    const wrongRelease = await desktopApi("POST", `/api/bots/${botId}/computer/control`, {
      action: "release",
      controlLeaseId: other,
    });
    expect(wrongRelease.body).toMatchObject({ held: true, released: false });

    const released = await desktopApi("POST", `/api/bots/${botId}/computer/control`, {
      action: "release",
      controlLeaseId: owner,
    });
    expect(released.body).toMatchObject({ held: false, released: true });
    expect(JSON.stringify(released.body)).not.toContain(owner);
  });

  it("rejects malformed workspace leases without echoing them", async () => {
    const invalid = "bad lease value";
    const res = await desktopApi("POST", `/api/bots/${botId}/computer/control`, {
      action: "take",
      controlLeaseId: invalid,
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain(invalid);
  });

  it("refuses an unknown action and an unknown bot", async () => {
    const bad = await desktopApi("POST", `/api/bots/${botId}/computer/control`, { action: "hijack" });
    expect(bad.status).toBe(400);
    const ghost = await api("GET", "/api/bots/nope/computer/control");
    expect(ghost.status).toBe(404);
  });

  it("refuses a form-shaped POST — control mutations are JSON-only", async () => {
    const res = await fetch(`${BASE}/api/bots/${botId}/computer/control`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...DESKTOP_HEADERS },
      body: "action=take",
    });
    expect(res.status).toBe(415);
  });

  it("keeps the internal who-is-driving endpoint behind a turn capability", async () => {
    // An internal call that carries no turn capability gets the one uniform refusal (index.ts, the no-claim branch of the internal
    // block: 7C P3 keeps an unknown or absent token indistinguishable), never a body about who is driving.
    const res = await fetch(`${BASE}/api/internal/computer-control?botId=${botId}`);
    expect(res.status).toBe(409);
    expect(await res.text()).toBe(LEDGER_REFUSAL_LINE);
  });
});
