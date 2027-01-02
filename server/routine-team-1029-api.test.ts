// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ENGINE_STOP_UNCONFIRMED_SENTENCE } from "../shared/engine-close-copy.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

// It answers the mount; the consent card opens before any action reaches it.
const driverSource = `import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-screen', version: '1' } }
    : method === 'tools/list' ? { tools: [{ name: 'click', description: 'Click', inputSchema: { type: 'object', properties: {} } }] }
    : { isError: true, content: [{ type: 'text', text: 'no screen here' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + String.fromCharCode(10));
}`;
let server: VerificationServer, secret: string;
const file = (name: string) => join(server.info.dataDir, name);
const delay = (ms: number) => new Promise(done => setTimeout(done, ms));
async function sweepUntil(check: () => Promise<void>) {
  const gate = file("sweep");
  writeFileSync(gate, "go");
  try { await check(); }
  finally { rmSync(gate, { force: true }); }
}
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(server.info.url + "/api/" + path, { method, headers: {
    "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret,
  }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json() as any;
  expect(response.ok, path + " " + result?.error).toBe(true);
  return result;
}
const messages = async (id: string) => (await api("GET", "threads/" + id + "/messages")).messages as any[];
const tags = ["North", "East", "South", "West"];
const history = (name: string) => existsSync(file(name)) ? readFileSync(file(name), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const signIn = async () => { secret = (await (await fetch(server.info.url + "/api/desktop-secret")).json() as any).secret; };
const models = new Map<string, string>();
beforeAll(async () => {
  server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const dir = process.env.MURAGE_DATA_DIR, file = path.join(dir,'config.json');
    const config = JSON.parse(fs.readFileSync(file,'utf8'));
    // A screen whose one-time consent card outlives the lead's turn; nothing ever answers it.
    process.env.MURAGE_USER_DATA = dir; process.env.MURAGE_HOST_CONSENT_WAIT_MS = '1000';
    const dataDir = fs.realpathSync(dir);
    ${fakeHostDescriptorSource({ driverSource, driverEnv: {} })}
    // Let the restart fixtures request the existing parked-delegation sweep.
    const schedule = globalThis.setInterval;
    globalThis.setInterval = (fn, ms, ...args) => {
      if (ms !== 30000) return schedule(fn, ms, ...args);
      let ticks = 0;
      return schedule(() => { if (++ticks % 30 === 0 || fs.existsSync(path.join(dir,'sweep'))) fn(...args); }, 1000);
    };
    config.newBots = {permissionLevel:'ask'};
    for (const tag of ${JSON.stringify(["Desk", "Recovery", "Held", "Pending", "Group", "Part", "Worker", "One", "Two", "Three", "Chief", "Ending", ...tags])}) config.instances[tag] = {
      ...config.instances.verification, displayName: tag, environment: {
        FAKE_CLAUDE_DUMP_EACH_TURN:'1', FAKE_CLAUDE_DUMP:path.join(dir,tag+'.json'), FAKE_CLAUDE_DUMP_HISTORY:path.join(dir,tag+'.log'),
        FAKE_CLAUDE_HOLD_MARKER:'pausework', FAKE_CLAUDE_HOLD_GATE:path.join(dir,tag+'.go'),
        FAKE_CLAUDE_HOLD_SEEN:path.join(dir,tag+'.held'),
        FAKE_CLAUDE_REPLIES:JSON.stringify(['report from '+tag]), FAKE_CLAUDE_PERM_ANY_LINE:'1',
        FAKE_CLAUDE_PERM_STEPS_FILE:path.join(dir,'plan.json'), FAKE_CLAUDE_PERM_STEPS_OUT:path.join(dir,'results.log'),
        // These engines only return reports. The lead still runs the mounted relay.
        ...(${JSON.stringify(tags)}.includes(tag) ? { FAKE_CLAUDE_MCP_CATALOG_ONLY:'1' } : {})
      }
    };
    // A Codex that no signal ends while the file is there, as one stuck in the kernel (stop-codex-late-end-1028-api.test.ts).
    const stuck = pid => { try { return fs.existsSync(path.join(dir,'stays')) && fs.readFileSync('/proc/' + Math.abs(pid) + '/environ','utf8').includes('FAKE_STUCK_ENGINE=' + dir); } catch { return false; } };
    const kill = process.kill.bind(process);
    process.kill = (pid, signal) => signal !== 0 && stuck(pid) ? true : kill(pid, signal);
    const { ChildProcess } = await import('node:child_process'), end = ChildProcess.prototype.kill;
    ChildProcess.prototype.kill = function (signal) { return signal !== 0 && this.pid && stuck(this.pid) ? true : end.call(this, signal); };
    config.instances.Stuck = { driver: 'codex', displayName: 'Stuck', config: { cli: ${JSON.stringify(fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url)))}, fullAuto: false },
      environment: { FAKE_CODEX_MODE: 'tool-hold', FAKE_CODEX_UNIQUE_THREADS: '1', FAKE_STUCK_ENGINE: dir } };
    fs.writeFileSync(file, JSON.stringify(config));` });
  await signIn();
  for (const i of (await api("GET", "instances")).instances) models.set(i.instanceId, i.models.options[0]?.id);
}, 120_000);
afterAll(async () => { await server?.close(); });

async function bot(name: string, engine: string, section: string, lead = false) {
  const { bot } = await api("POST", "bots", { name, modelSelection: { instanceId: engine, model: models.get(engine) } });
  await api("PATCH", "bots/" + bot.id, { section, computer: "off", browser: false, composio: false, approvePeerComms: false,
    ...(lead ? { chiefOfStaff: true, chiefScope: "section", autoApprove: true, acknowledgeLocalAuto: true } : {}) });
  return bot.id as string;
}
async function start(botId: string, prompt: string, clock = false) {
  const { routine } = await api("POST", "routines", { botId, prompt, enabled: false, name: "Report", permissionMode: "auto",
    schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 10 });
  const path = "routines/" + routine.id;
  if (clock) await api("PATCH", path, { enabled: true, schedule: { type: "once", at: routine.createdAt } });
  else await api("POST", path + "/run");
  const read = async () => (await api("GET", "routines")).runs.find((r: any) => r.routineId === routine.id);
  await expect.poll(async () => !!(await read())?.threadId, { timeout: 35_000 }).toBe(true);
  const run = await read();
  expect(run.triggerSource).toBe(clock ? "schedule" : "manual");
  return { ...run, read };
}
async function turn(botId: string, tag: string) {
  const read = () => {
    try {
      const dump = withTurnSecrets(JSON.parse(readFileSync(file(tag + ".json"), "utf8")));
      const env = dump.mcpConfig.mcpServers.agents.env;
      return env.MURAGE_BOT_ID === botId ? env : undefined;
    } catch { return undefined; }
  };
  await expect.poll(() => !!read(), { timeout: 30_000 }).toBe(true);
  const env = read()!;
  const thread = env.MURAGE_THREAD_ID;
  const call = (toBotId: string, message: string, route = "delegate") => fetch(server.info.url + "/api/internal/" + route + "-bot", {
    method: "POST", headers: { authorization: "Bearer " + env.MURAGE_COMMS_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ fromBotId: botId, fromThreadId: thread, toBotId, message }),
  });
  return { thread, call };
}
async function handoff(source: Awaited<ReturnType<typeof turn>>, id: string, n: number, route?: string) {
  let response: Response | undefined;
  const pending = source.call(id, "check " + n, route).then(reply => response = reply);
  let card: any;
  for (let i = 0; i < 150 && !response && !card; i++) {
    card = (await messages(source.thread)).find(m => m.card?.tool === "more_handoffs" && !m.card.answered)?.card;
    if (!card) await Promise.race([pending, delay(100)]);
  }
  if (card) await api("POST", "threads/" + source.thread + "/respond", { requestHandle: card.requestHandle, action: "deny" });
  if (!card && !response) return "pending";
  const result = await pending;
  if (card && result.status === 409) return "card";
  const data = await result.json() as any;
  return result.ok && (data.taskId || data.text) ? "sent" : data.error ?? result.status;
}

it.each(["clock", "move", "member"])("Auto hand-offs use the live team only for its own lead (%s)", async scenario => {
  const leader = await bot("Lead " + scenario, "Desk", scenario, scenario !== "member");
  if (scenario === "member") await api("PATCH", "bots/" + leader, { autoApprove: true, acknowledgeLocalAuto: true });
  const targets = await Promise.all(tags.map(tag => bot(tag + " " + scenario, tag, scenario)));
  const outside = await bot("Other " + scenario, "East", "Other");
  await api("PATCH", "bots/" + leader + "/message-allow", { mode: "list", botIds: [outside, ...targets] });
  const run = await start(leader, "pausework", scenario === "clock");
  try {
    const source = await turn(leader, "Desk");
    for (let i = 0; i < 4; i++) expect(await handoff(source, targets[i]!, i)).toBe("sent");
    if (scenario === "move") await api("PATCH", "bots/" + targets[0], { section: "Other" });
    if (scenario !== "clock") {
      expect(await handoff(source, targets[0]!, 4)).toBe("card");
      return;
    }
    for (let i = 4; i < 10; i++) expect(await handoff(source, targets[i % 4]!, i), "handoff " + (i + 1)).toBe("sent");
    expect(await handoff(source, outside, 10)).toBe("card");
    expect((await api("GET", "bots/" + targets[0])).bot.autoApprove).not.toBe(true);
  } finally { await api("POST", "routine-runs/" + run.id + "/cancel"); }
}, 90_000);

it("one clock note uses all four mounted ask_bot answers without a follow-up turn", async () => {
  const lead = await bot("Report lead", "Desk", "Daily", true);
  const asks = await Promise.all(tags.map(async tag => ({ bot_id: await bot(tag + " report", tag, "Daily"), message: "Give your report" })));
  const before = history("Desk.log").length;
  writeFileSync(file("plan.json"), JSON.stringify({ reportAnswers: true, messages: [[{ via: "agents", tool: "mcp__agents__ask_bot",
    input: { ...asks[0], also_ask: asks.slice(1) } }]] }));
  const run = await start(lead, "__fixture_permission_tool__", true);
  await expect.poll(async () => (await run.read()).status, { timeout: 35_000 }).toBe("completed");
  const note = (await messages(run.threadId)).filter(m => m.role === "bot" && m.kind === "text").at(-1)?.text;
  for (const tag of tags) expect(note).toContain("report from " + tag);
  await delay(1000);
  expect(history("Desk.log").length - before).toBe(1);
}, 90_000);

it("Stop during the inline wait stops the bot working on this run", async () => {
  const lead = await bot("Waiting lead", "Desk", "Stopping", true);
  const peer = await bot("Working bot", "South", "Stopping");
  const run = await start(lead, "pausework");
  const source = await turn(lead, "Desk");
  const asking = source.call(peer, "pausework", "ask").catch(() => undefined);
  const busy = async () => (await api("GET", "bots/" + peer)).bot.busy === true;
  await expect.poll(busy, { timeout: 15_000 }).toBe(true);
  try {
    await api("POST", "routine-runs/" + run.id + "/cancel");
    await expect.poll(busy, { timeout: 7000 }).toBe(false);
  } finally { writeFileSync(file("South.go"), "go"); await asking; }
}, 60_000);

it("two late answers arrive together once even across restart", async () => {
  const lead = await bot("Waiting desk", "Desk", "Late", true);
  const peers = await Promise.all(["North", "East"].map(tag => bot("Late " + tag, tag, "Late")));
  const run = await start(lead, "pausework");
  const source = await turn(lead, "Desk");
  const replies = await Promise.all(peers.map(async peer => (await source.call(peer, "pausework", "ask")).json() as Promise<any>));
  for (const reply of replies) expect(reply.timeout).toBe(true);
  const wakes = () => history("Desk.log").filter(row => JSON.stringify(row.prompt).includes("while you were away") && JSON.stringify(row.prompt).includes("Late "));
  writeFileSync(file("Desk.go"), "go");
  await expect.poll(async () => (await run.read()).status, { timeout: 20_000 }).toBe("completed");
  writeFileSync(file("North.go"), "go");
  await expect.poll(async () => (await messages(run.threadId)).some(m => m.text?.includes("report from North")), { timeout: 15_000 }).toBe(true);
  await delay(2000);
  expect(wakes()).toHaveLength(0);
  writeFileSync(file("East.go"), "go");
  await expect.poll(() => wakes().length, { timeout: 20_000 }).toBe(1);
  const prompt = JSON.stringify(wakes()[0].prompt);
  expect(replies.map(reply => prompt.includes(reply.taskId))).toEqual([true, true]);
  await server.restart();
  await signIn();
  await delay(1000);
  expect(wakes()).toHaveLength(1);
  for (const tag of ["North", "East"]) expect((await messages(run.threadId)).filter(m => m.text?.includes("report from " + tag))).toHaveLength(1);
}, 120_000);


it("restart during the wait carries the finished answer once and names the interrupted peer", async () => {
  const lead = await bot("Recovery lead", "Recovery", "Restart", true);
  const fast = await bot("Brief", "North", "Restart");
  const slow = await bot("Details", "West", "Restart");
  const run = await start(lead, "pausework");
  const source = await turn(lead, "Recovery");
  const pending = source.call(slow, "pausework", "ask").catch(() => undefined);
  await expect.poll(() => existsSync(file("West.held")), { timeout: 15_000 }).toBe(true);
  const quick = await (await source.call(fast, "read", "ask")).json() as any;
  expect(quick.text).toContain("report from North");
  await server.stop();
  writeFileSync(file("Recovery.go"), "go");
  await server.restart();
  await pending;
  await signIn();
  const resumed = () => history("Recovery.log").filter(row => JSON.stringify(row.prompt).includes("while you were away"));
  await sweepUntil(() => expect.poll(() => resumed().length, { timeout: 20_000 }).toBe(1));
  const text = JSON.stringify(resumed()[0].prompt);
  expect(text).toContain("Brief");
  expect(text).toContain("Details");
  expect((await messages(run.threadId)).filter(m => m.text?.includes("report from North"))).toHaveLength(1);
}, 90_000);

const wakesFor = (tag: string, start: number) => history(tag + ".log").slice(start)
  .filter(row => JSON.stringify(row.prompt).includes("while you were away")).map(row => JSON.stringify(row.prompt));

/** Two teammates answer the finished lead, the third can't start: its folder is gone. */
async function strand(action: string, message = "Report", beforeAnswers?: (lead: string, run: Awaited<ReturnType<typeof start>>) => Promise<void>) {
  if (existsSync(file("Held.go"))) unlinkSync(file("Held.go"));
  const section = "Held " + action;
  const lead = await bot("Lead " + action, "Held", section, true);
  const peers = await Promise.all(["One", "Two", "Three"].map(tag => bot(tag + " " + action, tag, section)));
  const folder = file("chosen-" + action);
  mkdirSync(folder);
  await api("PATCH", "bots/" + peers[2], { cwd: folder });
  rmdirSync(folder);
  const offset = history("Held.log").length;
  const run = await start(lead, "pausework");
  const source = await turn(lead, "Held");
  const ids: string[] = [];
  for (const peer of peers) {
    const reply = await (await source.call(peer, message)).json() as any;
    expect(reply.taskId).toBeTruthy();
    ids.push(reply.taskId);
  }
  writeFileSync(file("Held.go"), "go");
  await beforeAnswers?.(lead, run);
  await expect.poll(async () => (await messages(run.threadId)).filter(m => /report from (One|Two)/.test(m.text)).length,
    { timeout: 15_000 }).toBe(2);
  const hold = () => sweepUntil(() =>
    expect.poll(async () => (await messages(run.threadId)).some(m => m.delegationHeld?.id === ids[2]), { timeout: 25_000 }).toBe(true));
  return { run, ids, folder, hold, wakes: () => wakesFor("Held", offset) };
}

it.each(["dismiss", "send-again"])("one failed start cannot strand two answers across %s", async action => {
  const { run, ids, folder, hold, wakes } = await strand(action);
  await hold();
  // The held hand-off is its outcome: the lead hears of all three now, before the owner touches it. A turn already handed to the engine
  // is never sent twice, so the restart below waits until it arrived.
  await expect.poll(() => wakes().find(text => text.includes("did not finish")), { timeout: 20_000 }).toBeTruthy();
  if (action === "send-again") {
    await server.restart();
    await signIn();
    mkdirSync(folder);
  }
  await api("POST", "delegations/" + ids[2] + "/" + action, { threadId: run.threadId });
  await server.restart();
  await signIn();
  await delay(1200);
  expect(wakes()).toHaveLength(1);
  for (const id of ids) expect(wakes()[0].split(id)).toHaveLength(2);
  expect(wakes()[0]).toContain("Three " + action + " did not finish");
  for (const name of ["One", "Two"]) expect(wakes()[0]).toContain(name + " " + action + " replied");
}, 90_000);

it("a restart between the held outcome and its delivery still tells the lead everything once", async () => {
  for (const tag of ["One", "Two"]) rmSync(file(tag + ".go"), { force: true });
  // The owner's own turn keeps the lead busy before the first answer comes, so nothing it is owed can be delivered yet.
  const { ids, hold, wakes } = await strand("restart", "pausework", async (lead, run) => {
    await expect.poll(async () => (await run.read()).status, { timeout: 15_000 }).toBe("completed");
    await expect.poll(async () => (await api("GET", "bots/" + lead)).bot.busy, { timeout: 15_000 }).toBe(false);
    unlinkSync(file("Held.go"));
    rmSync(file("Held.held"), { force: true });
    await api("POST", "bots/" + lead + "/messages", { threadId: run.threadId, text: "pausework" });
    await expect.poll(() => existsSync(file("Held.held")), { timeout: 15_000 }).toBe(true);
    for (const tag of ["One", "Two"]) writeFileSync(file(tag + ".go"), "go");
  });
  await hold();
  expect(wakes()).toEqual([]);
  await server.stop();
  writeFileSync(file("Held.go"), "go");
  await server.restart();
  await signIn();
  await sweepUntil(() => expect.poll(() => wakes()[0] ?? "", { timeout: 20_000 }).toContain("Three restart did not finish"));
  for (const name of ["One", "Two"]) expect(wakes()[0]).toContain(name + " restart replied");
  for (const id of ids) expect(wakes()[0].split(id)).toHaveLength(2);
  await server.restart();
  await signIn();
  await delay(1200);
  expect(wakes()).toHaveLength(1);
}, 120_000);

it("a stopped worker is named once alongside its teammate", async () => {
  const lead = await bot("Part lead", "Part", "Part", true);
  const peer = await bot("Interrupted", "Worker", "Part");
  const ready = await bot("Finished", "One", "Part");
  const run = await start(lead, "pausework");
  const source = await turn(lead, "Part");
  for (const id of [peer, ready]) expect((await (await source.call(id, id === peer ? "pausework" : "Report")).json() as any).taskId).toBeTruthy();
  writeFileSync(file("Part.go"), "go");
  const worker = await turn(peer, "Worker");
  await api("POST", "bots/" + peer + "/interrupt", { threadId: worker.thread });
  const wakes = () => wakesFor("Part", 0);
  await expect.poll(() => wakes()[0] ?? "", { timeout: 15_000 }).toContain("Interrupted did not finish");
  expect(wakes()[0]).toContain("Finished replied");
  expect(wakes()).toHaveLength(1);
  expect((await run.read()).status).toBe("completed");
}, 60_000);

it("an approval wait names the pending bot and releases completed answers before approval", async () => {
  const lead = await bot("Pending lead", "Pending", "Pending", true);
  const ready = await bot("Ready", "One", "Pending");
  const waiting = await bot("Review", "Two", "Pending");
  writeFileSync(file("plan.json"), JSON.stringify({ messages: [[{ tool: "Bash", ask: true, input: { command: "echo review > note.txt" } }]] }));
  const run = await start(lead, "pausework");
  const source = await turn(lead, "Pending");
  const ids = await Promise.all([ready, waiting].map(async id => (await (await source.call(id, id === ready ? "Report" : "__fixture_permission_tool__")).json() as any).taskId));
  writeFileSync(file("Pending.go"), "go");
  const thread = (await api("GET", "bots/" + waiting)).bot.threadId;
  const card = async () => (await messages(thread)).find(m => m.card?.requestHandle && !m.card.answered)?.card;
  await expect.poll(card, { timeout: 15_000 }).toBeTruthy();
  const wakes = () => wakesFor("Pending", 0);
  try {
    // the shipped collection window is 15 s from the first late answer
    await expect.poll(() => wakes()[0], { timeout: 25_000 }).toContain("Review is still waiting");
    expect(wakes()[0]).toContain(ids[0]);
  } finally {
    await api("POST", "threads/" + thread + "/respond", { requestHandle: (await card()).requestHandle, action: "deny" });
  }
  await expect.poll(() => wakes().length, { timeout: 15_000 }).toBe(2);
  expect(wakes()[1]).toContain(ids[1]);
  expect(wakes()[1]).not.toContain(ids[0]);
  expect((await messages(run.threadId)).filter(m => m.text?.includes("report from One"))).toHaveLength(1);
}, 60_000);

it("Stop during grouped ask_bot withdraws every worker before cancellation", async () => {
  const lead = await bot("Group lead", "Group", "Group", true);
  const asks = await Promise.all(["One", "Two", "Three"].map(async tag => ({ bot_id: await bot("Group " + tag, tag, "Group"), message: "pausework" })));
  writeFileSync(file("plan.json"), JSON.stringify({ reportAnswers: true, messages: [[{ via: "agents", tool: "mcp__agents__ask_bot",
    input: { ...asks[0], also_ask: asks.slice(1) } }]] }));
  const run = await start(lead, "__fixture_permission_tool__");
  const busy = () => Promise.all(asks.map(async q => !!(await api("GET", "bots/" + q.bot_id)).bot.busy));
  try {
    await expect.poll(busy, { timeout: 15_000 }).toEqual([true, true, true]);
    await api("POST", "routine-runs/" + run.id + "/cancel");
    await expect.poll(async () => (await run.read()).status, { timeout: 7000 }).toBe("cancelled");
    expect(await busy()).toEqual([false, false, false]);
  } finally {
    for (const tag of ["One", "Two", "Three"]) writeFileSync(file(tag + ".go"), "go");
  }
  await delay(1000);
  expect(wakesFor("Group", 0)).toEqual([]);
}, 60_000);

const stuckProcesses = () => readdirSync("/proc").filter(id => /^\d+$/.test(id)).map(Number).filter(id => {
  try { return id !== process.pid && readFileSync(`/proc/${id}/environ`, "utf8").includes("FAKE_STUCK_ENGINE=" + server.info.dataDir) && !/^State:\s+Z/m.test(readFileSync(`/proc/${id}/status`, "utf8")); } catch { return false; }
});
/** Every banner the desktop app gets from here on. */
async function banners() {
  const abort = new AbortController();
  const seen: any[] = [];
  const response = await fetch(server.info.url + "/api/events", { signal: abort.signal, headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret } });
  expect(response.status).toBe(200);
  void (async () => {
    let rest = "";
    const decoder = new TextDecoder();
    for await (const chunk of response.body as any) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop()!;
      for (const line of lines) if (line.startsWith("data:")) { const frame = JSON.parse(line.slice(5)); if (frame.kind === "notify") seen.push(frame.notification); }
    }
  })().catch(() => undefined);
  return { seen, close: () => abort.abort() };
}

let officeChief: string | undefined;
it.each(["every worker ends", "one worker does not end"])("Stop ends a run's own and shared workers as a Stop, never as a failure (%s)", async scenario => {
  const stuck = scenario === "one worker does not end";
  if (stuck && process.platform !== "linux") return;
  for (const tag of ["Ending", "One", "Two", "Chief"]) rmSync(file(tag + ".go"), { force: true });
  const section = "Ending " + (stuck ? "late" : "now");
  const chief = officeChief ??= await bot("Office chief", "Chief", "");
  await api("PATCH", "bots/" + chief, { chiefOfStaff: true, chiefScope: "workspace" });
  const lead = await bot("Lead " + section, "Ending", section, true);
  await api("PATCH", "bots/" + lead, { notifications: true });
  const home = await bot("Home " + section, "One", section);
  const shared = await bot("Shared " + section, "Two", "Elsewhere");
  await api("PATCH", "bots/" + shared + "/sharing", { mode: "all" });
  const late = stuck ? await bot("Late " + section, "Stuck", section) : undefined;
  const run = await start(lead, "pausework");
  const source = await turn(lead, "Ending");
  const workers = [home, shared, ...(late ? [late] : [])];
  const asks = workers.map(id => source.call(id, "pausework", "ask").catch(() => undefined));
  // The shared worker answers in its own work conversation, so its bot's threads are read, not only the open one.
  const busy = async (id: string) => ((await api("GET", "bots/" + id + "/tasks")).tasks as any[]).some(task => task.busy);
  const working = () => Promise.all(workers.map(busy));
  await turn(home, "One");
  await turn(shared, "Two");
  await expect.poll(working, { timeout: 20_000 }).toEqual(workers.map(() => true));
  const events = await banners();
  try {
    if (stuck) {
      await expect.poll(() => stuckProcesses().length, { timeout: 15_000 }).toBeGreaterThan(0);
      writeFileSync(file("stays"), "");
      for (const id of stuckProcesses()) process.kill(id, "SIGSTOP");
    }
    const pressed = await fetch(server.info.url + "/api/routine-runs/" + run.id + "/cancel", { method: "POST", headers: {
      "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret } });
    const answer = await pressed.json() as any;
    expect({ status: pressed.status, error: answer.error }).toEqual(stuck ? { status: 409, error: ENGINE_STOP_UNCONFIRMED_SENTENCE } : { status: 200, error: undefined });
    expect((await run.read()).status).toBe("cancelled");
    expect(await busy(home)).toBe(false);
    expect(await busy(shared)).toBe(false);
    await delay(2000);
    expect((await run.read()).status).toBe("cancelled");
    const incidents = ((await api("GET", "bots/" + chief + "/tasks")).tasks as any[]).filter(task => /incident/i.test(task.title ?? ""));
    expect({ failureBanners: events.seen.filter(n => n.kind === "routine-failed").length, chiefTurns: history("Chief.log").length, incidents: incidents.length })
      .toEqual({ failureBanners: 0, chiefTurns: 0, incidents: 0 });
    expect(wakesFor("Ending", 0)).toEqual([]);
  } finally {
    events.close();
    rmSync(file("stays"), { force: true });
    if (stuck) for (const id of stuckProcesses()) process.kill(id, "SIGKILL");
    for (const tag of ["Ending", "One", "Two"]) writeFileSync(file(tag + ".go"), "go");
    await Promise.all(asks);
  }
}, 90_000);

it.runIf(process.platform === "linux").each(["Cancel run", "Stop on this computer", "Stop the whole bot"])("%s says that a worker of the run could not be confirmed as stopped", async button => {
  const leadDone = button !== "Stop the whole bot";
  rmSync(file("Ending.go"), { force: true });
  const lead = await bot("Lead " + button, "Ending", button, true);
  const worker = await bot("Worker " + button, "Stuck", button === "Cancel run" ? "Elsewhere" : button);
  if (button === "Cancel run") await api("PATCH", "bots/" + worker + "/sharing", { mode: "all" });
  if (leadDone) {
    await api("PATCH", "bots/" + lead, { computer: null, acknowledgeLocalAuto: true, hostComputerConsent: "ask" });
    writeFileSync(file("plan.json"), JSON.stringify({ messages: [
      [{ via: "agents", tool: "mcp__agents__ask_bot", input: { bot_id: worker, message: "pausework" } }],
      [{ via: "computer", tool: "mcp__computer__health_report", input: {} }],
    ] }));
  }
  const run = await start(lead, leadDone ? "__fixture_permission_tool__" : "pausework");
  let asking: Promise<unknown> | undefined;
  if (!leadDone) asking = (await turn(lead, "Ending")).call(worker, "pausework", "ask").catch(() => undefined);
  const work = async () => ((await api("GET", "bots/" + worker + "/tasks")).tasks as any[]).find(task => task.busy)?.threadId;
  await expect.poll(work, { timeout: 20_000 }).toBeTruthy();
  const workThread = await work();
  try {
    if (leadDone) {
      await expect.poll(async () => (await run.read()).status, { timeout: 60_000 }).toBe("needs-you");
      await expect.poll(async () => (await api("GET", "bots/" + lead)).bot.busy === true, { timeout: 10_000 }).toBe(false);
    }
    expect(await work(), "setup: the worker outlives the lead's turn").toBe(workThread);
    await expect.poll(() => stuckProcesses().length, { timeout: 15_000 }).toBeGreaterThan(0);
    writeFileSync(file("stays"), "");
    for (const id of stuckProcesses()) process.kill(id, "SIGSTOP");
    const [path, body] = button === "Cancel run" ? ["routine-runs/" + run.id + "/cancel"]
      : button === "Stop on this computer" ? ["local-computer/interrupt", {}] : ["bots/" + lead + "/interrupt", { all: true }];
    const pressed = await fetch(server.info.url + "/api/" + path, { method: "POST", body: JSON.stringify(body ?? {}), headers: {
      "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret } });
    const answer = await pressed.json() as any;
    if (button === "Cancel run") expect({ status: pressed.status, error: answer.error }).toEqual({ status: 409, error: ENGINE_STOP_UNCONFIRMED_SENTENCE });
    else if (button === "Stop on this computer") expect(answer).toMatchObject({ ok: false, stopped: [{ botId: lead, threadId: run.threadId }], failed: [{ botId: worker, threadId: workThread }] });
    else expect(answer).toEqual({ ok: true, stopped: 0, unconfirmed: 1 });
    expect((await run.read()).status).toBe("cancelled");
  } finally {
    rmSync(file("stays"), { force: true });
    for (const id of stuckProcesses()) process.kill(id, "SIGKILL");
    writeFileSync(file("Ending.go"), "go");
    await asking;
  }
}, 150_000);
