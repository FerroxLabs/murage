// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { turnSecret } from "./turn-credential.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { isTerminalRoomRequestState } from "./room-requests.ts";
import { SpendGateRefusal } from "./spend-gate.ts";

const initial = "  if (!orchestration && !pendingRoomTurnRequests.has(roomRequestKey) && !roomTurnRequests.has(roomRequestKey)) {";
const race = "  const stopAtClose = () => appClosing;";
const late = "  // Connected-app discovery is intentionally awaited before a provider owns";
const spend = "      const roomSpendKey = spendKeyForSelection(bot.modelSelection);";
const expectedPrompt = "Murage credential update: the user declined to provide xAI key. Continue without it if possible, or briefly explain the limitation. Do not ask them to paste it into chat.";

interface TurnDump {
  pid: number;
  prompt: unknown;
  mcpConfig?: { mcpServers: Record<string, { env?: Record<string, string> }> };
}

describe.skipIf(process.platform === "win32")("M306 queued room card continuation", () => {
  let fixture: VerificationServer;
  let headers: Record<string, string>;
  let model: string;
  const at = (name: string) => join(fixture.info.dataDir, name);
  const api = async (method: string, path: string, body?: unknown, auth = headers) => {
    const reply = await fetch(fixture.info.url + path, { method, headers: { ...auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: reply.status, body: await reply.json() as any };
  };
  const dumps = (): TurnDump[] => existsSync(fixture.fixtureDumpLogPath)
    ? readFileSync(fixture.fixtureDumpLogPath, "utf8").trimEnd().split("\n").filter(Boolean).map(line => JSON.parse(line) as TurnDump)
    : [];
  const waitForTurn = async (marker: string) => {
    const find = () => dumps().find(turn => JSON.stringify(turn.prompt).includes(marker));
    await expect.poll(() => find()?.pid, { timeout: 25_000 }).toEqual(expect.any(Number));
    return withTurnSecrets(find()!);
  };
  const finish = (turn: TurnDump) => writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
  const waitIdle = async (botId: string) => {
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId)?.busy, { timeout: 25_000 }).toBe(false);
  };
  const makeBot = async (name: string) => {
    const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
    expect(created.status).toBe(201);
    expect((await api("PATCH", `/api/bots/${created.body.bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    return created.body.bot as { id: string; threadId: string };
  };

  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, env: fixtureEnv, instrumentationSource: String.raw`
      const fs = await import('node:fs');
      const path = await import('node:path');
      const at = name => path.join(process.env.MURAGE_DATA_DIR, name);
      const config = JSON.parse(fs.readFileSync(at('config.json'), 'utf8'));
      config.features = { ...config.features, roomsThreadAdmission: false };
      config.flux = { apiKey: ['sk', 'flux', crypto.randomUUID()].join('-') };
      fs.writeFileSync(at('config.json'), JSON.stringify(config));
      const localFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.protocol === 'http:') return localFetch(input, init);
        if (url.pathname !== '/v1/key/limits') return new Response(null, { status: 404 });
        const stamp = new Date().toISOString();
        return Response.json({ key_id: 'fixture', key_monthly_budget_usd: null, key_monthly_token_limit: null,
          spent_usd_this_month: 100, tokens_this_month: 0, spend_basis: 'customer_billed_sale', resets_at: new Date(Date.now() + 86400000).toISOString(), as_of: stamp,
          account_id: 'fixture', month: stamp.slice(0, 7), account_spent_usd_this_month: 100, account_as_of: stamp });
      };
      const { registerHooks } = await import('node:module');
      registerHooks({ load(url, context, next) {
        if (!url.endsWith('/server/index.ts')) return next(url, context);
        let source = fs.readFileSync(new URL(url), 'utf8');
        const activeRoom = 'function activeGroupTurnForBot(botId: string): { group: GroupRecord; threadId: string } | null {';
        if (!source.includes(activeRoom)) throw new Error('Direct admission timing anchor changed');
        const competing = JSON.stringify(at('competing-admission'));
        source = 'import * as roomTimingFs from "node:fs";\n' + source.replace(activeRoom, activeRoom +
          '\n  if (roomTimingFs.existsSync(' + competing + ') && roomTimingFs.readFileSync(' + competing + ', "utf8") === botId) return null;');
        // 0f18e24ad9a named the dispatcher's room-busy check (roomTurnBusy); the gate still runs in front of it
        const roomBusy = 'roomBusy: roomTurnBusy,';
        if (!source.includes(roomBusy)) throw new Error('Room dispatcher timing anchor changed');
        const dispatch = JSON.stringify(at('dispatch-gate'));
        source = source.replace(roomBusy, 'roomBusy: (groupId, threadId) => (() => { if (!roomTimingFs.existsSync(' + dispatch + ')) return false; ' +
          'const held = JSON.parse(roomTimingFs.readFileSync(' + dispatch + ', "utf8")); return held.threadId === threadId && store.bot(held.botId)?.busy; })() || roomTurnBusy(groupId, threadId),');
        const resume = '  if (!owner.group) { await startTurn(botId, prompt, { threadId, cardContinuation: true, heldContinuationId: heldId, continuationCardId: cardId, ...raised }); return; }';
        const request = '      if (setupCancelled()) return;\n      if (holdQueuedRoomContinuation(request, claim, prompt)) return;';
        if (!source.includes(resume) || !source.includes(request)) throw new Error('Room replay timing anchor changed');
        const replay = JSON.stringify(at('held-replay-gate'));
        const pauseReplay = '  if (roomTimingFs.existsSync(' + replay + ')) {\n' +
          '    roomTimingFs.writeFileSync(' + replay + ' + ".entered", "");\n' +
          '    while (roomTimingFs.existsSync(' + replay + ')) await new Promise(resolve => setTimeout(resolve, 10));\n' +
          '    if (roomTimingFs.existsSync(' + replay + ' + ".fail")) throw new Error("fixture setup failed after Stop");\n' +
          '  }\n';
        source = source.replace(resume, '  if (heldId) ' + pauseReplay + resume).replace(request, pauseReplay + request);
        const stopAwait = '  for (const ask of runningAsks) {\n    count(await stopDirect(';
        if (!source.includes(stopAwait)) throw new Error('Project Stop timing anchor changed');
        const stopGate = JSON.stringify(at('project-stop-gate'));
        source = source.replace(stopAwait, '  if (roomTimingFs.existsSync(' + stopGate + ')) {\n' +
          '    roomTimingFs.writeFileSync(' + stopGate + ' + ".entered", "");\n' +
          '    while (roomTimingFs.existsSync(' + stopGate + ')) await new Promise(resolve => setTimeout(resolve, 10));\n' +
          '  }\n' + stopAwait);
        // Bill the verification adapter to the simulated account only during the limit test.
        const key = 'function spendKeyForSelection(selection: ModelSelection): string | null {';
        source = source.replace(key, key + '\n  if (cfg.spend?.monthlyLimitUsd) return fluxKey();');
        for (const [phase, anchor] of Object.entries(${JSON.stringify({ initial, late, race, spend })})) {
          if (!source.includes(anchor)) throw new Error('Room timing anchor changed: ' + phase);
          const gate = JSON.stringify(at('gate-' + phase));
          source = source.replace(anchor, '  if (continuationPrompt?.startsWith("Murage credential update:") && (await import("node:fs")).existsSync(' + gate + ')) {\n' +
            '    const fs = await import("node:fs"); fs.writeFileSync(' + gate + ' + ".entered", "");\n' +
            '    while (fs.existsSync(' + gate + ')) await new Promise(resolve => setTimeout(resolve, 10));\n' +
            '  }\n' + anchor);
        }
        const tools = 'continuationKind === "card" && continuationPrompt && !routeHasTools(instance.adapter.capabilities)';
        if (!source.includes(tools)) throw new Error('Room card tool capability anchor changed');
        source = source.replace(tools, 'continuationKind === "card" && continuationPrompt && (!routeHasTools(instance.adapter.capabilities) || roomTimingFs.existsSync(' + JSON.stringify(at('card-engine-without-tools')) + '))');
        return { format: 'module-typescript', shortCircuit: true, source };
      } });
    ` });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
    model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
    expect((await api("PATCH", "/api/config", { newBots: { permissionLevel: "ask" } })).status).toBe(200);
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  it.each(["initial", "late", "default", "admission-spend-default", "spend-initial", "spend-late", "spend-default", "spend-refresh", "spend-fresh",
    "stop", "stop-preparing", "stop-rejected", "stop-notice", "stop-during-admission",
    "stop-no-tools", "stop-preparing-no-tools", "stop-rejected-no-tools"])("M306 %s room card outcome", async phase => {
    const useDefault = phase.endsWith("default");
    const spending = phase.startsWith("spend-");
    const fresh = phase === "spend-fresh";
    const admissionSpend = phase === "admission-spend-default";
    const spendLimit = async (monthlyLimitUsd: number | null) => (await api("PUT", "/api/spend/limit", { monthlyLimitUsd })).body.pause.held;
    const stops = phase.startsWith("stop");
    const rejectReplay = phase.startsWith("stop-rejected");
    const stopReplay = phase.startsWith("stop-preparing") || rejectReplay;
    const noTools = phase.endsWith("-no-tools");
    expect((await api("PATCH", "/api/config", { features: { roomsThreadAdmission: useDefault } })).status).toBe(200);
    const member = await makeBot(`Member ${phase}`);
    const peer = await makeBot(`Peer ${phase}`);
    const created = await api("POST", "/api/groups", { name: `Card room ${phase}`, memberIds: [member.id, peer.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } });
    expect(created.status).toBe(201);
    const room = created.body.group as { id: string; threadId: string };
    if (stops) expect((await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Finish the card task" } })).status).toBe(200);
    const otherRoom = useDefault ? await api("POST", "/api/groups", { name: "Competing room", memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } }) : undefined;
    if (otherRoom) expect(otherRoom.status).toBe(201);
    const send = (text: string, responderId: string) => api("POST", `/api/groups/${room.id}/messages`, { text, responderId, sendId: crypto.randomUUID() });
    const opening = `__fixture_hold_authority__ opening room turn ${phase}`;
    expect((await send(opening, member.id)).status).toBe(202);
    const openingTurn = await waitForTurn(opening);
    const comms = Object.values(openingTurn.mcpConfig?.mcpServers ?? {}).find(server => server.env?.MURAGE_COMMS_TOKEN);
    expect(comms).toBeDefined();
    const credential = await api("POST", "/api/internal/request-credential", { fromBotId: member.id, fromThreadId: room.threadId, credentialId: "xaiApiKey" }, { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", comms?.env)}` });
    expect(credential.status).toBe(201);
    finish(openingTurn);
    await waitIdle(member.id);

    const newest = `newest owner words ${phase}`;
    expect((await send(newest, peer.id)).status).toBe(202);
    await waitForTurn(newest);
    await waitIdle(peer.id);
    const gate = at(phase === "stop-during-admission" || noTools ? "gate-race" : phase.endsWith("late") ? "gate-late" : "gate-initial");
    if (existsSync(`${gate}.entered`)) unlinkSync(`${gate}.entered`);
    writeFileSync(gate, "hold");
    const dismissed = await api("POST", `/api/bots/${member.id}/secret-cards/${credential.body.messageId}/dismiss`, { threadId: room.threadId });
    expect(dismissed).toMatchObject({ status: 200, body: { dismissed: true, resumed: true } });
    await expect.poll(() => existsSync(`${gate}.entered`), { timeout: 25_000 }).toBe(true);
    const competing = `__fixture_hold_authority__ competing turn ${phase}`;
    // Place a real direct admission in the setup gap. The fixture lets only this
    // send pass the room-operation reservation while the room is paused.
    const competingAdmission = at("competing-admission");
    if (!otherRoom && !fresh) {
      writeFileSync(competingAdmission, member.id);
      // The legacy dispatcher can retry while the direct provider is held.
      writeFileSync(at("dispatch-gate"), JSON.stringify({ threadId: room.threadId, botId: member.id }));
    }
    const stopGate = at("project-stop-gate");
    const toolGate = at("card-engine-without-tools");
    let inFlightStop: ReturnType<typeof api> | undefined;
    let competingTurn: TurnDump | undefined;
    try {
      if (!fresh) {
        const path = otherRoom ? `/api/groups/${otherRoom.body.group.id}/messages` : `/api/bots/${member.id}/messages`;
        expect((await api("POST", path, { text: competing })).status).toBe(202);
        competingTurn = await waitForTurn(competing);
      }
      if (phase === "stop-during-admission") {
        writeFileSync(stopGate, "hold");
        inFlightStop = api("POST", `/api/groups/${room.id}/project/control/stop`, {});
        await expect.poll(() => existsSync(`${stopGate}.entered`), { timeout: 25_000 }).toBe(true);
      }
    } finally {
      if (!otherRoom && !fresh) unlinkSync(competingAdmission);
      if (noTools) writeFileSync(toolGate, "hold");
      if (!fresh) unlinkSync(gate);
    }
    const before = dumps().length;
    try {
      if (!fresh) await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.groups.find((candidate: any) => candidate.id === room.id);
        return Boolean(state?.working || state?.busyBotId);
      }, { timeout: 25_000 }).toBe(false);
    } finally { if (noTools) unlinkSync(toolGate); }
    const heldCount = async () => {
      const rows = (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
      return rows.reduce((count, row) => count + (row.murage?.held?.count ?? 0), 0);
    };
    const checkCard = phase === "stop" || stopReplay;
    // The transcript exposes a count. Verify the actual prompt and card on disk before Stop consumes them.
    const heldCards = () => {
      const group = JSON.parse(readFileSync(at("groups.json"), "utf8")).find((item: any) => item.id === room.id);
      return group.tasks.find((task: any) => task.threadId === room.threadId).heldContinuations ?? [];
    };
    const held = heldCards();
    const beforeStop = checkCard ? held.map(({ cardId, botId, text }: any) => ({ cardId, botId, text })) : [];
    if (noTools) expect(await heldCount()).toBe(1);
    const stop = async () => {
      expect((await api("POST", `/api/groups/${room.id}/project/control/stop`, {})).status).toBe(200);
      return heldCount();
    };
    let waitingAfterStop: number | undefined;
    if (inFlightStop) {
      unlinkSync(stopGate);
      expect((await inFlightStop).status).toBe(200);
      waitingAfterStop = await heldCount();
    } else if (!stopReplay && stops) waitingAfterStop = await stop();
    const replayGate = at("held-replay-gate");
    if (stopReplay) writeFileSync(replayGate, "hold");
    if (existsSync(`${replayGate}.entered`)) unlinkSync(`${replayGate}.entered`);
    if (existsSync(`${replayGate}.fail`)) unlinkSync(`${replayGate}.fail`);
    if (rejectReplay) writeFileSync(`${replayGate}.fail`, "reject");
    const spendGate = at("gate-spend");
    if (spending) {
      if (existsSync(`${spendGate}.entered`)) unlinkSync(`${spendGate}.entered`);
      writeFileSync(spendGate, "hold");
    }
    // MAIN-RULING :28378 (b) on a held item: the busy wait held it; the limit is reached before the member frees, so its replay is refused at
    // admission by the spend hold. It fails back with the hold's line, unlinked, for the owner's Retry: never re-run on its own when the limit lifts.
    if (admissionSpend) expect(await spendLimit(100)).toContainEqual({ credentialId: "account", holds: [{ kind: "limit" }] });
    if (competingTurn) finish(competingTurn);
    else unlinkSync(gate);
    if (admissionSpend) {
      try {
        await expect.poll(() => heldCards()[0]?.error ?? null, { timeout: 15_000 }).toEqual(expect.stringContaining("limit"));
        await waitIdle(member.id);
        const beforeLift = dumps().length;
        expect(await spendLimit(200)).toEqual([]);
        try { await expect.poll(() => dumps().length - beforeLift, { timeout: 5_000 }).toBeGreaterThan(0); } catch { /* none is the expected outcome */ }
        const outcome = { item: heldCards().map(({ id, requestId, state }: any) => ({ same: id === held[0]?.id, linked: Boolean(requestId), state })),
          startsWhileHeld: beforeLift - before, startsAfterLift: dumps().length - beforeLift };
        console.log(`M306 ${phase} ${JSON.stringify(outcome)}`);
        expect(outcome).toEqual({ item: [{ same: true, linked: false, state: "authority" }], startsWhileHeld: 0, startsAfterLift: 0 });
        // the owner's own Retry runs it once (the delivery is checked below)
        expect((await api("POST", `/api/bots/${member.id}/held-continuations/${held[0].id}/retry`, { threadId: room.threadId })).status).toBe(200);
      } finally { await spendLimit(null); }
    }
    if (spending) {
      const limit = async (monthlyLimitUsd: number | null) => (await api("PUT", "/api/spend/limit", { monthlyLimitUsd })).body.pause.held;
      const requests = () => {
        const db = new DatabaseSync(at("messages.db"), { readOnly: true });
        try {
          return db.prepare("SELECT id, state, refusal FROM room_requests WHERE target_thread_id=? AND to_bot_id=? AND verb='room_turn' ORDER BY rowid")
            .all(room.threadId, member.id).slice(1); // exclude the opening turn
        } finally { db.close(); }
      };
      try {
        await expect.poll(() => existsSync(`${spendGate}.entered`), { timeout: 25_000 }).toBe(true);
        expect(await limit(100)).toContainEqual({ credentialId: "account", holds: [{ kind: "limit" }] });
      } finally { unlinkSync(spendGate); }
      try {
        // MAIN-RULING :28378 (b): a spend refusal is a money boundary, so the resume is never held for a later run. It fails back to its card
        // with the gate's own line (H60o): a resume the busy wait already held keeps its item, unlinked, for the owner's Retry; a fresh one marks the
        // credential card. Its room_turn row ends instead of parking, and nothing runs later until the owner acts, not even after the limit lifts.
        const gateLine = new SpendGateRefusal([{ kind: "limit" }]).message;
        const cardLine = async () => (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages
          .find((row: any) => row.id === credential.body.messageId)?.secret?.error ?? null;
        await expect.poll(async () => fresh ? await cardLine() : heldCards()[0]?.error, { timeout: 15_000 }).toBe(gateLine);
        await waitIdle(member.id);
        const waiting = heldCards().map(({ id, cardId, requestId, text, state, error }: any) => ({
          sameCard: cardId === credential.body.messageId && id === held[0]?.id, linked: Boolean(requestId), ownPrompt: text === expectedPrompt, state, error,
        }));
        // the row ended at the refusal itself, before anything could retry it (a parked row reads open here)
        const rowsAtRefusal = requests().map((row: any) => ({ open: !isTerminalRoomRequestState(row.state) }));
        if (phase === "spend-refresh") {
          // A bot change wakes the held queue: the refused resume stays refused
          expect((await api("PATCH", `/api/bots/${member.id}`, { name: "Updated member" })).status).toBe(200);
          await waitIdle(member.id);
        }
        const beforeLift = dumps().length;
        expect(await limit(200)).toEqual([]);
        const delivered = () => dumps().slice(before).filter(turn => JSON.stringify(turn.prompt).includes(expectedPrompt)).length;
        // within-turn occurrences of the resume (MAIN :28603): one per delivering turn, so a turn that carries it twice is caught as well
        const occurrences = () => dumps().slice(before).map(turn => JSON.stringify(turn.prompt).split(expectedPrompt).length - 1).filter(count => count > 0);
        try { await expect.poll(delivered, { timeout: 5_000 }).toBeGreaterThan(0); } catch { /* none is the expected outcome */ }
        // no turn of any kind starts when the limit lifts (a dispatcher retry of a parked row would run other words, not this resume)
        const outcome = { waiting, card: fresh ? await cardLine() : null, rowsAtRefusal, startsAfterLift: dumps().length - beforeLift, turns: delivered(),
          occurrences: occurrences(), requests: requests().map((row: any) => ({ open: !isTerminalRoomRequestState(row.state) })) };
        console.log(`M306 ${phase} ${JSON.stringify(outcome)}`);
        expect(outcome).toEqual({ waiting: fresh ? [] : [{ sameCard: true, linked: false, ownPrompt: true, state: "authority", error: gateLine }],
          card: fresh ? gateLine : null, rowsAtRefusal: [{ open: false }], startsAfterLift: 0, turns: 0, occurrences: [], requests: [{ open: false }] });
        if (!fresh) {
          // only the owner's own Retry on the held item runs it, exactly once, and nothing stays held
          expect((await api("POST", `/api/bots/${member.id}/held-continuations/${held[0].id}/retry`, { threadId: room.threadId })).status).toBe(200);
          await expect.poll(delivered, { timeout: 15_000 }).toBe(1);
          await waitIdle(member.id);
          expect({ turns: delivered(), occurrences: occurrences(), remaining: await heldCount() }).toEqual({ turns: 1, occurrences: [1], remaining: 0 });
        }
      } finally { await limit(null); }
    }
    if (stopReplay) {
      try {
        await expect.poll(() => existsSync(`${replayGate}.entered`), { timeout: 25_000 }).toBe(true);
        waitingAfterStop = await stop();
      } finally { unlinkSync(replayGate); }
    }
    await waitIdle(member.id);

    const observed = () => dumps().slice(before).map(turn => {
      const text = JSON.stringify(turn.prompt);
      return { ownPrompt: text.includes(expectedPrompt), ownerReplay: text.includes("This was asked when you could not answer") };
    });
    // A provider dump proves actual delivery. Even a dropped turn reports at the assertion.
    try { await expect.poll(() => observed().length, { timeout: stops || fresh ? 2_500 : 15_000 }).toBeGreaterThan(0); } catch { /* checked below */ }
    const result = observed();
    const stopped = stops ? { beforeStop, waitingAfterStop, waitingAfterReplay: await heldCount(), turns: result } : undefined;
    console.log(`M306 ${phase} ${JSON.stringify(stopped ?? { turns: result })}`);
    if (stops) expect(stopped).toEqual({
      beforeStop: checkCard ? [{ cardId: credential.body.messageId, botId: member.id, text: expectedPrompt }] : [],
      waitingAfterStop: 0, waitingAfterReplay: 0, turns: [],
    });
    else expect(result).toEqual(fresh ? [] : [{ ownPrompt: true, ownerReplay: false }]);
    if (phase === "stop-notice") {
      const rows = (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
      expect(rows.findLast(row => row.murage?.kind === "queue" && row.murage.held?.count === 0)?.tool?.name).toBe("Stopped by you");
    }
  }, 100_000);

  // MAIN-RULING :28378 (b) at admission: the arbiter's own spend hold (work-admission spend_limit, checked before any busy reason) refuses the
  // resume before it claims a row. It fails back to the credential card with the hold's line; it is never held to run when the limit lifts.
  it("M306 spend-admission: a resume the spend hold refuses at room admission fails back to its card and never runs later", async () => {
    expect((await api("PATCH", "/api/config", { features: { roomsThreadAdmission: true } })).status).toBe(200);
    const member = await makeBot("Member spend-admission");
    const created = await api("POST", "/api/groups", { name: "Card room spend-admission", memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } });
    expect(created.status).toBe(201);
    const room = created.body.group as { id: string; threadId: string };
    const opening = "__fixture_hold_authority__ opening room turn spend-admission";
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: opening, responderId: member.id, sendId: crypto.randomUUID() })).status).toBe(202);
    const openingTurn = await waitForTurn(opening);
    const comms = Object.values(openingTurn.mcpConfig?.mcpServers ?? {}).find(server => server.env?.MURAGE_COMMS_TOKEN);
    const credential = await api("POST", "/api/internal/request-credential", { fromBotId: member.id, fromThreadId: room.threadId, credentialId: "xaiApiKey" }, { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", comms?.env)}` });
    expect(credential.status).toBe(201);
    finish(openingTurn);
    await waitIdle(member.id);
    const limit = async (monthlyLimitUsd: number | null) => (await api("PUT", "/api/spend/limit", { monthlyLimitUsd })).body.pause.held;
    const cardLine = async () => (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages
      .find((row: any) => row.id === credential.body.messageId)?.secret?.error ?? null;
    const held = () => JSON.parse(readFileSync(at("groups.json"), "utf8")).find((item: any) => item.id === room.id)
      .tasks.find((task: any) => task.threadId === room.threadId).heldContinuations ?? [];
    const openRows = () => {
      const db = new DatabaseSync(at("messages.db"), { readOnly: true });
      try {
        return (db.prepare("SELECT state FROM room_requests WHERE target_thread_id=? AND to_bot_id=? AND verb='room_turn'").all(room.threadId, member.id) as Array<{ state: string }>)
          .filter(row => !isTerminalRoomRequestState(row.state as never)).length;
      } finally { db.close(); }
    };
    try {
      expect(await limit(100)).toContainEqual({ credentialId: "account", holds: [{ kind: "limit" }] });
      const before = dumps().length;
      expect((await api("POST", `/api/bots/${member.id}/secret-cards/${credential.body.messageId}/dismiss`, { threadId: room.threadId })).status).toBe(200);
      await expect.poll(cardLine, { timeout: 15_000 }).toEqual(expect.stringContaining("limit"));
      await waitIdle(member.id);
      const refused = { held: held().length, openRows: openRows(), starts: dumps().length - before };
      const beforeLift = dumps().length;
      expect(await limit(200)).toEqual([]);
      try { await expect.poll(() => dumps().length - beforeLift, { timeout: 5_000 }).toBeGreaterThan(0); } catch { /* none is the expected outcome */ }
      const outcome = { refused, startsAfterLift: dumps().length - beforeLift, held: held().length };
      console.log(`M306 spend-admission ${JSON.stringify(outcome)}`);
      expect(outcome).toEqual({ refused: { held: 0, openRows: 0, starts: 0 }, startsAfterLift: 0, held: 0 });
    } finally { await limit(null); }
  }, 100_000);

  it.each(["credential", "sign-in"])("Project Stop cancels a %s card resume waiting for a busy room member", async card => {
    const { startFakeRemoteMcp } = await import("./testing/fake-remote-mcp.ts");
    const useConnector = card === "sign-in";
    const remote = useConnector ? await startFakeRemoteMcp({ auth: "bearer" }) : undefined;
    const name = "roomnotes";
    const pushSignIn = (accessToken: string, signedInAt?: number) => api("PUT", `/api/mcp/servers/${name}/secrets`,
      { origin: remote!.origin, oauth: { accessToken, signedInAt } }, { ...headers, authorization: `Bearer ${fixtureEnv.MURAGE_MCP_COMMIT_TOKEN}` });
    const requestSignIn = async (turn: TurnDump) => {
      const env = turn.mcpConfig?.mcpServers[name]?.env;
      const denied = await api("POST", `/api/internal/mcp-remote/${name}`, { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { authorization: `Bearer ${turnSecret("MURAGE_MCP_TOKEN", env)}` });
      expect(denied).toMatchObject({ status: 401, body: { code: "sign-in-ended" } });
    };
    try {
      if (remote) {
        expect((await api("POST", "/api/mcp/servers", { name, url: remote.mcpUrl, auth: "oauth", confirmLocal: "this-computer" })).status).toBe(201);
        expect((await api("PATCH", `/api/mcp/servers/${name}`, { enabled: true })).status).toBe(200);
        expect((await pushSignIn("stale-fixture")).status).toBe(200);
      }
      const bot = await makeBot(`Waiting ${card}`);
      const created = await api("POST", "/api/groups", { name: `Waiting room ${card}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
      expect(created.status).toBe(201);
      const room = created.body.group as { id: string; threadId: string };
      expect((await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Finish the card task" } })).status).toBe(200);
      const opening = `__fixture_hold_authority__ opening pending ${card}`;
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: opening, responderId: bot.id, sendId: crypto.randomUUID() })).status).toBe(202);
      const turn = await waitForTurn(opening);
      const rows = async () => (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
      let cardId: string;
      if (remote) {
        await requestSignIn(turn);
        const signIn = (await rows()).find(row => row.kind === "mcpSignIn");
        expect(signIn?.mcpSignIn).toMatchObject({ name, status: "required" });
        cardId = signIn.id;
      } else {
        const comms = Object.values(turn.mcpConfig?.mcpServers ?? {}).find(server => server.env?.MURAGE_COMMS_TOKEN);
        const credential = await api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: room.threadId, credentialId: "xaiApiKey" },
          { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", comms?.env)}` });
        expect(credential.status).toBe(201);
        cardId = credential.body.messageId;
      }
      finish(turn);
      await waitIdle(bot.id);
      const competing = `__fixture_hold_authority__ direct pending ${card}`;
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: competing })).status).toBe(202);
      const direct = await waitForTurn(competing);
      if (remote) await requestSignIn(direct);
      else {
        // The member's own chat pauses for the same credential and the owner answers it while that turn still runs.
        const directComms = Object.values(direct.mcpConfig?.mcpServers ?? {}).find(server => server.env?.MURAGE_COMMS_TOKEN);
        const directCard = await api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "xaiApiKey" },
          { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", directComms?.env)}` });
        expect(directCard.status).toBe(201);
        expect((await api("POST", `/api/bots/${bot.id}/secret-cards/${directCard.body.messageId}/dismiss`, { threadId: bot.threadId })).status).toBe(200);
      }
      const settled = remote
        ? await pushSignIn(remote.mintAccessToken(), Date.now())
        : await api("POST", `/api/bots/${bot.id}/secret-cards/${cardId}/dismiss`, { threadId: room.threadId });
      expect(settled.status).toBe(200);
      const row = (await rows()).find(row => row.id === cardId);
      expect(remote ? row?.mcpSignIn : row?.secret).toMatchObject({ resumed: true });

      const before = dumps().length;
      const stop = await api("POST", `/api/groups/${room.id}/project/control/stop`, {});
      expect(stop.status).toBe(200);
      // the member's own turn ends by itself: a Stop there would end its waiting resume too (stop-ends-card-resume-1028-api.test.ts)
      finish(direct);
      await expect.poll(() => dumps().slice(before).length, { timeout: 20_000 }).toBeGreaterThan(0);
      const marker = remote ? `Murage connection update: the owner signed in to ${new URL(remote.mcpUrl).hostname} again for ${name}.` : "Murage credential update: the user declined";
      const resumedThreads = () => dumps().slice(before)
        .filter(dump => JSON.stringify(dump.prompt).includes(marker))
        .map(dump => Object.values(withTurnSecrets(dump).mcpConfig?.mcpServers ?? {})
          .find(server => server.env?.MURAGE_THREAD_ID)?.env?.MURAGE_THREAD_ID);
      const resumed = () => resumedThreads().includes(room.threadId);
      try { await expect.poll(resumed, { timeout: 8_000 }).toBe(true); } catch { /* checked below */ }
      console.log(`M306 pending ${card} ${JSON.stringify({ resumed: resumed(), stopped: stop.body.stopped.requests })}`);
      expect(resumed()).toBe(false);
      expect(resumedThreads().filter(threadId => threadId === bot.threadId)).toHaveLength(1);
    } finally { await remote?.close(); }
  }, 100_000);
});

const fixtureEnv = { MURAGE_ANNOUNCEMENTS_URL: "off", MURAGE_MCP_COMMIT_TOKEN: crypto.randomUUID().replaceAll("-", "").repeat(2) };
