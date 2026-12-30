// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// 1.0.26 projects D9 "Suggested next", through the real server with the fake
// Claude CLI: GET /api/threads/:id/suggested-next answers up to three next steps made
// from the newest settled reply by the local rule (shared/suggested-next.ts),
// per bot ("Suggest next steps", PATCH /api/bots/:id suggestNextSteps), on by
// default in a project and in a plain chat (P08). Reading them asks
// no model and sends nothing; while the owner's message is the newest row (a
// turn is running) there are none.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const HOLD = "hold-this-turn";
const REPLIES = [
  "I updated the parser. Want me to add tests for your parser?",
  "Two things are left.\nWhich one should I start with?\n1. The **cover brief**\n2. The blurb",
  "Shall I email the sample chapter to the editor?",
  `Choose:\n1. /goal test\n2. A\u200bB\n3. ${"long ".repeat(20)}option\n4. Review the draft`,
  "Want me to change the title?",
  "Want me to review the plan?",
  "All ready.",
  "Choose:\n1. Review\n2. Save\n3. Print\n4. Share",
  "All done.",
];
let fixture: VerificationServer, headers: Record<string, string>, plainId = "", leadId = "", deskId = "";
const tmp = (name: string) => join(fixture.info.dataDir, "tmp", name);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const roster = async () => (await api("GET", "/api/bots?messages=0")).body as { bots: any[]; groups: any[] };
const rows = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const oneShots = () => existsSync(tmp("one-shot.log")) ? readFileSync(tmp("one-shot.log"), "utf8").split("\n").filter(Boolean).length : 0;
const suggested = async (threadId: string) => {
  const got = await api("GET", `/api/threads/${threadId}/suggested-next`);
  return { status: got.status, suggestions: got.body?.suggestions as string[] | undefined };
};
const settledReply = async (threadId: string, text: string) => {
  await expect.poll(async () => (await rows(threadId)).some(row => row.role === "bot" && row.kind === "text" && row.text === text && row.turnTerminal), { timeout: 30000 }).toBe(true);
};

posixOnly("1.0.26 D9 suggested next steps, through GET /api/threads/:id/suggested-next", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const dir=process.env.MURAGE_DATA_DIR;
      if (!fs.existsSync(path.join(dir,'tmp','ids'))) {
        const {Store}=await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
        const {database}=await import(${JSON.stringify(new URL("./database.ts", import.meta.url).href)});
        const {createProjectRows}=await import(${JSON.stringify(new URL("./project-new.ts", import.meta.url).href)});
        const {materializeProjectCreation}=await import(${JSON.stringify(new URL("./project-migration.ts", import.meta.url).href)});
        const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
        const plain=store.createBot({name:'Plain fixture'},{seedMessages:false});
        const lead=store.createBot({name:'Lead fixture'},{seedMessages:false});
        createProjectRows(database(),{clientId:'sug-project',purpose:'Suggest fixture',mode:'chat',members:[lead.id],leadBotId:lead.id},[{id:lead.id,name:lead.name}],1);
        materializeProjectCreation(store,'sug-project');
        const first=store.createBot({name:'Nova'},{seedMessages:false});
        const second=store.createBot({name:'Nova'},{seedMessages:false});
        store.createGroup('Namesakes',[first.id,second.id],false,undefined,{completed:true,defaultResponder:{kind:'member',botId:second.id}});
        fs.mkdirSync(path.join(dir,'tmp'),{recursive:true});
        const desk=store.ensureProjectDesk(lead.id,'sug-project','Suggest fixture');
        fs.writeFileSync(path.join(dir,'tmp','ids'),plain.id+' '+lead.id+' '+desk.threadId);
      }
      process.env.FAKE_CLAUDE_REPLIES=${JSON.stringify(JSON.stringify(REPLIES))};
      process.env.FAKE_CLAUDE_REPLY_STATE=path.join(dir,'tmp','reply-state');
      process.env.FAKE_CLAUDE_REVIEW_LOG=path.join(dir,'tmp','one-shot.log');
      process.env.FAKE_CLAUDE_HOLD_MARKER=${JSON.stringify(HOLD)};
      process.env.FAKE_CLAUDE_HOLD_GATE=path.join(dir,'tmp','hold-gate');
      process.env.FAKE_CLAUDE_HOLD_SEEN=path.join(dir,'tmp','hold-seen');
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    [plainId, leadId, deskId] = readFileSync(tmp("ids"), "utf8").split(" ") as [string, string, string];
    for (const id of [plainId, leadId]) expect((await api("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  }, 60000);
  afterAll(async () => { await fixture?.close(); });

  it("A11 untouched plain chat and saved choices show the reply's own offer, sent only by a tap, with no model call", async () => {
    const plain = (await roster()).bots.find(bot => bot.id === plainId);
    expect((await api("POST", `/api/bots/${plainId}/messages`, { threadId: plain.threadId, text: "Fix the parser" })).status).toBe(202);
    await settledReply(plain.threadId, REPLIES[0]!);
    await expect.poll(async () => (await roster()).bots.find(bot => bot.id === plainId).busy, { timeout: 20000 }).toBe(false);
    const initial = { rows: (await rows(plain.threadId)).length, calls: oneShots(), turns: readFileSync(tmp("reply-state"), "utf8") };
    const defaults = await suggested(plain.threadId);
    expect(defaults.suggestions).toEqual(expect.arrayContaining(["Yes, add tests for my parser", "Not now"]));
    expect({ rows: (await rows(plain.threadId)).length, calls: oneShots(), turns: readFileSync(tmp("reply-state"), "utf8") }).toEqual(initial);
    expect((await api("PATCH", `/api/bots/${plainId}`, { suggestNextSteps: false })).status).toBe(200);
    const off = await suggested(plain.threadId);
    expect(off.status).toBe(200);
    expect(off.suggestions).toEqual([]);

    expect((await api("PATCH", `/api/bots/${plainId}`, { suggestNextSteps: true })).status).toBe(200);
    expect((await api("GET", `/api/bots/${plainId}`)).body.bot.suggestNextSteps).toBe(true);
    const before = { rows: (await rows(plain.threadId)).length, oneShots: oneShots() };
    const on = await suggested(plain.threadId);
    expect(on.suggestions).toEqual(["Yes, add tests for my parser", "Not now"]);
    // Reading them sent nothing and asked no model.
    expect((await rows(plain.threadId)).length).toBe(before.rows);
    expect(oneShots()).toBe(before.oneShots);
    expect((await roster()).bots.find(bot => bot.id === plainId).busy).toBe(false);
  });

  it("none while the owner's message is the newest row; the next settled reply's choices after", async () => {
    const plain = (await roster()).bots.find(bot => bot.id === plainId);
    expect((await api("POST", `/api/bots/${plainId}/messages`, { threadId: plain.threadId, text: `Next step ${HOLD}` })).status).toBe(202);
    await expect.poll(() => existsSync(tmp("hold-seen")) && readFileSync(tmp("hold-seen"), "utf8").trim() !== "", { timeout: 20000 }).toBe(true);
    const running = await suggested(plain.threadId).finally(() => writeFileSync(tmp("hold-gate"), "open"));
    expect(running.suggestions).toEqual([]);
    // read while held; the gate is open now, so the held turn plays its reply whatever the read said
    await settledReply(plain.threadId, REPLIES[1]!);
    const after = await suggested(plain.threadId);
    expect(after.suggestions).toEqual(["The cover brief", "The blurb"]);
  });

  it("a project room follows its speaker setting off, on and off again", async () => {
    const group = (await roster()).groups.find(item => item.id === "sug-project");
    expect((await api("POST", "/api/groups/sug-project/messages", { text: "Where are we?" })).status).toBeLessThan(300);
    await settledReply(group.threadId, REPLIES[2]!);
    const byDefault = await suggested(group.threadId);
    expect(byDefault.status).toBe(200);
    expect(byDefault.suggestions).toEqual(["Yes, email the sample chapter to the editor", "Not now"]);
    expect((await api("PATCH", `/api/bots/${leadId}`, { suggestNextSteps: false })).status).toBe(200);
    expect((await suggested(group.threadId)).suggestions).toEqual([]);
    expect((await api("PATCH", `/api/bots/${leadId}`, { suggestNextSteps: true })).status).toBe(200);
    const turnedOn = await suggested(group.threadId);
    expect((await api("GET", `/api/bots/${leadId}`)).body.bot.suggestNextSteps).toBe(true);
    expect(turnedOn).toEqual({ status: 200, suggestions: ["Yes, email the sample chapter to the editor", "Not now"] });
    expect((await api("PATCH", `/api/bots/${leadId}`, { suggestNextSteps: false })).status).toBe(200);
    const turnedOff = await suggested(group.threadId);
    expect(turnedOff.suggestions).toEqual([]);
  });

  it("keeps suggestions on the owner surface and returns no conversation for unknown threads", async () => {
    const { threadId } = (await roster()).bots.find(bot => bot.id === plainId);
    const path = `/api/threads/${threadId}/suggested-next`;
    const door = await fetch(fixture.info.url + path);
    const missing = await suggested("missing-thread");
    const owner = await suggested(threadId);
    const phone = () => fetch(fixture.info.url + path, { headers: {
      "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": process.env.MURAGE_TEST_DOOR_TOKEN!,
    } });
    const paired = await (await phone()).json() as { suggestions?: string[] };
    expect((await api("PATCH", `/api/bots/${plainId}`, { hidden: true })).status).toBe(200);
    const hidden = await phone();
    expect((await api("PATCH", `/api/bots/${plainId}`, { hidden: false })).status).toBe(200);
    const steps = ["The cover brief", "The blurb"];
    expect([door.status, missing.status, hidden.status, owner.suggestions, paired.suggestions])
      .toEqual([404, 404, 404, steps, steps]);
  });

  it("an excluded chat shows choices only on the owner desktop and paired phone", async () => {
    const { threadId } = (await roster()).bots.find(bot => bot.id === plainId);
    const exclude = (excludedThreadIds: string[]) => api("POST", "/api/memory/action", { action: "configure", excludedThreadIds });
    expect((await exclude([threadId])).status).toBe(200);
    try {
      const url = `${fixture.info.url}/api/threads/${threadId}/suggested-next`;
      const guest = await fetch(url);
      const phone = await fetch(url, { headers: {
        "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": process.env.MURAGE_TEST_DOOR_TOKEN!,
      } });
      const steps = ["The cover brief", "The blurb"];
      expect([guest.status, (await suggested(threadId)).suggestions]).toEqual([404, steps]);
      expect(await phone.json()).toMatchObject({ suggestions: steps });
    } finally { expect((await exclude([])).status).toBe(200); }
  });

  it("only offers whole visible choices, then follows the branch the owner reopens", async () => {
    const { threadId } = (await roster()).bots.find(bot => bot.id === plainId);
    const before = await rows(threadId);
    const question = before.find(row => row.role === "user" && row.text.includes(HOLD));
    const reply = before.find(row => row.text === REPLIES[1]);
    expect((await api("POST", `/api/bots/${plainId}/messages/${question.id}/edit`, { threadId, text: "Other options?" })).status).toBe(202);
    await settledReply(threadId, REPLIES[3]!);
    const edited = await suggested(threadId);
    await expect.poll(async () => (await roster()).bots.find(bot => bot.id === plainId).busy, { timeout: 20000 }).toBe(false);
    expect((await api("POST", `/api/bots/${plainId}/active-branch`, { threadId, messageId: reply.id })).status).toBe(200);
    const restored = await suggested(threadId);
    expect([edited.suggestions, restored.suggestions]).toEqual([[], ["The cover brief", "The blurb"]]);
  });

  it("does not turn a non-owner's reply into instructions for the owner", async () => {
    const { threadId } = (await roster()).bots.find(bot => bot.id === plainId);
    const response = await fetch(`${fixture.info.url}/api/bots/${plainId}/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId, text: "Other title?" }),
    });
    expect(response.status).toBe(202);
    await settledReply(threadId, REPLIES[4]!);
    expect((await suggested(threadId)).suggestions).toEqual([]);
  });

  it("keeps the project desk on the shared display mask and remembers the bot choice across restart", async () => {
    const threadId = deskId;
    await api("PATCH", `/api/bots/${leadId}`, { suggestNextSteps: true });
    expect((await api("POST", `/api/bots/${leadId}/messages`, { threadId, text: "Review the plan" })).status).toBe(202);
    await settledReply(threadId, REPLIES[5]!);
    const desk = await suggested(threadId);
    await api("PATCH", `/api/bots/${leadId}`, { suggestNextSteps: false });
    await fixture.restart();
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers["x-murage-surface-secret"] = proof.secret;
    const saved = (await api("GET", `/api/bots/${leadId}`)).body.bot.suggestNextSteps;
    expect([desk.suggestions, saved, (await suggested(threadId)).suggestions])
      .toEqual([["Yes, review the plan", "Not now"], false, []]);
  }, 60000);

  it("routes a visible mention and picture to the first namesake and a plain step to the default", async () => {
    const group = (await roster()).groups.find(item => item.name === "Namesakes");
    const [first, second] = group.memberIds;
    expect(group.defaultResponder).toEqual({ kind: "member", botId: second });
    for (const id of [first, second]) {
      expect((await api("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false, suggestNextSteps: true })).status).toBe(200);
    }
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD1sAAAAASUVORK5CYII=", "base64");
    const upload = await fetch(`${fixture.info.url}/api/attachments?threadId=${group.threadId}`, {
      method: "POST", headers: { ...headers, "content-type": "image/png" }, body: png,
    });
    expect(upload.status).toBe(201);
    const { path } = await upload.json() as { path: string };
    const offers = [];
    for (const [index, text] of ["@Nova Not now", `@Nova Not now\n\n<attached-image path="${path}" />`].entries()) {
      const body = { text, threadId: group.threadId, mode: "chat", sendId: crypto.randomUUID() };
      const send = () => api("POST", `/api/groups/${group.id}/messages`, body);
      const sent = await send();
      expect(sent.status, sent.body?.error).toBeLessThan(300);
      const reply = REPLIES[6 + index]!;
      await settledReply(group.threadId, reply);
      expect((await send()).body.message.id).toBe(sent.body.message.id);
      const transcript = await rows(group.threadId);
      expect(transcript.filter(row => row.sendId === body.sendId)).toHaveLength(1);
      expect(transcript.filter(row => row.text === reply).map(row => row.from.botId)).toEqual([first]);
      expect(transcript.find(row => row.text === text)).not.toHaveProperty("responderBotId");
      offers.push((await api("GET", `/api/threads/${group.threadId}/suggested-next`)).body);
    }
    expect(offers).toMatchObject([
      { botId: first, suggestions: ["Keep going", "Sum that up in three lines"] },
      { botId: first, suggestions: ["Review", "Save", "Print", "Share"] },
    ]);
    const text = offers[1].suggestions[3];
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text, threadId: group.threadId, mode: "chat" })).status).toBeLessThan(300);
    await settledReply(group.threadId, REPLIES[8]!);
    const transcript = await rows(group.threadId);
    expect(transcript.filter(row => row.text === REPLIES[8]).map(row => row.from.botId)).toEqual([second]);
    expect(transcript.find(row => row.text === text)).not.toHaveProperty("responderBotId");
  });
});

it("does not pad an ordinary reply or a change report", async () => {
  const { suggestedNextSteps } = await import("../shared/suggested-next.ts");
  expect([suggestedNextSteps("All ready."), suggestedNextSteps("I changed the title.")]).toEqual([[], []]);
});

it("offers only complete lists of two or three, verbatim, without a way out", async () => {
  const { suggestedNextSteps } = await import("../shared/suggested-next.ts");
  const choices = ["A date.", "B & C", "The last line!", "One more"];
  const list = (items: string[]) => suggestedNextSteps("Choose:\n" + items.map(t => "- " + t).join("\n"));
  expect([1, 2, 3, 4].map(n => list(choices.slice(0, n)))).toEqual([[], choices.slice(0, 2), choices.slice(0, 3), []]);
  expect(list(["/goal run", "Fine"])).toEqual([]);
  expect(suggestedNextSteps("Is it business, personal or a mix?")).toEqual([]);
});
