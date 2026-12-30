import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

// A room never offers Send again on a member failure. A room member's failed row (the engine fails the turn, the model is unavailable, a queued or retried turn)
// carries no resendOf, whoever sent the words. Same shape as room-resend-source-api.test.ts (the refusal row).
let fixture: VerificationServer, headers: Record<string, string>, dir: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const mkBot = async (name: string, instanceId: string) => {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "late-1" } })).body.bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  return bot;
};
describe.skipIf(process.platform === "win32")("a room member's failed row never carries a Send again source", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      const base={FAKE_LATE_HANDBACK:'1'};
      cfg.instances.failing={driver:'fakeLateTerminal',environment:{...base,FAKE_LATE_AUTH_REQUIRED:'1',FAKE_LATE_REFUSE_AFTER_FENCE:'1',FAKE_LATE_SESSION_GATE:path.join(process.env.MURAGE_DATA_DIR,'gate')}};
      cfg.instances.plain={driver:'fakeLateTerminal',environment:{...base}};
      const {registerHooks}=await import('node:module');
      registerHooks({load(url,context,next){
        if(!url.endsWith('/server/index.ts'))return next(url,context);
        let source=fs.readFileSync(new URL(url),'utf8');
        const queueAnchor='  if (!orchestration && !pendingRoomTurnRequests.has(roomRequestKey) && !roomTurnRequests.has(roomRequestKey)) {';
        if(!source.includes(queueAnchor))throw Error('room admission fixture anchor missing');
        source=source.replace(queueAnchor,queueAnchor+\`
          if(group.name==='H120 elsewhere'||group.name==='H120 card'){
            queueRoomMemberTurn(group,threadId,bot,{admit:false,reason:'bot_thread_ceiling',retry:'queue',line:'fixture admission wait'},hop,undefined,group.name==='H120 card',roomSender,roomSourceId);
            leaveRound();
            setTimeout(()=>roomDispatcher.tick(),0);
            return true;
          }
        \`);
        const instanceAnchor='  const instance = admittedInstance(bot.modelSelection.instanceId);';
        if(!source.includes(instanceAnchor))throw Error('member instance fixture anchor missing');
        source=source.replace(instanceAnchor,"  const instance = group.name.startsWith('H120 ghost') ? undefined : admittedInstance(bot.modelSelection.instanceId);");
        return {format:'module-typescript',shortCircuit:true,source};
      }});
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    dir = fixture.info.dataDir;
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 30000);
  afterAll(async () => { await fixture?.close(); });

  it("A waits behind Alpha's running turn while B goes to Gamma; Alpha fails on both: its rows carry no Send again source", async () => {
    const alpha = await mkBot("Alpha", "failing"), gamma = await mkBot("Gamma", "plain");
    const room = (await api("POST", "/api/groups", { name: "H120 room", memberIds: [alpha.id, gamma.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: alpha.id } } })).body.group;
    const gate = join(dir, "gate");
    rmSync(gate, { force: true }); rmSync(gate + ".waiting", { force: true });
    const send = (text: string, to: any) => api("POST", `/api/groups/${room.id}/messages`, { text, sendId: crypto.randomUUID(), mode: "chat", responderId: to.id });
    expect((await send("message T0", alpha)).status).toBe(202);
    await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 15000 }).toBe(true);
    expect((await send("message A", alpha)).status).toBe(202);
    expect((await send("message B", gamma)).status).toBe(202);
    writeFileSync(gate, "go");
    const thread = async () => (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
    const failed = async () => (await thread()).filter(m => m.from?.botId === alpha.id && String(m.tool?.name ?? "").startsWith("error:"));
    await expect.poll(async () => (await failed()).length, { timeout: 30000 }).toBeGreaterThanOrEqual(2);
    const all = await thread();
    const rows = await failed();
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const r of rows) {
      expect(r.resendOf).toBeUndefined();
      expect(r.from.resendOf).toBeUndefined();
    }
    expect(all.filter(m => m.resendOf)).toEqual([]);
  }, 90000);

  const room3 = async (label: string) => {
    const alpha = await mkBot(`Alpha ${label}`, "failing"), gamma = await mkBot(`Gamma ${label}`, "plain");
    const room = (await api("POST", "/api/groups", { name: `H120 ${label}`, memberIds: [alpha.id, gamma.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: alpha.id } } })).body.group;
    const thread = async () => (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
    const failed = async () => (await thread()).filter(m => m.from?.botId === alpha.id && String(m.tool?.name ?? "").startsWith("error:"));
    return { alpha, room, thread, failed };
  };

  it("an unproven send and the owner's own send that fail leave no row with a Send again source", async () => {
    const { alpha, room, thread, failed } = await room3("unproven");
    writeFileSync(join(dir, "gate"), "go");
    const unproven = await fetch(`${fixture.info.url}/api/groups/${room.id}/messages`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "unproven words", sendId: crypto.randomUUID(), mode: "chat", responderId: alpha.id }) });
    expect(unproven.status).toBe(202);
    await expect.poll(async () => (await failed()).length, { timeout: 30000 }).toBeGreaterThanOrEqual(1);
    // the owner's listing does not show an unproven message as the owner's
    const rows = await thread();
    expect(rows.some(m => m.role === "user" && m.text === "unproven words" && (m.origin === "desktop" || m.origin === "companion"))).toBe(false);
    expect(rows.filter(m => m.resendOf)).toEqual([]);
    const before = (await failed()).length;
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "owner words", sendId: crypto.randomUUID(), mode: "chat", responderId: alpha.id })).status).toBe(202);
    await expect.poll(async () => (await failed()).length, { timeout: 30000 }).toBeGreaterThan(before);
    const all = await thread();
    // the owner's send to a member that fails: the member's row exists and names no message to send again
    expect((await failed()).length).toBeGreaterThan(before);
    expect(all.find(m => m.text === "owner words")?.origin).toBe("desktop");
    expect(all.filter(m => m.resendOf)).toEqual([]);
  }, 90000);

  it("the arbiter queues Alpha (busy elsewhere); the queued turn runs later and fails: its row carries no Send again source", async () => {
    // the fixture hook queues this room's turns at the admission point, as a refusal of a member busy elsewhere does (queueRoomMemberTurn)
    const { alpha, room, thread, failed } = await room3("elsewhere");
    writeFileSync(join(dir, "gate"), "go");
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "queued words", sendId: crypto.randomUUID(), mode: "chat", responderId: alpha.id })).status).toBe(202);
    await expect.poll(async () => (await failed()).length, { timeout: 30000 }).toBeGreaterThanOrEqual(1);
    expect((await thread()).filter(m => m.resendOf)).toEqual([]);
  }, 90000);

  it("a queued turn that resumes a card (a continuation, not the owner's send) runs later and fails: no Send again on its row", async () => {
    // the fixture queues this room's turns as the arbiter queues a hop-0 continuation (queueRoomMemberTurn, roomContinuationTurn): the replay runs the
    // newest words, which the card's turn never asked for, so its row must not offer them
    const { alpha, room, thread, failed } = await room3("card");
    writeFileSync(join(dir, "gate"), "go");
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "newest words", sendId: crypto.randomUUID(), mode: "chat", responderId: alpha.id })).status).toBe(202);
    await expect.poll(async () => (await failed()).length, { timeout: 30000 }).toBeGreaterThanOrEqual(1);
    expect((await thread()).filter(m => m.resendOf)).toEqual([]);
    // r7: the owner's Retry of that continuation is still the continuation (its retry row's parent is the marked row): no Send again either
    const turns = async () => ((await api("GET", `/api/groups/${room.id}/requests?limit=100`)).body.requests as any[]).filter(r => r.verb === "room_turn" && r.toBotId === alpha.id);
    await expect.poll(async () => (await turns()).some(r => r.finishedAt), { timeout: 30000 }).toBe(true);
    const before = (await failed()).length;
    const parent = (await turns()).find(r => r.finishedAt);
    expect((await api("POST", `/api/groups/${room.id}/requests/${parent.id}/retry`, {})).status).toBe(200);
    await expect.poll(async () => (await failed()).length, { timeout: 30000 }).toBeGreaterThan(before);
    expect((await thread()).filter(m => m.resendOf)).toEqual([]);
    const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true });
    try {
      expect(db.prepare("SELECT admission_key FROM room_requests WHERE id=?").get(parent.id)?.admission_key).toMatch(/^room_turn:continuation:/);
    } finally { db.close(); }
  }, 90000);

  it("a member whose model is unavailable: the owner's send gets a row with no Send again source", async () => {
    const ghost = await mkBot("Ghost", "plain");
    const room = (await api("POST", "/api/groups", { name: "H120 ghost", memberIds: [ghost.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: ghost.id } } })).body.group;
    const thread = async () => (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
    const failed = async () => (await thread()).filter(m => m.from?.botId === ghost.id && String(m.tool?.name ?? "") === "error: Ghost's model is unavailable");
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "ghost owner words", sendId: crypto.randomUUID(), mode: "chat", responderId: ghost.id })).status).toBe(202);
    await expect.poll(async () => (await failed()).length, { timeout: 30000 }).toBe(1);
    const [row] = await failed();
    expect(row.resendOf).toBeUndefined();
    const other = (await api("POST", "/api/groups", { name: "H120 ghost unproven", memberIds: [ghost.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: ghost.id } } })).body.group;
    const unproven = await fetch(`${fixture.info.url}/api/groups/${other.id}/messages`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "ghost unproven words", sendId: crypto.randomUUID(), mode: "chat", responderId: ghost.id }) });
    expect(unproven.status).toBe(202);
    const otherRows = async () => (await api("GET", `/api/threads/${other.threadId}/messages?limit=100`)).body.messages as any[];
    await expect.poll(async () => (await otherRows()).filter(m => m.from?.botId === ghost.id && String(m.tool?.name ?? "").startsWith("error:")).length, { timeout: 30000 }).toBe(1);
    expect((await otherRows()).filter(m => m.resendOf)).toEqual([]);
  }, 90000);

  it("the owner's Retry of a failed queued turn: its next failed row carries no Send again source", async () => {
    const { alpha, room, thread, failed } = await room3("elsewhere");
    writeFileSync(join(dir, "gate"), "go");
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "retried words", sendId: crypto.randomUUID(), mode: "chat", responderId: alpha.id })).status).toBe(202);
    const turns = async () => ((await api("GET", `/api/groups/${room.id}/requests?limit=100`)).body.requests as any[]).filter(r => r.verb === "room_turn" && r.toBotId === alpha.id);
    await expect.poll(async () => (await turns()).some(r => r.finishedAt), { timeout: 30000 }).toBe(true);
    await expect.poll(async () => (await failed()).length, { timeout: 30000 }).toBeGreaterThanOrEqual(1);
    const before = (await failed()).length;
    const first = (await turns()).find(r => r.finishedAt);
    expect((await api("POST", `/api/groups/${room.id}/requests/${first.id}/retry`, {})).status).toBe(200);
    await expect.poll(async () => (await failed()).length, { timeout: 30000 }).toBeGreaterThan(before);
    expect((await failed()).at(-1).resendOf).toBeUndefined();
    expect((await thread()).filter(m => m.resendOf)).toEqual([]);
  }, 90000);

  it("no failed room member stamps a Send again source, and a card's continuation is still marked", () => {
    const source = readFileSync(join(process.cwd(), "server/index.ts"), "utf8");
    for (const gone of [/\broomAnswers?\b/, /\broomResendSource\b/, /\bqueuedOwnerTurn\b/, /\bcontinuationRoomRequest\b/, /resendOf: answered/]) expect(source).not.toMatch(gone);
    // A card left unsubmitted on close can be sent again. A failed member still cannot.
    const start = source.indexOf("function answerLeftBehind(");
    const recovery = source.slice(start, source.indexOf("\n}", start));
    const unsubmitted = "return { resendOf: { messageId: line.id, threadId, botId: asker }, senderSubject: line.senderSubject };";
    expect(recovery).toContain('if (attempt?.delivery !== "not_submitted") return {};');
    expect(recovery).toContain(unsubmitted);
    const rest = source.replace(recovery, recovery.replace(unsubmitted, ""));
    expect(rest.match(/resendOf:/g)).toHaveLength(1);
    expect(rest).toContain("resendOf: { messageId: userMessage.id, threadId, botId: bot.id }");
    expect(source.match(/turnAutomation\), roomContinuationTurn, roomSender, roomSourceId\);/g)).toHaveLength(1);
    expect(source.match(/queueMember\(/g)).toHaveLength(2);
    expect(source).toContain("const roomContinuationTurn = hop === 0 && Boolean(continuationPrompt || heldContinuation);");
    expect(source.match(/claimRoomTurnRequest\(group, threadId, bot\.id, hop, roomClaim, roomContinuationTurn, undefined, inheritedNotOwner, answered\);/g)).toHaveLength(1);
    expect(source.match(/claimRoomTurnRequest\(group, threadId, bot\.id, hop, roomClaim, roomContinuationTurn, roomCardId, inheritedNotOwner, answered\);/g)).toHaveLength(1);
  });
});
