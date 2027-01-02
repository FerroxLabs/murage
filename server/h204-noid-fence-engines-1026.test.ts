// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const directory = dirname(fileURLToPath(import.meta.url));
const door = "d".repeat(64);
let fixture: VerificationServer;
let desktop: Record<string, string>;

async function api(method: string, route: string, body?: unknown, forwarded = false) {
  const headers = forwarded ? { "x-murage-companion": "1", "x-murage-door-token": door } : desktop;
  const response = await fetch(fixture.info.url + route, {
    method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await response.text();
  let payload: any = raw;
  try { payload = JSON.parse(raw); } catch { /* a plain response */ }
  return { status: response.status, body: payload };
}

const engines = {
  claude: ["claudeAgent", "fake-claude-cli.ts", {}],
  muse: ["museCode", "fake-muse-cli.ts", { META_API_KEY: "meta-fixture-key", FAKE_MUSE_GRANT: "sessionMcp" }],
  agy: ["antigravityAgent", "fake-agy-cli.ts", {}],
  box: ["boxAgent", "", {}],
} as const;
type Engine = keyof typeof engines;
type Route = "room" | "direct";
const dataFile = (name: string) => join(fixture.info.dataDir, name);
const put = (name: string, content = "") => writeFileSync(dataFile(name), content);
const exists = (name: string) => existsSync(dataFile(name));
const events = (name: string) => exists(name) ? readFileSync(dataFile(name), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const poll = <T>(read: () => T, message: string, timeout = 9_000) => expect.poll(read, { timeout, interval: 100, message });

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { env: { MURAGE_COMPANION_TOKEN: door }, instrumentationSource: `
    process.env.NODE_ENV = 'test';
    await import(${JSON.stringify(pathToFileURL(join(directory, "testing/fake-engine-unwrapped-preload.mjs")).href)});
    const fs = await import('node:fs'), path = await import('node:path');
    const data = process.env.MURAGE_DATA_DIR;
    const file = name => path.join(data, name);
    const exists = name => fs.existsSync(file(name));
    const read = name => fs.readFileSync(file(name), 'utf8');
    const write = (name, value = '') => fs.writeFileSync(file(name), value);
    const emit = (thread, event) => fs.appendFileSync(file(thread + '.events'), JSON.stringify(event) + String.fromCharCode(10));
    const park = (thread, name) => new Promise(resolve => {
      write(thread + '.' + name + '.waiting');
      const timer = setInterval(() => { if (exists(thread + '.' + name + '.release')) { clearInterval(timer); resolve(); } }, 10);
      timer.unref();
    });
    const once = (thread, name) => exists(thread + '.' + name + '.arm') && !exists(thread + '.' + name + '.waiting');
    globalThis.__h204DriverStart = thread => once(thread, 'driver') ? park(thread, 'driver') : undefined;
    globalThis.__h204Entry = thread => once(thread, 'entry') ? park(thread, 'entry') : undefined;
    globalThis.__h204Prewarm = thread => once(thread, 'prewarm') ? park(thread, 'prewarm') : undefined;
    globalThis.__h204MuseSetup = thread => once(thread, 'muse-setup') ? park(thread, 'muse-setup') : undefined;
    globalThis.__h204Hosts = new WeakMap();
    // Only the idle-host seed in the direct Muse fixture needs a completion source on base.
    // The W-MUSE-DONE witness checks the real emit path, with no seed.
    const seedSources = new Map();
    globalThis.__h204Seed = (thread, turnId, source) => {
      if (!exists(thread + '.seed.arm')) return;
      fs.unlinkSync(file(thread + '.seed.arm'));
      seedSources.set(turnId, source);
    };
    globalThis.__h204SeedSource = id => {
      const source = seedSources.get(id);
      seedSources.delete(id);
      return source;
    };
    globalThis.__h204ServerStart = (thread, phase = 'server') => once(thread, phase) ? park(thread, phase) : undefined;
    globalThis.__h204Lifecycle = (thread, kind) => emit(thread, { kind });
    const children = new Set();
    const kill = process.kill.bind(process);
    // Keep an exact, real fixture child alive in spite of its driver's stop, and leave the liveness checks intact.
    process.kill = (pid, signal) => signal && children.has(Math.abs(pid)) ? true : kill(pid, signal);
    globalThis.__h204Child = (thread, kind, child) => {
      if (!child.pid) return;
      const pid = child.pid;
      emit(thread, { kind: kind + '-launch', pid }); write(thread + '.' + kind + '.launched');
      child.once('close', () => { children.delete(pid); emit(thread, { kind: kind + '-exit', pid }); });
      if (!once(thread, kind)) return;
      children.add(pid);
      if (kind === 'cli' || kind === 'muse') child.stdin.end = () => child.stdin;
      write(thread + '.' + kind + '.waiting');
      const timer = setInterval(() => {
        if (!children.has(pid) || exists(thread + '.' + kind + '.release')) {
          clearInterval(timer);
          if (children.delete(pid)) { try { kill(pid, 'SIGKILL'); } catch { /* already exited */ } }
        }
      }, 20);
      timer.unref();
    };
    globalThis.__h204Mount = (thread, name, launch, ...args) => {
      if (!['murage-memory', 'agents'].includes(name) || !once(thread, 'mount')) return launch(...args);
      const [command, argv, env, ...rest] = args;
      const child = launch(process.execPath, [${JSON.stringify(join(directory, "testing/fake-idle-mcp.mjs"))}], { ...env, FIXTURE_OUTLIVE_TRANSPORT: '1' }, ...rest);
      globalThis.__h204Child(thread, 'mount', child);
      return child;
    };
    globalThis.__h204MountedStartup = thread => once(thread, 'native') ? park(thread, 'native') : undefined; globalThis.__h204SubmissionReady = thread => exists(thread + '.submission.arm');
    globalThis.__h204BeforeCli = thread => once(thread, 'before-cli') ? park(thread, 'before-cli') : undefined;
    globalThis.__h204RelayBuild = thread => {
      if (!exists(thread + '.mount.waiting') || !once(thread, 'relay-build')) return;
      return park(thread, 'relay-build').then(() => { throw new Error('fixture relay build failed after starting a mount'); });
    };
    const { registerHooks } = await import('node:module');
    const inject = (source, original, replacement) => {
      if (!source.includes(original)) throw new Error('H204 fixture anchor missing: ' + original);
      return source.replace(original, replacement);
    };
    registerHooks({ load(url, ctx, next) {
      const loaded = next(url, ctx);
      const source = () => fs.readFileSync(new URL(url), 'utf8');
      if (url.endsWith('/drivers/claude.ts')) return { ...loaded, source: inject(inject(inject(inject(inject(inject(inject(source(),
        'turnEntries.set(turnId, pe);',
        'turnEntries.set(turnId, pe); const h204Prewarm = globalThis.__h204Prewarm(threadId); if (h204Prewarm) await h204Prewarm;'),
        'if (!relaunch) turnEntries.set(turnId, e);',
        'if (!relaunch) turnEntries.set(turnId, e); const h204Entry = globalThis.__h204Entry(threadId); if (h204Entry) await h204Entry;'),
        'await stopGate.step(e, resolveClaudeTurnModel(turn.model, turnEnvironment, unsettledPayer))',
        'await stopGate.step(e, Promise.resolve(globalThis.__h204DriverStart(threadId)).then(() => resolveClaudeTurnModel(turn.model, turnEnvironment, unsettledPayer)))'),
        'sessions.set(threadId, session);',
        'sessions.set(threadId, session); globalThis.__h204Child(threadId, "cli", child);'),
        '// Stop reached this logical turn while it was still setting up',
        'const beforeCli = globalThis.__h204BeforeCli(threadId); if (beforeCli) await beforeCli; // Stop reached this logical turn while it was still setting up'),
        'mcpGate = await stopGate.step(e, gateMcpServers(session, threadId, Object.keys(mcpServers), () => turnId, cancelledBeforeWrite));',
        'mcpGate = await stopGate.step(e, Promise.resolve(globalThis.__h204MountedStartup(threadId)).then(() => globalThis.__h204SubmissionReady(threadId) ? { missing: [], required: [], readiness: "ready", loading: [] } : gateMcpServers(session, threadId, Object.keys(mcpServers), () => turnId, cancelledBeforeWrite)));'),
        'return await s.closedResult ? { confirmed: true } : { confirmed: false, reason: "timeout" };',
        'const closed = await s.closedResult; globalThis.__h204Lifecycle(threadId, closed ? "submission-close-confirmed" : "submission-close-unconfirmed"); return closed ? { confirmed: true } : { confirmed: false, reason: "timeout" };') };
      if (url.endsWith('/drivers/muse-code.ts')) return { ...loaded, source: inject(inject(inject(inject(inject(inject(inject(source(),
        'for (const listener of listeners) listener(full',
        'const seed = full.type === "turn.completed" && globalThis.__h204SeedSource(full.turnId); if (seed) { for (const listener of listeners) listener(full, seed); return; } for (const listener of listeners) listener(full'),
        'entryThreads.set(e, state);',
        'entryThreads.set(e, state); globalThis.__h204Seed(turn.threadId, turnId, turn.sourceContext); const h204Entry = globalThis.__h204Entry(turn.threadId); if (h204Entry) await h204Entry;'),
        'register?.(host);',
        'globalThis.__h204Hosts.set(host, child); register?.(host);'),
        'state.host = launch;',
        'state.host = launch; globalThis.__h204Child(state.threadId, "muse", globalThis.__h204Hosts.get(launch));'),
        'await gate.step(e, initialModels);',
        'await gate.step(e, Promise.resolve(globalThis.__h204DriverStart(turn.threadId)).then(() => initialModels));'),
        'host.owner = active.turnId;\\n      state.host = host;',
        'host.owner = active.turnId; state.host = host; const h204Setup = globalThis.__h204MuseSetup(turn.threadId); if (h204Setup) await h204Setup;'),
        'if (!closing) {',
        'if (!closing) { if (host.state) globalThis.__h204Lifecycle(host.state.threadId, "host-close-attempt");') };
      if (url.endsWith('/drivers/cli-mount-relay.ts')) return { ...loaded, source: inject(inject(source(),
        'child = launchMount(entry.command as string, entry.args as string[], chatMcpChildEnv(entry.env), turn.cwd ?? probeFolder(), turn.hostPowerOwnerTurn === true);',
        'child = globalThis.__h204Mount(turn.threadId, name, launchMount, entry.command as string, entry.args as string[], chatMcpChildEnv(entry.env), turn.cwd ?? probeFolder(), turn.hostPowerOwnerTurn === true);'),
        'relay.#children.push({ name, transport, descendants, teardown });\\n        descendants.track();',
        'relay.#children.push({ name, transport, descendants, teardown }); descendants.track(); const hold = globalThis.__h204RelayBuild(turn.threadId); if (hold) await hold;') };
      if (url.endsWith('/server/index.ts')) return { ...loaded, source: inject(inject(inject(inject(inject(source(),
        'throw refused();\\n  }\\n  // SR09 (c):',
        'globalThis.__h204Lifecycle(threadId, "fence-refused"); throw refused();\\n  }\\n  // SR09 (c):'),
        'if (internalTurnOwners.get(threadId)?.generation !== internalGeneration) {',
        'const h204RoomPreparation = globalThis.__h204ServerStart(threadId, "prepare"); if (h204RoomPreparation) await h204RoomPreparation; if (internalTurnOwners.get(threadId)?.generation !== internalGeneration) {'),
        'if (!directTurnClaimIsCurrent(bot.id, dispatchClaimId, threadId)) {',
        'const h204DirectPreparation = globalThis.__h204ServerStart(threadId, "prepare"); if (h204DirectPreparation) await h204DirectPreparation; if (!directTurnClaimIsCurrent(bot.id, dispatchClaimId, threadId)) {'),
        'return key ? spendGate.dispatchStart(key, turn.threadId, dispatch) : dispatch();',
        'const hold = globalThis.__h204ServerStart(turn.threadId); const submit = () => key ? spendGate.dispatchStart(key, turn.threadId, dispatch) : dispatch(); return hold ? hold.then(submit).finally(() => globalThis.__h204Lifecycle(turn.threadId, "server-released")) : submit();'),
        'if (left > 0) noIdRetiresPending.set(threadId, left); else noIdRetiresPending.delete(threadId); });',
        'if (left > 0) noIdRetiresPending.set(threadId, left); else noIdRetiresPending.delete(threadId); globalThis.__h204Lifecycle(threadId, "retire-ended"); });') };
      return loaded;
    } });
    const { Store } = await import(${JSON.stringify(pathToFileURL(join(directory, "store.ts")).href)});
    const patchBot = Store.prototype.patchBot;
    Store.prototype.patchBot = function(id, patch, ...args) {
      if (exists(id + '.draft.arm')) {
        fs.unlinkSync(file(id + '.draft.arm'));
        patch = { ...patch, draftOnly: true };
      }
      return patchBot.apply(this, [id, patch, ...args]);
    };
    const leases = new Set(), mapSet = Map.prototype.set;
    Map.prototype.set = function(k, v) {
      if (v && typeof v === 'object' && typeof v.onLedgerRefused === 'function' && typeof v.attach === 'function' && typeof v.admissionNotLaunched === 'function') leases.add(v);
      return mapSet.call(this, k, v);
    };
    setInterval(() => {
      for (const lease of leases) {
        const thread = lease.identity.threadId, arm = thread + '.refuse.arm';
        if (lease.state !== 'open' || lease.providerTurnId || !exists(arm)) continue;
        fs.unlinkSync(file(arm));
        lease.onLedgerRefused({ state: 'checking', reason: 'not-built' });
        emit(thread, { kind: 'refused', id: lease.providerTurnId });
      }
    }, 20).unref();
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(directory, "drivers/builtIn.ts")).href)});
    for (const [kind] of Object.values(${JSON.stringify(engines)})) {
      const driver = BUILT_IN_DRIVERS.find(d => d.driverKind === kind), create = driver.create.bind(driver);
      driver.create = async input => {
        const instance = await create(input);
        if (!input.instanceId.startsWith('h204-')) return instance;
        const adapter = instance.adapter;
        const send = adapter.sendTurn.bind(adapter), interrupt = adapter.interruptTurn.bind(adapter);
        adapter.sendTurn = async turn => {
          const thread = turn.threadId;
          if (turn.prewarm) return send(turn);
          emit(thread, { kind: 'send' });
          // Parked engines use the existing design probe setup. There is no supported close operation on these engines.
          if (once(thread, 'parked')) {
            await park(thread, 'parked');
            emit(thread, { kind: 'handback' });
            return { turnId: 'fixture-handback' };
          }
          const hold = once(thread, 'handback') ? park(thread, 'handback') : undefined;
          let accepted;
          try {
            const beforePrepare = turn.beforePrepare;
            const input = exists(thread + '.submission.arm') ? { ...turn, beforePrepare() {
              if (exists(thread + '.mount.waiting') && exists(thread + '.cli.launched') && once(thread, 'submission')) {
                write(thread + '.submission.waiting');
                throw Object.assign(new Error('MEMORY_CONTEXT_REVOKED'), { code: 'MEMORY_CONTEXT_REVOKED' });
              }
              beforePrepare?.();
            } } : turn;
            accepted = await send(input);
            return accepted;
          } finally {
            emit(thread, { kind: 'driver-returned' });
            if (hold) await hold;
            emit(thread, { kind: 'handback', id: accepted?.turnId });
          }
        };
        adapter.interruptTurn = async (...args) => {
          const [thread, id] = args;
          emit(thread, { kind: 'stop', exact: id !== undefined });
          try {
            const result = await interrupt(...args);
            emit(thread, { kind: 'stopped', exact: id !== undefined, confirmed: result?.closeConfirmed });
            return result;
          } catch (error) {
            emit(thread, { kind: 'stopped', exact: id !== undefined, error: String(error) });
            throw error;
          }
        };
        const close = adapter.closeThread?.bind(adapter);
        if (close) adapter.closeThread = async thread => {
          const result = await close(thread);
          emit(thread, { kind: 'close-proof', result });
          return result;
        };
        return instance;
      };
    }
    const config = JSON.parse(read('config.json'));
    config.computer = { ...config.computer, defaultForNewBots: 'off' };
    config.features = { ...config.features, warmS2r: true };
    for (const [name, [driver, cliName, environment]] of Object.entries(${JSON.stringify(engines)})) {
      const cli = path.join(${JSON.stringify(join(directory, "testing"))}, cliName);
      if (cliName) fs.chmodSync(cli, 0o755);
      config.instances['h204-' + name] = {
        driver, displayName: 'H204 ' + name, config: cliName ? { cli, fullAuto: true } : {},
        environment: { ...environment, ...(name === 'muse' ? { FAKE_MUSE_LOG: file('muse-cli') } : {}) },
      };
    }
    write('config.json', JSON.stringify(config));
  ` });
  const secret = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret.secret };
}, 30_000);
afterAll(async () => { await fixture?.close(); });

async function conversation(engine: Engine, route: Route, draftOnly = false) {
  const instanceId = "h204-" + engine;
  const selection = (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === instanceId);
  expect(selection, "setup: fixture engine listed").toBeTruthy();
  const created = await api("POST", "/api/bots", { name: "Fixture " + engine, modelSelection: { instanceId, model: selection.models.options[0].id } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  if (draftOnly) put(bot.id + ".draft.arm");
  if (engine !== "box") expect((await api("PATCH", "/api/bots/" + bot.id, { computer: "off", browser: false, composio: false })).status).toBe(200);
  let thread = bot.threadId as string;
  let routePath = "/api/bots/" + bot.id;
  if (route === "room") {
    const createdRoom = await api("POST", "/api/groups", { name: "Fixture room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(createdRoom.status, JSON.stringify(createdRoom.body)).toBe(201);
    thread = createdRoom.body.group.threadId;
    routePath = "/api/groups/" + createdRoom.body.group.id;
  }
  return {
    thread, routePath,
    idle: async () => {
      const current = (await api("GET", "/api/bots?messages=0")).body;
      return route === "room" ? !current.groups.find((row: any) => row.threadId === thread)?.busyBotId
        : !current.bots.find((row: any) => row.id === bot.id)?.busy;
    },
    mark: (phase: string, state: string) => put(thread + "." + phase + "." + state),
    marked: (phase: string, state: string) => exists(thread + "." + phase + "." + state),
    post: (text: string, forwarded = false) => api("POST", routePath + "/messages", { text, ...(route === "direct" ? { threadId: thread } : {}) }, forwarded),
    messages: async () => (await api("GET", "/api/threads/" + thread + "/messages?limit=200")).body.messages as any[],
    history: () => events(thread + ".events"),
    refused: () => readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes(thread) && line.includes("MEMORY_CONTEXT_REVOKED")).length,
  };
}
type Chat = Awaited<ReturnType<typeof conversation>>;

async function refuse(chat: Chat, phase: string, text = "First fixture message", waitRetire = true) {
  chat.mark(phase, "arm");
  if (["driver", "native", "entry", "muse-setup", "before-cli", "relay-build"].includes(phase)) chat.mark("handback", "arm");
  expect((await chat.post(text)).status).toBe(202);
  await poll(() => chat.marked(phase, "waiting"), "setup: refused send has reached its hold").toBe(true);
  chat.mark("refuse", "arm");
  await poll(() => chat.history().some(e => e.kind === "refused" && e.id === undefined), "setup: real lease refused before handback").toBe(true);
  if (waitRetire) await waitForRetire(chat, 1);
}

async function waitForRetire(chat: Chat, count: number) {
  await poll(() => chat.history().filter(e => e.kind === "retire-ended").length, "the lease's id-less retire finished", 18_000).toBeGreaterThanOrEqual(count);
}

async function send(chat: Chat, text: string, forwarded = false) {
  const before = chat.history().filter(e => e.kind === "send").length;
  const refused = chat.refused();
  const fenceRefusals = chat.history().filter(e => e.kind === "fence-refused").length;
  const result = await chat.post(text, forwarded);
  expect(result.status, JSON.stringify(result.body)).toBe(202);
  const deadline = Date.now() + 6_000;
  do {
    const rows = await chat.messages();
    const at = rows.findIndex(row => row.role === "user" && row.text === text);
    if (at >= 0 && rows.slice(at + 1).some(row => row.role === "bot" && row.provenance === "provider")) return "answered";
    if (chat.history().filter(e => e.kind === "fence-refused").length > fenceRefusals || chat.refused() > refused || at >= 0 && rows.slice(at + 1).some(row =>
      row.role === "bot" && /MEMORY_CONTEXT_REVOKED|could not get ready|no longer available/.test(
        [row.text, row.tool?.name, row.tool?.errorDetails].join(" ")))) return "refused";
    await wait(100);
  } while (Date.now() < deadline);
  return chat.history().filter(e => e.kind === "send").length > before ? "dispatched" : "pending";
}

for (const engine of ["claude", "muse"] as const) for (const route of ["room", "direct"] as const) {
  it(`W1 ${engine} ${route} opens the chat once a refused driver send ends`, async () => {
    const chat = await conversation(engine, route);
    await refuse(chat, "driver");
    chat.mark("driver", "release");
    chat.mark("handback", "release");
    await poll(() => chat.history().some(e => e.kind === "handback"), "setup: refused dispatch handed back").toBe(true);
    const first = await send(chat, "First owner retry");
    const next = first === "answered" ? first : await send(chat, "Second owner retry");
    expect(next, JSON.stringify(chat.history())).toBe("answered");
  }, 45_000);
}

for (const engine of ["agy", "box"] as const) {
  it(`G room ${engine} remains fenced after the late handback`, async () => {
    const chat = await conversation(engine, "room");
    await refuse(chat, "parked");
    chat.mark("parked", "release");
    await poll(() => chat.history().some(e => e.kind === "handback"), "the old dispatch handed back its id").toBe(true);
    const first = await send(chat, "Parked owner retry 1");
    expect({ first, dispatches: chat.history().filter(e => e.kind === "send").length }).toEqual({ first: "refused", dispatches: 1 });
    await waitForRetire(chat, 2);
    expect(await send(chat, "Parked owner retry 2")).toBe("refused");
    expect(chat.history().filter(e => e.kind === "send"), "no new parked engine dispatch").toHaveLength(1);
  }, 40_000);
}

// H204p (DECIDED :25687, Sean's sentence SEAN-YES :33222): Antigravity and BoxAgent do not recover a refused turn in 1.0.26, so the owner's
// send refused at that fence gets one row, the restart line, on both routes; where recovery ships (Claude) the row keeps the not-started line.
const RESTART_LINE = "Murage couldn't start this reply. Restart Murage, then send it again.";
const NOT_STARTED_LINE = "Murage couldn't start this reply. Send it again.";
async function fencedRows(chat: Chat, text: string) {
  expect((await chat.post(text)).status).toBe(202);
  const after = async () => {
    const all = await chat.messages(), at = all.findIndex(row => row.role === "user" && row.text === text);
    return at < 0 ? [] : all.slice(at + 1).filter(row => row.role === "bot");
  };
  await poll(async () => (await after()).length, "the owner's send refused at the fence gets a row").toBeGreaterThan(0);
  await wait(1_000);
  return (await after()).map(row => `${row.kind}:${row.tool?.ok}:${row.text ?? row.tool?.name}`);
}
for (const engine of ["agy", "box"] as const) for (const route of ["room", "direct"] as const) {
  it(`H204p ${engine} ${route} the owner's fenced send is told to restart Murage`, async () => {
    const chat = await conversation(engine, route);
    await refuse(chat, "parked");
    chat.mark("parked", "release");
    await poll(() => chat.history().some(e => e.kind === "handback"), "setup: the old dispatch handed back its id").toBe(true);
    expect(await fencedRows(chat, "Owner send at the parked fence"), "H204p one failed row with Sean's restart line").toEqual([`activity:false:${RESTART_LINE}`]);
    expect(chat.history().filter(e => e.kind === "send"), "no new engine dispatch").toHaveLength(1);
  }, 40_000);
}
for (const route of ["room", "direct"] as const) it(`H204p claude ${route} a recoverable fence keeps the not-started line`, async () => {
  const chat = await conversation("claude", route);
  await refuse(chat, "entry");
  try {
    expect(await fencedRows(chat, "Owner send at the held entry"), "H204p Claude keeps its words").toEqual([`activity:false:${NOT_STARTED_LINE}`]);
  } finally { chat.mark("entry", "release"); chat.mark("handback", "release"); }
}, 40_000);

for (const engine of ["claude", "muse"] as const) for (const route of ["room", "direct"] as const) {
  it(`W1b ${engine} ${route} retires the idle engine and answers the first owner send`, async () => {
    const chat = await conversation(engine, route);
    if (engine === "muse" && route === "direct") chat.mark("seed", "arm");
    expect(await send(chat, "Create the idle fixture session")).toBe("answered");
    await poll(chat.idle, "the native process finished its earlier turn").toBe(true);
    const native = engine === "claude" ? "cli" : "muse";
    const idlePid = chat.history().find(e => e.kind === native + "-launch")?.pid;
    expect(idlePid, "setup: a native process answered").toBeGreaterThan(0);
    expect(chat.history().some(e => e.kind === native + "-exit" && e.pid === idlePid), "setup: the process is idle and alive").toBe(false);
    await refuse(chat, "prepare", "Refuse without entering the idle engine");
    if (route === "room") {
      chat.mark("prepare", "release");
      await poll(chat.idle, "the refused room preparation ended").toBe(true);
    }
    try {
      expect(await send(chat, "First owner send after the idle close"), JSON.stringify(chat.history())).toBe("answered");
      expect(chat.history().some(e => e.kind === native + "-exit" && e.pid === idlePid), "the old idle process was closed").toBe(true);
      expect(chat.history().some(e => e.kind === native + "-launch" && e.pid !== idlePid), "a new process answered the owner").toBe(true);
    } finally { chat.mark("prepare", "release"); }
  }, 50_000);

  it.each(["W2b", "G-W2b"] as const)(`%s ${engine} ${route} handles a held server callback`, async check => {
    const chat = await conversation(engine, route);
    await refuse(chat, "server");
    const dispatches = () => chat.history().filter(e => e.kind === "send").length;
    const beforeRelease = await send(chat, "Owner send while the old server dispatch is held").then(owner => {
      const count = dispatches();
      if (check === "W2b") expect({ owner, dispatches: count }, "the fresh owner turn answered before releasing the refused callback").toEqual({ owner: "answered", dispatches: 1 });
      return count;
    }).finally(async () => {
      chat.mark("server", "release");
      await poll(() => chat.history().some(e => e.kind === "server-released"), "the old server dispatch returned").toBe(true);
    });
    expect(dispatches(), "releasing the refused callback did not dispatch to the engine").toBe(beforeRelease);
  }, 45_000);

  it(`W5 ${engine} ${route} quiet Stop has the legacy response and does not write a row`, async () => {
    const chat = await conversation(engine, route);
    const before = await chat.messages();
    const stop = await api("POST", chat.routePath + "/interrupt", { threadId: chat.thread });
    // 3fe4634ca73: a room with nothing running says that nothing was stopped
    expect(stop).toEqual({ status: 200, body: route === "room" ? { ok: true, stopped: false } : { ok: true } });
    expect(await chat.messages()).toEqual(before);
    if (route === "direct") expect(chat.history().filter(e => e.kind === "stopped")).toEqual([{ kind: "stopped", exact: false }]);
  }, 20_000);
}

for (const route of ["room", "direct"] as const) {
it.each(["cli", "mount"] as const)(`W3 Claude ${route} refuses beside a live %s and recovers after its death`, async kind => {
  const chat = await conversation("claude", route);
  chat.mark(kind, "arm");
  try {
    await refuse(chat, "native");
    chat.mark("native", "release");
    chat.mark("handback", "release");
    expect(chat.marked(kind, "waiting"), "setup: the process was launched").toBe(true);
    if (kind === "mount") await poll(() => chat.history().some(e => e.kind === "cli-exit"), "setup: Claude CLI died while its mount lived").toBe(true);
    const evidence = chat.history();
    const starts = evidence.filter(e => e.kind === "send").length;
    const stopErrors = evidence.filter(e => e.kind === "stopped" && e.error);
    expect(await send(chat, "Owner retry beside the live old process")).toBe("refused");
    expect(chat.history().filter(e => e.kind === "stop").length, "the owner retry asked the real Stop again").toBeGreaterThan(evidence.filter(e => e.kind === "stop").length);
    await waitForRetire(chat, 2);
    const attempts = chat.history().filter(e => e.kind === "stop").length;
    expect(await send(chat, "Second owner retry beside the live old process")).toBe("refused");
    if (kind === "cli") expect(chat.history().filter(e => e.kind === "stop").length, "a throwing Stop leaves a retry for the next owner send").toBeGreaterThan(attempts);
    expect(chat.history().filter(e => e.kind === "send"), "no new driver dispatch beside a live process").toHaveLength(starts);
    expect(chat.history().some(e => e.kind === kind + "-exit"), "setup: the old process remained alive").toBe(false);
    if (kind === "cli") {
      expect(chat.history().filter(e => e.kind === "stopped" && e.error).length, "M3: the owner's send re-tried the throwing Stop").toBeGreaterThan(stopErrors.length);
    }
  } finally {
    chat.mark(kind, "release");
    chat.mark("native", "release");
    chat.mark("handback", "release");
  }
  await poll(() => chat.history().some(e => e.kind === kind + "-exit"), "the old process actually exited").toBe(true);
  await waitForRetire(chat, 3);
  const retry = await send(chat, "Owner observes the old process gone");
  if (retry === "refused") await waitForRetire(chat, 4);
  expect(retry === "refused" ? await send(chat, "Owner next send after process death") : retry).toBe("answered");
}, 65_000);
}

for (const engine of ["claude", "muse"] as const) for (const route of ["room", "direct"] as const) {
  it(`W2 ${engine} ${route} keeps the first driver's held start fenced`, async () => {
    const chat = await conversation(engine, route);
    await refuse(chat, "entry");
    try {
      expect(await send(chat, "Owner retry while the driver entry is held")).toBe("refused");
      await waitForRetire(chat, 2);
      expect(await send(chat, "Second owner retry while the driver entry is held")).toBe("refused");
      expect(chat.history().filter(e => e.kind === "send")).toHaveLength(1);
    } finally { chat.mark("entry", "release"); }
    try {
      await poll(() => chat.history().some(e => e.kind === "driver-returned"), "the marked entry ended").toBe(true);
      await waitForRetire(chat, 3);
      expect(await send(chat, "Owner retries after the driver entry ends")).toBe("refused");
      await waitForRetire(chat, 4);
      expect(await send(chat, "Owner send after the entry was closed")).toBe("answered");
    } finally { chat.mark("handback", "release"); }
  }, 50_000);

  it(`W4 ${engine} ${route} a forwarded send never authorizes a retry`, async () => {
    const chat = await conversation(engine, route);
    await refuse(chat, "entry");
    try {
      expect(await send(chat, "Forwarded fixture send", true)).toBe("refused");
      expect(chat.history().filter(e => e.kind === "stop"), "the forwarded send did not ask the driver to stop").toHaveLength(1);
      expect(chat.history().filter(e => e.kind === "send")).toHaveLength(1);
      expect(await send(chat, "Owner retry after the forwarded send")).toBe("refused");
      await waitForRetire(chat, 2);
    } finally { chat.mark("entry", "release"); }
    try {
      await poll(() => chat.history().some(e => e.kind === "driver-returned"), "the marked entry ended").toBe(true);
      expect(await send(chat, "Owner authorizes the retry")).toBe("refused");
      await waitForRetire(chat, 3);
      expect(await send(chat, "Owner send after recovery")).toBe("answered");
    } finally { chat.mark("handback", "release"); }
  }, 50_000);

  it(`W6 ${engine} ${route} ten threads recover independently`, async () => {
    const chats: Chat[] = [];
    for (let n = 0; n < 10; n++) chats.push(await conversation(engine, route));
    try {
      await Promise.all(chats.map(chat => refuse(chat, "entry")));
      for (let n = 0; n < chats.length; n++) {
        const chat = chats[n]!;
        chat.mark("entry", "release");
        await poll(() => chat.history().some(e => e.kind === "driver-returned"), "the selected marked entry ended").toBe(true);
        expect(await send(chat, "Release this thread only")).toBe("refused");
        await waitForRetire(chat, 2);
        expect(await send(chat, "Answer on this thread only")).toBe("answered");
        chat.mark("handback", "release");
        for (const other of chats.slice(n + 1)) {
          expect(other.history().filter(e => e.kind === "retire-ended")).toHaveLength(1);
          expect(other.history().filter(e => e.kind === "send")).toHaveLength(1);
        }
      }
    } finally {
      for (const chat of chats) {
        chat.mark("entry", "release");
        chat.mark("handback", "release");
      }
    }
  }, 120_000);
}

for (const route of ["room", "direct"] as const) it(`W3 Muse ${route} refuses beside its live old host and recovers after its death`, async () => {
  const chat = await conversation("muse", route);
  if (route === "direct") chat.mark("seed", "arm");
  chat.mark("muse", "arm");
  try {
    expect(await send(chat, "Create the Muse fixture host")).toBe("answered");
    await poll(chat.idle, "the Muse host finished its earlier turn").toBe(true);
    expect(chat.marked("muse", "waiting")).toBe(true);
    await refuse(chat, "prepare");
    if (route === "room") {
      chat.mark("prepare", "release");
      await poll(chat.idle, "the refused room preparation ended").toBe(true);
    }
    expect(await send(chat, "Owner retry while Muse's host lives")).toBe("refused");
    await waitForRetire(chat, 2);
    expect(await send(chat, "Second owner retry while Muse's host lives")).toBe("refused");
    expect(chat.history().filter(e => e.kind === "send")).toHaveLength(1);
    expect(chat.history().some(e => e.kind === "muse-exit")).toBe(false);
  } finally {
    chat.mark("muse", "release");
    chat.mark("prepare", "release");
  }
  await poll(() => chat.history().some(e => e.kind === "muse-exit"), "the Muse host exited").toBe(true);
  await waitForRetire(chat, 3);
  const retry = await send(chat, "Owner observes the old Muse host gone");
  if (retry === "refused") await waitForRetire(chat, 4);
  expect(retry === "refused" ? await send(chat, "Owner next send after the Muse host exited") : retry).toBe("answered");
}, 65_000);

it("W-MUSE-DONE successive Muse direct sends each receive a reply and release the thread", async () => {
  const chat = await conversation("muse", "direct");
  expect(await send(chat, "First ordinary owner send")).toBe("answered");
  expect(await send(chat, "Second ordinary owner send")).toBe("answered");
  await poll(chat.idle, "the second direct completion releases its thread").toBe(true);
}, 30_000);

it("W-LATE Muse direct a late handback cannot interrupt the successor", async () => {
  const chat = await conversation("muse", "direct");
  await refuse(chat, "driver");
  chat.mark("driver", "release");
  try {
    await poll(() => chat.history().some(e => e.kind === "driver-returned"), "the stopped driver has finished the first send").toBe(true);
    const first = await send(chat, "Owner starts a fresh Muse turn");
    if (first === "refused") await waitForRetire(chat, 2);
    expect(first === "refused" ? await send(chat, "Owner gets a fresh Muse reply") : first).toBe("answered");
  } finally { chat.mark("handback", "release"); }
  await poll(() => chat.history().filter(e => e.kind === "handback" && e.id), "both sends handed back their real ids").toHaveLength(2);
  await wait(150);
  expect(chat.history().filter(e => e.kind === "stop" && e.exact), "the old handback did not call a thread-wide interrupt").toHaveLength(0);
}, 50_000);

it("W2p Claude direct an in-flight prewarm keeps the thread fenced", async () => {
  const chat = await conversation("claude", "direct", true);
  expect(await send(chat, "Create the unmounted fixture session")).toBe("answered");
  await poll(chat.idle, "the bot finished its owner turn before warming").toBe(true);
  expect((await api("POST", chat.routePath + "/interrupt", { threadId: chat.thread })).status).toBe(200);
  chat.mark("prewarm", "arm");
  const warm = api("POST", chat.routePath + "/warm", { threadId: chat.thread, gesture: true });
  try {
    await poll(() => chat.marked("prewarm", "waiting"), "setup: the real prewarm holds its gate entry").toBe(true);
    await refuse(chat, "server");
    expect(await send(chat, "Owner retry while prewarm is in flight")).toBe("refused");
    await waitForRetire(chat, 2);
    expect(await send(chat, "Second owner retry while prewarm is in flight")).toBe("refused");
    expect(chat.history().filter(e => e.kind === "send")).toHaveLength(1);
    await waitForRetire(chat, 3);
    chat.mark("prewarm", "release");
    expect((await warm).status).toBe(200);
    expect(await send(chat, "Owner retry once the prewarm ended")).toBe("refused");
    await waitForRetire(chat, 4);
    expect(await send(chat, "Owner reply after prewarm close")).toBe("answered");
  } finally {
    chat.mark("prewarm", "release");
    chat.mark("server", "release");
    await warm;
  }
}, 55_000);


it("W-CLSUBR a Claude submission refusal cannot confirm before its relay child dies", async () => {
  const chat = await conversation("claude", "room");
  chat.mark("mount", "arm");
  chat.mark("submission", "arm");
  try {
    expect((await chat.post("Refuse the launch fence after the relay starts")).status).toBe(202);
    await poll(() => chat.marked("submission", "waiting"), "the real launch reached the refused submission", 12_000).toBe(true).catch(error => { console.log(chat.history()); throw error; });
    await poll(() => chat.history().some(e => e.kind === "cli-exit"), "the CLI exited beside the live mount").toBe(true);
    const proof = () => chat.history().find(e => e.kind.startsWith("submission-close-"))?.kind;
    await poll(() => Boolean(proof()), "the captured submission close returned", 15_000).toBe(true);
    expect(chat.history().some(e => e.kind === "mount-exit")).toBe(false);
    expect(proof(), "the submission close cannot certify a live mount").toBe("submission-close-unconfirmed");
  } finally { chat.mark("mount", "release"); }
}, 55_000);

it("W-MUSE-ACTIVE the owner retries a failed shutdown while Muse still has the refused turn", async () => {
  const chat = await conversation("muse", "room");
  chat.mark("muse", "arm");
  try {
    await refuse(chat, "muse-setup");
    expect(chat.marked("muse", "waiting")).toBe(true);
    const attempts = () => chat.history().filter(e => e.kind === "host-close-attempt").length;
    const before = attempts();
    expect(before).toBeGreaterThan(0);
    expect(await send(chat, "Owner asks Muse to check the still-live host again")).toBe("refused");
    await waitForRetire(chat, 2);
    expect(attempts(), "a rejected active Stop tries the owned host again").toBeGreaterThan(before);
    expect(chat.history().some(e => e.kind === "muse-exit")).toBe(false);
  } finally {
    chat.mark("muse", "release");
    chat.mark("muse-setup", "release");
    chat.mark("handback", "release");
  }
}, 55_000);

it.each([
  ["room", "before-cli"], ["direct", "before-cli"],
  ["room", "relay-build"], ["direct", "relay-build"],
] as const)("W-EARLY %s %s keeps a Claude relay owned when setup fails before CLI launch", async (route, phase) => {
  const chat = await conversation("claude", route);
  chat.mark("mount", "arm");
  try {
    await refuse(chat, phase);
    expect(chat.marked("mount", "waiting"), "setup: the relay launched a real mount child").toBe(true);
    chat.mark(phase, "release");
    await poll(() => chat.history().some(e => e.kind === "driver-returned"), "setup: Claude launch cleanup returned", 18_000).toBe(true);
    expect(chat.history().filter(e => e.kind === "cli-launch" || e.kind === "mount-exit"), "setup: no CLI launched and the mount remains alive").toEqual([]);
    expect(await send(chat, "Owner asks to reopen after setup ended")).toBe("refused");
    await waitForRetire(chat, 2);
    expect(chat.history().filter(e => e.kind === "close-proof").at(-1)?.result, "a live launch relay prevents a thread close proof").toBe(false);
    expect(await send(chat, "Owner checks the fence while the mount lives")).toBe("refused");
    expect(chat.history().filter(e => e.kind === "send")).toHaveLength(1);
  } finally {
    chat.mark(phase, "release");
    chat.mark("mount", "release");
    chat.mark("handback", "release");
  }
  await poll(() => chat.history().some(e => e.kind === "mount-exit"), "the launch's mount actually exited").toBe(true);
  await waitForRetire(chat, 3);
  const retry = await send(chat, "Owner retry after relay death");
  if (retry === "refused") await waitForRetire(chat, 4);
  expect(retry === "refused" ? await send(chat, "Owner fresh reply after relay death") : retry, "relay death allows a fresh owner reply").toBe("answered");
}, 75_000);

it.each(["claude", "muse"] as const)("W-WRITE %s direct recovers and settles the refused attempt after a write error", async engine => {
  const chat = await conversation(engine, "direct");
  using db = new DatabaseSync(dataFile("messages.db"));
  db.exec("PRAGMA busy_timeout=1000");
  const failureCount = () => readFileSync(fixture.info.logPath, "utf8").split("fixture terminal write rejected").length;
  const before = failureCount();
  chat.mark("server", "arm");
  expect((await chat.post("Old attempt held before dispatch")).status).toBe(202);
  try {
    await poll(() => chat.marked("server", "waiting"), "setup: the old callback is held").toBe(true);
    const row = db.prepare("SELECT attempt_id FROM send_attempts WHERE thread_id=?").get(chat.thread);
    expect(row, "setup: the old attempt was recorded").toBeDefined();
    const attemptId = String(row!.attempt_id);
    const attempt = () => db.prepare("SELECT terminal_outcome, cleanup_owed FROM send_attempts WHERE attempt_id=?").get(attemptId);
    db.exec(`CREATE TRIGGER fixture_fail_terminal BEFORE UPDATE OF terminal_outcome ON send_attempts
      WHEN OLD.attempt_id='${attemptId}' BEGIN SELECT RAISE(ABORT, 'fixture terminal write rejected'); END`);
    try {
      chat.mark("refuse", "arm");
      await poll(() => chat.history().some(e => e.kind === "refused" && e.id === undefined), "setup: real refusal before handback").toBe(true);
      await waitForRetire(chat, 1);
      await poll(failureCount, "setup: SQLite rejected the old terminal write").toBeGreaterThan(before);
      expect(attempt()?.terminal_outcome).toBeNull();
    } finally { db.exec("DROP TRIGGER fixture_fail_terminal"); }
    const owner = await send(chat, "Owner message after settlement storage recovered");
    expect({ owner, sends: chat.history().filter(e => e.kind === "send").length }, "old settlement failure cannot strand the direct slot").toEqual({ owner: "answered", sends: 1 });
    await poll(attempt, "the old attempt's terminal write and effects still complete").toEqual({ terminal_outcome: "failed", cleanup_owed: 0 });
    expect(await send(chat, "Forwarded message after the old settlement", true), "settlement does not lift the unconfirmed lease for other audiences").toBe("refused");
  } finally { chat.mark("server", "release"); }
  await poll(() => chat.history().some(e => e.kind === "server-released"), "the old callback returned").toBe(true);
  expect(chat.history().filter(e => e.kind === "send")).toHaveLength(1);
}, 45_000);
