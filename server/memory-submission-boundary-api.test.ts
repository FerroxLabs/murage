import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { ENGINE_CLOSED_LATE_NOTE } from "./direct-late-close.ts";
import { sendUnsignedRoomMessage, transcriptReaders } from "./testing/transcript-readers.ts";

let fixture: VerificationServer, gate: string, dump: string, headers: Record<string,string>;
const api = async (method:string,path:string,body?:unknown) => {
  const response=await fetch(`${fixture.info.url}${path}`,{method,headers:{"content-type":"application/json",...headers},body:body===undefined?undefined:JSON.stringify(body)});
  expect(response.ok).toBe(true);
  return await response.json() as any;
};
const rows=()=>existsSync(dump)?readFileSync(dump,"utf8").trim().split("\n").filter(Boolean).map(line=>JSON.parse(line)):[];
const uncertainty = "Context changed; previous attempt may have started. Review its output before trying again.";
describe("memory refusal after an unknown submission",()=>{
  beforeAll(async()=>{
    fixture=await launchVerificationServer(process.env,undefined,{instrumentationSource:`
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(),"server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(),"server/testing/fake-late-terminal-driver.ts")).href)});
      const {ShellSessionRegistry}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(),"server/shell-session-state.ts")).href)});
      const {Store}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(),"server/store.ts")).href)});
      const patchGroup=Store.prototype.patchGroup;
      Store.prototype.patchGroup=function(id,patch){
        const fail=path.join(process.env.MURAGE_DATA_DIR,'fail-close');
        if(patch.unread && fs.existsSync(fail) && fs.readFileSync(fail,'utf8')===this.group(id)?.threadId){
          fs.renameSync(fail,fail+'.failed');
          throw new Error('fixture write failed');
        }
        return patchGroup.call(this,id,patch);
      };
      const retire=ShellSessionRegistry.prototype.retire;
      const record=(provider,thread,step)=>fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,provider+'-cleanup'),thread+' '+step+'\\n');
      ShellSessionRegistry.prototype.retire=function(thread,provider,...rest){
        const result=retire.call(this,thread,provider,...rest);
        if(provider==='unknownLate'||provider==='unknownEnds')record(provider,thread,'retire');
        return result;
      };
      // Exercise the legacy recall receipt on both paths with the new memory store off.
      const {setMemoryMode}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(),"server/memory/repository.ts")).href)});
      setMemoryMode('active');
      const driver=makeLateTerminalDriver(), create=driver.create;
      driver.create=async input=>{
        const instance=await create(input);
        if(input.instanceId==='unknownLate'||input.instanceId==='unknownEnds'){
          instance.adapter.resetSession=async thread=>{
            record(input.instanceId,thread,'reset');
            if(input.instanceId==='unknownLate'){
              while(!fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'reset-done')))await new Promise(resolve=>setTimeout(resolve,10));
            }
          };
        }
        if(input.instanceId==='unknownStop'){
          const interrupt=instance.adapter.interruptTurn;
          instance.adapter.interruptTurn=async (...args)=>{
            const result=await interrupt(...args);
            return fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'stop-unconfirmed'))?undefined:result;
          };
        }
        if(input.instanceId==='unknownLate'){
          // STOPATSTART-1027: the stop's bounded wait ends with no proof; the engine is proven closed only once the file exists
          const proven=()=>({closeConfirmed:fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'late-proof'))});
          const interrupt=instance.adapter.interruptTurn;
          instance.adapter.interruptTurn=async (...args)=>{await interrupt(...args);return proven();};
          instance.adapter.awaitTurnTeardown=async ()=>proven();
        }
        if(input.instanceId==='unknownKept'){
          const sessions=new Set();
          instance.adapter.onEvent(event=>{if(event.type==='session.started')sessions.add(event.threadId);});
          instance.adapter.hasSession=threadId=>sessions.has(threadId);
          instance.adapter.resetSession=async threadId=>{sessions.delete(threadId);};
        }
        return instance;
      };
      BUILT_IN_DRIVERS.push(driver);
      const {SendStore}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(),"server/send-store.ts")).href)});
      const markStopped=SendStore.prototype.markStopped;
      SendStore.prototype.markStopped=function(threadId){
        const result=markStopped.call(this,threadId);
        fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'owner-stops'),threadId+'\\n');
        return result;
      };
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.unknown={driver:'fakeLateTerminal',environment:{FAKE_LATE_UNKNOWN_ACTION:'1',FAKE_LATE_SESSION_GATE:path.join(process.env.MURAGE_DATA_DIR,'unknown-gate'),FAKE_LATE_DUMP:path.join(process.env.MURAGE_DATA_DIR,'unknown-dump')}};
      const env=cfg.instances.unknown.environment, dir=process.env.MURAGE_DATA_DIR;
      cfg.instances.unknownStop={driver:'fakeLateTerminal',environment:{...env,FAKE_LATE_STOP_PROOF:'1',
        FAKE_LATE_SESSION_GATE:path.join(dir,'stop-handback'),FAKE_LATE_TERMINAL_GATE:path.join(dir,'stop-close'),FAKE_LATE_DUMP:path.join(dir,'stop-dump')}};
      cfg.instances.unknownLate={driver:'fakeLateTerminal',environment:{...env,FAKE_LATE_SESSION_GATE:path.join(dir,'late-handback'),FAKE_LATE_DUMP:path.join(dir,'late-dump')}};
      // no teardown receipt, and the turn's own end is sent before interruptTurn returns (as Muse does)
      cfg.instances.unknownEnds={driver:'fakeLateTerminal',environment:{...env,FAKE_LATE_SESSION_GATE:path.join(dir,'ends-handback'),FAKE_LATE_DUMP:path.join(dir,'ends-dump')}};
      cfg.instances.unknownKept={driver:'fakeLateTerminal',environment:{...env,FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_DUMP_CONTEXT:'1',
        FAKE_LATE_SESSION_GATE:path.join(dir,'kept-handback'),FAKE_LATE_DUMP:path.join(dir,'kept-dump')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    `});
    gate=join(fixture.info.dataDir,"unknown-gate");dump=join(fixture.info.dataDir,"unknown-dump");
    const proof=await(await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as {secret:string};
    headers={"x-murage-surface":"desktop","x-murage-surface-secret":proof.secret};
  },30000);
  afterAll(async()=>{await fixture?.close();});
  for(const room of [false,true])it(`${room?"room":"direct"}: one prompt and local action, no automatic replay`,async()=>{
    for(const file of [gate,`${gate}.waiting`,dump])rmSync(file,{force:true});
    const bot=(await api("POST","/api/bots",{name:"Unknown action",modelSelection:{instanceId:"unknown",model:"late-1"}})).bot;
    await api("PATCH",`/api/bots/${bot.id}`,{computer:"off",browser:false,composio:false});
    const group=room?(await api("POST","/api/groups",{name:"Unknown room",memberIds:[bot.id],setup:{bulletin:"",defaultResponder:{kind:"member",botId:bot.id}}})).group:undefined;
    const threadId=group?.threadId??bot.threadId;
    await api("POST",room?`/api/groups/${group.id}/messages`:`/api/bots/${bot.id}/messages`,{threadId,text:"perform exactly one fixture action"});
    await expect.poll(()=>existsSync(`${gate}.waiting`),{timeout:15000}).toBe(true);
    // Revoke during setup: a team move changes authority (a single fresh owner task no longer does, memory/policy.ts).
    await api("PATCH",`/api/bots/${bot.id}`,{section:"Revoke during setup"});
    writeFileSync(gate,"");
    const threadMessages = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages;
    const roomBusyBot = async () => (await api("GET", "/api/bots?messages=0")).groups.find((entry: any) => entry.id === group?.id)?.busyBotId;
    if (room) {
      // The old path wrote its termination notice and kept the room busy.
      await expect.poll(async () => (await roomBusyBot()) === null || (await threadMessages()).some((message: any) =>
        message.tool?.name?.includes(uncertainty) || message.tool?.name?.includes("provider termination is unconfirmed after access changed")),
      { timeout: 20000 }).toBe(true);
      expect(await roomBusyBot()).toBeNull();
    }
    await expect.poll(async()=>{
      const state=await api("GET","/api/bots?messages=0");
      return room?!state.groups.find((g:any)=>g.id===group.id)?.busyBotId:!state.bots.find((b:any)=>b.id===bot.id)?.busy;
    },{timeout:20000}).toBe(true);
    const receipts=rows().filter(row=>row.threadId===threadId);
    expect(receipts.filter(row=>row.prompt)).toHaveLength(1);
    expect(receipts.filter(row=>row.action)).toHaveLength(1);
    expect(receipts.filter(row=>row.skillAuthoring!==undefined)).toHaveLength(1);
    const messages = await threadMessages();
    const warnings = messages.filter((message: any) => message.tool?.name?.includes(uncertainty));
    if (room) {
      expect(warnings).toHaveLength(1);
      expect(messages.filter((message: any) => message.text === "I stopped this turn because some of its context is no longer available."
        || message.tool?.name?.includes("provider termination is unconfirmed after access changed"))).toEqual([]);
    } else {
      // MAIN-RULING :19992: an invoked owner direct turn with no proof it can rebuild finishes as sent.
      expect(messages.filter((message: any) => message.role === "bot" && message.text === "Hello from late")).toHaveLength(1);
      expect(warnings).toHaveLength(0);
    }
  },60000);

  const openRoom = async (instanceId: string) => {
    const { bot } = await api("POST", "/api/bots", { name: "Room member", modelSelection: { instanceId, model: "late-1" } });
    const move = () => api("PATCH", `/api/bots/${bot.id}`, { section: "Changed section" });
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const { group } = await api("POST", "/api/groups", { name: "Fixture room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    const threadId = group.threadId;
    return {
      threadId, move, bot, group,
      send: (text: string) => api("POST", `/api/groups/${group.id}/messages`, { threadId, text }),
      stop: () => api("POST", `/api/groups/${group.id}/interrupt`, { threadId }),
      busyBot: async () => (await api("GET", "/api/bots?messages=0")).groups.find((entry: any) => entry.id === group.id)?.busyBotId,
      messages: async () => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as { text?: string; tool?: { name?: string } }[],
    };
  };

  it.each(["after refusal", "before acceptance"] as const)("room: owner Stop %s", async order => {
    const dir = fixture.info.dataDir;
    const handback = join(dir, "stop-handback"), close = join(dir, "stop-close");
    const stops = join(dir, "owner-stops"), unconfirmed = join(dir, "stop-unconfirmed");
    for (const file of [handback, `${handback}.waiting`, close, `${close}.asked`, `${close}.emitted`, unconfirmed]) rmSync(file, { force: true });
    if (order === "after refusal") writeFileSync(unconfirmed, "");
    const room = await openRoom("unknownStop");
    await room.send("Hold the provider return");
    await expect.poll(() => existsSync(`${handback}.waiting`), { timeout: 15000 }).toBe(true);

    let stopping: Promise<unknown> | undefined;
    try {
      if (order === "before acceptance") await room.stop();
      await room.move();
      writeFileSync(handback, "");
      await expect.poll(() => existsSync(`${close}.asked`), { timeout: 15000 }).toBe(true);
      if (order === "after refusal") {
        stopping = room.stop();
        await expect.poll(() => existsSync(stops) && readFileSync(stops, "utf8").split("\n").includes(room.threadId)).toBe(true);
        expect((await room.messages()).filter(message => message.tool?.name?.includes(uncertainty))).toHaveLength(0);
      }
      writeFileSync(close, "");
      await stopping;
      await expect.poll(() => existsSync(`${close}.emitted`)).toBe(true);
      if (order === "after refusal") {
        await expect.poll(async () => (await room.busyBot()) === null || (await room.messages()).some(message =>
          message.tool?.name?.includes("provider termination is unconfirmed after access changed")), { timeout: 10000 }).toBe(true);
      }
      expect(await room.busyBot()).toBeNull();
      expect((await room.messages()).filter(message => message.tool?.name?.includes(uncertainty))).toHaveLength(order === "after refusal" ? 1 : 0);
    } finally {
      writeFileSync(handback, "");
      writeFileSync(close, "");
      await stopping;
    }
  }, 30000);

  const cleanup = (provider: string, thread: string) => {
    const file = join(fixture.info.dataDir, provider + "-cleanup");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(row => row.startsWith(thread + " ")) : [];
  };
  it("room: a Stop during the engine's launch that could not be proven frees the member once the engine is gone, with no restart", async () => {
    const handback = join(fixture.info.dataDir, "late-handback"), proof = join(fixture.info.dataDir, "late-proof");
    const room = await openRoom("unknownLate");
    const told = async () => (await room.messages()).filter(message => message.tool?.name?.includes("provider termination is unconfirmed after access changed")).length;
    await room.send("Hold the provider return");
    await expect.poll(() => existsSync(`${handback}.waiting`), { timeout: 15000 }).toBe(true);
    await room.stop();
    writeFileSync(handback, "");
    await expect.poll(told, { timeout: 15000 }).toBe(1);
    // nothing is proven yet: the member stays held (an unproven engine is never replaced)
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(await room.busyBot()).toBeTruthy();
    expect(cleanup("unknownLate", room.threadId)).toEqual([]);
    writeFileSync(proof, "");
    try {
      await expect.poll(async () => cleanup("unknownLate", room.threadId).length >= 2 || await room.busyBot() === null, { timeout: 15000 }).toBe(true);
      expect(cleanup("unknownLate", room.threadId)).toEqual([`${room.threadId} retire`, `${room.threadId} reset`]);
      expect(await room.busyBot()).toBeTruthy();
    } finally {
      writeFileSync(join(fixture.info.dataDir, "reset-done"), "");
    }
    await expect.poll(room.busyBot, { timeout: 15000 }).toBeNull();
    await room.send("And now this");
    await expect.poll(async () => (await room.messages()).some(message => message.text === "Hello from late"), { timeout: 15000 }).toBe(true);
    await expect.poll(room.busyBot, { timeout: 15000 }).toBeNull();
    expect(await told()).toBe(1);
  }, 60000);

  it("room: a Stop during the launch of an engine that sends its end before the stop returns frees the member, with no restart", async () => {
    const handback = join(fixture.info.dataDir, "ends-handback");
    const room = await openRoom("unknownEnds");
    await room.send("Hold the provider return");
    await expect.poll(() => existsSync(`${handback}.waiting`), { timeout: 15000 }).toBe(true);
    await room.stop();
    writeFileSync(handback, "");
    await expect.poll(async () => (await room.messages()).filter(message => message.tool?.name?.includes("provider termination is unconfirmed after access changed")).length, { timeout: 15000 }).toBe(1);
    await expect.poll(room.busyBot, { timeout: 15000 }).toBeNull();
    expect(cleanup("unknownEnds", room.threadId)).toEqual([`${room.threadId} retire`, `${room.threadId} reset`]);
    await room.send("And now this");
    await expect.poll(async () => (await room.messages()).some(message => message.text === "Hello from late"), { timeout: 15000 }).toBe(true);
    await expect.poll(room.busyBot, { timeout: 15000 }).toBeNull();
  }, 60000);

  it("keeps the late close with the room turn after a signed share changes the last sender", async () => {
    const handback = join(fixture.info.dataDir, "ends-handback");
    for (const file of [handback, `${handback}.waiting`]) rmSync(file, { force: true });
    const room = await openRoom("unknownEnds");
    const { bot, group } = room;
    await api("POST", `/api/bots/${bot.id}/call-note`, { log: [{ said: "Clay workshop", outcome: "answered" }] });
    await sendUnsignedRoomMessage(fixture.info.url, group.id, "Hold the provider return");
    await expect.poll(() => existsSync(`${handback}.waiting`), { timeout: 15000 }).toBe(true);
    try {
      await room.stop();
      const { shareId } = await api("POST", `/api/groups/${group.id}/room-shares`, { botId: bot.id, query: "workshop", from: "my-chats" });
      const { share } = await api("GET", `/api/room-shares/${shareId}`);
      const shared = await api("POST", `/api/room-shares/${shareId}/share`, {
        nonce: share.nonce, digest: share.digest, keep: [share.excerpts[0].messageId],
      });
      expect(shared.status).toBe("shared");
    } finally { writeFileSync(handback, ""); }
    await expect.poll(room.busyBot, { timeout: 15000 }).toBeNull();
    const { signed, unsigned } = await transcriptReaders(fixture.info.url, room.threadId);
    expect(signed.some(row => row.text?.includes("Clay workshop"))).toBe(true);
    expect(unsigned.some(row => row.text === "Hold the provider return")).toBe(true);
    const closed = (row: typeof signed[number]) => row.tool?.name === ENGINE_CLOSED_LATE_NOTE;
    expect({ signed: signed.some(closed), unsigned: unsigned.some(closed) }).toEqual({ signed: false, unsigned: true });
  }, 30000);

  it("room: a new send starts fresh after a refused handback", async () => {
    const handback = join(fixture.info.dataDir, "kept-handback");
    const fixtureDump = join(fixture.info.dataDir, "kept-dump");
    const room = await openRoom("unknownKept");
    const invocations = () => readFileSync(fixtureDump,"utf8").trim().split("\n").map(line=>JSON.parse(line))
      .filter(row => row.threadId === room.threadId && row.skillAuthoring !== undefined);
    writeFileSync(handback, "");
    await room.send("Begin the retained session");
    await expect.poll(async () => (await room.messages()).some(message => message.text === "Hello from late"), { timeout: 15000 }).toBe(true);
    await expect.poll(room.busyBot).toBeNull();

    rmSync(handback, { force: true });
    await room.send("Hold the next provider return");
    await expect.poll(() => existsSync(`${handback}.waiting`), { timeout: 15000 }).toBe(true);
    expect(invocations().map(row => row.resumed)).toEqual([false, true]);
    await room.move();
    writeFileSync(handback, "");
    await expect.poll(async () => (await room.busyBot()) === null || (await room.messages()).some(message =>
      message.tool?.name?.includes("provider termination is unconfirmed after access changed")), { timeout: 10000 }).toBe(true);
    expect(await room.busyBot()).toBeNull();
    expect(invocations()).toHaveLength(2);
    expect((await room.messages()).filter(message => message.tool?.name?.includes(uncertainty))).toHaveLength(1);

    await room.send("An explicit fresh message");
    await expect.poll(async () => (await room.messages()).filter(message => message.text === "Hello from late").length).toBe(2);
    await expect.poll(room.busyBot).toBeNull();
    expect(invocations().map(row => row.resumed)).toEqual([false, true, false]);
    expect(invocations().at(-1)?.sessionReset).toBe(true);
  }, 30000);

  it("a failed room close write is logged and leaves the server up and the member held", async () => {
    const handback = join(fixture.info.dataDir, "ends-handback"), fail = join(fixture.info.dataDir, "fail-close");
    for (const file of [handback, `${handback}.waiting`]) rmSync(file, { force: true });
    const room = await openRoom("unknownEnds");
    await room.send("Hold the provider return");
    await expect.poll(() => existsSync(`${handback}.waiting`), { timeout: 15000 }).toBe(true);
    const speaker = await room.busyBot();
    expect(speaker).toBeTruthy();
    await room.stop();
    writeFileSync(fail, room.threadId);
    writeFileSync(handback, "");
    await expect.poll(() => existsSync(fail + ".failed"), { timeout: 15000 }).toBe(true);
    const logged = () => readFileSync(fixture.info.logPath, "utf8").includes("[room] close failed on thread=" + room.threadId);
    await expect.poll(() => logged() || fixture.child.exitCode !== null).toBe(true);
    expect(fixture.child.exitCode).toBeNull();
    expect(logged()).toBe(true);
    expect(await room.busyBot()).toBe(speaker);
  }, 30000);
});
