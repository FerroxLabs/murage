import { join } from "node:path";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { pairDeviceDigest, stepPurpose } from "./cloud-request-auth.ts";
import { DatabaseSync } from "node:sqlite";
import type { CloudScope } from "./cloud-sessions.ts";
import { cloudHomeCopy } from "./cloud-home/copy.ts";
import { TERMS_VERSION } from "../shared/terms.ts";
import { SETUP_STEPS, emptySetupState } from "../shared/setup.ts";
import { DAY_WATCH_OFFER_ID } from "../shared/day-watch-offer.ts";
const origin="https://home.example.test",secret="fixture-bootstrap-secret-32-characters"; // secret-scan: fixture
// The fixture control plane's signing key, so this test can sign the CP's pair-hold proof (one added device per completed 72-hour hold).
const cpKey=generateKeyPairSync("ec",{namedCurve:"prime256v1"}),cpKeyPem=cpKey.privateKey.export({type:"pkcs8",format:"pem"}).toString();
function pairHoldProof(holdId:string,overrides:Record<string,unknown>={}) {
 const now=Date.now(),payload=Buffer.from(JSON.stringify({type:"murage-recovery-v1",homeId:"fixture-home",generation:1,holdId,action:"pair",holdStartedAt:now-73*3_600_000,holdCompletedAt:now-60_000,cancelState:"not_canceled",issuedAt:now,expiresAt:now+300_000,...overrides})).toString("base64url");
 return {algorithm:"ES256",payload,signature:sign("sha256",Buffer.from(payload),{key:cpKey.privateKey,dsaEncoding:"ieee-p1363"}).toString("base64url")};
}
const holdId=()=>"hold-"+randomUUID();
let fixture:VerificationServer,environmentId:string;
const keys=()=>{const key=generateKeyPairSync("ed25519"),factor=generateKeyPairSync("ed25519");return {key,factor};};
type Device=ReturnType<typeof keys> & {deviceId:string;accessToken:string;cookie?:string};
let owner:Device,phone:Device,browser:Device,chatBrowser:Device;
async function api(method:string,path:string,body?:unknown,device?:Device,extra:Record<string,string>={}) {
 const encoded=body===undefined?undefined:Buffer.isBuffer(body)?body:Buffer.from(JSON.stringify(body));
 return new Promise<{status:number;body:any;cookie:string|null;connection?:string}>((resolve,reject)=>{
  const req=request(fixture.info.url+path,{method,headers:{host:"home.example.test",origin,"content-type":"application/json",...(encoded===undefined?{}:{"content-length":String(encoded.length)}),...(device?.cookie?{cookie:device.cookie}:device?{authorization:`Bearer ${device.accessToken}`} : {}),...extra}},res=>{
   const chunks:Buffer[]=[];res.on("data",c=>chunks.push(c));res.on("end",()=>{try {resolve({status:res.statusCode!,body:JSON.parse(Buffer.concat(chunks).toString()),cookie:res.headers["set-cookie"]?.[0] ?? null,connection:res.headers.connection});}catch(error){reject(error);}});
  });req.on("error",reject);req.end(encoded);
 });
}
async function step(device:Device,method:string,path:string,body:unknown) {
 const purpose=stepPurpose(method,path,body),r=await api("POST","/api/cloud/challenge",{deviceId:device.deviceId,purpose},device),at=Date.now();
 expect(r.status).toBe(200);
 const signature=sign(null,Buffer.from(`murage:${environmentId}:${device.deviceId}:${purpose}:${r.body.challenge}:${at}`),device.factor.privateKey).toString("base64url");
 return Buffer.from(JSON.stringify({challenge:r.body.challenge,at,signature})).toString("base64url");
}
async function pair(scope:CloudScope,approver?:Device):Promise<Device> {
 const pairKeys=keys(),hold=holdId(),device={scope,publicKey:pairKeys.key.publicKey.export({type:"spki",format:"pem"}).toString(),assertionKey:pairKeys.factor.publicKey.export({type:"spki",format:"pem"}).toString()};
 const body={account:"fixture-owner",...device,timestamp:Date.now()/1000,nonce:randomUUID(),...(approver?{pairHoldId:hold,pairHoldProof:pairHoldProof(hold,{deviceKeyDigest:pairDeviceDigest(device)})}:{})};
 const headers:Record<string,string>={"x-murage-signature":createHmac("sha256",secret).update(JSON.stringify(body)).digest("hex")};
 if(approver)headers["x-murage-step-up"]=await step(approver,"POST","/api/cloud/pairing",body);
 const minted=await api("POST","/api/cloud/pairing",body,approver,headers);expect(minted.status).toBe(200);
 const message=Buffer.from(`murage-pair:${environmentId}:${minted.body.code}:fixture-owner`);
 const redeemed=await api("POST","/api/cloud/pair",{code:minted.body.code,account:"fixture-owner",signature:sign(null,message,pairKeys.key.privateKey).toString("base64url"),assertionSignature:sign(null,message,pairKeys.factor.privateKey).toString("base64url")});expect(redeemed.status).toBe(200);
 if(scope==="browser") {expect(redeemed.body.accessToken).toBeUndefined();expect(redeemed.cookie).toContain("Secure; HttpOnly; SameSite=Strict");}
 return {...pairKeys,...redeemed.body,cookie:redeemed.cookie?.split(";")[0]};
}
// A browser is enrolled only by the door now: a CP-signed v2 ticket bound to the browser's session key, and a proof by that key.
// `proof:"email"` is the CP-signed claim that this sign-in carried an emailed code: it is what earns the remembered-owner factor. Without it the door enrols a chat-only browser.
async function enterBrowser(codeProof?:"email"):Promise<Device> {
 const key=generateKeyPairSync("ec",{namedCurve:"prime256v1"}),factor=generateKeyPairSync("ec",{namedCurve:"prime256v1"}),now=Date.now();
 const bind=createHash("sha256").update(key.publicKey.export({type:"spki",format:"der"})).digest("hex");
 const payload=Buffer.from(JSON.stringify({type:"murage-door-v2",homeId:"fixture-home",generation:1,publicOrigin:origin,account:"fixture-owner",nonce:randomBytes(16).toString("base64url"),stepUpAt:now-1000,issuedAt:now-500,expiresAt:now+59_000,bind,kind:"browser",...(codeProof?{proof:codeProof}:{})})).toString("base64url");
 const ticket=`${payload}.${sign("sha256",Buffer.from(payload),{key:cpKey.privateKey,dsaEncoding:"ieee-p1363"}).toString("base64url")}`;
 const proof=sign("sha256",Buffer.from(`murage-door-v2:${ticket}`),{key:key.privateKey,dsaEncoding:"ieee-p1363"}).toString("base64url");
 const assertionProof=sign("sha256",Buffer.from(`murage-door-v2-assertion:${ticket}`),{key:factor.privateKey,dsaEncoding:"ieee-p1363"}).toString("base64url");
 const entered=await api("POST","/api/cloud/enter",{ticket,device:{deviceId:null,publicKey:key.publicKey.export({type:"spki",format:"pem"}).toString(),assertionKey:factor.publicKey.export({type:"spki",format:"pem"}).toString(),proof,assertionProof}});
 expect(entered.status).toBe(200);expect(entered.body.accessToken).toBeUndefined();expect(entered.cookie).toContain("Secure; HttpOnly; SameSite=Strict");
 return {key,factor,...entered.body,cookie:entered.cookie?.split(";")[0]} as unknown as Device;
}
let broker: ReturnType<typeof createServer> | undefined;
beforeAll(async () => {
  broker = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/health")) return void res.end(JSON.stringify({ ready: true }));
    if (req.url?.endsWith("/v1/connectors/connected")) {
      return void res.end(JSON.stringify({ complete: true, services: {
        gmail: { connected: true, status: "ACTIVE", accounts: [{ id: "fixture-account", alias: "Fixture", status: "ACTIVE" }] },
      } }));
    }
    res.statusCode = 404;
    res.end("{}");
  }).listen(0, "127.0.0.1");
  await once(broker, "listening");
  const { port } = broker.address() as { port: number };
  const state = emptySetupState(Date.now() - 86_400_000);
  for (const step of SETUP_STEPS) state.steps[step] = { done: false, skipped: true, at: state.startedAt };
  fixture = await launchVerificationServer({}, undefined, {
    cloud: { publicOrigin: origin, bootstrapSecret: secret },
    seedFiles: { "setup.json": JSON.stringify(state) },
    instrumentationSource: `
      const path = await import("node:path"), url = await import("node:url");
      const { updateServerCredentials } = await import(${JSON.stringify(new URL("./cloud-home/server-secrets.ts", import.meta.url).href)});
      updateServerCredentials({ modelProviderConnections: JSON.stringify([{id:"fixture-account", preset:"mistral", label:"Private studio", enabled:false, key:"fixture-only", revision:"first"}]) });
      const control = await import(url.pathToFileURL(path.join(process.cwd(), "server/cloud-home/control-state-verification.fixture.mjs")).href);
      control.installVerificationControl(${JSON.stringify(origin)}, ${JSON.stringify(cpKeyPem)});
      const composio = await import(${JSON.stringify(new URL("./composio.ts", import.meta.url).href)});
      const brokerUrl = "http://127.0.0.1:${port}/composio";
      composio.setFluxBrokerAccess({ url: brokerUrl, token: "c".repeat(64) }, brokerUrl);
    `,
    env: { MURAGE_COMPANION_TOKEN: "c".repeat(64) }, readyTimeoutMs: 60_000,
  });
  const admission = "murage:connected-apps-admission-";
  const generation = "fixture";
  fixture.child.on("message", (message: { type?: string; requestId?: string; url?: string; status?: number }) => {
    const { type, requestId, url, status } = message;
    if (type === admission + "request" && url?.startsWith(`http://127.0.0.1:${port}/composio/`)) {
      fixture.child.send({ type: admission + "permit", requestId, generation });
    } else if (type === admission + "receipt") {
      fixture.child.send({ type: admission + "result", requestId, generation, status, outcome: "completed", attempted: true });
    }
  });
  fixture.child.send({ type: admission + "generation", generation });
  environmentId = (await api("GET", "/.well-known/murage/environment")).body.environmentId;
  owner = await pair("owner-desktop");
  phone = await pair("owner-phone", owner);
  browser = await enterBrowser("email");
  chatBrowser = await enterBrowser();
}, 90_000);
afterAll(async () => {
  try { await fixture?.close(); }
  finally { if (broker) await new Promise<void>(resolve => broker!.close(() => resolve())); }
});

it("H68 a remembered Cloud owner can settle a day-watch offer and a chat-only browser cannot", async () => {
  const post = "/api/routines/day-watch";
  expect((await api("POST", "/api/setup/backup", { choice: "off" }, owner)).status).toBe(200);
  expect((await api("GET", "/api/setup", undefined, owner)).body.complete).toBe(true);
  await expect.poll(async () => {
    const connected = await api("GET", "/api/connectors/connected?force=1", undefined, owner);
    return connected.body.known;
  }, { timeout: 8_000 }).toBe(true);
  const chief = async () => (await api("GET", "/api/bots", undefined, browser)).body.bots
    .find((bot: { chiefOfStaff: boolean }) => bot.chiefOfStaff);
  const card = async () => (await chief()).messages.find((message: { id: string }) => message.id === DAY_WATCH_OFFER_ID)?.card;
  expect(await card()).toMatchObject({ options: ["Turn on", "Not now"] });
  const threadId = (await chief()).threadId;
  for (const choice of ["turn-on", "not-now"]) {
    expect((await api("POST", post, { threadId, choice }, chatBrowser)).status).toBe(403);
  }
  expect((await api("POST", post, { threadId, choice: "not-now" }, browser)).status).toBe(200);
  expect(await card()).toMatchObject({ answered: "Not now", options: [] });
  expect((await api("POST", post, { threadId, choice: "turn-on" }, browser)).status).toBe(409);
  expect((await api("GET", "/api/routines", undefined, browser)).body.routines).toEqual([]);
}, 15_000);

it("Cloud profile reaches signed browsers and paired devices only on config and event reads", async () => {
  const { openSse } = await import("./testing/sse.ts");
  const streams: Awaited<ReturnType<typeof openSse>>[] = [];
  const readers = [browser, chatBrowser, phone, owner];
  const headers = readers.map((device): Record<string, string> => ({
    origin, ...(device.cookie ? { cookie: device.cookie } : { authorization: `Bearer ${device.accessToken}` }),
  }));
  const proof = { "x-murage-paired-profile": "1" };
  const path = "/api/config";
  const config = await Promise.all(readers.map(device => api("GET", path, undefined, device)));
  const subject = config[0]!.body.profile?.subject;
  const owns = (row: any) => typeof subject === "string" && row.profile?.subject === subject;
  try {
    for (const header of headers) streams.push(await openSse(fixture.info.url + "/api/events", header));
    const hello = await Promise.all(streams.map(stream => stream.until(frame => frame.kind === "hello")));
    const name = "Home profile fixture", body = { profile: { name, subject: randomUUID() } };
    const saved = await api("PATCH", path, body, owner, { ...proof, "x-murage-step-up": await step(owner, "PATCH", path, body) });
    expect(saved.status).toBe(200);
    const changed = (frame: any) => frame.kind === "config" && frame.profile?.name === name;
    const live = await Promise.all(streams.map(stream => stream.until(changed)));
    const replay = await Promise.all(headers.map(async (header, i) => {
      const stream = await openSse(fixture.info.url + "/api/events?since=" + encodeURIComponent(hello[i].cursor), header);
      streams.push(stream);
      return stream.until(changed);
    }));
    const names = (row: any) => row.modelConnections.find((entry: any) => entry.id === "fixture-account")?.label;
    expect([config[3]!.body, config[1]!.body, live[1], replay[1]].map(names)).toStrictEqual(["Private studio", "Mistral", "Mistral", "Mistral"]);
    const operation = "/api/cloud/devices/list";
    const list = { operation, timestamp: Date.now() / 1000, nonce: randomUUID() };
    const control = await api("POST", operation, list, undefined, {
      "x-murage-signature": createHmac("sha256", secret).update(JSON.stringify(list)).digest("hex"),
    });
    expect(control.body.devices.some((device: { id: string }) => device.id === browser.deviceId)).toBe(true);
    const health = await api("GET", "/api/health");
    expect(health.body.role).toBe("home");
    const log = readFileSync(fixture.info.logPath, "utf8");
    const disk = JSON.parse(readFileSync(`${fixture.info.dataDir}/config.json`, "utf8"));
    const denied = await Promise.all([path, "/api/events"].map(url => api("GET", url, undefined, undefined, proof)));
    if (process.platform !== "win32") {
      const { DEMO_HOST_MARKER, DeviceRegistry } = await import("../companion/src/devices.ts");
      const { DATA_DIR } = await import("../companion/src/state.ts");
      const marker = `${DATA_DIR}/${DEMO_HOST_MARKER}`;
      mkdirSync(DATA_DIR, { recursive: true });
      writeFileSync(marker, "demo", { mode: 0o600, flag: "wx" });
      try {
        vi.stubEnv("MURAGE_DEMO_HOST", "1");
        vi.stubEnv("MURAGE_DEMO_PAIRING_CODE", "483920");
        const registry = new DeviceRegistry();
        const demo = registry.redeem("483920", "Demo device");
        if ("error" in demo) throw new Error(demo.error);
        expect(registry.authenticate(demo.token)?.demo).toBe(true);
        for (const url of [path, "/api/events"]) {
          denied.push(await api("GET", url, undefined, undefined, { ...proof, authorization: `Bearer ${demo.token}` }));
        }
      } finally { vi.unstubAllEnvs(); unlinkSync(marker); }
    }
    expect({
      minted: /^[0-9a-f-]{36}$/.test(subject), persisted: owns(disk),
      config: config.map(r => owns(r.body)), live: live.map(owns), replay: replay.map(owns),
      write: saved.body.profile?.subject, denied: denied.map(r => r.status),
      private: typeof subject === "string" && !JSON.stringify([control.body, health.body, log]).includes(subject),
    }).toEqual({
      minted: true, persisted: true, config: readers.map(() => true), live: readers.map(() => true),
      replay: readers.map(() => true), write: undefined, denied: denied.map(() => 403), private: true,
    });
  } finally { streams.forEach(stream => stream.close()); }
}, 30_000);

it.each(["/api/chats", "/api/search?view=chats&q=preview"])("C2 audience at %s admits owner actions and the owner browser, refuses a chat-only browser", async path => {
  for (const extra of [{}, {"x-murage-chats-reader":"c".repeat(64)}] as Record<string,string>[]) {
  for (const device of [owner, phone, browser]) {
    const answer = await api("GET", path, undefined, device, extra);
    expect(answer.status).toBe(200);
    expect(answer.body.gen).toMatchObject({ epoch: expect.any(String), rev: expect.any(Number) });
  }
  for (const device of [chatBrowser]) {
    const answer = await api("GET", path, undefined, device, extra);
    expect(answer.status).toBe(404);
    expect(answer.body.gen).toBeUndefined();
  }
  }
});

it("C2 Cloud audience matrix agrees across both routes, hello, live and replay", async () => {
  const { openSse } = await import("./testing/sse.ts");
  const { bumpChatsGen, readChatsGen } = await import("./thread-summary.ts");
  const passkey = await enterBrowser("email");
  const db = new DatabaseSync(join(fixture.info.dataDir,"messages.db"));
  db.exec("PRAGMA busy_timeout=10000"); // the home's own writers (WAL worker, heartbeats) hold the lock for moments; this side connection waits its turn
  db.prepare("UPDATE cloud_browser_factors SET kind='passkey', expiresAt=NULL WHERE device=?").run(passkey.deviceId);
  const barrierBot=(await api("POST","/api/bots",{name:"Audience barrier"},owner)).body.bot;
  const rows = [[owner,true],[phone,true],[passkey,true],[browser,true],[chatBrowser,false]] as const;
  try {
    for (const extra of [{}, {"x-murage-chats-reader":"c".repeat(64)}] as Record<string,string>[]) for (const [device,admitted] of rows) {
      const headers:Record<string,string> = {...extra,host:"home.example.test",origin,...(device.cookie ? {cookie:device.cookie} : {authorization:`Bearer ${device.accessToken}`})};
      const stream = await openSse(fixture.info.url+"/api/events",headers);
      try {
        const hello = await stream.until(frame=>frame.kind==="hello");
        expect(!!hello.chatsGen).toBe(admitted);
        db.exec("BEGIN"); bumpChatsGen(db); db.exec("COMMIT"); const gen=readChatsGen(db);
        for(const path of ["/api/chats","/api/search?view=chats&q=preview"]) expect((await api("GET",path,undefined,device,extra)).status).toBe(admitted?200:404);
        // The owner answer flushes publication even when this row was refused.
        await api("GET","/api/chats",undefined,owner);
        if(admitted) await stream.until(frame=>frame.kind==="chats.forgot" && frame.gen.rev===gen.rev);
        const barrierName=`Audience barrier ${gen.rev}`;
        await api("PATCH",`/api/bots/${barrierBot.id}`,{name:barrierName},owner);
        await stream.until(frame=>frame.kind==="bot" && frame.bot?.name===barrierName);
        const replay=await openSse(fixture.info.url+"/api/events?since="+encodeURIComponent(hello.cursor),headers);
        try {
          expect((await replay.until(frame=>frame.kind==="hello")).resumed).toBe(true);
          await replay.until(frame=>frame.kind==="bot" && frame.bot?.name===barrierName);
          if(admitted) await replay.until(frame=>frame.kind==="chats.forgot" && frame.gen.rev===gen.rev);
          else { expect(stream.frames.some(frame=>frame.kind==="chats.forgot")).toBe(false); expect(replay.frames.some(frame=>frame.kind==="chats.forgot")).toBe(false); }
        } finally {replay.close();}
      } finally {stream.close();}
    }
  } finally {db.close();await api("DELETE",`/api/bots/${barrierBot.id}`,undefined,owner);}
});

describe("cloud sign-in at the actual HTTP dispatcher",()=>{
 it.each([["PATCH","/api/bots/fixture",{alwaysAllow:[]}],["POST","/api/bots/fixture/always-allow",{allowKey:"Bash(*)"}],["POST","/api/routines/fixture/always-allow",{allowKey:"Bash(*)"}],["POST","/api/teams/import",{team:{members:[{alwaysAllow:["Bash(*)"]}]}}],["POST","/api/packages/import",{action:"commit",agents:[{alwaysAllow:["Bash(*)"]}]}]] as const)("real dispatcher denies home grant writer %s %s",async(method,path,body)=>{
  expect((await api(method,path,body,owner,{"x-murage-step-up":await step(owner,method,path,body)})).status).toBe(403);
 });
 it("owner desktop reaches real administration and write handlers",async()=>{for(const path of ["/api/decisions","/api/team-map","/api/flux-connection"])expect((await api("GET",path,undefined,owner)).status,path).toBe(200);const created=await api("POST","/api/bots",{name:"Cloud fixture"},owner);expect(created.status).toBe(201);expect((await api("PATCH",`/api/bots/${created.body.bot.id}`,{name:"Cloud renamed"},owner)).status).toBe(200);});
 it("a real files skill import reaches its handler only with a fresh body-bound factor",async()=>{
  const path="/api/skills/import",body={kind:"file",files:[{path:"SKILL.md",content:"---\nname: cloud-auth-fixture\ndescription: Synthetic cloud auth verification\n---\n# Fixture\nWrite a greeting."}]};
  expect((await api("POST",path,body,owner)).status).toBe(403);
  const signed={"x-murage-step-up":await step(owner,"POST",path,body)};
  expect((await api("POST",path,body,owner,signed)).status).toBe(201);
  expect((await api("POST",path,body,owner,signed)).status).toBe(403);
 });
 it("an owner-factor browser gets the owner's conversation, companion, Inbox and Settings reads; a bare door browser gets no Inbox; the phone cannot write credentials and the browser reaches the credential routes",async()=>{
  for(const path of ["/api/config","/api/bots","/api/inbox","/api/decisions","/api/about-me","/api/house-rules"])expect((await api("GET",path,undefined,browser)).status,path).toBe(200);
  expect((await api("GET","/api/inbox",undefined,phone)).status).toBe(200);
  // No owner factor: the door browser is chat-level and the Inbox stays unavailable, by status and by body.
  expect(await api("GET","/api/inbox",undefined,chatBrowser)).toMatchObject({status:404,body:{error:"Inbox is unavailable."}});
  expect((await api("POST","/api/provider-connections",{},phone)).status).toBe(403);
  // DESIGN 3.1: an owner browser may keep provider keys without a code, so route policy admits it; the bare path has no handler, hence 404.
  expect((await api("POST","/api/provider-connections",{},browser)).status).toBe(404);
 });
 it("a phone's unsent image upload is shown to the phone but not to a remembered-owner browser",async()=>{
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==","base64");
  const up=await api("POST","/api/attachments",png,phone,{"content-type":"image/png"});expect(up.status).toBe(201);
  const name=String(up.body.path ?? up.body.url ?? "").split("/").pop()!;expect(name).toMatch(/\.png$/);
  const get=(d:Device)=>new Promise<number>((resolve,reject)=>{request(fixture.info.url+`/api/attachments/${name}`,{method:"GET",headers:{host:"home.example.test",origin,...(d.cookie?{cookie:d.cookie}:{authorization:`Bearer ${d.accessToken}`})}},res=>{res.resume();res.on("end",()=>resolve(res.statusCode!));}).on("error",reject).end();});
  expect(await get(phone)).toBe(200);
  expect([403,404]).toContain(await get(browser));
 });
 it("the actual local computer request needs desktop confirmation and is refused to the phone",async()=>{
  const created=await api("POST","/api/bots",{name:"Host authority fixture"},owner);expect(created.status).toBe(201);
  const path=`/api/bots/${created.body.bot.id}`,body={computer:"local"};
  expect((await api("PATCH",path,body,phone)).status).toBe(403);
  expect((await api("PATCH",path,body,phone,{"x-murage-step-up":await step(phone,"PATCH",path,body)})).status).toBe(403);
  expect((await api("PATCH",path,body,owner)).status).toBe(403);
  expect((await api("PATCH",path,body,owner,{"x-murage-step-up":await step(owner,"PATCH",path,body)})).status).toBe(200);
 });
 it("folder decisions read on the owner's desktop and refuse the phone and ask the owner browser for a code, at the real dispatcher (FUIGO-TRUST-V2 S7)",async()=>{
  const folder=encodeURIComponent(fixture.info.dataDir),read=`/api/folder-trust?folder=${folder}`,refused={status:403,body:{error:cloudHomeCopy.phoneCredential}};
  const before=await api("GET",read,undefined,owner);expect(before.status).toBe(200);expect(Array.isArray(before.body.records)).toBe(true);
  expect(await api("GET",read,undefined,phone)).toMatchObject(refused);
  for(const [method,path,body] of [["POST","/api/folder-trust",{bot:"fixture",thread:"fixture"}],["DELETE",`/api/folder-trust?key=${folder}`,{}]] as const){
   expect(await api(method,path,body,phone)).toMatchObject(refused);
   expect(await api(method,path,body,phone,{"x-murage-step-up":await step(phone,method,path,body)})).toMatchObject(refused);
  }
  // The owner's browser reads the list; a Forget or a Trust asks for the emailed code (a code-needed answer, not a hard deny).
  expect((await api("GET",read,undefined,browser)).status).toBe(200);
  for(const [method,path,body] of [["POST","/api/folder-trust",{bot:"fixture",thread:"fixture"}],["DELETE",`/api/folder-trust?key=${folder}`,{}]] as const){
   const noCode=await api(method,path,body,browser);expect(noCode.status).toBe(403);expect(noCode.body).toMatchObject({code:"email_code",label:"folder_trust"});expect(noCode.body.error).not.toBe(cloudHomeCopy.phoneCredential);
  }
  expect((await api("GET",read,undefined,owner)).body.records).toEqual(before.body.records);
 });
 it("bare loopback and forged desktop headers have service authority only",async()=>{expect(await api("GET","/api/health")).toMatchObject({status:200,body:{role:"home"}});expect((await api("GET","/api/decisions",undefined,undefined,{host:"127.0.0.1","x-murage-surface":"desktop","x-murage-surface-secret":"fake"})).status).toBe(403);expect((await api("GET","/api/desktop-secret",undefined,owner)).status).toBe(403);});
 it("blocks CSRF, DNS rebinding and TCP forwarding spoofing",async()=>{expect((await api("POST","/api/bots",{},owner,{origin:"https://attacker.example"})).status).toBe(403);expect((await api("POST","/api/bots",{},owner,{origin:""})).status).toBe(403);expect((await api("GET","/api/health",undefined,owner,{host:"attacker.example","x-forwarded-host":"home.example.test"})).status).toBe(403);});
 it("a paired device's step-up never skips the 72-hour hold: missing, forged, expired, uncompleted, mismatched or reused hold proofs are refused (Astra SELFSERVICE1 #2)",async()=>{
  type Keys={scope:string;publicKey:string;assertionKey:string};
  const newDevice=():Keys=>{const k=keys();return {scope:"owner-desktop",publicKey:k.key.publicKey.export({type:"spki",format:"pem"}).toString(),assertionKey:k.factor.publicKey.export({type:"spki",format:"pem"}).toString()};};
  const attempt=async(extra:(device:Keys)=>Record<string,unknown>,device=newDevice())=>{const body={account:"fixture-owner",...device,timestamp:Date.now()/1000,nonce:randomUUID(),...extra(device)};
   return api("POST","/api/cloud/pairing",body,owner,{"x-murage-signature":createHmac("sha256",secret).update(JSON.stringify(body)).digest("hex"),"x-murage-step-up":await step(owner,"POST","/api/cloud/pairing",body)});};
  const forged=pairHoldProof("hold-forged-0000000000");forged.signature=Buffer.alloc(64,7).toString("base64url");
  const a=holdId(),b=holdId(),bound=(id:string,o:Record<string,unknown>={})=>(d:Keys)=>({pairHoldId:id,pairHoldProof:pairHoldProof(id,{deviceKeyDigest:pairDeviceDigest(d),...o})});
  for(const [name,extra] of [["none",()=>({})],["id only",()=>({pairHoldId:a})],["forged",()=>({pairHoldId:"hold-forged-0000000000",pairHoldProof:forged})],
   ["expired",bound(a,{expiresAt:Date.now()-1,issuedAt:Date.now()-400_000})],["uncompleted",bound(a,{holdCompletedAt:Date.now()-60_000,holdStartedAt:Date.now()-3_600_000})],
   ["other hold",(d:Keys)=>({pairHoldId:a,pairHoldProof:pairHoldProof(b,{deviceKeyDigest:pairDeviceDigest(d)})})],["delete",bound(a,{action:"delete"})],["generation",bound(a,{generation:2})],
   // Astra SELFSERVICE2 #2: the hold names the device it was spent on; a proof without one, or for another device, adds nothing.
   ["no device",()=>({pairHoldId:a,pairHoldProof:pairHoldProof(a)})],["other device",()=>({pairHoldId:a,pairHoldProof:pairHoldProof(a,{deviceKeyDigest:pairDeviceDigest(newDevice())})})]] as const) {
   const r=await attempt(extra as (d:Keys)=>Record<string,unknown>);expect([name,r.status,r.body.error]).toEqual([name,403,cloudHomeCopy.pairHoldRequired]);
  }
  const first=newDevice();
  expect((await attempt(bound(a),first)).status).toBe(200);
  expect((await attempt(bound(a))).body.error).toBe(cloudHomeCopy.pairHoldRequired); // one device per hold
  // Astra SELFSERVICE2 #2: the home's own ledger is rolled back (a restore of its database). The hold still adds no other device.
  const db=new DatabaseSync(`${fixture.info.dataDir}/messages.db`);
  try { db.exec("PRAGMA busy_timeout=10000"); expect(db.prepare("DELETE FROM cloud_recovery WHERE id=?").run(`pair-${a}`).changes).toBe(1); } finally { db.close(); }
  const other=newDevice();
  expect((await attempt(()=>({pairHoldId:a,pairHoldProof:pairHoldProof(a,{deviceKeyDigest:pairDeviceDigest(first)})}),other)).body.error).toBe(cloudHomeCopy.pairHoldRequired);
 });
 it("a session alone cannot satisfy step-up or add a device",async()=>{expect((await api("PATCH","/api/config",{},owner)).body.error).toBe("step-up required");const k=keys(),body={account:"fixture-owner",scope:"owner-desktop",publicKey:k.key.publicKey.export({type:"spki",format:"pem"}).toString(),assertionKey:k.factor.publicKey.export({type:"spki",format:"pem"}).toString(),timestamp:Date.now()/1000,nonce:randomUUID()};expect((await api("POST","/api/cloud/pairing",body,owner,{"x-murage-signature":createHmac("sha256",secret).update(JSON.stringify(body)).digest("hex")})).body.error).toBe("step-up required");});
 it("sets the routine time zone from owner desktop, phone or remembered-owner browser (DESIGN onboarding row), rejects invalid zones without step-up",async()=>{
  expect(await api("PUT","/api/owner/timezone",{timeZone:"Europe/London"},owner)).toMatchObject({status:200,body:{timeZone:"Europe/London"}});
  expect(await api("PUT","/api/owner/timezone",{timeZone:"Asia/Bangkok"},phone)).toMatchObject({status:200,body:{timeZone:"Asia/Bangkok"}});
  expect(await api("PUT","/api/owner/timezone",{timeZone:"UTC"},browser)).toMatchObject({status:200,body:{timeZone:"UTC"}});
  expect((await api("PUT","/api/owner/timezone",{timeZone:"fixture/invalid"},owner)).status).toBe(400);
  expect(JSON.parse(readFileSync(`${fixture.info.dataDir}/owner.json`,"utf8")).owner.timeZone).toBe("UTC");
 });
 it("uses the required paired-device and phone credential refusal copy",async()=>{
  expect((await api("GET","/api/decisions")).body.error).toBe(cloudHomeCopy.pairedDeviceRequired);
  expect((await api("POST","/api/provider-connections",{},phone)).body.error).toBe(cloudHomeCopy.phoneCredential);
 });
 it("applies home origin and scope checks to WebSocket upgrades before refusing unsupported routes",async()=>{
  expect(await api("GET","/api/decisions",undefined,undefined,{connection:"Upgrade",upgrade:"websocket"})).toMatchObject({status:403,connection:"close"});
  expect((await api("GET","/api/health",undefined,owner,{connection:"Upgrade",upgrade:"websocket",host:"attacker.example"})).status).toBe(403);
  expect(await api("GET","/api/health",undefined,owner,{connection:"Upgrade",upgrade:"websocket"})).toMatchObject({status:404,body:{error:cloudHomeCopy.unsupportedUpgrade}});
 });
 it("revocation through HTTP invalidates a live session",async()=>{const path=`/api/cloud/devices/${phone.deviceId}`,body={};expect((await api("DELETE",path,body,owner,{"x-murage-step-up":await step(owner,"DELETE",path,body)})).status).toBe(200);expect((await api("GET","/api/decisions",undefined,phone)).status).toBe(403);});
 it("preserves binary upload streams and existing route body limits",async()=>{
  expect((await api("POST","/api/files?name=cloud-note.txt",Buffer.from("Cloud attachment"),owner,{"content-type":"text/plain"})).status).toBe(201);
  expect(await api("PUT","/api/about-me",{text:"x".repeat(70_000)},owner)).toMatchObject({status:400,body:{error:"The request could not be read. Try saving again."}});
 });
 it("does not log tokens or bootstrap secrets",()=>{const log=readFileSync(fixture.info.logPath,"utf8");for(const credential of [secret,owner.accessToken,phone.accessToken,browser.cookie!])expect(log).not.toContain(credential);});
});

it("C1 rejects mailbox changes from Cloud desktop and browser before decoding the body", async () => {
  for (const device of [owner, browser]) {
    for (const action of ["connect", "password", "read", "disconnect"]) {
      const response = await api("POST", "/api/email/bots/fixture/mailbox/" + action, Buffer.from("{"), device);
      expect([response.status, response.body.code], action).toEqual([403, "computer_only"]);
    }
  }
});


describe("first job on Cloud without an owner name", () => {
  const path = "/api/setup/help";
  const draft = { kind: "Check the workshop" };
  beforeAll(async () => {
    for (const step of ["flow", "chat"]) {
      expect((await api("POST", "/api/setup/reopen", { step }, owner)).status).toBe(200);
    }
    expect((await api("POST", "/api/setup/answer", { step: "chat", answer: "notes" }, owner)).status).toBe(200);
    expect((await api("POST", path, draft, browser)).status).toBe(409);
    // Cloud requires a proof from the fixture control plane, even with desktop terms on disk.
    const now = Date.now();
    const payload = Buffer.from(JSON.stringify({
      type: "murage-terms-v1", homeId: "fixture-home", generation: 1, account: "fixture-owner", homeTermsVersion: TERMS_VERSION,
      documents: { cloudTerms: "cloud-terms-aaaaaaaaaaaa", termsOfService: "terms-of-service-bbbbbbbbbbbb", privacyPolicy: "privacy-policy-cccccccccccc" },
      ageConfirmed: true, acceptedAt: now, source: "checkout", acceptanceId: "fixture", consentId: "fixture",
      screenVersion: "s1", graceUntil: null, issuedAt: now,
    })).toString("base64url");
    const signature = sign("sha256", Buffer.from(payload), { key: cpKey.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    writeFileSync(join(fixture.info.dataDir, "terms-acceptance.json"), JSON.stringify({ accepted: [
      { version: TERMS_VERSION, acceptedAt: new Date(now).toISOString(), source: "checkout", proof: { payload, signature } },
    ] }));
    expect((await api("GET", "/api/terms", undefined, owner)).body.accepted).toBe(true);
  });

  it("on Cloud even the owner cannot scan the home server for desktop exports", async () => {
    const setup = await api("GET", "/api/setup", undefined, owner);
    expect(setup.status).toBe(200);
    expect(setup.body.moveIn).toEqual({grok:0});
    expect((await api("GET", "/api/move-in/found", undefined, owner)).status).toBe(403);
    expect((await api("POST", "/api/move-in/grok", {}, owner)).status).toBe(403);
    const move = "/api/move-in/grok";
    const proof = await step(owner, "POST", move, {});
    expect(await api("POST", move, {}, owner, { "x-murage-step-up": proof })).toMatchObject({
      status: 403, body: { error: "Choose an export file to import." },
    });
  });
  it("a remembered owner can keep a help preference on Cloud without a name", async () => {
    const saved = await api("POST", path, draft, browser);
    expect(saved.status).toBe(200);
    expect(saved.body.kind).toBe(draft.kind);
  });
  it("a chat-only session cannot read the help preference", async () => {
    expect((await api("GET", path, undefined, chatBrowser)).status).toBe(403);
  });
  it("a chat-only session cannot replace the help preference", async () => {
    expect((await api("POST", path, draft, chatBrowser)).status).toBe(403);
  });
  it("the paired desktop can edit the preference but cannot run a job through setup", async () => {
    expect((await api("GET", path, undefined, owner)).body.kind).toBe(draft.kind);
    expect((await api("POST", path, { kind: "" }, owner)).status).toBe(200);
    expect((await api("GET", path, undefined, owner)).body.kind).toBe("");
    expect((await api("POST", path, { action: "run" }, owner)).status).toBe(400);
  });
});
