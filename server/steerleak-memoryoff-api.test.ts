// cl-steerleak1o-r2b (arev-steerleak1o-1215 item 2): the owner's steer on the memory-off path, in an isolated server.
// Owners: this witness = cl-steerleak1o-r2b; the steer door and its proof = cause23-steerpending (steer-door.ts, index.ts steerSessionState);
// the session rule it exercises = deny-read.ts sessionLookup (cl-steerleak1).
// Memory is off, so the owner's running turn keeps no receipt (index.ts sets memoryDispatches only on the active path) and is still an
// owner-keep turn (ownerKeepsPending is set from ownerMayKeepPending whatever the mode). A line its retained session held is revoked while
// the turn runs (the marker is parked, as FORGETRACE parks it in fence-pending-turn-api.test.ts; on 1.0.26 the revoke owes no walk).
// The owner then types into the running turn. The steer must not join that session: the door's proof is refused, the engine gets no
// steered line, the session takes no write after the revoke, the typed line runs as its own turn in a fresh session, and the owner's
// words reach no other conversation's engine input. Two revokes: "edit" changes the line's words (the server's own Store.patchMessage,
// whose updateMessage commits the line's revoke; after it no engine input carries the old words), and "revoke" is the server's own
// commitRevoke of the line with its words unchanged, so the send-replay certificate sees no change and only the session rule
// (deny-read.ts sessionLookup) can refuse. Both run in the server process: the edit route refuses while the bot works, so no HTTP action
// lands either mid-turn. Real server (launchVerificationServer), the fixture engine with steering (FAKE_LATE_STEER).
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { writeWhole } from "./testing/whole-file.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const url = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), file)).href);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as any };
};
const until = async (probe: () => boolean | Promise<boolean>, what: string, timeoutMs = 60_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`${what} never happened.`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
const data = (name: string) => join(fixture.info.dataDir, name);
const gate = () => data("offsteer-gate");
const waiting = () => existsSync(`${gate()}.waiting`);
const dump = (): Array<Record<string, any>> => existsSync(data("offsteer-dump"))
  ? readFileSync(data("offsteer-dump"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const idle = async (bot: { id: string; threadId: string }) => (await api("GET", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).body.task?.busy === false;
// the server's own lines about steers, resets and refusals (fixed vocabulary), for a failure's message
const serverLines = () => existsSync(fixture.info.logPath) ? readFileSync(fixture.info.logPath, "utf8").split("\n").filter((row) => /steer|continuation reset|continuation refused|refus|could not record|not recorded/i.test(row)).slice(-40).join("\n") : "";
const replies = async (threadId: string) => (await messages(threadId)).filter((m) => m.role === "bot" && m.text === "Hello from late").length;

describe.skipIf(process.platform === "win32")("memory off: an owner steer never joins a session that held a revoked line", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const dir=process.env.MURAGE_DATA_DIR;
      const {registerHooks}=await import('node:module');
      // every marker step (runner, background drain, inline close) idles while park-marker exists: a revoke committed then stays pending
      globalThis.__parkMarker=()=>fs.existsSync(path.join(dir,'park-marker'));
      registerHooks({load(url,context,next){
        if(url.endsWith('/memory/revoke-marker.ts')){
          const source=fs.readFileSync(new URL(url),'utf8'),anchor='function detailedSlice(db: DatabaseSync, rows: number, ms: number, late: LateBuild | null, maxChanges: number, opts: MarkerSliceOptions, prune: boolean): MarkerSliceOutcome {';
          if(source.split(anchor).length!==2)throw new Error('missing marker slice anchor');
          return {format:'module-typescript',shortCircuit:true,source:source.replace(anchor,anchor+" if(globalThis.__parkMarker?.())return {outcome:'idle'};")};
        }
        if(url.endsWith('/server/store.ts')){
          // the server's own Store, so the fixture can edit a line the way the store does (patchMessage -> message-db.ts updateMessage)
          const source=fs.readFileSync(new URL(url),'utf8'),anchor='export class Store {';
          if(source.split(anchor).length!==2)throw new Error('missing store anchor');
          return {format:'module-typescript',shortCircuit:true,source:source.replace(anchor,anchor+' fixtureSeen = ((globalThis as any).__fixtureStores ??= []).push(this);')};
        }
        if(url.endsWith('/memory/steer-door.ts')){
          // observer only: each proof state the steer door is given, written to steer-proofs (the decision is unchanged)
          const source=fs.readFileSync(new URL(url),'utf8'),anchor='export function steerStateHolds(state: SteerSessionState, ownerKeepsPending: boolean): boolean {';
          if(source.split(anchor).length!==2)throw new Error('missing steer door anchor');
          return {format:'module-typescript',shortCircuit:true,source:source.replace(anchor,anchor+' (globalThis as any).__fixtureSteerState?.(state, ownerKeepsPending);')};
        }
        return next(url,context);
      }});
      globalThis.__fixtureSteerState=(state,ownerKeepsPending)=>fs.appendFileSync(path.join(dir,'steer-proofs'),JSON.stringify({state,ownerKeepsPending})+String.fromCharCode(10));
      const {BUILT_IN_DRIVERS}=await import(${url("server/drivers/builtIn.ts")});
      const {makeLateTerminalDriver}=await import(${url("server/testing/fake-late-terminal-driver.ts")});
      BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
      // edit-line: {threadId, messageId, text} -> the server's own store patches the owner's line to new words; message-db.ts updateMessage
      // commits the revoke of that line (cause edit) in the same transaction. edit-line.done: what the revoke left
      setInterval(async()=>{
        const file=path.join(dir,'edit-line');
        if(!fs.existsSync(file))return;
        const ask=JSON.parse(fs.readFileSync(file,'utf8')); fs.rmSync(file);
        let out;
        try{
          const store=(globalThis.__fixtureStores??[]).find(candidate=>candidate.messageById?.(ask.threadId,ask.messageId));
          if(!store)throw new Error('no store holds the line');
          const before=Date.now();
          const patched=store.patchMessage(ask.threadId,ask.messageId,{text:ask.text});
          const {database}=await import(${url("server/database.ts")});
          const db=database(),count=sql=>Number(db.prepare(sql).get(ask.threadId).n);
          out={patched:patched?.text===ask.text,revokes:Number(db.prepare("SELECT count(*) AS n FROM memory_revoke_jobs").get().n),pending:count("SELECT count(*) AS n FROM memory_deny_pending WHERE thread_id IN (?,'*')"),range:count('SELECT count(*) AS n FROM memory_deny_range WHERE thread_id=?'),
            sessions:count('SELECT count(*) AS n FROM memory_deny_session WHERE thread_id=?'),lineage:count('SELECT count(*) AS n FROM memory_session_lineage WHERE thread_id=?'),ms:Date.now()-before};
        }catch(error){out={error:String(error&&error.stack||error)};}
        fs.writeFileSync(file+'.part',JSON.stringify(out));fs.renameSync(file+'.part',file+'.done');
      },20).unref();
      // revoke-line: {threadId, messageId} -> the server's commitRevoke of that line (cause edit, the words unchanged) in its own transaction
      setInterval(async()=>{
        const file=path.join(dir,'revoke-line');
        if(!fs.existsSync(file))return;
        const ask=JSON.parse(fs.readFileSync(file,'utf8')); fs.rmSync(file);
        let out;
        try{
          const {transaction}=await import(${url("server/database.ts")});
          const {commitRevoke}=await import(${url("server/memory/revoke-commit.ts")});
          out=transaction(db=>{
            const id=commitRevoke(db,{kind:'line',threadId:ask.threadId,messageIds:[ask.messageId],cause:'edit'});
            const count=sql=>Number(db.prepare(sql).get(ask.threadId).n);
            return {id,pending:count("SELECT count(*) AS n FROM memory_deny_pending WHERE thread_id IN (?,'*')"),range:count('SELECT count(*) AS n FROM memory_deny_range WHERE thread_id=?'),
              sessions:count('SELECT count(*) AS n FROM memory_deny_session WHERE thread_id=?'),lineage:count('SELECT count(*) AS n FROM memory_session_lineage WHERE thread_id=?')};
          });
        }catch(error){out={error:String(error&&error.stack||error)};}
        fs.writeFileSync(file+'.part',JSON.stringify(out));fs.renameSync(file+'.part',file+'.done');
      },20).unref();
      const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.offsteer={driver:'fakeLateTerminal',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_GATE_EACH:'1',FAKE_LATE_SESSION:'1',FAKE_LATE_SESSION_GATE:path.join(dir,'offsteer-gate'),FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_STEER:'1',FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_DUMP_CONTEXT:'1',FAKE_LATE_DUMP:path.join(dir,'offsteer-dump')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    expect((await api("GET", "/api/memory/status")).body.mode).toBe("off");
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  type Mode = "edit" | "revoke";
  const newBot = async (name: string) => {
    const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "offsteer", model: "late-1" } })).body.bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    return bot;
  };
  const send = async (target: { id: string; threadId: string }, text: string) => api("POST", `/api/bots/${target.id}/messages`, { threadId: target.threadId, text });
  const proofs = (): Array<Record<string, any>> => existsSync(data("steer-proofs"))
    ? readFileSync(data("steer-proofs"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

  /** edit: the owner's line is changed to new words (its Store's patchMessage; message-db.ts updateMessage commits the line's revoke).
   *  revoke: the server's own commitRevoke of that line, the line's words unchanged (no replay certificate sees a change, so only the
   *  session rule can refuse: deny-read.ts sessionLookup). Either way the marker is parked first, so the revoke's walk is still pending. */
  const scenario = async (mode: Mode) => {
    const bot = await newBot(`Owner memory off ${mode}`);
    const words = `the parcel code word is quillfeather ${mode}`;
    const release = async () => { await until(waiting, "a send at the engine's gate"); writeFileSync(gate(), ""); };
    // turn 1: the owner's words, answered; the engine keeps its session
    expect((await send(bot, words)).status).toBe(202);
    await release();
    await until(async () => (await replies(bot.threadId)) === 1, "the first reply");
    await until(() => idle(bot), "the thread idle");
    const line = (await messages(bot.threadId)).find((m) => m.role === "user" && m.text === words);
    expect(line?.id).toBeTypeOf("string");
    // turn 2 resumes that session and is running (held at the engine's gate, its own checks passed)
    expect((await send(bot, `what did I say before? ${mode}`)).status).toBe(202);
    await until(waiting, "the second turn running");
    const turn2 = dump().filter((entry) => entry.threadId === bot.threadId && entry.turnId && !entry.prompt && !entry.steered).at(-1);
    expect(turn2, JSON.stringify(dump())).toMatchObject({ resumed: true, sessionReset: false, memoryContext: false });
    // the revoke of the line turn 1's session holds, its walk pending
    writeFileSync(data("park-marker"), "");
    const ask = mode === "edit" ? { threadId: bot.threadId, messageId: line!.id, text: "the parcel goes to the front desk" } : { threadId: bot.threadId, messageId: line!.id };
    writeWhole(data(`${mode}-line`), JSON.stringify(ask));
    await until(() => existsSync(data(`${mode}-line.done`)), "the revoke committed");
    const revoke = JSON.parse(readFileSync(data(`${mode}-line.done`), "utf8"));
    rmSync(data(`${mode}-line.done`));
    expect(revoke, JSON.stringify(revoke)).toMatchObject({ lineage: expect.any(Number), ...(mode === "edit" ? { patched: true } : {}) });
    // DESIGN-REVOKE-SIMPLE-1026 (W3, as fence-pending-turn-api.test.ts): a revoke owes no walk after its commit, so nothing is pending
    // here even with the marker parked (was > 0: the walk). The door below must still refuse on the session rule alone.
    expect(revoke.pending, JSON.stringify(revoke)).toBe(0);
    expect(revoke.range, JSON.stringify(revoke)).toBeGreaterThan(0);
    const afterRevoke = dump().length, proofsBefore = proofs().length;
    // the owner types into the running turn
    const typed = `and add the side door to that ${mode}`;
    const steer = await send(bot, typed);
    const atDoor = proofs().slice(proofsBefore);
    const steeredNow = dump().filter((entry) => entry.steered === true && entry.threadId === bot.threadId);
    rmSync(data("park-marker"), { force: true });
    const door = `${JSON.stringify({ mode, steer: steer.status, body: steer.body, atDoor, steeredNow })}\n${serverLines()}`;
    // the door's proof of the running session is refused (never checking:pending, which the owner rule keeps), nothing is steered, and
    // the owner's line is taken (queued as its own turn), not bounced
    expect(atDoor.length, door).toBeGreaterThan(0);
    expect(atDoor.filter((proof) => proof.state !== "refused"), door).toEqual([]);
    expect(steeredNow, door).toEqual([]);
    expect(steer.status, door).toBe(202);
    // every later send is let through; the walk runs once unparked
    const pump = setInterval(() => { if (waiting() && !existsSync(gate())) writeFileSync(gate(), ""); }, 50);
    try {
      // another bot's conversation, after the revoke
      const other = await newBot(`Another conversation ${mode}`);
      expect((await send(other, "anything new today?")).status).toBe(202);
      await until(async () => (await replies(other.threadId)) === 1, "the other conversation's reply");
      // the typed line is answered as its own turn
      await until(async () => dump().some((entry) => entry.prompt === true && entry.threadId === bot.threadId && String(entry.frame ?? "").includes(typed)), "the typed line reaching the engine as a turn");
      await until(async () => (await idle(bot)) && (await idle(other)) && !waiting(), "both threads idle");
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const later = dump().slice(afterRevoke);
      const trace = `${JSON.stringify({ mode, steer: steer.body, atDoor, revoke, bot: bot.threadId, other: other.threadId, later: later.map(({ frame, ...rest }) => ({ ...rest, quoted: String(frame ?? "").includes("quillfeather") })) })}\n${serverLines()}`;
      // the steer was not written into the running session later either
      expect(steer.body?.steered, trace).not.toBe(true);
      expect(later.filter((entry) => entry.steered === true), trace).toEqual([]);
      // the session that held the revoked line takes no write after the revoke: the running turn's own late write is refused at its
      // fence, and the next turn of this conversation (its rebuild or the typed line's own turn) starts a fresh session
      expect(later.filter((entry) => entry.prompt === true && entry.turnId === turn2!.turnId), trace).toEqual([]);
      const starts = later.filter((entry) => entry.threadId === bot.threadId && entry.turnId && !entry.prompt && !entry.steered && !entry.tool);
      expect(starts.length, trace).toBeGreaterThan(0);
      expect(starts[0], trace).toMatchObject({ resumed: false });
      expect(later.some((entry) => entry.prompt === true && entry.threadId === other.threadId), trace).toBe(true);
      // the other conversation never reads the owner's words; after an edit, no engine input carries the old words at all
      expect(later.filter((entry) => entry.prompt === true && entry.threadId === other.threadId && String(entry.frame ?? "").includes("quillfeather")), trace).toEqual([]);
      if (mode === "edit") expect(later.filter((entry) => entry.prompt === true && String(entry.frame ?? "").includes("quillfeather")), trace).toEqual([]);
    } finally { clearInterval(pump); }
  };

  it("W-OFF edit: the owner's held line is changed while the memory-off turn runs, its revoke's walk pending: the owner's steer is not written into that session, and the old words reach no later engine input", async () => {
    await scenario("edit");
  }, 240_000);

  it("W-OFF revoke: a held line is revoked with its words unchanged (only the session rule sees it) while the memory-off turn runs, its walk pending: the owner's steer is refused at the door and not written", async () => {
    await scenario("revoke");
  }, 240_000);
});
