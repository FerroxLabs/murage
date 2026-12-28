// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.28: an owner's words that were waiting in a room when something ended them, through the real server and its routes.
import { afterEach, describe, expect, it } from "vitest";
import { resendServer } from "./testing/resendwords-fixture.ts";

let server: Awaited<ReturnType<typeof resendServer>> | undefined;
afterEach(async () => { await server?.close(); server = undefined; });
const sendRow = (sendId: string) => server!.read(db => db.prepare("SELECT status, text FROM owner_sends WHERE send_id=?").get(sendId)) as { status: string; text: string } | undefined;

describe.skipIf(process.platform === "win32")("the owner's waiting words, 1.0.28", () => {
  it("ending a project hands a waiting message back at once, and Send again sends it", async () => {
    server = await resendServer("never");
    const room = await server.room("project"), tok = server.token();
    await server.post(room, `Earlier work ${tok}`); await server.held(tok);
    const words = "Please also check the invoice", sendId = await server.post(room, words);
    expect(sendRow(sendId)?.status).not.toBe("refused");
    await server.must(200, "PATCH", `/api/groups/${room.id}`, { channelProject: null });
    expect(sendRow(sendId)).toMatchObject({ status: "refused", text: words });
    server.release(tok); await server.settled(room);
    const from = server.prompts(room).length;
    await server.again({ room, sendId, words });
    expect((await server.next(room, from, 1))[0]).toContain(words);
    await server.settled(room);
    expect(server.read(db => db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id=? AND role='user' AND json_extract(json,'$.text')=?").get(room.threadId, words))).toMatchObject({ n: 1 });
  }, 150_000);
});
