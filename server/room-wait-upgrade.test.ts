// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { resendServer, type ResendRoom } from "./testing/resendwords-fixture.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const old = resolve(process.env.MURAGE_R25_ROOT ?? join(ROOT, ".r25"));
// Supply the shipped 1.0.26 checkout for the intermediate-start qualification.
const intermediate = resolve(process.env.MURAGE_R26_ROOT ?? join(ROOT, ".r26"));
let app: Awaited<ReturnType<typeof resendServer>>;
afterEach(async () => { await app?.close(); });

type Line = Awaited<ReturnType<typeof answered>>;

async function answered(room: ResendRoom, words: string, memory: "never" | "active") {
  const hold = app.token();
  await app.post(room, `First question ${hold}`, room.bots[1]);
  await app.held(hold);
  const sendId = await app.post(room, words);
  const before = app.prompts(room).length;
  expect(app.prompts(room).some(prompt => prompt.includes(words))).toBe(false);
  expect(app.read(db => db.prepare("SELECT responder_id, status FROM owner_sends WHERE send_id=?").get(sendId)))
    .toMatchObject({ responder_id: null, status: "queued" });
  app.release(hold);
  // The 1.0.25 active-memory prompt omitted the line even when its queued request completed.
  expect((await app.next(room, before, 1))[0]!.includes(words)).toBe(memory === "never");
  await app.settled(room);
  const [line] = app.read(db => db.prepare(
    "SELECT id, json_extract(json,'$.requestId') AS root FROM messages WHERE thread_id=? AND role='user' AND json_extract(json,'$.sendId')=?",
  ).all(room.threadId, sendId)) as Array<{ id: string; root: string }>;
  expect(line?.root).toBeTruthy();
  const completed = { room, words, sendId, ...line! };
  expect(stored(completed).answers).toHaveLength(1);
  return completed;
}

function stored(line: Line) {
  return app.read(db => ({
    attempt: db.prepare(`SELECT a.phase,a.delivery,a.replay_policy,a.stop_gen,e.reason
      FROM send_attempts a LEFT JOIN send_replay_exclusions e USING(thread_id,message_id) WHERE a.thread_id=? AND a.send_id=?`).get(line.room.threadId, line.sendId),
    lines: db.prepare(`SELECT id FROM messages WHERE thread_id=? AND role='user'
      AND (json_extract(json,'$.sendId')=? OR json_extract(json,'$.text')=?)`).all(line.room.threadId, line.sendId, line.words),
    answers: db.prepare(`SELECT r.id FROM room_requests q JOIN messages r ON r.thread_id=? AND r.id=q.result_message_id
      WHERE q.parent_id=? AND q.verb='room_turn' AND q.state='done' AND q.source_message_id=? AND r.role='bot'`).all(line.room.threadId, line.root, line.id),
  }));
}

async function followUp(room: ResendRoom) {
  const prompts: string[] = [];
  for (const bot of room.bots) {
    const before = app.prompts(room).length;
    await app.post(room, "What should we discuss next?", bot);
    prompts.push((await app.next(room, before, 1))[0]!);
    await app.settled(room);
    expect(app.prompts(room)).toHaveLength(before + 1);
  }
  return prompts;
}

async function begin(memory: "never" | "active") {
  app = await resendServer(memory, old);
  await app.olderQueue(true);
}

describe.skipIf(process.platform === "win32")("room history across an upgrade", () => {
  async function keepsAnswer(starts: number, memory: "never" | "active") {
    await begin(memory);
    const line = await answered(await app.room("member"), "The orchard plan includes eighteen lamps and four benches.", memory);
    const previous = stored(line), before = app.prompts(line.room).length;
    expect(previous.attempt).toMatchObject({ phase: "starting", delivery: "uncertain", replay_policy: "exclude", stop_gen: null, reason: "uncertain" });
    expect(previous.lines).toEqual([{ id: line.id }]);
    for (let i = 0; i < starts; i++) {
      await app.restart(intermediate);
      await app.settled(line.room);
      const state = stored(line);
      console.log("Intermediate start", i + 1, JSON.stringify(state.attempt));
      expect(state).toMatchObject({ lines: previous.lines, answers: previous.answers });
      expect(app.prompts(line.room)).toHaveLength(before);
    }
    await app.restart(ROOT);
    await app.settled(line.room);
    expect(app.prompts(line.room)).toHaveLength(before);
    expect(stored(line)).toMatchObject({ lines: previous.lines, answers: previous.answers });
    expect((await followUp(line.room)).map(prompt => prompt.includes(line.words))).toEqual([true, true]);
    expect(stored(line)).toMatchObject({ lines: previous.lines, answers: previous.answers });
  }

  it.each(["never", "active"] as const)("reads the completed room turn after a direct upgrade, memory %s", memory => keepsAnswer(0, memory), 150_000);
  it.runIf(Boolean(process.env.MURAGE_R26_ROOT) || existsSync(intermediate)).each([1, 2])(
    "reads the completed room turn after %i starts on the intermediate build", starts => keepsAnswer(starts, "never"), 150_000,
  );

  it("keeps withdrawn words and a deleted room away from both bots", async () => {
    await begin("active");
    const keptRoom = await app.room("member");
    const withdrawn = await answered(keptRoom, "The fleet will sail after the seventh bell.", "active");
    const { group } = await app.must(201, "POST", "/api/groups", {
      name: "Mill plans", memberIds: keptRoom.bots,
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: keptRoom.bots[0] } },
    });
    const deletedRoom = { id: group.id, threadId: group.threadId, bots: keptRoom.bots };
    const deleted = await answered(deletedRoom, "The empty mill holds a silver lantern.", "active");
    await app.must(200, "POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${keptRoom.threadId}:${withdrawn.id}` });
    await app.must(200, "DELETE", `/api/groups/${deletedRoom.id}`);
    await app.restart(ROOT);
    const prompts = await followUp(keptRoom);
    for (const line of [withdrawn, deleted]) expect(prompts.map(prompt => prompt.includes(line.words))).toEqual([false, false]);
    expect(stored(deleted).lines).toEqual([]);
  }, 150_000);
});
