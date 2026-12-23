// H200-RECALL1D: an owner line disclosed to a bot, then flagged withheldFromBots=true through the store's own
// patchMessage on the server's connection (copyOf unchanged); does the next bot turn's prompt carry the withheld words?
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const ADMISSION_MINUTE_ENDS_AFTER_MS = 15000;
const admissionFixture = `
  const {ioBudget}=await import(${JSON.stringify(new URL("./io-budget.ts", import.meta.url).href)});
  const realRead=Reflect.get(ioBudget,'admissionRead');
  const skew=(60000-((Date.now()+${ADMISSION_MINUTE_ENDS_AFTER_MS})%60000))%60000;
  Reflect.set(ioBudget,'admissionRead',()=>{const reading=realRead.call(ioBudget);return {...reading,at:reading.at+skew};});
`;
const flagHook = `
  const abFs=await import('node:fs'),abPath=await import('node:path');
  const {database}=await import(${JSON.stringify(new URL("./database.ts", import.meta.url).href)});
  const {insertMessage}=await import(${JSON.stringify(new URL("./message-db.ts", import.meta.url).href)});
  const {Store}=await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
  let abStore;
  for (const name of ['messageById','scanNewest']) { const orig=Store.prototype[name]; Store.prototype[name]=function(...a){abStore??=this;return orig.apply(this,a);}; }
  setInterval(()=>{
    const req=abPath.join(process.env.MURAGE_DATA_DIR,'ab-flag');
    if(!abFs.existsSync(req)||!abStore)return;
    const {threadId,messageId,op,text}=JSON.parse(abFs.readFileSync(req,'utf8')); abFs.unlinkSync(req);
    let result;
    try {
      if(op==='seed') {
        const db=database();
        const source=db.prepare("SELECT id,revision,scope_id FROM memory_sources WHERE thread_id=? AND message_id=?").get(threadId,messageId);
        db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,owner_pinned,valid_from,valid_to,supersedes_id,created_at) VALUES('fixture-parent',1,?,'fact',?,'observed','active',0,?,NULL,NULL,?)").run(source.scope_id,text,Date.now(),Date.now());
        db.prepare("INSERT INTO memory_evidence(record_id,record_version,source_id,source_revision,start_byte,end_byte) VALUES('fixture-parent',1,?,?,0,?)").run(source.id,source.revision,text.length);
        result={seeded:true};
      } else {
        const before=abStore.messageById(threadId,messageId);
        if(op==='replace') insertMessage(threadId,{...before,withheldFromBots:true});
        else abStore.patchMessage(threadId,messageId,{withheldFromBots:true});
        const after=JSON.parse(database().prepare("SELECT json FROM messages WHERE thread_id=? AND id=?").get(threadId,messageId).json);
        result={copyOfBefore:before.copyOf??null,copyOfAfter:after.copyOf??null,flag:after.withheldFromBots};
      }
    } catch (error) { result={error:String(error)}; }
    abFs.writeFileSync(req+'-done',JSON.stringify(result));
  },100).unref();
`;
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const replies = async (threadId: string) => (await messages(threadId)).filter(m => m.role === "bot" && m.kind === "text" && m.text);
const db = () => new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
const pendingJobs = (threadId: string) => { const h = db(); try { return Number((h.prepare("SELECT count(*) AS n FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id WHERE s.thread_id=? AND j.status NOT IN ('complete','cancelled','failed')").get(threadId) as { n: number }).n); } finally { h.close(); } };
const wire = (v: any): string => typeof v === "string" ? v : v && typeof v === "object" ? Object.values(v).map(wire).join("\n") : "";
const dumps = () => existsSync(fixture.fixtureDumpLogPath) ? readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
const traces = () => (existsSync(fixture.info.logPath) ? readFileSync(fixture.info.logPath, "utf8") : "").split("\n").filter(l => /phase=memory\.assemble/.test(l));
async function turn(bot: { id: string; threadId: string }, text: string) {
  const answered = (await replies(bot.threadId)).length, before = dumps().length;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBeLessThan(300);
  await expect.poll(async () => (await replies(bot.threadId)).length, { timeout: 30000 }).toBe(answered + 1);
  await expect.poll(() => pendingJobs(bot.threadId), { timeout: 30000 }).toBe(0);
  await expect.poll(() => dumps().length, { timeout: 10000 }).toBeGreaterThan(before);
  const d = dumps().at(-1);
  return { prompt: wire(d.prompt) + "\n" + String(d.systemPrompt ?? ""), resumedTrace: traces().at(-1) ?? "" };
}
afterEach(async () => { await fixture?.close(); });

async function open() {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, env: { FAKE_CLAUDE_DUMP_EACH_TURN: "1" }, instrumentationSource: `process.env.MURAGE_TURN_TRACE='1';${admissionFixture}${flagHook}` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  expect((await api("GET", "/api/memory/status")).body.mode).toBe("active");
}
async function createBot(name: string) {
  const created = await api("POST", "/api/bots", { name });
  expect(created.status).toBeLessThan(300);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}
async function request(op: object) {
  const req = join(fixture.info.dataDir, "ab-flag"), done = req + "-done";
  writeFileSync(req, JSON.stringify(op));
  await expect.poll(() => existsSync(done), { timeout: 20000 }).toBe(true);
  const result = JSON.parse(readFileSync(done, "utf8"));
  unlinkSync(done);
  return result;
}

it("A/B: a flag-only withheld write after disclosure; next turn's prompt", async () => {
  await open();
  const bot = await createBot("Flag fixture bot");
  await turn(bot, "The fixture greenhouse marker is violet.");
  const second = await turn(bot, "The fixture shed door is painted amber.");
  const third0 = await turn(bot, "Noted, the fixture pond is calm.");
  const line = (await messages(bot.threadId)).find(m => m.role === "user" && String(m.text).includes("greenhouse marker is violet"));
  const flagged = await request({ threadId: bot.threadId, messageId: line.id });
  const after = await turn(bot, "What do you remember about the fixture garden?");
  expect(flagged).toEqual({ copyOfBefore: null, copyOfAfter: null, flag: true });
  expect(second.prompt).toContain("greenhouse marker is violet");
  expect(third0.prompt).toContain("greenhouse marker is violet");
  expect(after.prompt.includes("greenhouse marker is violet")).toBe(false);
}, 300000);

it("W5: a replaced source of a promoted record forces the active session to start fresh", async () => {
  await open();
  const other = await createBot("Source fixture bot"), bot = await createBot("Recall fixture bot");
  const marker = "fixture lighthouse lamp burns violet";
  await turn(other, `Note for later: the ${marker}.`);
  const line = (await messages(other.threadId)).find(m => m.role === "user" && String(m.text).includes(marker));
  expect(await request({ op: "seed", threadId: other.threadId, messageId: line.id, text: `The ${marker}.` })).toEqual({ seeded: true });
  const h = db();
  let home;
  try { home = h.prepare("SELECT id FROM memory_scopes WHERE kind='bot' AND owner_key=?").get(bot.id)?.id; }
  finally { h.close(); }
  expect(home).toBeDefined();
  const promoted = await api("POST", "/api/memory/action", { action: "promote", id: "fixture-parent", version: 1, scopeId: home });
  expect(promoted.status).toBe(200);
  expect((await api("POST", "/api/memory/action", { action: "pin", id: promoted.body.record.id, version: 1, pinned: true })).status).toBe(200);
  const first = await turn(bot, "Good morning, fixture check one.");
  const second = await turn(bot, "The fixture shed door is painted amber.");
  const third = await turn(bot, "Noted, the fixture pond is calm.");
  expect(first.prompt).toContain(marker);
  expect(second.resumedTrace).toContain("resumed=true");
  expect(third.resumedTrace).toContain("resumed=true");
  expect(await request({ op: "replace", threadId: other.threadId, messageId: line.id })).toEqual({ copyOfBefore: null, copyOfAfter: null, flag: true });
  const after = await turn(bot, "What do you remember about the fixture lighthouse?");
  expect(after.resumedTrace).toContain("resumed=false");
  expect(after.prompt.includes(marker)).toBe(false);
}, 300000);
