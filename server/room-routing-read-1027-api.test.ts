// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which room lines the model that picks who answers is sent: the lines the members of that turn read, and no others. Real server and room
// route; the picking model is a recorder and the engines are fixtures.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveforgetFixture } from "./testing/liveforget-fixture.ts";

const decide = `
    {
      const fs2=await import('node:fs');const path2=await import('node:path');
      const file2=path2.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg2=JSON.parse(fs2.readFileSync(file2,'utf8'));
      cfg2.flux={apiKey:'sk-flux-'+'a'.repeat(64)};fs2.writeFileSync(file2,JSON.stringify(cfg2));
      const originalFetch=globalThis.fetch;
      globalThis.fetch=async(url,init)=>{
        if(String(url)!=='https://api.fluxrouter.ai/v1/decide')return originalFetch(url,init);
        const body=JSON.parse(String(init.body));
        fs2.appendFileSync(path2.join(process.env.MURAGE_DATA_DIR,'ask','route-decide.jsonl'),JSON.stringify(body)+'\\n');
        const ids=Object.keys(body.questions.answer.criteria);const choice=ids.filter(id=>id!=='__everyone__')[1];
        const probabilities=Object.fromEntries(ids.map(id=>[id,id===choice?0.9:0.1/(ids.length-1)]));
        return new Response(JSON.stringify({answers:{answer:{type:'choice',choice,probabilities}}}),{status:200,headers:{'x-flux-no-retain':'applied'}});
      };
    }
  `;
const lf = liveforgetFixture(dirname(fileURLToPath(import.meta.url)), decide);
beforeAll(async () => {
  await lf.start();
  expect((await lf.api("PATCH", "/api/config", { decider: { enabled: true, jobs: { roomRouting: true } } })).status).toBe(200);
}, 120_000);
afterAll(async () => { await lf.close(); });

describe.skipIf(process.platform === "win32")("the room lines sent to pick who answers", () => {
  let count = 0;
  const sent = (): any[] => {
    const file = join(lf.askDir(), "route-decide.jsonl");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  };
  const newRoom = async (name: string) => {
    const one = await lf.newBot(`${name}one`), two = await lf.newBot(`${name}two`);
    const made = await lf.api("POST", "/api/groups", { name: `${name} room`, memberIds: [one.id, two.id], setup: { bulletin: "", defaultResponder: { kind: "auto", fallbackBotId: one.id } } });
    expect(made.status).toBeLessThan(300);
    return { ...made.body.group as { id: string; threadId: string }, one, two };
  };
  /** Posts a line with no name in it and waits for the answer; the lines the picking model was sent with it. `owner` false: a caller nobody proved. */
  const post = async (room: { id: string; threadId: string }, text: string, owner = true): Promise<string> => {
    const replies = async () => (await lf.messages(room.threadId)).filter((row: any) => row.role === "bot" && row.kind === "text" && row.text).length;
    const before = await replies(), asked = sent().length, body = { text, sendId: `routing_read_${String(++count).padStart(6, "0")}` };
    const status = owner ? (await lf.api("POST", `/api/groups/${room.id}/messages`, body)).status
      : (await fetch(`${lf.fixture.info.url}/api/groups/${room.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status;
    expect(status).toBeLessThan(300);
    await expect.poll(replies, { timeout: 30_000 }).toBeGreaterThan(before);
    await expect.poll(async () => { const state = (await lf.api("GET", "/api/bots?messages=0")).body.groups.find((item: any) => item.id === room.id); return !state.working && !state.busyBotId; }, { timeout: 30_000 }).toBe(true);
    const fresh = sent().slice(asked);
    expect(fresh.length, "the picking model was asked").toBe(1);
    return JSON.stringify(fresh[0].state?.recent_messages ?? []);
  };

  it("automatic routing reads current and recent words without attachment names", async () => {
    const room = await newRoom("Files");
    await post(room, 'Read this\n\n<attached-file path="/notes/private.pdf" name="private.pdf" />');
    const recent = await post(room, 'What next?\n\n<pasted-text index="1" name="private.txt">\nnotes\n</pasted-text>');
    const current = sent().at(-1).state.new_message.text;
    expect(recent).toContain("Read this");
    expect(current).toContain("What next?");
    expect(current).toContain("notes");
    expect([recent.includes("private.pdf"), current.includes("private.txt")]).toEqual([false, false]);
  }, 60_000);

  it("another person's message is sent with the lines that person's turn reads, not with the owner's", async () => {
    const room = await newRoom("Guest");
    await post(room, "The gate word is Ambergate");
    await post(room, "The paint is green", false);
    const lines = await post(room, "What should we do next?", false);
    expect({ owner: lines.includes("Ambergate"), own: lines.includes("The paint is green") }).toEqual({ owner: false, own: true });
    // and the owner's own next message still has both turns' lines the owner's members read
    expect(await post(room, "And after that?")).toContain("Ambergate");
  }, 120_000);

  it("the owner's message is sent without the lines kept from bots", async () => {
    const room = await newRoom("Kept");
    for (const word of ["Birchgate", "Cedargate", "Elmgate"]) await post(room, `The gate word is ${word}`);
    expect(await post(room, "The paint is blue"), "setup: read before they are kept back").toContain("Birchgate");
    await lf.fixture.stop();
    // the three lines as the server keeps them: held back from bots, never handed to an engine, and no input of any turn
    const db = new DatabaseSync(join(lf.fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      const line = (word: string) => db.prepare("SELECT id, json FROM messages WHERE thread_id=? AND role='user' AND instr(json, ?) > 0").get(room.threadId, word) as { id: string; json: string };
      const mark = (word: string, more: object) => { const row = line(word); expect(Number(db.prepare("UPDATE messages SET json=? WHERE thread_id=? AND id=?").run(JSON.stringify({ ...JSON.parse(row.json), ...more }), room.threadId, row.id).changes)).toBe(1); };
      mark("Birchgate", { withheldFromBots: true });
      db.prepare("INSERT INTO send_replay_exclusions (thread_id, message_id, attempt_id, reason, revision) VALUES (?,?,NULL,'not_submitted',1)").run(room.threadId, line("Cedargate").id);
      mark("Elmgate", { notTurnInput: true });
    } finally { db.close(); }
    await lf.restart();
    const lines = await post(room, "What should we do next?");
    expect(Object.fromEntries(["Birchgate", "Cedargate", "Elmgate", "The paint is blue"].map((word) => [word, lines.includes(word)])))
      .toEqual({ Birchgate: false, Cedargate: false, Elmgate: false, "The paint is blue": true });
  }, 180_000);

  it("a line one member may not read here is not sent, and one copied from the room itself is", async () => {
    const room = await newRoom("Copied");
    const direct = room.one;
    expect((await lf.say(direct, "The gate word is Dovegate", "routing_read_direct_1")).status).toBe(202);
    await lf.turnDone(direct, 0);
    for (const text of ["The paint is green", "Shared here: Dovegate", "Shared here: Rowangate", "Handed over: Aldergate", "Owner only: Hollygate"]) await post(room, text);
    await lf.fixture.stop();
    // as an excerpt the owner shared into the room is stored (room-shares.ts: copyOf names the lines it was copied from); the second member
    // keeps its work apart per team and project
    const db = new DatabaseSync(join(lf.fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      const line = (threadId: string, text: string) => db.prepare("SELECT id, json FROM messages WHERE thread_id=? AND role='user' AND json_extract(json,'$.text')=?").get(threadId, text) as { id: string; json: string };
      const mark = (text: string, more: object) => { const row = line(room.threadId, text); expect(Number(db.prepare("UPDATE messages SET json=? WHERE thread_id=? AND id=?").run(JSON.stringify({ ...JSON.parse(row.json), ...more }), room.threadId, row.id).changes)).toBe(1); };
      const copy = (text: string, threadId: string, source: string) => mark(text, { copyOf: { threadId, messageIds: [line(threadId, source).id] } });
      copy("Shared here: Dovegate", direct.threadId, "The gate word is Dovegate");
      copy("Shared here: Rowangate", room.threadId, "The paint is green");
      mark("Handed over: Aldergate", { handoffFrom: direct.threadId });
      // a line kept for the owner's own reading, from before lines recorded who sent them
      mark("Owner only: Hollygate", { ownerMasked: true, senderSubject: undefined });
    } finally { db.close(); }
    const file = join(lf.fixture.info.dataDir, "bots.json"), bots = JSON.parse(readFileSync(file, "utf8"));
    Object.assign(bots.find((bot: any) => bot.id === room.two.id), { sharedWith: { mode: "all", teams: [] }, partitionedAt: Date.now() });
    writeFileSync(file, JSON.stringify(bots));
    await lf.restart();
    const lines = await post(room, "What should we do next?");
    const prompt = lf.dump(room.threadId).at(-1)!.text;
    const has = (text: string) => ({ copied: text.includes("Dovegate"), handed: text.includes("Aldergate"), room: text.includes("Rowangate"), masked: text.includes("Hollygate") });
    expect(has(prompt), "setup: what the member that answers reads").toEqual({ copied: false, handed: false, room: true, masked: true });
    expect(has(lines)).toEqual({ copied: false, handed: false, room: true, masked: true });
    // another person's message, whose members do not read what is kept for the owner
    expect(has(await post(room, "And what is after that?", false)).masked).toBe(false);
  }, 180_000);
});
