// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// RETAINED -> RELEASED_LATE through the real harness. An ACP turn ends, its
// engine child's stop outlives the close deadline (termination and the platform
// stop confirmation held by a gate), and the run is retained. A child that closes before the stuck timer releases it
// silently (a slow clean exit is not news). One still open at the stuck timer
// gets the unconfirmed line; when it does close later, that close alone
// releases the run: the bot reads idle, one activity line says so, and the
// conversation takes the next message.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { W1, W1_LINE } from "./testing/sr11-words.ts";

const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-acp-cli.ts");
const LATE_NOTE = "Engine closed; you can continue this conversation.";
// the desktop card (SR11 W1), written out in sr11-words, never imported from the code under test
const UNCONFIRMED = W1;
let fixture: VerificationServer, headers: Record<string, string>, model: string;
const file = (name: string) => join(fixture.info.dataDir, `late-close-${name}`);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const task = async (botId: string, threadId: string) =>
  (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId)?.tasks?.find((entry: any) => entry.threadId === threadId);
const lines = async (threadId: string) =>
  ((await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[])
    .filter(message => message.kind === "activity").map(message => String(message.tool?.name ?? ""));
const thread = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const replies = async (threadId: string) =>
  ((await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[]).filter(message => message.role === "bot" && message.kind === "text").length;
// Each case starts with the engine's TERM held again.
const holdTerm = () => { for (const name of ["gate", "term", "pid", "host-engine-pid", "watch-fail"]) rmSync(file(name), { force: true }); };
const cards = async (threadId: string) => (await lines(threadId)).filter(name => name.includes(UNCONFIRMED));
// After a card shown at once: past the stuck timer still that one card and no note while the engine runs; its later close
// releases the run with the late note, once.
const afterCard = async (bot: { id: string; threadId: string }) => {
  const term = Number(readFileSync(file("term"), "utf8"));
  await new Promise(resolve => setTimeout(resolve, Math.max(0, term + 20_000 - Date.now())));
  expect((await task(bot.id, bot.threadId))?.busy).toBe(true);
  expect(await cards(bot.threadId)).toHaveLength(1);
  expect(await lines(bot.threadId)).not.toContain(LATE_NOTE);
  writeFileSync(file("gate"), "");
  await expect.poll(async () => (await task(bot.id, bot.threadId))?.busy, { timeout: 20_000 }).toBe(false);
  expect((await lines(bot.threadId)).filter(name => name === LATE_NOTE)).toHaveLength(1);
  expect(await cards(bot.threadId)).toHaveLength(1);
};
const lateCloseBot = async (name: string, instanceId = "lateClose") => {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: { instanceId, model: "agent-default" } })).status).toBe(200);
  return bot;
};

beforeAll(async () => {
  // The server reads the close deadline at call time; the launcher passes no MURAGE_* through, so set it in the server.
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      // This fixture CLI has no model host; unknown-host refusal has its own reach tests.
      const { customAcpSupport: localFixtureHost } = await import(${JSON.stringify(new URL("./drivers/acp/custom.ts", import.meta.url).href)}); localFixtureHost.fluxReach = () => "elsewhere";
      process.env.MURAGE_PROVIDER_CLOSE_MS='800';
      // the stuck timer at its floor, so the held case below outlives it
      process.env.MURAGE_ENGINE_STUCK_MS='12000';
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      const at=(name)=>path.join(process.env.MURAGE_DATA_DIR,'late-close-'+name);
      const {installCliStopGate}=await import(${JSON.stringify(new URL("./testing/cli-stop-gate.ts", import.meta.url).href)});
      installCliStopGate('late-close-fixture',at('gate'),at('host-engine-pid'),at('pid'));
      const {processHandleInfoForPid}=await import(${JSON.stringify(new URL("./platform-process-hooks.ts", import.meta.url).href)});
      // Model a force request that cannot close this fixture until its own gate opens.
      const kill=process.kill.bind(process);
      process.kill=(pid,signal)=>{
        if(pid < -1 && signal === 'SIGKILL' && !fs.existsSync(at('gate')) && processHandleInfoForPid(-pid).tag === 'late-close-fixture') return true;
        return kill(pid,signal);
      };
      // A Cloud home ANDs a systemd poll into every stop (cloud-home/cloud-process-hooks.ts confirmStopped), so the close is
      // confirmed seconds after the engine's own exit. This one confirms the fixture engine's stop once the gate opens.
      const {setPlatformProcessHooks}=await import(${JSON.stringify(new URL("./platform-process-hooks.ts", import.meta.url).href)});
      setPlatformProcessHooks({confirmStopped:async(info)=>{
        if(info.tag!=='late-close-fixture')return true;
        for(const until=Date.now()+60000;!fs.existsSync(at('gate'))&&Date.now()<until;)await new Promise(resolve=>setTimeout(resolve,20));
        return true;
      }});
      // Adapter faults the contract allows (each a rejected promise), for the two fixture instances that name one: the close
      // watch fails once the 'watch-fail' file exists; the bounded teardown fails at its deadline instead of answering unconfirmed.
      const {CustomAcpDriver}=await import(${JSON.stringify(new URL("./drivers/acp/custom.ts", import.meta.url).href)});
      const createDriver=CustomAcpDriver.create;
      CustomAcpDriver.create=async(input)=>{
        const instance=await createDriver.call(CustomAcpDriver,input);const adapter=instance.adapter;const fault=input.environment?.FIXTURE_ADAPTER_FAULT;
        if(fault==='close-watch-fails'){
          const watch=adapter.awaitTurnClose.bind(adapter);
          adapter.awaitTurnClose=(threadId,turnId)=>new Promise((resolve,reject)=>{
            const tick=setInterval(()=>{if(fs.existsSync(at('watch-fail'))){clearInterval(tick);reject(new Error('fixture close watch failed'));}},20);
            watch(threadId,turnId).then(value=>{clearInterval(tick);resolve(value);},error=>{clearInterval(tick);reject(error);});
          });
        }
        if(fault==='teardown-fails'){
          const teardown=adapter.awaitTurnTeardown.bind(adapter);
          adapter.awaitTurnTeardown=async(threadId,turnId)=>{await teardown(threadId,turnId);throw new Error('fixture teardown failed');};
        }
        return instance;
      };
      cfg.instances.lateClose={driver:'customAcp',displayName:'Late close ACP fixture',config:{cli:${JSON.stringify(FAKE_ACP)}},environment:{MURAGE_PROCESS_TAG:'late-close-fixture',FAKE_ACP_TERM:'gate',FAKE_ACP_PID_FILE:at('pid'),FAKE_ACP_TERM_MARK:at('term'),FAKE_ACP_EXIT_GATE:at('gate'),FAKE_ACP_EXIT_GATE_MAX_MS:'60000'}};
      // the same engine, failing its turn after some text / echoing each prompt (the order of queued turns)
      cfg.instances.lateCloseFail={...cfg.instances.lateClose,displayName:'Late close failing fixture',environment:{...cfg.instances.lateClose.environment,FAKE_ACP_MODE:'fail-after-text'}};
      cfg.instances.lateCloseEcho={...cfg.instances.lateClose,displayName:'Late close echo fixture',environment:{...cfg.instances.lateClose.environment,FAKE_ACP_MODE:'echo-gated'}};
      cfg.instances.lateCloseWatchFails={...cfg.instances.lateClose,displayName:'Late close failing watch fixture',environment:{...cfg.instances.lateClose.environment,FIXTURE_ADAPTER_FAULT:'close-watch-fails'}};
      cfg.instances.lateCloseTeardownFails={...cfg.instances.lateClose,displayName:'Late close failing teardown fixture',environment:{...cfg.instances.lateClose.environment,FIXTURE_ADAPTER_FAULT:'teardown-fails'}};
      // a turn the engine itself ends as cancelled (no Stop pressed): a stopped turn that never passed the owner Stop route
      cfg.instances.lateCloseSelfCancel={...cfg.instances.lateClose,displayName:'Late close self-cancel fixture',environment:{...cfg.instances.lateClose.environment,FAKE_ACP_MODE:'fuigo-script',FAKE_ACP_SCRIPT:JSON.stringify([{at:200,result:{stopReason:'cancelled'}}])}};
      // a turn held open until the owner's Stop, which the engine acknowledges as cancelled
      cfg.instances.lateCloseCancel={...cfg.instances.lateClose,displayName:'Late close cancel fixture',environment:{...cfg.instances.lateClose.environment,FAKE_ACP_MODE:'cancel-ack'}};
      fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await fetch(`${fixture.info.url}/api/desktop-secret`).then(response => response.json() as Promise<any>);
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60_000);
afterAll(async () => { await fixture?.close(); });

// STOPCARD (q1026-stopcard, desktop port of the Cloud fix): after a finished Flux turn on a Cloud home the stop route (TERM, 3 s grace, SIGKILL, systemd polling) outlasts
// the close deadline every time. The run is held without a word and released by the close.
it.skipIf(process.platform === "win32")("holds a finished turn silently while its engine closes after the deadline, then runs the next message", async () => {
  holdTerm();
  const bot = await lateCloseBot("Slow close fixture");
  try {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "slow close fixture" })).status).toBe(202);
    await expect.poll(() => existsSync(file("term")), { timeout: 20_000 }).toBe(true);
    // Past the ACP close wait (5 s grace, drivers/acp/core.ts ACP_CANCEL_GRACE_MS), inside the 12 s stuck timer: held, busy, and silent.
    await new Promise(resolve => setTimeout(resolve, 8_000));
    expect((await task(bot.id, bot.threadId))?.busy).toBe(true);
    expect((await lines(bot.threadId)).filter(name => name.includes(UNCONFIRMED))).toEqual([]);
    writeFileSync(file("gate"), "");
    await expect.poll(async () => (await task(bot.id, bot.threadId))?.busy, { timeout: 20_000 }).toBe(false);
    expect((await lines(bot.threadId)).filter(name => name.includes(UNCONFIRMED) || name === LATE_NOTE)).toEqual([]);
    // The conversation continues: the next message is taken and answered.
    const before = await replies(bot.threadId);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "after the slow close" })).status).toBe(202);
    await expect.poll(() => replies(bot.threadId), { timeout: 20_000 }).toBeGreaterThan(before);
    await expect.poll(async () => (await task(bot.id, bot.threadId))?.busy, { timeout: 20_000 }).toBe(false);
    expect((await lines(bot.threadId)).filter(name => name.includes(UNCONFIRMED) || name === LATE_NOTE)).toEqual([]);
  } finally {
    writeFileSync(file("gate"), "");
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  }
}, 90_000);

// STOPCARD2: a turn that FAILED on its own stops its engine through the same slow route; it is held silently too, and its own
// error rows stand exactly as they were (nothing added, nothing removed).
it.skipIf(process.platform === "win32")("holds a failed turn silently while its engine closes, keeping its own error", async () => {
  holdTerm();
  const bot = await lateCloseBot("Failing slow close fixture", "lateCloseFail");
  const own = async () => (await thread(bot.threadId))
    .filter(message => !(message.kind === "activity" && (String(message.tool?.name ?? "").includes(UNCONFIRMED) || message.tool?.name === LATE_NOTE)))
    .map(message => JSON.stringify({ id: message.id, role: message.role, kind: message.kind, text: message.text, tool: message.tool, error: message.error }));
  try {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "failing slow close fixture" })).status).toBe(202);
    await expect.poll(() => existsSync(file("term")), { timeout: 20_000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 8_000));
    const rows = await own();
    console.log("[late-close failed turn rows]", rows.join("\n"));
    // the turn's own failure is in the thread
    expect(rows.some(row => row.includes("turn failed after streaming"))).toBe(true);
    expect((await task(bot.id, bot.threadId))?.busy).toBe(true);
    expect((await lines(bot.threadId)).filter(name => name.includes(UNCONFIRMED))).toEqual([]);
    writeFileSync(file("gate"), "");
    await expect.poll(async () => (await task(bot.id, bot.threadId))?.busy, { timeout: 20_000 }).toBe(false);
    expect((await lines(bot.threadId)).filter(name => name.includes(UNCONFIRMED) || name === LATE_NOTE)).toEqual([]);
    expect(await own()).toEqual(rows);
  } finally {
    writeFileSync(file("gate"), "");
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  }
}, 90_000);

// STOPCARD2: an owner Stop pressed during the silent hold meets an engine that has not closed: one card (the stuck timer later
// adds none), the Stop answers as an unconfirmed stop does, and the close brings the late note once.
it.skipIf(process.platform === "win32")("an owner Stop during the silent hold gives one card, then the late note on close", async () => {
  holdTerm();
  const bot = await lateCloseBot("Stop in hold fixture");
  try {
    const started = Date.now();
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "stop in hold fixture" })).status).toBe(202);
    await expect.poll(() => existsSync(file("term")), { timeout: 20_000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 8_000));
    expect((await task(bot.id, bot.threadId))?.busy).toBe(true);
    // silent until the Stop: the card below is the Stop's
    expect(await cards(bot.threadId)).toEqual([]);
    const stop = await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    console.log("[late-close stop in hold]", stop.status, JSON.stringify(stop.body));
    expect(stop.status).toBe(409);
    expect(stop.body.code ?? stop.body.error?.code).toBe("provider_stop_unconfirmed");
    expect((await lines(bot.threadId)).filter(name => name.includes(UNCONFIRMED))).toHaveLength(1);
    expect((await task(bot.id, bot.threadId))?.busy).toBe(true);
    // past the 12 s stuck timer (armed at the ~5.8 s close deadline): still one card, no note
    await new Promise(resolve => setTimeout(resolve, Math.max(0, started + 20_000 - Date.now())));
    expect((await lines(bot.threadId)).filter(name => name.includes(UNCONFIRMED))).toHaveLength(1);
    expect(await lines(bot.threadId)).not.toContain(LATE_NOTE);
    writeFileSync(file("gate"), "");
    await expect.poll(async () => (await task(bot.id, bot.threadId))?.busy, { timeout: 20_000 }).toBe(false);
    await expect.poll(async () => (await lines(bot.threadId)).filter(name => name === LATE_NOTE).length, { timeout: 5_000 }).toBe(1);
    expect((await lines(bot.threadId)).filter(name => name.includes(UNCONFIRMED))).toHaveLength(1);
  } finally {
    writeFileSync(file("gate"), "");
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  }
}, 90_000);

// STOPCARD2: a message sent during the silent hold queues behind the held run and runs exactly once after the close, in order.
it.skipIf(process.platform === "win32")("a message sent during the silent hold runs once after the close, in order", async () => {
  holdTerm();
  const bot = await lateCloseBot("Send in hold fixture", "lateCloseEcho");
  const echoes = async () => (await thread(bot.threadId)).filter(message => message.role === "bot" && message.kind === "text").map(message => String(message.text ?? ""));
  try {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "first ALPHAHOLD" })).status).toBe(202);
    await expect.poll(() => existsSync(file("term")), { timeout: 20_000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 8_000));
    expect((await task(bot.id, bot.threadId))?.busy).toBe(true);
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "second BRAVOHOLD" });
    console.log("[late-close send in hold]", sent.status, JSON.stringify(sent.body));
    expect(sent.status).toBe(202);
    expect(sent.body.queued).toBe(true);
    // queued, not run: the held run still owns the thread
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect((await task(bot.id, bot.threadId))?.busy).toBe(true);
    expect((await echoes()).filter(text => text.includes("BRAVOHOLD"))).toEqual([]);
    writeFileSync(file("gate"), "");
    await expect.poll(async () => (await echoes()).filter(text => text.includes("BRAVOHOLD")).length, { timeout: 30_000 }).toBe(1);
    await expect.poll(async () => (await task(bot.id, bot.threadId))?.busy, { timeout: 20_000 }).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 3_000));
    const all = await echoes();
    console.log("[late-close send in hold echoes]", all.length, all.map(text => text.includes("BRAVOHOLD") ? "B" : text.includes("ALPHAHOLD") ? "A" : "?").join(""));
    // exactly one turn each, the first one's before the queued one's
    expect(all.filter(text => text.includes("BRAVOHOLD"))).toHaveLength(1);
    expect(all.filter(text => text.includes("ALPHAHOLD") && !text.includes("BRAVOHOLD"))).toHaveLength(1);
    expect(all.findIndex(text => text.includes("ALPHAHOLD"))).toBeLessThan(all.findIndex(text => text.includes("BRAVOHOLD")));
    expect((await thread(bot.threadId)).filter(message => message.role === "user" && String(message.text ?? "").includes("BRAVOHOLD"))).toHaveLength(1);
    expect((await lines(bot.threadId)).filter(name => name.includes(UNCONFIRMED) || name === LATE_NOTE)).toEqual([]);
  } finally {
    writeFileSync(file("gate"), "");
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  }
}, 90_000);

it.skipIf(process.platform === "win32")("releases a retained direct run when its engine closes later, and only then", async () => {
  holdTerm();
  const bot = await lateCloseBot("Late close fixture");
  try {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "late close fixture" })).status).toBe(202);
    // The turn ended and its child was asked to stop.
    await expect.poll(() => existsSync(file("term")), { timeout: 20_000 }).toBe(true);
    // The engine has received TERM and is holding it (inside the 3 s grace). Linux records its host
    // PID separately: the engine's own pid file is in the cage's namespace.
    if (process.platform === "linux") await expect.poll(() => existsSync(file("host-engine-pid")), { timeout: 2_000 }).toBe(true);
    const pid = Number(readFileSync(file(process.platform === "linux" ? "host-engine-pid" : "pid"), "utf8"));
    expect(Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff).toBe(true);
    expect(() => process.kill(pid, 0)).not.toThrow();
    // Past the close deadline, inside the stuck timer: silent (the card below is the timer's).
    await new Promise(resolve => setTimeout(resolve, 8_000));
    expect((await task(bot.id, bot.threadId))?.busy).toBe(true);
    expect(await cards(bot.threadId)).toEqual([]);
    // Its stop is still unconfirmed at the stuck timer: RETAINED, with the card.
    await expect.poll(async () => (await lines(bot.threadId)).some(name => name === W1_LINE), { timeout: 20_000 }).toBe(true)
      .catch(async (error) => { console.error("[late-close diag]", JSON.stringify((await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body).slice(0, 4000), JSON.stringify(await task(bot.id, bot.threadId))); throw error; });
    expect((await task(bot.id, bot.threadId))?.busy).toBe(true);
    expect((await lines(bot.threadId)).filter(name => name.includes(UNCONFIRMED))).toEqual([W1_LINE]);
    expect(await lines(bot.threadId)).not.toContain(LATE_NOTE);
    // The card is true: the engine is still running when it shows.
    expect(() => process.kill(pid, 0)).not.toThrow();
    // The child closes later: that confirmed close releases the run (RELEASED_LATE).
    writeFileSync(file("gate"), "");
    await expect.poll(async () => (await task(bot.id, bot.threadId))?.busy, { timeout: 20_000 }).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect((await lines(bot.threadId)).filter(name => name === LATE_NOTE)).toHaveLength(1);
    // The conversation continues.
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "after the late close" })).status).toBe(202);
  } finally {
    writeFileSync(file("gate"), "");
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  }
}, 90_000);

// STOPCARD3: the close watch of a held turn fails (a rejected awaitTurnClose): the hold ends with the card at once, not at the
// stuck timer and never as a busy thread with no word (the Cloud line's gap).
it.skipIf(process.platform === "win32")("a failed close watch during the silent hold shows the card at once", async () => {
  holdTerm();
  const bot = await lateCloseBot("Failing watch fixture", "lateCloseWatchFails");
  try {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "failing watch fixture" })).status).toBe(202);
    await expect.poll(() => existsSync(file("term")), { timeout: 20_000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 8_000));
    expect((await task(bot.id, bot.threadId))?.busy).toBe(true);
    expect(await cards(bot.threadId)).toEqual([]);
    // the watch fails ~8 s after the TERM; the stuck timer would fire at ~18 s
    writeFileSync(file("watch-fail"), "");
    await expect.poll(async () => (await cards(bot.threadId)).length, { timeout: 3_000 }).toBe(1);
    expect(await lines(bot.threadId)).not.toContain(LATE_NOTE);
  } finally {
    writeFileSync(file("gate"), "");
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  }
}, 90_000);

// STOPCARD3: the bounded teardown of a turn that ended on its own fails (rejects) instead of answering unconfirmed: nothing
// says the engine is closing, so the card shows at once, not after the stuck timer.
it.skipIf(process.platform === "win32")("a failed teardown shows the card at once, not at the stuck timer", async () => {
  holdTerm();
  const bot = await lateCloseBot("Failing teardown fixture", "lateCloseTeardownFails");
  try {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "failing teardown fixture" })).status).toBe(202);
    await expect.poll(() => existsSync(file("term")), { timeout: 20_000 }).toBe(true);
    // the teardown fails at the ~6 s close deadline; the stuck timer would fire at ~18 s
    await expect.poll(async () => (await cards(bot.threadId)).length, { timeout: 9_000 }).toBe(1);
    expect((await task(bot.id, bot.threadId))?.busy).toBe(true);
    await afterCard(bot);
  } finally {
    writeFileSync(file("gate"), "");
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  }
}, 90_000);

// STOPCARD3: a turn the owner stopped (Stop pressed while it ran, the engine acknowledged the cancel) whose engine does not
// close in time keeps its card at once: the silent hold is only for a turn that ended on its own.
it.skipIf(process.platform === "win32")("a turn the owner stopped mid-run cards at once when its engine does not close", async () => {
  holdTerm();
  const bot = await lateCloseBot("Stopped turn fixture", "lateCloseCancel");
  try {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "stopped turn fixture" })).status).toBe(202);
    await expect.poll(() => existsSync(file("pid")), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await task(bot.id, bot.threadId))?.busy, { timeout: 20_000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 500));
    const stoppedAt = Date.now();
    const stop = await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    console.log("[late-close stopped turn]", stop.status, JSON.stringify(stop.body), Date.now() - stoppedAt);
    await expect.poll(async () => (await cards(bot.threadId)).length, { timeout: Math.max(1, stoppedAt + 9_000 - Date.now()) }).toBe(1);
    // past the stuck timer: still one card
    await new Promise(resolve => setTimeout(resolve, Math.max(0, stoppedAt + 20_000 - Date.now())));
    expect(await cards(bot.threadId)).toHaveLength(1);
  } finally {
    writeFileSync(file("gate"), "");
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  }
}, 90_000);

// STOPCARD3: a turn that ended stopped without the owner Stop route (the engine answered cancelled on its own) is not a turn that
// finished: the silent hold does not apply, and the card shows at once when its engine does not close.
it.skipIf(process.platform === "win32")("a turn the engine ended as cancelled cards at once when its engine does not close", async () => {
  holdTerm();
  const bot = await lateCloseBot("Self-cancel fixture", "lateCloseSelfCancel");
  try {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "self cancel fixture" })).status).toBe(202);
    await expect.poll(() => existsSync(file("term")), { timeout: 20_000 }).toBe(true);
    // the close deadline is ~6 s after the TERM; the stuck timer would fire at ~18 s
    await expect.poll(async () => (await cards(bot.threadId)).length, { timeout: 9_000 }).toBe(1);
    await afterCard(bot);
  } finally {
    writeFileSync(file("gate"), "");
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  }
}, 90_000);
