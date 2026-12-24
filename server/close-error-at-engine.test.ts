// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// CLOSE-ERROR (1.0.25 q1025-closeerror, modelled on MurageCloud ROOM-COMMITTED-AT-CLOSE): a member turn whose submit is at the engine
// when the server's close begins loses its memory capability to the close (internal-capabilities.ts / memory/http-authority.ts). The
// owner must read the close's own line ("stopped: Murage closed while this was running"), never the revoked capability's refusal as an
// engine error ("<bot> could not answer: MEMORY_UNAUTHORIZED"). A 1:1 turn closed the same way never showed it on either lineage, so it
// has no cell here (q1025-closeerror CHECKLIST).
// Real server process, real HTTP routes, a real SIGTERM (the graceful close) and a real second start on the same data folder. The only
// fixture hook holds one engine's submit until the close begins (and lets it go in that same signal delivery); it calls the real method.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const INSTANCE = "closeerr";
const HELD = "closeerrheld"; // each submit is held while the hold file exists (let go at once when the close begins)
let fixture: VerificationServer, headers: Record<string, string>;
const raw = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as any };
};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await raw(method, path, body);
  expect(response.status, JSON.stringify(response.body)).toBeLessThan(300);
  return response.body;
};
const sid = (tag: string) => `closeerr-${tag}`.padEnd(24, "0");
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const file = (name: string) => join(fixture.info.dataDir, `${INSTANCE}-${name}`);
const lines = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];
/** Every non-text row the owner reads after the owner line with `text`. */
const notesAfter = async (threadId: string, text: string) => {
  const all = await lines(threadId);
  const at = all.findIndex(message => message.role === "user" && message.text === text);
  return (at < 0 ? [] : all.slice(at + 1)).filter(message => message.role === "bot" && message.kind !== "text").map(message => String(message.text ?? message.tool?.name ?? message.kind));
};
const login = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
const exited = (child: VerificationServer["child"]) => child.exitCode !== null || child.signalCode !== null;
/** The failure rows the closing server itself left on the thread (read from its data folder once it exited, before the next start). */
const closingFailureRows = (threadId: string) => {
  const database = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    return (database.prepare("SELECT json FROM messages WHERE thread_id=? ORDER BY at").all(threadId) as Array<{ json: string }>)
      .map(row => JSON.parse(row.json)?.tool?.name as string | undefined).filter((name): name is string => Boolean(name) && /MEMORY_UNAUTHORIZED|could not answer/.test(name!));
  } finally { database.close(); }
};
/** A server log's lines naming the refusal (where it was raised). */
const refusalLogLines = (log: string) => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(line => line.includes("MEMORY_UNAUTHORIZED")).map(line => line.slice(0, 240)) : [];
const CLOSE_LINE = "stopped: Murage closed while this was running";

describe.skipIf(process.platform === "win32")("a turn at the engine as the server closes", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      const dir=process.env.MURAGE_DATA_DIR;
      // registered before the server's own SIGTERM listener: a submit held below is let go in the same signal delivery, so it reaches
      // the engine after the close began
      let closeBegun=false;const held=new Set();
      process.on('SIGTERM',()=>{closeBegun=true;if(held.size)console.warn('[fixture] the held submit is let go as the close begins');for(const go of held)go();held.clear();});
      const driver=makeLateTerminalDriver({fencedDefaults:true});
      const create=driver.create.bind(driver);
      driver.create=async input=>{
        const instance=await create(input);
        if(!input.environment.HOLD_PREFIX)return instance;
        const send=instance.adapter.sendTurn.bind(instance.adapter);
        instance.adapter.sendTurn=async turn=>{
          const hold=path.join(dir,input.environment.HOLD_PREFIX+'on');
          if(fs.existsSync(hold)&&!closeBegun){
            fs.writeFileSync(path.join(dir,input.environment.HOLD_PREFIX+'waiting'),turn.threadId);
            await new Promise(resolve=>{held.add(resolve);const poll=setInterval(()=>{if(fs.existsSync(hold)&&!closeBegun)return;clearInterval(poll);held.delete(resolve);resolve();},20);});
          }
          return send(turn);
        };
        return instance;
      };
      BUILT_IN_DRIVERS.push(driver);
      const cfgFile=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(cfgFile,'utf8'));
      cfg.computer={...cfg.computer,defaultForNewBots:'off'};
      cfg.instances.${INSTANCE}={driver:'fakeLateTerminal',environment:{FAKE_LATE_PLAIN_SESSION:'1'}};
      cfg.instances.${HELD}={driver:'fakeLateTerminal',environment:{HOLD_PREFIX:'${INSTANCE}-hold-',FAKE_LATE_PLAIN_SESSION:'1'}};
      fs.writeFileSync(cfgFile,JSON.stringify(cfg));
    ` });
    await login();
  }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  const newBot = async (name: string, instanceId = INSTANCE) => {
    const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "late-1" } })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    return bot;
  };
  /** Hold the next submit, send with `send`, close the server while the submit is held, start the next server; the owner's rows after `text`. */
  const closeWithSubmitHeld = async (threadId: string, text: string, send: () => Promise<{ status: number; body: any }>) => {
    rmSync(file("hold-waiting"), { force: true });
    writeFileSync(file("hold-on"), "");
    const sent = await send();
    await expect.poll(() => existsSync(file("hold-waiting")), { timeout: 30_000 }).toBe(true);
    const closing = fixture.child, closingLog = fixture.info.logPath;
    closing.kill("SIGTERM");
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    rmSync(file("hold-on"), { force: true });
    const closed = exited(closing);
    const byClosing = { rows: closed ? closingFailureRows(threadId) : null, log: refusalLogLines(closingLog) };
    await fixture.restart();
    await login();
    // anything the next start writes for this line lands inside this bound
    await sleep(3_000);
    const notes = await notesAfter(threadId, text);
    const byNext = { log: fixture.info.logPath === closingLog ? [] : refusalLogLines(fixture.info.logPath) };
    console.warn(`[CLOSE-CELL] ${text}: ${JSON.stringify({ status: sent.status, closed, notes, byClosing, byNext })}`);
    return { status: sent.status, closed, notes };
  };
  const refusalShown = (notes: string[]) => notes.filter(note => /MEMORY_UNAUTHORIZED|could not answer/.test(note));

  it("CLOSE-ERROR-ROOM: a room member turn at the engine when the close begins shows the close line, never 'could not answer: MEMORY_UNAUTHORIZED'", async () => {
    const bot = await newBot("Room at close", HELD);
    const room = (await api("POST", "/api/groups", { name: "Room at close", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group as { id: string; threadId: string };
    const text = "the room question at the engine as the close begins";
    const result = await closeWithSubmitHeld(room.threadId, text, () => raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("room-1") }));
    expect({ closed: result.closed, refusal: refusalShown(result.notes), closeLine: result.notes.includes(CLOSE_LINE) }, JSON.stringify(result))
      .toEqual({ closed: true, refusal: [], closeLine: true });
  }, 240_000);
});
