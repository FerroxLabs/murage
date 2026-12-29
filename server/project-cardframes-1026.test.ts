// q1026-p01bgate r5 (MAIN-RULING :32412 follow-up): a settled request card re-sends its project room (afafc1a909), but a burst
// that settles many cards at once must not send one room frame per card. W17: the lead's turn on Main ends on ten question
// cards (ten ```murage-question fences in one reply); one Stop on the idle room expires all ten. The room's group frames on the
// owner's event stream for that Stop must be no more than for the same Stop over one card, and the last one shows the room free.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newSendId } from "../src/lib/send-id.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { openSse } from "./testing/sse.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
let server: VerificationServer, headers: Record<string, string>, folder = "", lead = "";
const remote = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${server.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};
type Task = { threadId: string; projectStatus?: string };
const roomOf = async (id: string) => ((await remote("GET", "/api/bots")).body.groups as Array<{ id: string; threadId: string; working?: boolean; tasks?: Task[] }>).find((group) => group.id === id)!;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async (check: () => Promise<boolean>, ms: number) => {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await wait(50);
};
const fence = (n: number) => "```murage-question\n" + JSON.stringify({ questions: [{ question: `Which dock first (${n})?`, options: [{ label: "North" }, { label: "South" }] }] }) + "\n```\n";
const ASKS = { "ten-cards": 10, "one-card": 1 } as const;

posixOnly("q1026-p01bgate W17: one Stop over many open cards sends the room once, not once per card (setting off)", () => {
  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "proj-cardframes-"));
    // Turn 0 is ten-cards (ten fences in one reply), turn 1 is one-card, turn 2 is W18's one card.
    const script = [[["text", "Before I start:\n\n" + Array.from({ length: 10 }, (_, n) => fence(n)).join("\n")]], [["text", "Before I start:\n\n" + fence(0)]], [["text", "Before I start:\n\n" + fence(1)]]];
    server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.verification.environment={...(cfg.instances.verification.environment??{}),FAKE_CLAUDE_SCRIPT:${JSON.stringify(JSON.stringify(script))},FAKE_CLAUDE_SCRIPT_STATE:path.join(process.env.MURAGE_DATA_DIR,'script-turn')};
      fs.writeFileSync(file,JSON.stringify(cfg));
      const {Store}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/store.ts")).href)});
      const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
      const {database}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/database.ts")).href)});
      const {createProjectRows}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-new.ts")).href)});
      const {materializeProjectCreation}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-migration.ts")).href)});
      const lead=store.createBot({name:'Lead fixture'},{seedMessages:false});
      for (const id of ${JSON.stringify(Object.keys(ASKS))}) {
        createProjectRows(database(),{clientId:id,purpose:'Survey the dock',name:id,mode:'chat',members:[lead.id],leadBotId:lead.id,folder:${JSON.stringify(folder)}},[{id:lead.id,name:lead.name}],1);
        materializeProjectCreation(store,id);
      }
      fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'lead-id'),lead.id);
    ` }).catch((error: Error) => { const log = /see (\S+)$/.exec(error.message)?.[1]; throw new Error(`${error.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
    const proof = await (await fetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    expect((await remote("PATCH", "/api/config", { features: { roomsQueue: true, projectsLead: true, projectsConcurrentThreads: false } })).status).toBe(200);
    lead = readFileSync(join(server.info.dataDir, "lead-id"), "utf8");
    await remote("PATCH", `/api/bots/${lead}`, { computer: "off", browser: false, composio: false });
  }, 120000);
  afterAll(async () => {
    await server?.close(); if (folder) rmSync(folder, { recursive: true, force: true });
  });

  /** The lead's turn on Main ends on `ASKS[id]` open cards; one Stop on the idle room expires them. Returns the room's group
   *  frames on the owner's event stream from the Stop until the stream has been quiet for a second. */
  async function stopFrames(id: keyof typeof ASKS) {
    const path = `/api/groups/${id}`, asked = (await roomOf(id)).threadId, count = ASKS[id];
    const cards = async () => ((await remote("GET", `/api/threads/${asked}/messages?limit=200`)).body.messages as any[]).filter((row) => row.card?.questions?.length && row.card.answerAsSend);
    const sent = await remote("POST", `${path}/messages`, { text: "Survey the dock", threadId: asked, responderId: lead, sendId: newSendId() });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await settle(async () => (await cards()).length === count && !(await roomOf(id)).working, 30000);
    expect((await cards()).filter((row) => !row.card.expired && !row.card.answered).length, "open cards before the Stop").toBe(count);
    expect((await roomOf(id)).tasks?.find((task) => task.threadId === asked)?.projectStatus).toBe("waiting");
    expect(await remote("POST", `${path}/interrupt`, { threadId: asked })).toEqual({ status: 200, body: { ok: true, stopped: false } });
    expect((await cards()).filter(row => !row.card.expired && !row.card.answered)).toHaveLength(count);
    const stream = await openSse(`${server.info.url}/api/events`, headers);
    try {
      await wait(500);
      const from = stream.frames.length;
      expect(await remote("POST", `${path}/interrupt`, {})).toEqual({ status: 200, body: { ok: true } });
      await settle(async () => (await cards()).every((row) => row.card.expired), 10000);
      const settled = await cards();
      expect(settled).toHaveLength(count);
      expect(settled.every(row => row.card.expired), "every card expired").toBe(true);
      for (let seen = -1; seen !== stream.frames.length;) { seen = stream.frames.length; await wait(1000); }
      const rooms = stream.frames.slice(from).filter((frame) => frame?.kind === "group" && frame.group?.id === id);
      return { rooms: rooms.length, last: rooms.at(-1)?.group?.tasks?.find((task: Task) => task.threadId === asked)?.projectStatus };
    } finally { stream.close(); }
  }

  it("W17 ten cards settled by one Stop: no more room frames than one card, and the last frame shows the room free", async () => {
    const ten = await stopFrames("ten-cards");
    const one = await stopFrames("one-card");
    expect(one.rooms, "one card: the settle re-sends the room").toBeGreaterThan(0);
    expect(ten.rooms, "ten cards: the settle re-sends the room").toBeGreaterThan(0);
    expect(ten.last, "ten cards: the last room frame no longer counts a card").not.toBe("waiting");
    expect(ten.rooms, `room frames for one Stop: ten cards ${ten.rooms}, one card ${one.rooms}`).toBeLessThanOrEqual(one.rooms);
  }, 120000);

  // r6 (NOTE :32398, :32412 re-parent, NOTE :36093): a card leaves the visible branch only by a branch switch or an edit fork, and a
  // re-parent moves the children of one row, so it moves many card rows only on a forked thread. Both fork routes take a bot's own
  // threads only (requestedDirectBot), so a project room's thread never forks. W18 pins that: if a room thread ever becomes a fork
  // target, the room must be re-sent on a branch change before this guard is relaxed.
  it("W18 a project room's thread cannot be forked: branch switch and edit are refused, and the room still shows the card", async () => {
    const asked = (await roomOf("one-card")).threadId;
    const sent = await remote("POST", "/api/groups/one-card/messages", { text: "Survey the dock", threadId: asked, responderId: lead, sendId: newSendId() });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    const rows = async () => (await remote("GET", `/api/threads/${asked}/messages?limit=200`)).body.messages as any[];
    await settle(async () => (await rows()).some((row) => row.card?.questions?.length && !row.card.expired) && !(await roomOf("one-card")).working, 30000);
    const card = (await rows()).find((row) => row.card?.questions?.length && !row.card.expired)!;
    const owner = (await rows()).filter((row) => row.role === "user").at(-1)!;
    expect(card && owner, "an open card and the owner's message on the room thread").toBeTruthy();
    const branch = await remote("POST", `/api/bots/${lead}/active-branch`, { threadId: asked, messageId: owner.parentId ?? owner.id });
    expect([branch.status, branch.body.error], "branch switch on a room thread").toEqual([404, "No such thread for this bot."]);
    const edit = await remote("POST", `/api/bots/${lead}/messages/${owner.id}/edit`, { threadId: asked, text: "Survey the pier", sendId: newSendId() });
    expect([edit.status, edit.body.error], "edit on a room thread").toEqual([404, "No such thread for this bot."]);
    expect((await rows()).some((row) => row.id === card.id && !row.card.expired && !row.card.answered), "the card stays on the visible branch").toBe(true);
    expect((await roomOf("one-card")).tasks?.find((task) => task.threadId === asked)?.projectStatus).toBe("waiting");
  }, 60000);
});
