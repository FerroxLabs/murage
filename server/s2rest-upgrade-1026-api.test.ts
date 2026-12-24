// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// M19 W1/W5/W6. Same two-build fixture as M21 W7. Desktop GET is a control:
// it shows the owner even the words the bot's thread_search cannot read.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { stepBackToR25 } from "./testing/step-back-to-r25.ts";

const old = process.env.RELEASE_ROOT_1025;
it.skipIf(!old || process.platform === "win32")("W5 1.0.25 -> upgrade -> rollback with Forget and new messages -> re-upgrade", async () => {
  const fixture = await launchVerificationServer(process.env, undefined, {serverRoot:old,turnLog:{replies:["violet garden trellis", "amber orchard ladder","silver oak"]}});
  const file=join(fixture.info.dataDir,"messages.db");
  const read=(sql:string,...args:string[])=>{
    const db=new DatabaseSync(file,{readOnly:true});
    try {return db.prepare(sql).get(...args);} finally {db.close();}
  };
  const call=async(path:string,body?:object,auth?:string)=>{
    const proof=await (await fetch(fixture.info.url+"/api/desktop-secret")).json() as {secret:string};
    const response=await fetch(fixture.info.url+path,{method:body?"POST":"GET",headers:{"content-type":"application/json",...(auth?{authorization:"Bearer "+auth}:{"x-murage-surface":"desktop","x-murage-surface-secret":proof.secret})},body:body?JSON.stringify(body):undefined});
    expect(response.status,path).toBeLessThan(300);
    return response.json();
  };
  try {
    const {bot}=await call("/api/bots",{name:"Garden"}) as {bot:{id:string;threadId:string}};
    const threadId=bot.threadId;
    const lines=async()=>((await call("/api/threads/"+threadId+"/messages")) as {messages:{id:string;text?:string;role:string}[]}).messages;
    const send=(text:string)=>call("/api/bots/"+bot.id+"/messages",{threadId,text});
    const search=async(tag:string)=>{
      await send("__fixture_hold_authority__ "+tag);
      const turn=()=>{
        try {
          const raw=readFileSync(fixture.fixtureDumpPath,"utf8");
          if(raw.includes(tag))return withTurnSecrets(JSON.parse(raw));
        } catch { /* the engine has not written its turn yet */ }
      };
      await expect.poll(()=>Boolean(turn()),{timeout:30000}).toBe(true);
      const dump=turn()!;
      try {
        const mounts=Object.values(dump.mcpConfig.mcpServers) as {env?:Record<string,string>}[];
        const token=mounts.find(m=>m.env?.MURAGE_MEMORY_TOKEN)?.env?.MURAGE_MEMORY_TOKEN;
        expect(Boolean(token)).toBe(true);
        return JSON.stringify(await call("/api/internal/memory/thread-search",{query:"violet"},token));
      } finally {writeFileSync(join(fixture.fixtureFinishGateDir,String(dump.pid)),"finish");}
    };
    expect(read("SELECT schema_version v FROM memory_meta")!.v).toBe(15);
    await send("Describe a flower support.");
    const reply=async()=> (await lines()).find(m=>m.role==="bot" && m.text==="violet garden trellis");
    await expect.poll(reply,{timeout:30000}).toBeTruthy();
    const id=(await reply())!.id;
    await fixture.stop();
    // Legacy walk output at a real generated line, with no forget at that line.
    const db=new DatabaseSync(file);
    try {
      expect(db.prepare("INSERT INTO memory_deny_point SELECT ?,l.lsn,901,l.lsn,'inherit' FROM memory_line_lineage l JOIN memory_thread_no t ON l.thread_no=t.no WHERE t.thread_id=? AND l.message_id=?").run(threadId,threadId,id).changes).toBe(1);
    } finally {db.close();}
    await fixture.restart(old);
    expect(await search("beforechange")).not.toContain("garden trellis");
    await fixture.restart(process.cwd());
    expect(await reply()).toBeTruthy();
    expect(await search("firstchange")).toContain("garden trellis");
    await fixture.stop();
    stepBackToR25(fixture.info.dataDir);
    await fixture.restart(old);
    expect(read("SELECT schema_version v FROM memory_meta")!.v).toBe(15);
    expect(await search("afterstepback")).toContain("garden trellis");
    await fixture.restart(old);
    await send("Remember the poppy border.");
    await expect.poll(async()=> (await lines()).some(m=>m.role==="bot" && m.text==="amber orchard ladder"),{timeout:30000}).toBe(true);
    const prompt=(await lines()).find(m=>m.text==="Remember the poppy border.")!;
    const source="message:"+threadId+":"+prompt.id;
    await expect.poll(()=>!!read("SELECT 1 FROM memory_sources WHERE id=?",source),{timeout:30000}).toBe(true);
    await call("/api/memory/action",{action:"forget",kind:"source",id:source});
    await fixture.restart(process.cwd());
    expect(read("SELECT schema_version v FROM memory_meta")!.v).toBe(16);
    expect(read("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=?",source)).toBeTruthy();
    expect(await search("afterupgrade")).toContain("garden trellis");
    expect(read("SELECT count(*) n FROM memory_deny_point WHERE revoke_id=-2 AND thread_id=?",threadId)!.n).toBe(1);
  } finally {await fixture.close();}
},240000);
