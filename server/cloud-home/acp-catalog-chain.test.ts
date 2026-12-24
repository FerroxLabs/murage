import { expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync, mkdtempSync, unlinkSync } from "node:fs";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { launchVerificationServer } from "../../scripts/control-murage.ts";
import { readMcpCatalog } from "../mcp-listed.ts";
import { REQUIRED_CONTROLS } from "../drivers/acp/opencode-tool-budget.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { spawnBoundProxy } from "../testing/bound-proxy-fixture.ts";

// The catalog computer-proxy serves, asked of the proxy itself (MAIN-RULING :36156 (2)).
const servedComputerTools = async (): Promise<any[]> => {
  const proxy = await spawnBoundProxy("computer", process.execPath, [SPAWNED_PROXIES.computer], { env: { ...process.env, MURAGEBOX_BOX_ID: "box-fixture" } });
  try {
    let out = "";
    const listed = new Promise<any[]>(resolve => proxy.stdout.on("data", chunk => {
      out += chunk;
      const frame = out.split("\n").filter(Boolean).map(line => JSON.parse(line)).find(f => f.id === 2);
      if (frame) resolve(frame.result.tools);
    }));
    proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    return await listed;
  } finally { proxy.kill(); }
};

// T34: no marker, namespace, publication URL or publication env is supplied here.
// The only substituted services are the ACP engine and its loopback upstreams (the agents relay and the box provider).
// The computer is the box mount a Cloud turn gets (index.ts integrations.computer kind box), never the VPS relay the
// mount admission refuses (mcp-mounts.ts vpsRelayMcp; MAIN-RULING :36156).
const chainTest = async (recover: boolean) => {
  const root = mkdtempSync(join(tmpdir(), "c11-chain-"));
  const log = join(root, "engine.jsonl"), proxiesLog = join(root, "proxies.jsonl"), releaseAll = join(root, "release-all");
  const sessionRelease = join(root, "session-release"), finish = join(root, "finish"), loadRelease = join(root, "load-release"), relist = join(root, "relist");
  const serverModule = (path: string) => new URL(`../${path}`, import.meta.url).href;
  const engine = fileURLToPath(new URL("../testing/c11-chain-engine.mjs", import.meta.url));
  const names = REQUIRED_CONTROLS.filter(name => name !== "project_propose");
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    process.env.NODE_ENV='test';globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;
    const fs=await import('node:fs'),path=await import('node:path');
    const {Server}=await import('node:http');
    // The box provider: one running box under the name box.ts gives this bot's box (boxNameFor), read once the test names the bot.
    const {BOX_API_BASE}=await import(${JSON.stringify(serverModule("box.ts"))});
    const realFetch=globalThis.fetch;
    globalThis.fetch=async function(input,init){
      const url=String(input?.url??input);
      if(!url.startsWith(BOX_API_BASE+'/'))return realFetch.call(this,input,init);
      fs.appendFileSync(${JSON.stringify(join(root, "box.jsonl"))},JSON.stringify({method:init?.method??'GET',url})+'\\n');
      const botId=fs.readFileSync(${JSON.stringify(join(root, "bot-id"))},'utf8');
      const hash=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(botId))).toString('hex').slice(0,6);
      const box={id:'box-fixture',name:\`muragebox-\${botId.slice(0,8).toLowerCase().replace(/[^a-z0-9]/g,'')}-\${hash}\`,state:'running'};
      const path=url.slice(BOX_API_BASE.length);
      const body=path==='/boxes'?{ok:true,boxes:[box]}:path==='/boxes/box-fixture'?{ok:true,box}:{ok:false};
      return new Response(JSON.stringify(body),{status:body.ok?200:404,headers:{'content-type':'application/json'}});
    };
    // R-SPAWN (DESIGN-T34-RELAY-1026 section 2): the env of every proxy the relay starts, read where procs.ts spawns it. Five fields only.
    const childProcess=(await import('node:child_process')).default,{syncBuiltinESMExports}=await import('node:module');
    const realSpawn=childProcess.spawn;
    childProcess.spawn=function(command,args,options){
      const env=options?.env;
      if(env?.MURAGE_RELEASE_INSTANCE)fs.appendFileSync(${JSON.stringify(proxiesLog)},JSON.stringify({args,instance:env.MURAGE_RELEASE_INSTANCE,marker:env.MURAGE_MCP_LISTED_FILE,endpoint:env.MURAGE_MCP_LISTED_URL,token:env.MURAGE_MCP_TOKEN??env.MURAGE_CONTROL_TOKEN})+'\\n',{mode:0o600});
      return realSpawn.apply(this,arguments);
    };
    syncBuiltinESMExports();
    const proxies=()=>fs.existsSync(${JSON.stringify(proxiesLog)})?fs.readFileSync(${JSON.stringify(proxiesLog)},'utf8').trim().split('\\n').filter(Boolean).map(line=>JSON.parse(line)):[];
    const emit=Server.prototype.emit;
    Server.prototype.emit=function(event,...args){
      const [req,res,head]=args;
      // R-DOOR: a tools/list answer is held at the release door, before the proxy may envelope it; the catalog is captured on arrival.
      if(event==='request'&&req.method==='POST'&&req.url==='/api/internal/turn-release/v1/verdict'){
        const arrival=new Map(proxies().filter(p=>p.marker).map(p=>{let catalog=null;try{catalog=JSON.parse(fs.readFileSync(p.marker,'utf8'));}catch{}return [p.marker,catalog];}));
        const end=res.end;
        res.end=function(...parts){
          const body=typeof parts[0]==='string'||Buffer.isBuffer(parts[0])?String(parts[0]):'';
          let instanceId;try{instanceId=JSON.parse(body).instanceId;}catch{}
          const row=body.includes(${JSON.stringify('\\"tools\\":[')})&&proxies().find(p=>p.instance===instanceId&&p.marker);
          if(!row)return end.apply(this,parts);
          const gate=path.join(${JSON.stringify(root)},path.basename(row.marker));
          fs.writeFileSync(gate+'.held',JSON.stringify({catalog:arrival.get(row.marker)??null}));
          const timer=setInterval(()=>{if(fs.existsSync(gate+'.release')||fs.existsSync(${JSON.stringify(releaseAll)})){clearInterval(timer);end.apply(this,parts);}},5);
          return this;
        };
      }
      // C-1: the first publication a legitimate proxy makes is refused (the stand-in for a 403 at the harness).
      if(${recover}&&event==='request'&&req.method==='POST'&&req.url.startsWith('/api/internal/mcp-catalog/')&&!globalThis.__c11Refused){globalThis.__c11Refused=req.url;fs.writeFileSync(${JSON.stringify(join(root, 'refused.txt'))},req.url);req.resume();res.statusCode=403;res.end();return true;}
      if(event==='request'&&req.url.startsWith('/api/internal/mcp-remote/')){
        let raw='';req.on('data',part=>raw+=part);req.on('end',()=>{const frame=JSON.parse(raw);res.setHeader('content-type','application/json');res.end(JSON.stringify({jsonrpc:'2.0',id:frame.id,result:frame.method==='initialize'?{capabilities:{tools:{}}}:{tools:${JSON.stringify(names.map(name => ({ name, inputSchema: { type: "object" } })))}}}));});return true;
      }
      return emit.call(this,event,...args);
    };
    const {createAcpDriver}=await import(${JSON.stringify(serverModule("drivers/acp/core.ts"))});
    const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(serverModule("drivers/builtIn.ts"))});
    const {SPAWNED_PROXIES}=await import(${JSON.stringify(serverModule("proxy-paths.ts"))});
    const {ToolLimitStore}=await import(${JSON.stringify(serverModule("drivers/acp/opencode-tool-budget.ts"))});
    const {applyOpenCodeTurnPermission,applyToolCatalogDenies}=await import(${JSON.stringify(serverModule("drivers/acp/opencode-go.ts"))});
    const {NATIVE_DIR}=await import(${JSON.stringify(serverModule("config.ts"))});
    await new ToolLimitStore(path.join(NATIVE_DIR,'opencode-tool-limits.json')).learn('a'.repeat(64),100,'mock');
    const driver=createAcpDriver({driverKind:'opencodeGo',displayName:'Offline OpenCode',models:{default:'mock',options:[]},defaultCli:process.execPath,nativeSource:'c11.chain',loginNote:'unused',spawnArgs:()=>[${JSON.stringify(engine)}],pickAuthMethod:()=>null,authFailure:'continue',isAuthenticated:()=>true,fluxReach:()=>"elsewhere",mcpListedWait:true,toolBudget:{routeKey:()=> 'a'.repeat(64)},finishTurnEnv:()=>{delete process.env.MURAGE_CLOUD_ROLE;},transformEnv:env=>{
      // The fake engine runs locally; the real driver still builds Cloud descriptors.
      delete env.MURAGE_CLOUD_TURN_ENGINE;
      Object.assign(env,{HOME:process.env.MURAGE_DATA_DIR,TMPDIR:process.env.TMPDIR,C11_LOG:${JSON.stringify(log)},${recover ? `C11_RELIST:${JSON.stringify(relist)},` : ""}C11_RELEASE_SESSION:${JSON.stringify(sessionRelease)},C11_RELEASE_LOAD:${JSON.stringify(loadRelease)},C11_FINISH:${JSON.stringify(finish)},OPENCODE_CONFIG_CONTENT:'{}'});
      applyOpenCodeTurnPermission(env);applyToolCatalogDenies(env,[['computer_*','deny']]);
    }});
    const create=driver.create;driver.create=async function(input){
      const instance=await create.call(this,input),send=instance.adapter.sendTurn.bind(instance.adapter);
      instance.adapter.onEvent(event=>fs.appendFileSync(${JSON.stringify(join(root, 'events.jsonl'))},JSON.stringify(event)+'\\n'));
      instance.adapter.sendTurn=async turn=>{
        const own=turn.integrations.agents.env;
        const env={MURAGE_HARNESS_URL:own.MURAGE_HARNESS_URL,MURAGE_MCP_TOKEN:own.MURAGE_COMMS_TOKEN};
        const previous=process.env.MURAGE_CLOUD_ROLE;process.env.MURAGE_CLOUD_ROLE='home';
        try{return await send({...turn,cwd:process.env.MURAGE_DATA_DIR,integrations:{agents:{command:process.execPath,args:[SPAWNED_PROXIES.remoteMcp,'--server','fixture'],env},computer:turn.integrations.computer}});}
        catch(error){fs.writeFileSync(${JSON.stringify(join(root, 'error.txt'))},String(error.stack));throw error;}finally{if(previous===undefined)delete process.env.MURAGE_CLOUD_ROLE;else process.env.MURAGE_CLOUD_ROLE=previous;}
      };return instance;
    };
    BUILT_IN_DRIVERS.splice(BUILT_IN_DRIVERS.findIndex(d=>d.driverKind==='opencodeGo'),1,driver);
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json'),cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.chain={driver:'opencodeGo',displayName:'Offline chain',config:{cli:process.execPath}};cfg.box={...cfg.box,token:'box-fixture-key'};fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  console.info("T34 isolated fixture", fixture.info);
  const proxies = (): any[] => existsSync(proxiesLog) ? readFileSync(proxiesLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  // Each proxy row is named by the script the relay starts (the launches passed in sendTurn above and the box mount's computer proxy).
  const proxyName = (row: any) => row.args?.includes(SPAWNED_PROXIES.remoteMcp) ? "agents" : row.args?.includes(SPAWNED_PROXIES.computer) ? "computer" : String(row.args);
  const rows = (): any[] => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  let nativePath: string | undefined;
  try {
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    const api = async (method: string, path: string, body: unknown) => {
      const res = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret }, body: JSON.stringify(body) });
      expect(res.ok).toBe(true); return res.json() as Promise<any>;
    };
    const { bot } = await api("POST", "/api/bots", { name: "T34 chain", modelSelection: { instanceId: "chain", model: "mock" } });
    nativePath = join(fixture.info.dataDir, "native", `${bot.threadId}.ndjson`);
    writeFileSync(join(root, "bot-id"), bot.id);
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", browser: false, composio: false });
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Exercise the offline chain" });
    await expect.poll(() => rows().find(row => row.msg?.method === "session/new"), { timeout: 15000 }).toBeDefined();
    const request = rows().find(row => row.msg?.method === "session/new").msg;
    const descriptors = request.params.mcpServers;
    expect(descriptors.map((d: any) => d.name)).toEqual(["agents", "computer"]);
    await expect.poll(() => rows().filter(row => row.event === "launch").map(row => row.descriptor)).toEqual(descriptors);
    // DESIGN-T34-RELAY-1026 row 3: each engine descriptor name has exactly one proxy started by the server (R-SPAWN).
    await expect.poll(() => proxies().map(proxyName).sort(), { timeout: 15000 }).toEqual(descriptors.map((d: any) => d.name).sort());
    const publications = descriptors.map((descriptor: any) => {
      const proxy = proxies().find(row => proxyName(row) === descriptor.name);
      expect(String(proxy?.endpoint ?? "")).toMatch(new RegExp(`^${fixture.info.url}/api/internal/mcp-catalog/`));
      expect(String(proxy?.marker ?? "")).toContain(fixture.info.dataDir);
      return { descriptor, token: proxy.token as string, marker: proxy.marker as string, endpoint: proxy.endpoint as string };
    });
    expect(new Set(publications.map((p: any) => p.endpoint)).size).toBe(2);
    for (const { descriptor, token, marker, endpoint } of (recover ? [] : publications)) {
      await expect.poll(() => existsSync(join(root, basename(marker) + ".held")), { timeout: 15000 }).toBe(true);
      await expect.poll(() => readMcpCatalog(marker)?.complete).toBe(false);
      const dirty = readMcpCatalog(marker)!;
      // Capture at the write attempt, so a late dirty publication while held cannot pass.
      const atWrite = JSON.parse(readFileSync(join(root, basename(marker) + ".held"), "utf8")).catalog;
      expect(atWrite).toEqual(dirty);
      expect(atWrite.complete).toBe(false);
      expect(rows().filter(row => row.event === "forward" && row.name === descriptor.name && row.frame.id === 2)).toHaveLength(0);
      const post = (token: string, doc: unknown) => fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(doc) });
      // Row 10 (MAIN-RULING :36398, Q1 option A): a malformed token (10a) and a well-formed token never issued to a turn (10b) both get the
      // uniform refusal, 409 (server/index.ts:37404-37411), before any publication; the stored catalog stays as it was and no prompt goes.
      expect((await post("wrong-token", { ...dirty, revision: dirty.revision + 1 })).status).toBe(409);
      expect(readMcpCatalog(marker)).toEqual(dirty);
      expect(rows().filter(row => row.msg?.method === "session/prompt")).toHaveLength(0);
      expect((await post(Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex"), { ...dirty, revision: dirty.revision + 1 })).status).toBe(409);
      expect(readMcpCatalog(marker)).toEqual(dirty);
      expect(rows().filter(row => row.msg?.method === "session/prompt")).toHaveLength(0);
      expect((await post(token, { ...dirty, processGeneration: "wrong-namespace", revision: dirty.revision + 1 })).status).toBe(403);
      expect(readMcpCatalog(marker)).toEqual(dirty);
      expect(rows().filter(row => row.msg?.method === "session/prompt")).toHaveLength(0);
      writeFileSync(join(root, basename(marker) + ".release"), "");
      await expect.poll(() => readMcpCatalog(marker)?.complete).toBe(true);
      await expect.poll(() => rows().filter(row => row.event === "forward" && row.name === descriptor.name && row.frame.id === 2).length).toBe(1);
      const forwarded = rows().find(row => row.event === "forward" && row.name === descriptor.name && row.frame.id === 2).frame;
      expect(readMcpCatalog(marker)?.tools).toEqual(forwarded.result.tools.map((tool: any) => tool.name));
      expect(readMcpCatalog(marker)?.processGeneration).toBe(dirty.processGeneration);
      expect(readMcpCatalog(marker)!.revision).toBeGreaterThan(dirty.revision);
      // MAIN-RULING :36156 (2): re-pinned to the schema computer-proxy serves (its fixed catalog); the upstream anyOf normaliser is
      // pinned where a real bridge runs (vps-relay-catalog.test.ts, mcp-bridge.test.ts).
      if (descriptor.name === "computer") expect(forwarded.result.tools[0].inputSchema).toEqual((await servedComputerTools())[0].inputSchema);
    }
    if (recover) {
      // The legitimate publication of exactly one mount was refused: its first list got the error frame, and its catalog is not complete.
      await expect.poll(() => existsSync(join(root, "refused.txt")), { timeout: 15000 }).toBe(true);
      const refusedKey = readFileSync(join(root, "refused.txt"), "utf8").split("/").at(-1)!;
      const failed = publications.find((p: any) => p.endpoint.endsWith(refusedKey))!;
      expect(failed).toBeDefined();
      for (const { marker } of publications) writeFileSync(join(root, basename(marker) + ".release"), "");
      await expect.poll(() => rows().filter(row => row.event === "forward" && row.name === failed.descriptor.name && row.frame.id === 2).length, { timeout: 15000 }).toBe(1);
      expect(rows().find(row => row.event === "forward" && row.name === failed.descriptor.name && row.frame.id === 2).frame).toMatchObject({ error: { code: -32000 } });
      expect(readMcpCatalog(failed.marker)?.complete).not.toBe(true);
      // A later list on every mount recovers it: the refused mount's catalog certifies from its own forwarded tools.
      writeFileSync(relist, "");
      for (const { descriptor, marker } of publications) {
        await expect.poll(() => rows().filter(row => row.event === "forward" && row.name === descriptor.name && row.frame.id === 3 && row.frame.result).length, { timeout: 15000 }).toBe(1);
        const later = rows().find(row => row.event === "forward" && row.name === descriptor.name && row.frame.id === 3).frame;
        await expect.poll(() => readMcpCatalog(marker)?.complete, { timeout: 15000 }).toBe(true);
        expect(readMcpCatalog(marker)?.tools).toEqual(later.result.tools.map((tool: any) => tool.name));
      }
    }
    writeFileSync(sessionRelease, "");
    // A known budget must now read the published required controls before prompting.
    await expect.poll(() => rows().filter(row => row.msg?.method === "session/prompt").length, { timeout: 15000 }).toBe(1);
    const native = readFileSync(join(fixture.info.dataDir, "native", `${bot.threadId}.ndjson`), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const budget = native.find(row => row.msg?.type === "opencode_tool_budget" && row.msg.stage === "pre-prompt")?.msg;
    const agentPublication = publications.find((p: any) => p.descriptor.name === "agents")!;
    const computerPublication = publications.find((p: any) => p.descriptor.name === "computer")!;
    expect(budget).toMatchObject({ outcome: "applied", limit: 100, unknownDropped: 0,
      kept: readMcpCatalog(agentPublication.marker)!.tools!.length,
      hidden: readMcpCatalog(computerPublication.marker)!.tools!.length,
      processGeneration: readMcpCatalog(agentPublication.marker)!.processGeneration });
    if (!recover) expect(rows().filter(row => row.msg?.method === "session/load")).toHaveLength(0);
    for (const { descriptor } of publications) expect(rows().filter(row => row.event === "forward" && row.name === descriptor.name && row.frame.id === 2)).toHaveLength(1);
    const chainProof = { fixture: fixture.info, sessionMethod: request.method,
      catalogs: publications.map((p: any) => ({ name: p.descriptor.name, destination: p.endpoint, marker: p.marker, catalog: readMcpCatalog(p.marker) })), budget };
    writeFileSync(join(root, "proof.json"), JSON.stringify(chainProof, null, 2));
    if (recover) {
      // The resumed turn: this bot holds a computer, so its engine is never pooled and the second turn opens by session/load.
      writeFileSync(finish, "");
      await expect.poll(() => existsSync(join(root, "events.jsonl")) && readFileSync(join(root, "events.jsonl"), "utf8").includes('"turn.completed"'), { timeout: 15000 }).toBe(true);
      // MAIN RULING: the resumed prompt must remain live while its catalogs are checked.
      // The first turn consumed this gate; leaving it open lets the second turn finish and remove its markers before the assertions.
      unlinkSync(finish);
      const launchesBefore = rows().filter(row => row.event === "launch").length, spawnsBefore = proxies().length;
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Resume the offline chain" });
      await expect.poll(() => rows().find(row => row.msg?.method === "session/load"), { timeout: 15000 }).toBeDefined();
      const load = rows().find(row => row.msg?.method === "session/load").msg;
      expect(load.params.sessionId).toBe("offline-session");
      expect(load.params.mcpServers.map((d: any) => d.name)).toEqual(["agents", "computer"]);
      await expect.poll(() => rows().filter(row => row.event === "launch").length, { timeout: 15000 }).toBe(launchesBefore + 2);
      const loaded = rows().filter(row => row.event === "launch").slice(launchesBefore);
      expect(loaded.map((row: any) => row.descriptor)).toEqual(load.params.mcpServers);
      // The resumed turn's two fresh proxies, by R-SPAWN rows appended after the second POST.
      await expect.poll(() => proxies().length, { timeout: 15000 }).toBe(spawnsBefore + 2);
      const resumed = proxies().slice(spawnsBefore).map(row => ({ name: proxyName(row), marker: row.marker as string }));
      for (const { marker } of resumed) writeFileSync(join(root, basename(marker) + ".release"), "");
      for (const { name, marker } of resumed) {
        await expect.poll(() => readMcpCatalog(marker)?.complete, { timeout: 15000 }).toBe(true);
        const forwardedLater = rows().filter(row => row.event === "forward" && row.name === name && row.frame.result?.tools).map(row => row.frame.result.tools.map((tool: any) => tool.name));
        expect(forwardedLater.some(names => JSON.stringify(names) === JSON.stringify(readMcpCatalog(marker)?.tools))).toBe(true);
      }
      // The resumed engine answers session/load only after its mounts have listed (as the first turn's does), so the budget reads
      // complete catalogs before the second prompt: no restart, one prompt on the loaded session, budget verified from the resumed mounts.
      writeFileSync(loadRelease, "");
      await expect.poll(() => rows().filter(row => row.msg?.method === "session/prompt").length, { timeout: 15000 }).toBe(2);
      expect(rows().filter(row => row.event === "launch").length).toBe(launchesBefore + 2);
      expect(rows().filter(row => row.msg?.method === "session/load")).toHaveLength(1);
      const budgets = readFileSync(join(fixture.info.dataDir, "native", `${bot.threadId}.ndjson`), "utf8").trim().split("\n").map(line => JSON.parse(line))
        .filter(row => row.msg?.type === "opencode_tool_budget" && row.msg.stage === "pre-prompt").map(row => row.msg);
      const resumedAgents = resumed.find((m: any) => m.name === "agents")!, resumedComputer = resumed.find((m: any) => m.name === "computer")!;
      expect(budgets.at(-1)).toMatchObject({ outcome: "applied", unknownDropped: 0,
        kept: readMcpCatalog(resumedAgents.marker)!.tools!.length, hidden: readMcpCatalog(resumedComputer.marker)!.tools!.length,
        processGeneration: readMcpCatalog(resumedAgents.marker)!.processGeneration });
    }
    await api("POST", `/api/bots/${bot.id}/interrupt`, {});
  } catch (error) {
    const tail = (file: string | undefined) => file && existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").slice(-50) : [];
    const native = tail(nativePath).flatMap(line => { try { const row = JSON.parse(line); return row.msg?.type === "opencode_tool_budget" ? [row.msg] : []; } catch { return []; } });
    console.error("catalog-chain diagnostic", JSON.stringify({ native, server: tail(fixture.info.logPath),
      engine: rows().slice(-25).map(row => ({ event: row.event, name: row.name, method: row.msg?.method, id: row.msg?.id,
        result: row.frame?.result ? Object.keys(row.frame.result) : undefined, error: row.frame?.error })) }));
    throw error;
  } finally {
    writeFileSync(sessionRelease, ""); writeFileSync(finish, ""); writeFileSync(releaseAll, "");
    await fixture.close();
  }
};
it("T34 fresh ACP session carries Cloud catalogs through authenticated proxy flush to the owning budget", () => chainTest(false), 60000);
it("C-1 a refused publication from the real proxy: a later list recovers the catalog, and the resumed turn loads the session with fresh descriptors whose catalogs certify", () => chainTest(true), 120000);

