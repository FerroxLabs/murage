// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 U7 (FRICTION P9 / F18): a room member whose reply Murage itself could not start (its delete check, a detached engine instance, the
// provider route moved while the turn was prepared) is prepared once more, silently, and answers; if it fails again the room reads ONE plain
// Murage line naming the reason, never a raw code and never "Send it again". The direct path did this since 1.0.20/1.0.24
// (turn-setup-murage-1020-api.test.ts); the room path showed the raw code. Real server, real POST /api/groups/:id/messages, a fenced fixture
// engine whose sendTurn throws the code before submitting anything (as the exec driver's delete check does).
// Owner of the retry: server/index.ts (runGroupMemberTurnDispatch catch); owner of the line: shared/murage-start-failure.ts.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { murageStartFailureLine } from "../shared/murage-start-failure.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const at = (name: string) => join(fixture.info.dataDir, name);
const href = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), file)).href);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const lines = (name: string) => existsSync(at(name)) ? readFileSync(at(name), "utf8").split("\n").filter(Boolean) : [];
const submissions = (threadId: string) => lines("dump").map(line => JSON.parse(line)).filter(row => row.threadId === threadId && !row.prompt).length;
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const groupState = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === id);
const newRoom = async (name: string) => {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "fenced", model: "late-1" } })).body.bot as { id: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const room = (await api("POST", "/api/groups", { name: `${name} room`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group as { id: string; threadId: string };
  return { room, bot };
};

describe.skipIf(process.platform === "win32")("U7: a room member whose reply Murage could not start", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${href("server/drivers/builtIn.ts")});
      const {makeLateTerminalDriver}=await import(${href("server/testing/fake-late-terminal-driver.ts")});
      const dir=process.env.MURAGE_DATA_DIR; const at=name=>path.join(dir,name);
      const {registerHooks}=await import('node:module');
      // setup-revoke: the room member's next submission fence refuses with a revoked memory context, nothing written (the rebuild trigger a
      // real forget gives), once
      globalThis.__u7Refuse=()=>{if(fs.existsSync(at('setup-revoke'))){fs.rmSync(at('setup-revoke'),{force:true});fs.appendFileSync(at('revoked'),'1\\n');throw new Error('MEMORY_CONTEXT_REVOKED');}};
      registerHooks({load(url,context,next){
        const out=next(url,context);
        if(!url.endsWith('/server/index.ts'))return out;
        const anchor='submissionBoundary.beforeSubmit(validateRoomSubmission)';
        const source=String(out.source);
        if(source.split(anchor).length!==2)throw new Error('missing room submission anchor');
        return {...out,shortCircuit:true,source:source.replace(anchor,'submissionBoundary.beforeSubmit(() => { globalThis.__u7Refuse?.(); validateRoomSubmission(); })')};
      }});
      const driver=makeLateTerminalDriver(); const create=driver.create.bind(driver);
      // setup-arm "<code> <n>": the next n sendTurn calls throw <code> before the engine submits anything, as a failed setup does
      driver.create=async input=>{
        const instance=await create(input); const send=instance.adapter.sendTurn.bind(instance.adapter);
        instance.adapter.sendTurn=async turn=>{
          if(fs.existsSync(at('setup-seq'))){
            // setup-seq: one code per line, consumed in order, one per sendTurn call
            const [code,...rest]=fs.readFileSync(at('setup-seq'),'utf8').split('\\n').filter(Boolean);
            if(rest.length)fs.writeFileSync(at('setup-seq'),rest.join('\\n')); else fs.rmSync(at('setup-seq'),{force:true});
            if(code!=='pass'){
              fs.appendFileSync(at('setup-thrown'),turn.threadId+'\\n');
              throw new Error(code);
            }
          }
          if(fs.existsSync(at('setup-arm'))){
            const [code,left]=fs.readFileSync(at('setup-arm'),'utf8').split(' ');
            if(Number(left)>1)fs.writeFileSync(at('setup-arm'),code+' '+(Number(left)-1)); else fs.rmSync(at('setup-arm'),{force:true});
            fs.appendFileSync(at('setup-thrown'),turn.threadId+'\\n');
            throw new Error(code);
          }
          return send(turn);
        };
        return instance;
      };
      BUILT_IN_DRIVERS.push(driver);
      const file=at('config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.fenced={driver:'fakeLateTerminal',environment:{FAKE_LATE_DUMP:at('dump'),FAKE_LATE_FENCED_WRITES:'1'}};
      cfg.instances.goalLead={driver:'fakeLateTerminal',environment:{FAKE_LATE_DUMP:at('dump'),FAKE_LATE_FENCED_WRITES:'1',
        FAKE_LATE_HANDBACK:'1',FAKE_LATE_REPLIES:JSON.stringify(['<murage-goal>{"status":"continue","next":"Worker fixture","instruction":"Read the notes"}</murage-goal>'])}};

      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 90000);
  afterAll(async () => { await fixture?.close(); });

  // [code, how many sendTurn calls throw it, answered?]
  it.each([
    ["wipe-guard-invalid-turn", 1, true],
    ["instance_not_attached", 1, true],
    ["invalid_attachment", 1, true],
    ["wipe-guard-invalid-turn", 2, false],
    ["instance_not_attached", 2, false],
    // not retried: the engine may still be running its previous reply
    ["provider_stop_unconfirmed", 1, false],
  ] as const)("%s thrown %i time(s)", async (code, times, answered) => {
    const { room, bot } = await newRoom(`Room ${code} ${times}`);
    const before = submissions(room.threadId), rowsBefore = (await messages(room.threadId)).length;
    writeFileSync(at("setup-arm"), `${code} ${times}`);
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "please look at this" })).status).toBe(202);
    await expect.poll(() => lines("setup-thrown").filter(line => line === room.threadId).length, { timeout: 30000 }).toBeGreaterThan(0);
    await expect.poll(async () => { const state = await groupState(room.id); return !state.working && !state.busyBotId; }, { timeout: 30000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 1500));
    rmSync(at("setup-arm"), { force: true });
    const rows = (await messages(room.threadId)).slice(rowsBefore).filter(row => row.role === "bot" && !String(row.tool?.name ?? "").startsWith("engine limit:"));
    // a second throw only follows when the member was prepared again: a base that never retries stops at one
    expect(lines("setup-thrown").filter(line => line === room.threadId)).toHaveLength(answered || times === 2 ? times : 1);
    expect(submissions(room.threadId) - before).toBe(answered ? 1 : 0);
    const said = rows.map(row => String(row.text ?? "") + String(row.tool?.name ?? "") + String(row.tool?.errorDetails ?? ""));
    expect(said.join("\n")).not.toMatch(/Send it again|Send your message again|^error: /im);
    if (answered) {
      expect(rows.filter(row => row.kind === "text" && row.text === "Hello from late")).toHaveLength(1);
      expect(rows.filter(row => row.kind === "activity" && row.tool?.ok === false)).toHaveLength(0);
    } else {
      expect(rows.filter(row => row.kind === "text")).toHaveLength(0);
      const cards = rows.filter(row => row.kind === "activity" && row.tool?.ok === false);
      // ONE plain Murage line naming the reason; the code only under technical details, never in the line
      expect(cards).toHaveLength(1);
      expect(cards[0].tool.name).toBe(murageStartFailureLine(code));
      expect(cards[0].tool.name).not.toContain(code);
    }
    expect(bot.id).toBeTruthy();
  }, 120000);

  // The retry is spent once per member turn, across a memory rebuild: setup failure (retried) -> the submission fence refuses a revoked
  // context with nothing written (rebuilt) -> setup failure again. The room says its plain line and does NOT prepare a third time: the
  // last armed throw stays unused.
  it("a rebuild between two setup failures does not renew the retry", async () => {
    const { room } = await newRoom("Room rebuild carry");
    const rowsBefore = (await messages(room.threadId)).length;
    const code = "wipe-guard-invalid-turn";
    writeFileSync(at("setup-seq"), [code, "pass", code, code].join("\n") + "\n");
    writeFileSync(at("setup-revoke"), "");
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "please look at this" })).status).toBe(202);
    await expect.poll(() => lines("setup-thrown").filter(line => line === room.threadId).length, { timeout: 30000 }).toBeGreaterThan(0);
    await expect.poll(async () => { const state = await groupState(room.id); return !state.working && !state.busyBotId; }, { timeout: 30000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 1500));
    const unused = lines("setup-seq").length, revoked = lines("revoked").length;
    rmSync(at("setup-seq"), { force: true }); rmSync(at("setup-revoke"), { force: true });
    const rows = (await messages(room.threadId)).slice(rowsBefore).filter(row => row.role === "bot" && !String(row.tool?.name ?? "").startsWith("engine limit:"));
    // the revoke refused the retry's submission (the rebuild happened between the two throws)
    expect(revoked).toBe(1);
    expect(lines("setup-thrown").filter(line => line === room.threadId)).toHaveLength(2);
    expect(unused).toBe(1);
    // the refused retry released nothing: no prompt bytes were written for this member turn
    expect(lines("dump").map(line => JSON.parse(line)).filter(row => row.threadId === room.threadId && row.prompt)).toHaveLength(0);
    const cards = rows.filter(row => row.kind === "activity" && row.tool?.ok === false);
    expect(cards).toHaveLength(1);
    expect(cards[0].tool.name).toBe(murageStartFailureLine(code));
  }, 120000);

  // A goal run is the other caller of the room member turn: its loop retries a transient failure once on its own. A Murage start failure that
  // already had its one silent retry must not be prepared again there, and the goal card says the plain reason.
  it.each(["en", "de"])("a goal run does not renew the setup retry and says the plain reason in %s", async locale => {
    expect((await api("PATCH", "/api/config", { language: locale })).status).toBe(200);
    const { room } = await newRoom("Room goal");
    const code = "wipe-guard-invalid-turn";
    writeFileSync(at("setup-arm"), `${code} 4`);
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "run the goal", mode: "goal" })).status).toBe(202);
    let run: any;
    await expect.poll(async () => { run = (await api("GET", "/api/bots?messages=30")).body.groups.find((group: any) => group.id === room.id)?.messages?.find((row: any) => row.kind === "goal.run")?.goalRun; return !!run && run.status !== "working"; }, { timeout: 60000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 1500));
    const unused = lines("setup-arm").length ? Number(lines("setup-arm")[0].split(" ")[1]) : 0;
    rmSync(at("setup-arm"), { force: true });
    // one prepare plus its one silent retry: two throws spent, two left unused
    expect(lines("setup-thrown").filter(line => line === room.threadId)).toHaveLength(2);
    expect(unused).toBe(2);
    expect(run.detail).toContain(locale === "en" ? murageStartFailureLine(code) :
      "Murage konnte diese Antwort nicht beginnen, weil der Löschschutz nicht eingerichtet werden konnte.");
    expect(JSON.stringify(run)).not.toContain(code);
  }, 120000);
  it("a goal worker start failure says the reason in German", async () => {
    expect((await api("PATCH", "/api/config", { language: "de" })).status).toBe(200);
    const lead = (await api("POST", "/api/bots", { name: "Lead fixture", modelSelection: { instanceId: "goalLead", model: "late-1" } })).body.bot;
    const worker = (await api("POST", "/api/bots", { name: "Worker fixture", modelSelection: { instanceId: "fenced", model: "late-1" } })).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Worker goal room", memberIds: [lead.id, worker.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } })).body.group;
    writeFileSync(at("setup-seq"), "pass\nwipe-guard-invalid-turn\nwipe-guard-invalid-turn\n");
    try {
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "run the goal", mode: "goal" })).status).toBe(202);
      let run: any;
      await expect.poll(async () => {
        run = (await api("GET", "/api/bots?messages=30")).body.groups.find((group: any) => group.id === room.id)?.messages?.find((row: any) => row.kind === "goal.run")?.goalRun;
        return run?.status;
      }, { timeout: 60_000 }).toBe("failed");
      expect(run.detail).toBe("Worker fixture konnte kein Ergebnis an Lead fixture zurückgeben: Murage konnte diese Antwort nicht beginnen, weil der Löschschutz nicht eingerichtet werden konnte.");
    } finally {
      rmSync(at("setup-seq"), { force: true });
    }
  }, 120_000);

});
