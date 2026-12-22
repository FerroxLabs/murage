// Regression for 727db85f (Q1-T5 §3.3): a turn refused at acceptance must not
// leak the workspace writer lease. Pi validates memory immediately before
// prompt submission. A refusal returns its addressable turn without prompting;
// guardTurnDispatch binds the lease, stops it and rethrows. The lease is marked
// dispatched, so abandon() keeps it by design and only the stopped turn's
// terminal event can release it — which needs the lease bound to that
// provider turn id BEFORE the hook can throw. Unbound, every owner save in
// the bot's workspace answered 423 until restart.
//
// Deterministic through the real server: the fake pi engine holds its session
// handshake (FAKE_PI_SESSION_GATE) so the harness has called sendTurn but the
// provider has not accepted; changing the memory mode invalidates the prepared attempt.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";

const FAKE_PI = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-pi-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>, gate: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const botState = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id);
const groupState = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === id);
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const dumpRows = (): any[] => { const file = join(fixture.info.dataDir, "pi-dump.jsonl"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : []; };

posixOnly("a turn refused at acceptance releases the workspace writer lease", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      await import(${JSON.stringify(new URL("./testing/idle-load-preload.mjs", import.meta.url).href)});
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.piGate={driver:'piAgent',displayName:'Gated pi fixture',config:{cli:${JSON.stringify(FAKE_PI)},fullAuto:true},
        environment:{FAKE_PI_SESSION_GATE:path.join(process.env.MURAGE_DATA_DIR,'pi-session-gate'),FAKE_PI_DUMP:path.join(process.env.MURAGE_DATA_DIR,'pi-dump.jsonl')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
      const {DatabaseSync}=await import('node:sqlite');
      const {Store}=await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
      const {InternalCapabilities}=await import(${JSON.stringify(new URL("./internal-capabilities.ts", import.meta.url).href)});
      const {database,closeDatabase}=await import(${JSON.stringify(new URL("./database.ts", import.meta.url).href)});
      const {afterCommit}=await import(${JSON.stringify(new URL("./tx-scope.ts", import.meta.url).href)});
      const {beginServerQuit}=await import(${JSON.stringify(new URL("./quit-latch.ts", import.meta.url).href)});
      const lockPath=path.join(process.env.MURAGE_DATA_DIR,'terminal-writer-lock');
      let releaseWriter;
      const mark=Store.prototype.markTerminalAssistantMessage;
      Store.prototype.markTerminalAssistantMessage=function(thread,...args){
        const reply=mark.call(this,thread,...args);
        const request=lockPath+'.'+thread;
        if(reply&&fs.existsSync(request)){
          const {holdMs,fence}=JSON.parse(fs.readFileSync(request,'utf8'));
          fs.unlinkSync(request);
          // Replay may wrap the reply write in another transaction.
          afterCommit(()=>{
            const writer=new DatabaseSync(path.join(process.env.MURAGE_DATA_DIR,'messages.db'));
            writer.exec('BEGIN IMMEDIATE');
            const db=database(),exec=db.exec;
            let misses=0;
            const started=performance.now();
            db.exec=function(sql){
              try { return exec.call(this,sql); }
              catch(error) {
                if(sql==='BEGIN IMMEDIATE'&&new Error().stack?.includes('judgeOwnerMessagesAtTurnEnd')){
                  misses++;
                  fs.writeFileSync(request+'.busy',JSON.stringify({
                    code:error.errcode&255, timeout:db.prepare('PRAGMA busy_timeout').get().timeout,
                  }));
                }
                throw error;
              }
            };
            const release=()=>{
              db.exec=exec;writer.close();
              fs.writeFileSync(request+'.released',JSON.stringify({misses, elapsedMs:Math.round(performance.now()-started)}));
            };
            if(fence){
              const schedule=globalThis.setTimeout;
              globalThis.setTimeout=function(callback,ms,...args){
                const stack=new Error().stack;
                if(!stack?.includes('completion-retry.ts')||!stack.includes('prepareTerminalEvent')) return schedule(callback,ms,...args);
                globalThis.setTimeout=schedule;
                return schedule((...timerArgs)=>{
                  release();
                  if(fence==='generation'){closeDatabase();database();}
                  else beginServerQuit();
                  try { callback(...timerArgs); }
                  finally { fs.writeFileSync(request+'.retry',''); }
                },ms,...args);
              };
            } else if(holdMs)setTimeout(release,holdMs).unref();
            else releaseWriter=release;
          });
        }
        return reply;
      };
      const complete=InternalCapabilities.prototype.completeProviderTurn;
      InternalCapabilities.prototype.completeProviderTurn=function(...args){
        if(releaseWriter){
          releaseWriter();
          releaseWriter=undefined;
        }
        return complete.apply(this,args);
      };
    ` });
    gate = join(fixture.info.dataDir, "pi-session-gate");
    await login();
  }, 30000);
  async function login() {
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }
  afterAll(async () => { await fixture?.close(); });

  it("answers the owner's save with 200, not 423, after the owner turn held through a team move", async () => {
    // A fresh installation runs memory active, so the turn goes through the
    // memory dispatch preparation and its acceptance-time disclosure.
    expect((await api("GET", "/api/memory/status")).body.mode).toBe("active");
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "piGate").models.options;
    const created = await api("POST", "/api/bots", { name: "Lease fixture", modelSelection: { instanceId: "piGate", model: models[0].id } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    const promptCountBefore = dumpRows().filter(row => row.prompt).length;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);

    // The harness has called sendTurn; the provider turn is not accepted yet.
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "hold at the session handshake" })).status).toBe(202);
    await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 15000 }).toBe(true);
    expect((await botState(bot.id)).busy).toBe(true);
    // Inside that window the roster changes: this bot moves to a new team, so
    // the prepared disclosure for its thread is no longer current. Since the
    // 1020 roster rule (memory/policy.ts rosterDelta rule 4, ebae49a9df3) a
    // team move ends only the moved bot's own threads and rooms: another bot's
    // move would leave this thread's turn running, so the move is this bot's.
    expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved during dispatch" })).status).toBe(200);
    writeFileSync(gate, "");

    // This is the owner's own direct turn. MAIN-RULING 2026-11-27T02:36:43Z
    // REMOVAL: it is proven when its bundle is built and sent as built, with
    // no bundle fence at the write (memory/dispatch.ts validateAcceptance,
    // memory/disclosures.ts deliverMemoryDisclosure); a change committed
    // meanwhile applies from the next turn. Rooms and every other audience
    // keep the refusal (the room case below). So acceptance does not refuse
    // it: the held launch itself takes the prompt and answers once, and the
    // lease it held must still go with its terminal event.
    const replies = async () => (await messages(bot.threadId)).filter(message => message.role === "bot" && message.kind === "text" && message.text).length;
    const repliesBefore = await replies();
    await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 15000 }).toBe(false);
    await expect.poll(async () => await replies(), { timeout: 15000 }).toBe(repliesBefore + 1);
    expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(`[memory] context revoked during dispatch on thread ${bot.threadId}`);
    expect((await messages(bot.threadId)).some(message => typeof message.tool?.name === "string" && message.tool.name.includes("MEMORY_CONTEXT_REVOKED"))).toBe(false);
    // One prompt and one action, both on the launch held at the handshake.
    expect(dumpRows().filter(row => row.prompt)).toHaveLength(promptCountBefore + 1);
    expect(dumpRows().filter(row => row.action)).toHaveLength(promptCountBefore + 1);
    const heldLaunch = readFileSync(`${gate}.waiting`, "utf8");
    expect(dumpRows().some(row => row.argv && row.launchId === heldLaunch)).toBe(true);
    expect(dumpRows().filter(row => row.launchId === heldLaunch && row.prompt)).toHaveLength(1);

    // The owner's save over an existing file in that bot's workspace is
    // admitted: the held turn released its writer lease through its
    // terminal event. (An exclusive create takes no restore lease, so the
    // note is created first and then saved over with its read revision —
    // the save the joined scenario found refused with 423.)
    const scope = { botId: bot.id, threadId: bot.threadId };
    const note = await api("POST", "/api/workspace-files/write", { scope, relativePath: "owner-note.md", baseRevision: null, requestId: "create-note", content: "# Owner note\n", bom: false });
    expect(note.status).toBe(200);
    const read = await api("GET", `/api/workspace-files/read?botId=${bot.id}&threadId=${bot.threadId}&path=owner-note.md`);
    expect(read.status).toBe(200);
    expect(read.body.content).toBe("# Owner note\n");
    const write = await api("POST", "/api/workspace-files/write", { scope, relativePath: "owner-note.md", baseRevision: read.body.revision, requestId: "after-refused-turn", content: "# Owner note\n\nEdited after the refused turn.\n", bom: false });
    expect(write.status).toBe(200);
    expect(write.body).toMatchObject({ requestId: "after-refused-turn", previousRevision: read.body.revision });
    const reread = await api("GET", `/api/workspace-files/read?botId=${bot.id}&threadId=${bot.threadId}&path=owner-note.md`);
    expect(reread.body.content).toBe("# Owner note\n\nEdited after the refused turn.\n");
    // and the folder is truly free: a later turn on the same thread runs to a reply.
    const repliesAfterRefusal = await replies();
    rmSync(`${gate}.waiting`, { force: true });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "runs after the refused turn" })).status).toBe(202);
    await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 15000 }).toBe(false);
    expect(await replies()).toBe(repliesAfterRefusal + 1);
  }, 60000);

  // RED2G-3 (RED2B verifier): a sibling task created while a turn sits in its
  // dispatch window revokes nothing; a team move in that window revokes the
  // turn's prepared disclosure. For the owner's own direct turn the person's
  // message is never lost: since MAIN-RULING 2026-11-27T02:36:43Z REMOVAL it
  // is sent as built, once, and the move applies from the next turn.
  it("runs a user turn whose sibling task was created inside the dispatch window, once, as built", async () => {
    const promptCountBefore = dumpRows().filter(row => row.prompt).length;
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "piGate").models.options;
    const created = await api("POST", "/api/bots", { name: "Sibling task fixture", modelSelection: { instanceId: "piGate", model: models[0].id } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const policyRevision = () => Number((db.prepare("SELECT policy_revision FROM memory_meta WHERE id=1").get() as { policy_revision: number }).policy_revision);
      const disclosures = () => db.prepare("SELECT state,policy_revision FROM memory_disclosures WHERE thread_id=? ORDER BY created_at").all(bot.threadId) as Array<{ state: string; policy_revision: number }>;
      const replies = async () => (await messages(bot.threadId)).filter(message => message.role === "bot" && message.kind === "text" && message.text);

      // The turn is held at the provider handshake: dispatched, not accepted.
      rmSync(gate, { force: true }); rmSync(`${gate}.waiting`, { force: true });
      // (a new bot greets its thread with one bot text before any turn)
      const repliesBefore = (await replies()).length;
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "sibling turn held in its dispatch window" })).status).toBe(202);
      await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 15000 }).toBe(true);
      expect((await botState(bot.id)).busy).toBe(true);
      const revisionAtDispatch = policyRevision();
      expect(disclosures()).toEqual([{ state: "prepared", policy_revision: revisionAtDispatch }]);

      // A single fresh owner task adds no authority to an existing thread, so
      // it no longer revokes (memory/policy.ts onlyAddsIndependentOwnerTask).
      const task = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Created mid-dispatch" });
      expect(task.status).toBe(201);
      expect(task.body.task).toMatchObject({ title: "Created mid-dispatch", busy: false });
      expect(task.body.task.threadId).not.toBe(bot.threadId);
      expect(policyRevision()).toBe(revisionAtDispatch);
      expect(disclosures()).toEqual([{ state: "prepared", policy_revision: revisionAtDispatch }]);
      // Moving the bot to another team inside that window does change its
      // authority: the prepared disclosure for its thread is revoked. The 1020
      // roster rule (memory/policy.ts rosterDelta rule 4, ebae49a9df3) ends only
      // the moved bot's threads and rooms, so the workspace revision stays.
      expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved mid-dispatch" })).status).toBe(200);
      expect(policyRevision()).toBe(revisionAtDispatch);
      expect(disclosures()).toEqual([{ state: "revoked", policy_revision: revisionAtDispatch }]);
      writeFileSync(gate, "");

      // The owner's own direct turn is sent as built (MAIN-RULING
      // 2026-11-27T02:36:43Z REMOVAL, as in the first case): acceptance does
      // not refuse it, the held launch runs it to its one reply, and the move
      // applies from the next turn. The room case below keeps the refusal.
      await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 20000 }).toBe(false);
      await expect.poll(async () => (await replies()).length, { timeout: 15000 }).toBe(repliesBefore + 1);
      const thread = await messages(bot.threadId);
      expect(thread.filter(message => message.role === "user" && message.kind === "text").map(message => message.text)).toEqual(["sibling turn held in its dispatch window"]);
      expect((await replies()).at(-1)?.text).toBe("Hello from pi");
      expect(dumpRows().filter(row => row.prompt)).toHaveLength(promptCountBefore + 1);
      expect(dumpRows().filter(row => row.action)).toHaveLength(promptCountBefore + 1);
      const heldLaunch = readFileSync(`${gate}.waiting`, "utf8");
      expect(dumpRows().some(row => row.argv && row.launchId === heldLaunch)).toBe(true);
      expect(dumpRows().filter(row => row.launchId === heldLaunch && row.prompt)).toHaveLength(1);
      expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(`[memory] context revoked during dispatch on thread ${bot.threadId}`);
      expect(thread.some(message => typeof message.tool?.name === "string" && message.tool.name.startsWith("error:"))).toBe(false);
      expect(thread.some(message => typeof message.tool?.name === "string" && message.tool.name.includes("MEMORY_CONTEXT_REVOKED"))).toBe(false);
      // Sending as built marks nothing delivered: the receipt the move
      // revoked stays revoked (memory/disclosures.ts deliverMemoryDisclosure
      // only moves a prepared receipt) and no second one was prepared.
      expect(disclosures()).toEqual([{ state: "revoked", policy_revision: revisionAtDispatch }]);
      // The sibling task is admitted and untouched by the turn.
      const current = await botState(bot.id);
      expect(current.tasks.find((candidate: any) => candidate.threadId === task.body.task.threadId)).toMatchObject({ title: "Created mid-dispatch", busy: false });
    } finally { db.close(); }
  }, 90000);

  // RED2H (RED2G verifier): the same window in a room. A member bot's room
  // turn is claimed for the room thread; a task created for that member while
  // its room-turn handshake is held moves the memory policy revision and
  // revokes the disclosure the room turn prepared. p02 holds — the refused
  // provider turn is stopped — but the room turn must not be lost either:
  // runGroupMemberTurn re-prepares the member's memory context under the new
  // revision and dispatches the member turn once more, with no error chip and
  // exactly one member reply.
  it("runs a room member turn whose task was created inside the dispatch window, on fresh memory context", async () => {
    const promptCountBefore = dumpRows().filter(row => row.prompt).length;
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "piGate").models.options;
    const bot = async (name: string) => {
      const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "piGate", model: models[0].id } });
      expect(created.status).toBe(201);
      const bot = created.body.bot as { id: string; threadId: string };
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
      return bot;
    };
    const member = await bot("Room member A"), other = await bot("Room member B");
    const createdRoom = await api("POST", "/api/groups", { name: "Mid-dispatch task room", memberIds: [member.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } });
    expect(createdRoom.status).toBe(201);
    const room = createdRoom.body.group as { id: string; threadId: string };
    expect(room.threadId).not.toBe(member.threadId);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const policyRevision = () => Number((db.prepare("SELECT policy_revision FROM memory_meta WHERE id=1").get() as { policy_revision: number }).policy_revision);
      // Frames only: the member turn also notes its quoted working context on a
      // `<frame>:lookup` companion receipt (memory/dispatch.ts noteSources),
      // checked against its frame below.
      const disclosures = () => db.prepare("SELECT state,policy_revision FROM memory_disclosures WHERE thread_id=? AND bundle_id NOT LIKE '%:lookup' ORDER BY created_at").all(room.threadId) as Array<{ state: string; policy_revision: number }>;
      const companionStates = () => db.prepare("SELECT c.state AS companion, f.state AS frame FROM memory_disclosures c JOIN memory_disclosures f ON c.bundle_id=f.bundle_id||':lookup' WHERE c.thread_id=?").all(room.threadId) as Array<{ companion: string; frame: string }>;
      const replies = async () => (await messages(room.threadId)).filter(message => message.role === "bot" && message.kind === "text" && message.text);
      const idle = async () => { const state = await groupState(room.id); return !state.working && !state.busyBotId; };

      // The member turn is held at the provider handshake: dispatched, not accepted.
      rmSync(gate, { force: true }); rmSync(`${gate}.waiting`, { force: true });
      expect((await replies()).length).toBe(0);
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "room turn held in its dispatch window" })).status).toBe(202);
      await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 15000 }).toBe(true);
      expect((await groupState(room.id)).busyBotId).toBe(member.id);
      expect((await botState(member.id)).busy).toBe(true);
      const revisionAtDispatch = policyRevision();
      expect(disclosures()).toEqual([{ state: "prepared", policy_revision: revisionAtDispatch }]);

      // A single fresh owner task for the speaking member does not revoke;
      // moving that member to another team inside the window does.
      const task = await api("POST", `/api/bots/${member.id}/tasks`, { title: "Created mid room dispatch" });
      expect(task.status).toBe(201);
      expect(task.body.task).toMatchObject({ title: "Created mid room dispatch", busy: false });
      expect(task.body.task.threadId).not.toBe(room.threadId);
      expect(policyRevision()).toBe(revisionAtDispatch);
      expect(disclosures()).toEqual([{ state: "prepared", policy_revision: revisionAtDispatch }]);
      expect((await api("PATCH", `/api/bots/${member.id}`, { section: "Moved mid room dispatch" })).status).toBe(200);
      // (scoped, as above: the room's disclosure ends, the workspace revision stays)
      expect(policyRevision()).toBe(revisionAtDispatch);
      expect(disclosures()).toEqual([{ state: "revoked", policy_revision: revisionAtDispatch }]);
      writeFileSync(gate, "");

      // Acceptance refuses the held member turn (p02: the provider turn on
      // the revoked context is stopped); the member turn is dispatched again
      // under the moved authority and runs to its reply. Without the fix the
      // room settles with "error: MEMORY_CONTEXT_REVOKED" and no reply.
      await expect.poll(idle, { timeout: 20000 }).toBe(true);
      await expect.poll(async () => (await botState(member.id)).busy, { timeout: 15000 }).toBe(false);
      const chips = (thread: any[]) => thread.filter(message => typeof message.tool?.name === "string" && message.tool.name.startsWith("error:")).map(message => message.tool.name);
      expect(chips(await messages(room.threadId))).toEqual([]);
      await expect.poll(async () => (await replies()).length, { timeout: 15000 }).toBe(1);
      expect(readFileSync(fixture.info.logPath, "utf8")).toContain(`[memory] context revoked during dispatch on thread ${room.threadId}; re-preparing (1 of 2, room member Room member A)`);
      const thread = await messages(room.threadId);
      expect(thread.filter(message => message.role === "user" && message.kind === "text").map(message => message.text)).toEqual(["room turn held in its dispatch window"]);
      const reply = (await replies())[0];
      expect(reply.text).toBe("Hello from pi");
      expect(dumpRows().filter(row => row.prompt)).toHaveLength(promptCountBefore + 1);
      expect(dumpRows().filter(row => row.action)).toHaveLength(promptCountBefore + 1);
      const refusedLaunch = readFileSync(`${gate}.waiting`, "utf8");
      expect(dumpRows().some(row => row.argv && row.launchId === refusedLaunch)).toBe(true);
      expect(dumpRows().filter(row => row.launchId === refusedLaunch && (row.prompt || row.action))).toEqual([]);
      expect(reply.from.botId).toBe(member.id);
      expect(chips(thread)).toEqual([]);
      expect(thread.some(message => typeof message.tool?.name === "string" && message.tool.name.includes("MEMORY_CONTEXT_REVOKED"))).toBe(false);
      // The reply ran on a disclosure prepared and delivered under the new
      // revision; the one prepared before the task existed stayed revoked.
      expect(disclosures()).toEqual([
        { state: "revoked", policy_revision: revisionAtDispatch },
        { state: "delivered", policy_revision: policyRevision() },
      ]);
      // a companion receipt is revoked and delivered with its frame
      for (const pair of companionStates()) expect(pair.companion).toBe(pair.frame);
      // and the delivered receipt carries this exact reply as its output.
      const receipt = db.prepare("SELECT state,output_message_ids FROM memory_disclosures WHERE thread_id=? ORDER BY created_at DESC LIMIT 1").get(room.threadId) as { state: string; output_message_ids: string };
      expect(JSON.parse(receipt.output_message_ids)).toContain(reply.id);
      // The member's task is admitted and untouched by the room turn; the
      // room is free for the next message and it still runs to a reply.
      expect((await botState(member.id)).tasks.find((candidate: any) => candidate.threadId === task.body.task.threadId)).toMatchObject({ title: "Created mid room dispatch", busy: false });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "runs after the re-dispatched room turn" })).status).toBe(202);
      await expect.poll(idle, { timeout: 20000 }).toBe(true);
      await expect.poll(async () => (await replies()).length, { timeout: 15000 }).toBe(2);
      expect((await replies())[1].from.botId).toBe(member.id);
    } finally { db.close(); }
  }, 120000);

  // e548150343 judges the captured owner message once its send settles. The
  // checkpoint selected during dispatch stays available as an exact citation.
  it.each(["free", "brief", "past retry window", "database reopened", "quit begun"] as const)("publishes the owner prompt captured before submission (terminal writer: %s)", async hold => {
    const locked = hold !== "free";
    const fence = hold === "database reopened" ? "generation" : hold === "quit begun" ? "quit" : undefined;
    // The old retry stops after roughly 23 seconds before scheduler delays.
    const holdMs = hold === "past retry window" ? 27_000 : 0;
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "piGate").models.options;
    const created = await api("POST", "/api/bots", { name: "Checkpoint roll fixture", modelSelection: { instanceId: "piGate", model: models[0].id } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const checkpoint = () => db.prepare("SELECT r.id,r.version,r.state,r.text,h.sequence FROM memory_checkpoint_heads h JOIN memory_records r ON r.id=h.record_id AND r.version=h.record_version JOIN memory_scopes s ON s.id=h.scope_id WHERE h.thread_id=? AND s.kind='conversation' AND s.owner_key=?").get(bot.threadId, bot.threadId) as { id: string; version: number; state: string; text: string; sequence: number } | undefined;
      const pendingJobs = () => Number((db.prepare("SELECT count(*) AS n FROM memory_jobs WHERE status NOT IN ('complete','cancelled','failed')").get() as { n: number }).n);
      const replies = async () => (await messages(bot.threadId)).filter(message => message.role === "bot" && message.kind === "text" && message.text).length;
      const revoked = async () => (await messages(bot.threadId)).some(message => typeof message.tool?.name === "string" && message.tool.name.includes("MEMORY_CONTEXT_REVOKED"));

      // Completed captures can still owe a checkpoint roll for the first turn.
      writeFileSync(gate, "");
      const before = await replies();
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "first turn, captured into the thread checkpoint" })).status).toBe(202);
      await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 15000 }).toBe(false);
      await expect.poll(async () => await replies(), { timeout: 15000 }).toBe(before + 1);
      await expect.poll(() => checkpoint()?.state, { timeout: 20000 }).toBe("active");
      await expect.poll(() => pendingJobs(), { timeout: 20000 }).toBe(0);
      await expect.poll(() => db.prepare("SELECT 1 FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='checkpoint-pending' AND json_extract(intent,'$.threadId')=? LIMIT 1").get(bot.threadId), { timeout: 20000 }).toBeUndefined();
      const selected = checkpoint()!;

      const capture = (text: string) => db.prepare(`SELECT j.status,p.record_id AS publication,b.subject_id AS debt,x.reason AS excluded
        FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id AND s.revision=j.source_revision
        JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision
        LEFT JOIN memory_checkpoint_publications p ON p.job_id=j.id
        LEFT JOIN memory_scope_bindings b ON b.id='checkpoint-debt:'||j.id
        LEFT JOIN send_replay_exclusions x ON x.thread_id=s.thread_id AND x.message_id=s.message_id
        WHERE j.stage='capture' AND s.thread_id=? AND json_extract(v.payload,'$.text')=?`).get(bot.threadId, text);
      const stopped = "the owner stopped this captured prompt before submission";
      if (locked) {
        rmSync(gate, { force: true }); rmSync(`${gate}.waiting`, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: stopped })).status).toBe(202);
        await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 15000 }).toBe(true);
        const launch = readFileSync(`${gate}.waiting`, "utf8");
        await expect.poll(() => capture(stopped), { timeout: 20000 }).toMatchObject({ status: "complete", excluded: "not_submitted" });
        expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
        await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 20000 }).toBe(false);
        expect(dumpRows().filter(row => row.launchId === launch && (row.prompt || row.action))).toEqual([]);
      }

      // The second turn is held at the provider handshake. Its captured words
      // must stay out of the checkpoint while the send is still open.
      rmSync(gate, { force: true }); rmSync(`${gate}.waiting`, { force: true });
      const second = "second turn, whose capture waits for its send outcome";
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: second })).status).toBe(202);
      await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 15000 }).toBe(true);
      await vi.waitFor(() => {
        const row = capture(second);
        expect(row?.status).toBe("complete");
        expect(row?.publication === selected.id || row?.debt === "checkpoint-disposition").toBe(true);
      }, { timeout: 20000, interval: 100 });
      const heldCapture = capture(second);
      expect(checkpoint()).toEqual(selected);
      expect(checkpoint()?.text).not.toContain(second);
      const writerLock = join(fixture.info.dataDir, `terminal-writer-lock.${bot.threadId}`);
      if (locked) writeFileSync(writerLock, JSON.stringify({ holdMs, fence }));
      writeFileSync(gate, "");

      // The reply is readable even when the foreign writer still owns SQLite.
      await expect.poll(replies, { timeout: 20000 }).toBe(before + 2);
      if (locked) {
        if (holdMs) expect(existsSync(`${writerLock}.released`)).toBe(false);
        const busy = `${writerLock}.busy`;
        expect(existsSync(busy) ? JSON.parse(readFileSync(busy, "utf8")) : null).toEqual({ code: 5, timeout: 0 });
        expect(capture(second)?.excluded).toBeNull();
        await expect.poll(() => existsSync(`${writerLock}.released`), { timeout: holdMs + 6000 }).toBe(true);
        if (holdMs) console.info("Terminal writer hold:", readFileSync(`${writerLock}.released`, "utf8"));
      }
      await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 20000 }).toBe(false);
      expect(await revoked()).toBe(false);
      if (fence) {
        await expect.poll(() => existsSync(`${writerLock}.retry`), { timeout: 5000 }).toBe(true);
        expect(capture(second)?.debt).toBe("checkpoint-disposition");
        expect(checkpoint()?.text).not.toContain(second);
        if (fence === "quit") {
          await fixture.restart();
          await login();
        }
        expect(capture(second)).toMatchObject({ publication: null, debt: "checkpoint-disposition", excluded: null });
        // Make the fenced capture older than the next completed capture before settlement.
        rmSync(gate, { force: true });
        const later = "a later turn after the fenced retry";
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: later })).status).toBe(202);
        await expect.poll(() => capture(later), { timeout: 20000 }).toMatchObject({ status: "complete", debt: "checkpoint-disposition", excluded: "not_submitted" });
        expect(capture(second)?.debt).toBe("checkpoint-disposition");
        writeFileSync(gate, "");
        await expect.poll(replies, { timeout: 20000 }).toBe(before + 3);
        await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 20000 }).toBe(false);
        await vi.waitFor(() => expect(capture(later)).toMatchObject({ publication: expect.any(String), debt: null }), { timeout: 16000, interval: 100 });
        await vi.waitFor(() => expect(capture(second)).toMatchObject({ publication: expect.any(String), debt: null }), { timeout: 16000, interval: 100 });
      }
      await vi.waitFor(() => expect(checkpoint()?.text).toContain(second), { timeout: 16000, interval: 100 });
      expect(checkpoint()?.sequence).toBeGreaterThan(selected.sequence);
      expect(capture(second)).toMatchObject({ publication: expect.any(String), debt: null });
      expect(heldCapture).toMatchObject({ status: "complete", publication: null, debt: "checkpoint-disposition" });
      if (locked) {
        expect(capture(stopped)).toMatchObject({ status: "complete", publication: null, debt: "checkpoint-disposition", excluded: "not_submitted" });
        expect(checkpoint()?.text).not.toContain(stopped);
      }
      expect(checkpoint()?.id).not.toBe(selected.id);
      expect(db.prepare("SELECT id,version,state,text FROM memory_records WHERE id=? AND version=?").get(selected.id, selected.version)).toMatchObject({ id: selected.id, version: selected.version, state: "active", text: selected.text });
    } finally { db.close(); }
  }, 90000);
});
