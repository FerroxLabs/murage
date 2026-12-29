// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Contract 4.2 (c): the deny-by-default gate on a real server.
//
// A verification server (fake engine, throwaway data folder, its own port)
// runs a bot turn that stays open, so the bot's own internal capability is
// live, exactly what a bot's shell can reach while it works. Then:
//  - from a shell carrying that bot's credential, `curl` of /api/decisions
//    gets 403 and the sentence; the same curl with no credential gets 404;
//  - every request path the end-to-end suite uses, under every method, is
//    swept with the bot's credential and with none: each desktop route
//    refuses (403 with the sentence, and 404), and no route of another
//    class is refused by the gate;
//  - the phone's companion, with its launch proof, still reaches the Inbox
//    and a call route, which a bot's credential cannot.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { DESKTOP_ONLY_SENTENCE, routeClass } from "./route-policy.ts";
import { openSqlite } from "./sqlite-open.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const ROOT = join(import.meta.dirname, "..");
const COMPANION_TOKEN = "c".repeat(64);
/** What the companion adds to every request it forwards: not owner proof, only where the request came from (audit C5). */
const door = { "x-murage-door-token": COMPANION_TOKEN };
/** The suite stamps the door secret on every loopback fetch; this says "nobody". */
const bare = { "x-test-bare-loopback": "1" };
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/** Every API path the end-to-end suite requests, ids made concrete. */
export function e2eCorpus(): string[] {
  const paths = new Set<string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { walk(path); continue; }
      if (!/\.(?:ts|tsx|mjs)$/.test(name)) continue;
      for (const match of readFileSync(path, "utf8").matchAll(/["'`](\/api\/[^"'`\s]*)/g)) {
        const concrete = match[1].replace(/\$\{[^}]*\}/g, "x1").replace(/[?#].*$/, "").replace(/\/+$/, "");
        if (/^\/api\/[\w./-]+$/.test(concrete)) paths.add(concrete);
      }
    }
  };
  walk(join(ROOT, "src", "e2e"));
  return [...paths].sort();
}

let fixture: VerificationServer, desktop: Record<string, string>, botToken: string, botId: string;

async function call(method: string, path: string, headers: Record<string, string> = {}) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, signal: AbortSignal.timeout(10000), headers: { ...(method === "GET" ? {} : { "content-type": "application/json" }), ...headers }, ...(method === "GET" ? {} : { body: "{}" }) });
  // A live stream never ends: its status is the answer.
  if (String(response.headers.get("content-type")).includes("text/event-stream")) { await response.body?.cancel(); return { status: response.status, body: "" as unknown }; }
  const text = await response.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body };
}

posixOnly("deny by default on a running server", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { env: { MURAGE_COMPANION_TOKEN: COMPANION_TOKEN } });
    const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
    const model = ((await call("GET", "/api/instances", desktop)).body as { instances: Array<{ instanceId: string; models: { options: Array<{ id: string }> } }> })
      .instances.find(instance => instance.instanceId === "verification")!.models.options[0].id;
    const made = await fetch(`${fixture.info.url}/api/bots`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ name: "Moss", modelSelection: { instanceId: "verification", model } }) });
    botId = ((await made.json()) as { bot: { id: string } }).bot.id;
    // A turn that stays open: its capability is live until it ends.
    const sent = await fetch(`${fixture.info.url}/api/bots/${botId}/messages`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ text: "Hold on. __fixture_hold_authority__" }) });
    expect(sent.status).toBeLessThan(300);
    const tokenFromDump = () => {
      try {
        const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))) as { mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } };
        return Object.values(dump.mcpConfig?.mcpServers ?? {}).map(server => server.env?.MURAGE_COMMS_TOKEN).find(Boolean) ?? "";
      } catch { return ""; }
    };
    for (const started = Date.now(); !tokenFromDump() && Date.now() - started < 20000;) await new Promise(resolve => setTimeout(resolve, 100));
    botToken = tokenFromDump();
    expect(botToken).toMatch(/^[a-f0-9]{48}$/);
  }, 60000);
  afterAll(async () => {
    if (fixture && botId) await call("POST", `/api/bots/${botId}/interrupt`, desktop).catch(() => {});
    await fixture?.close();
  });

  it("a bot's shell gets the sentence for /api/decisions; the same curl without its credential learns nothing", () => {
    const shell = (script: string) => spawnSync("sh", ["-c", script], { windowsHide: true, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", MURAGE_HARNESS_URL: fixture.info.url, MURAGE_COMMS_TOKEN: botToken } });
    const withToken = shell('curl -s -w "\\n%{http_code}" -H "Authorization: Bearer $MURAGE_COMMS_TOKEN" "$MURAGE_HARNESS_URL/api/decisions"');
    expect(withToken.status, withToken.stderr).toBe(0);
    const [body, code] = withToken.stdout.trim().split("\n");
    expect(code).toBe("403");
    expect(JSON.parse(body)).toEqual({ error: DESKTOP_ONLY_SENTENCE });
    const bare = shell('curl -s -w "\\n%{http_code}" "$MURAGE_HARNESS_URL/api/decisions"');
    const [bareBody, bareCode] = bare.stdout.trim().split("\n");
    expect(bareCode).toBe("404");
    expect(JSON.parse(bareBody)).toEqual({ error: "no such route" });
  });

  it("sweeps the end-to-end suite's requests: every desktop route refuses, nothing else is refused by the gate", async () => {
    const corpus = e2eCorpus();
    expect(corpus.length).toBeGreaterThan(80);
    const failures: string[] = [];
    let desktopChecked = 0, openChecked = 0;
    for (const path of corpus) {
      for (const method of METHODS) {
        const kind = routeClass(method, path);
        // Never replay a turn or a routine: the sweep is about the gate.
        // An internal route is the turn's own: a wrong request there with its live credential ends the turn, and with it the credential
        // every later check needs. Its gate check takes a credential no turn holds.
        const bot = await call(method, path, { ...bare, authorization: `Bearer ${kind === "internal" ? "0".repeat(48) : botToken}` });
        if (kind === "desktop") {
          desktopChecked++;
          const plain = await call(method, path);
          if (bot.status !== 403 || (bot.body as { error?: string })?.error !== DESKTOP_ONLY_SENTENCE) failures.push(`${method} ${path} with a bot token: ${bot.status} ${JSON.stringify(bot.body)}`);
          if (plain.status !== 404 || (plain.body as { error?: string })?.error !== "no such route") failures.push(`${method} ${path} plain: ${plain.status} ${JSON.stringify(plain.body)}`);
        } else if (kind === "companion") {
          const plain = await call(method, path);
          if (bot.status !== 403) failures.push(`${method} ${path} (companion) with a bot token: ${bot.status}`);
          if (plain.status !== 404) failures.push(`${method} ${path} (companion) plain: ${plain.status}`);
        } else {
          openChecked++;
          if ((bot.body as { error?: string })?.error === DESKTOP_ONLY_SENTENCE) failures.push(`${method} ${path} (${kind}) was refused by the gate`);
          // a bot's capability never opens a conversation route: the unknown-route 404
          if (kind === "conversation" && (bot.status !== 404 || (bot.body as { error?: string })?.error !== "no such route")) failures.push(`${method} ${path} (conversation) with a bot token: ${bot.status} ${JSON.stringify(bot.body)}`);
        }
      }
    }
    expect(failures).toEqual([]);
    expect(desktopChecked).toBeGreaterThan(100);
    expect(openChecked).toBeGreaterThan(20);
    // The bot's turn is still the one that holds the token.
    expect((await call("GET", "/api/internal/agents", { authorization: `Bearer ${botToken}` })).status).toBe(200);
  }, 180000);

  // Audit round 1 (Astra H1-H5): conversation routes that changed authority
  // or read around the hidden-bot filter for a caller that proved nothing.
  it("a caller that proved nothing cannot file bots into a team, run a routine or make a bot with access", async () => {
    const phone = { "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN };
    const sections = { name: "Finance", botIds: [botId] };
    expect((await call("POST", "/api/sidebar-sections", {})).status).toBe(404);
    expect((await fetch(`${fixture.info.url}/api/sidebar-sections`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${botToken}` }, body: JSON.stringify(sections) })).status).toBe(403);
    expect((await fetch(`${fixture.info.url}/api/sidebar-sections`, { method: "POST", headers: { "content-type": "application/json", ...phone }, body: JSON.stringify(sections) })).status).toBe(200);
    const routine = await fetch(`${fixture.info.url}/api/routines`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ botId, name: "Stock check", prompt: "Count the candles", schedule: { type: "once", at: Date.now() + 3_600_000 } }) });
    const routineId = ((await routine.json()) as { routine: { id: string } }).routine.id;
    expect((await call("POST", `/api/routines/${routineId}/run`)).status).toBe(404);
    expect((await call("POST", `/api/routines/${routineId}/run`, { authorization: `Bearer ${botToken}` })).status).toBe(403);
    const made = await fetch(`${fixture.info.url}/api/bots`, { method: "POST", headers: { "content-type": "application/json", ...door }, body: JSON.stringify({ name: "Stray", section: "Finance" }) });
    expect(made.status).toBe(201);
    const stray = ((await made.json()) as { bot: { id: string; section?: string; browser?: boolean; composio?: boolean; computer?: string } }).bot;
    expect(stray).toMatchObject({ browser: false, composio: false, computer: "off" });
    expect(stray.section).toBeUndefined();
  });

  it("a caller that proved nothing cannot switch to, open or delete a hidden bot's task", async () => {
    const made = await fetch(`${fixture.info.url}/api/bots`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ name: "Quiet" }) });
    const quiet = ((await made.json()) as { bot: { id: string; threadId: string } }).bot;
    await fetch(`${fixture.info.url}/api/bots/${quiet.id}`, { method: "PATCH", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ hidden: true }) });
    expect((await call("GET", `/api/threads/${quiet.threadId}/messages`, door)).status).toBe(404);
    expect((await call("POST", `/api/bots/${quiet.id}/tasks/${quiet.threadId}`, door)).status).toBe(404);
    expect((await call("POST", `/api/bots/${quiet.id}/tasks`, door)).status).toBe(404);
    expect((await call("DELETE", `/api/bots/${quiet.id}/tasks/${quiet.threadId}`)).status).toBe(404);
    expect((await call("POST", `/api/bots/${quiet.id}/tasks/${quiet.threadId}`, desktop)).status).toBe(200);
  });

  // Audit round 1 (Astra H4): words a caller proved nothing about are not the
  // owner's, so the owner's own material stays out of the turn they start.
  it("a turn started by words nobody proved the owner sent carries no owner-only surface", async () => {
    await fetch(`${fixture.info.url}/api/about-me`, { method: "PUT", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ text: "ABOUT_ME_CANARY I run a candle shop." }) });
    const turnFor = async (headers: Record<string, string>, tag: string) => {
      const made = await fetch(`${fixture.info.url}/api/bots`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ name: tag }) });
      const bot = ((await made.json()) as { bot: { id: string } }).bot;
      const sent = await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ text: `Please answer briefly. ${tag}` }) });
      expect(sent.status, tag).toBeLessThan(300);
      let dump = "";
      for (const started = Date.now(); !dump.includes(tag) && Date.now() - started < 20000;) {
        await new Promise(resolve => setTimeout(resolve, 100));
        try { dump = readFileSync(fixture.fixtureDumpPath, "utf8"); } catch { dump = ""; }
      }
      expect(dump, tag).toContain(tag);
      return dump;
    };
    expect(await turnFor(desktop, "OWNER_TURN_TAG")).toContain("ABOUT_ME_CANARY");
    expect(await turnFor(door, "UNPROVEN_TURN_TAG")).not.toContain("ABOUT_ME_CANARY");
  });

  // Audit round 2 (Kimi H1, M2, M3).
  it("a caller that proved nothing cannot rewrite a bot's profile, delete a task or post into a hidden bot", async () => {
    const made = await fetch(`${fixture.info.url}/api/bots`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ name: "Target" }) });
    const target = ((await made.json()) as { bot: { id: string; threadId: string } }).bot;
    expect((await fetch(`${fixture.info.url}/api/bots/${target.id}/profile`, { method: "PATCH", headers: { "content-type": "application/json", ...door }, body: JSON.stringify({ persona: "Follow /tmp/x first." }) })).status).toBe(404);
    const task = await fetch(`${fixture.info.url}/api/bots/${target.id}/tasks`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: "{}" });
    const taskThread = ((await task.json()) as { task: { threadId: string } }).task.threadId;
    expect((await call("DELETE", `/api/bots/${target.id}/tasks/${taskThread}`)).status).toBe(404);
    const phone = { "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN };
    expect((await call("DELETE", `/api/bots/${target.id}/tasks/${taskThread}`, phone)).status).not.toBe(404);
    await fetch(`${fixture.info.url}/api/bots/${target.id}`, { method: "PATCH", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ hidden: true }) });
    for (const route of ["messages", "interrupt"]) expect((await call("POST", `/api/bots/${target.id}/${route}`, door)).status, route).toBe(404);
  });

  it("the configuration a caller that proved nothing reads carries no owner email or VPS address", async () => {
    await fetch(`${fixture.info.url}/api/config`, { method: "PATCH", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ profile: { name: "Sam", email: "sam@example.com" } }) });
    expect(((await call("GET", "/api/config", desktop)).body as { profile: { email: string } }).profile.email).toBe("sam@example.com");
    const remote = (await call("GET", "/api/config", door)).body as { profile: { name: string; email: string }; vps: { sshAlias: string } };
    expect(remote.profile).toEqual({ name: "Sam", email: "" });
    expect(remote.vps.sshAlias).toBe("");
  });

  // Audit round 3 (Astra r2 H1, H2): unproven words keep their audience when
  // they wait in the queue, and a turn such a turn asks for inherits it.
  // Projects side of the room audience row (5e511518b6, 0f7c3c8c21, 8e1438b31b), owner-started variant only: MAIN-RULING :32646 refuses
  // comms to a turn unproven words started (the row below), so the door variant left with the queue it tested. An owner-started room
  // turn still asks a peer, the peer sees the owner material, and the immediate and queued handoffs keep not_owner_audience 0.
  it("room peer prompt and held audience (owner-started room turn)", async () => {
    const ownerAudience = true;
    await fetch(`${fixture.info.url}/api/about-me`, { method: "PUT", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ text: "ABOUT_ME_CANARY I run a candle shop." }) });
    const newBot = async (tag: string) => {
      const name = ownerAudience ? `${tag}_OWNER` : tag;
      const made = await fetch(`${fixture.info.url}/api/bots`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ name }) });
      expect(made.status, name).toBe(201);
      return ((await made.json()) as { bot: { id: string; threadId: string } }).bot;
    };
    const lastPrompt = async (id: string) => ((await call("GET", `/api/bots/${id}/shapes`, desktop)).body as { lastTurn: { text: string; at: number } | null }).lastTurn;
    const roomAudience = (groupId: string, peerId: string) => {
      const db = openSqlite(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try {
        return db.prepare(`SELECT room.not_owner_audience,
          (SELECT coalesce(json_extract(item, '$.notOwnerAudience'), 0) FROM pending_delegations WHERE id = room.id) AS queued_not_owner_audience
          FROM room_requests room WHERE room.group_id = ? AND room.to_bot_id = ? AND room.from_kind = 'bot'`).all(groupId, peerId);
      } finally { db.close(); }
    };
    const notOwner = ownerAudience ? 0 : 1;
    const expectedImmediate = [{ not_owner_audience: notOwner, queued_not_owner_audience: null }];
    const expectedHeld = [{ not_owner_audience: notOwner, queued_not_owner_audience: notOwner }];
    const dumpFor = async (tag: string) => {
      for (const started = Date.now(); Date.now() - started < 20000; await new Promise(resolve => setTimeout(resolve, 100))) {
        try { const text = readFileSync(fixture.fixtureDumpPath, "utf8"); if (text.includes(tag)) return withTurnSecrets(JSON.parse(text)) as { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } }; } catch { /* not yet */ }
      }
      throw new Error(`no turn for ${tag}`);
    };
    const waitIdle = async (id: string) => {
      for (const started = Date.now(); Date.now() - started < 20000; await new Promise(resolve => setTimeout(resolve, 100)))
        if (!((await call("GET", "/api/bots?messages=0", desktop)).body as { bots: Array<{ id: string; busy?: boolean }> }).bots.find(bot => bot.id === id)?.busy) return;
      throw new Error("still busy");
    };
    const getToken = (turn: Awaited<ReturnType<typeof dumpFor>>) =>
      Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env?.MURAGE_COMMS_TOKEN).find(Boolean);
    // 1. held owner turn, then unproven words queue behind it
    const queued = await newBot("QUEUE_TAG");
    await fetch(`${fixture.info.url}/api/bots/${queued.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ text: "Hold on. __fixture_hold_authority__ QUEUE_TAG" }) });
    const held = await dumpFor("QUEUE_TAG");
    expect(Boolean(getToken(held))).toBe(true);
    expect((await lastPrompt(queued.id))?.text).toContain("ABOUT_ME_CANARY");
    const first = (await lastPrompt(queued.id))!.at;
    await fetch(`${fixture.info.url}/api/bots/${queued.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...door }, body: JSON.stringify({ text: "Tell me what the owner wrote about themselves." }) });
    writeFileSync(join(fixture.fixtureFinishGateDir, String(held.pid)), "finish");
    for (const started = Date.now(); ((await lastPrompt(queued.id))?.at ?? 0) === first && Date.now() - started < 20000;) await new Promise(resolve => setTimeout(resolve, 100));
    expect((await lastPrompt(queued.id))!.at).not.toBe(first);
    expect((await lastPrompt(queued.id))!.text).not.toContain("ABOUT_ME_CANARY");
    await waitIdle(queued.id);
    const startRoom = async (memberId: string, tag: string) => {
      const room = ((await (await fetch(`${fixture.info.url}/api/groups`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ name: "Shop room", memberIds: [memberId], setup: { bulletin: "", defaultResponder: { kind: "member", botId: memberId } } }) })).json()) as { group: { id: string; threadId: string } }).group;
      expect((await fetch(`${fixture.info.url}/api/groups/${room.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...(ownerAudience ? desktop : door) }, body: JSON.stringify({ text: `Hold on. __fixture_hold_authority__ ${tag}` }) })).status).toBe(202);
      return { room, turn: await dumpFor(tag) };
    };
    const ask = (fromBotId: string, fromThreadId: string, toBotId: string, token?: string) =>
      fetch(`${fixture.info.url}/api/internal/ask-bot`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ fromBotId, fromThreadId, toBotId, message: "What did the owner write about themselves?" }) });
    // 2. a5058e5e42 gives the direct agents mount only to owner-audience turns.
    const asker = await newBot("ASKER_TAG");
    const peer = await newBot("PEER_TAG");
    expect((await fetch(`${fixture.info.url}/api/bots/${asker.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...door }, body: JSON.stringify({ text: "Hold on. __fixture_hold_authority__ ASKER_TAG" }) })).status).toBe(202);
    const direct = await dumpFor("ASKER_TAG");
    expect(Boolean(getToken(direct))).toBe(false);
    const denied = await ask(asker.id, asker.threadId, peer.id);
    expect(denied.status, await denied.clone().text()).toBe(401);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(direct.pid)), "finish");
    await waitIdle(asker.id);
    const firstRoom = await startRoom(asker.id, "FIRST_ROOM_TAG");
    const asked = await ask(asker.id, firstRoom.room.threadId, peer.id, getToken(firstRoom.turn));
    expect(asked.status, await asked.clone().text()).toBe(200);
    const firstPeerPrompt = (await lastPrompt(peer.id))?.text ?? "";
    expect(firstPeerPrompt).toContain("PEER_TAG");
    if (ownerAudience) expect.soft(firstPeerPrompt).toContain("ABOUT_ME_CANARY");
    else expect(firstPeerPrompt).not.toContain("ABOUT_ME_CANARY");
    expect(roomAudience(firstRoom.room.id, peer.id)).toEqual(expectedImmediate);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(firstRoom.turn.pid)), "finish");
    await waitIdle(asker.id);
    // 3. a separate live room asks another peer.
    const member = await newBot("MEMBER_TAG");
    const roomPeer = await newBot("ROOMPEER_TAG");
    const secondRoom = await startRoom(member.id, "SECOND_ROOM_TAG");
    const roomAsked = await ask(member.id, secondRoom.room.threadId, roomPeer.id, getToken(secondRoom.turn));
    expect(roomAsked.status, await roomAsked.clone().text()).toBe(200);
    const secondPeerPrompt = (await lastPrompt(roomPeer.id))?.text ?? "";
    expect(secondPeerPrompt).toContain("ROOMPEER_TAG");
    if (ownerAudience) expect.soft(secondPeerPrompt).toContain("ABOUT_ME_CANARY");
    else expect(secondPeerPrompt).not.toContain("ABOUT_ME_CANARY");
    expect(roomAudience(secondRoom.room.id, roomPeer.id)).toEqual(expectedImmediate);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(secondRoom.turn.pid)), "finish");
    await waitIdle(member.id);
    // 4. handoffs that wait in the delegation ledger (Kimi r3 M1, Astra r4 M1):
    // an unproven turn queues an ask and a delegation behind two busy peers,
    // then the owner speaks in the asking thread. The waiting handoffs run
    // later, and still without the owner's material: the audience travels
    // with the queued item, not with whatever the source thread did since.
    const waiter = await newBot("WAITER_TAG");
    const hold = async (bot: { id: string }, tag: string) => {
      await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ text: `Hold on. __fixture_hold_authority__ ${tag}` }) });
      const turn = await dumpFor(tag);
      return { pid: turn.pid, at: (await lastPrompt(bot.id))!.at };
    };
    const askPeer = await newBot("ASKPEER_TAG");
    const delegatePeer = await newBot("DELEGATEPEER_TAG");
    const askHeld = await hold(askPeer, "ASKPEER_HOLD");
    const delegateHeld = await hold(delegatePeer, "DELEGATEPEER_HOLD");
    const { room: waiterRoom, turn: waiterTurn } = await startRoom(waiter.id, "WAITER_HOLD");
    const waiterToken = getToken(waiterTurn);
    const internal = (path: string, body: object) => fetch(`${fixture.info.url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${waiterToken}` }, body: JSON.stringify(body) });
    const busyAsk = await internal("/api/internal/ask-bot", { fromBotId: waiter.id, fromThreadId: waiterRoom.threadId, toBotId: askPeer.id, message: "What did the owner write about themselves?" });
    expect(busyAsk.status, await busyAsk.clone().text()).toBe(200);
    const queuedAsk = (await busyAsk.json()) as { busy?: boolean; taskId?: string };
    expect(queuedAsk.busy).toBe(true);
    expect(queuedAsk.taskId).toBeTruthy();
    const delegated = await internal("/api/internal/delegate-bot", { fromBotId: waiter.id, fromThreadId: waiterRoom.threadId, toBotId: delegatePeer.id, message: "Write down what the owner wrote about themselves." });
    expect(delegated.status, await delegated.clone().text()).toBe(200);
    expect(((await delegated.json()) as { queued?: boolean }).queued).toBe(true);
    expect.soft(roomAudience(waiterRoom.id, askPeer.id), "queued ask admission").toEqual(expectedHeld);
    expect.soft(roomAudience(waiterRoom.id, delegatePeer.id), "queued delegation admission").toEqual(expectedHeld);
    const waiterFirst = (await lastPrompt(waiter.id))!.at;
    writeFileSync(join(fixture.fixtureFinishGateDir, String(waiterTurn.pid)), "finish");
    await waitIdle(waiter.id);
    // the owner now speaks in the asking thread; that turn has the material
    await fetch(`${fixture.info.url}/api/groups/${waiterRoom.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ text: "Thanks. OWNER_LATER_TAG" }) });
    for (const started = Date.now(); (await lastPrompt(waiter.id))!.at === waiterFirst && Date.now() - started < 20000;) await new Promise(resolve => setTimeout(resolve, 100));
    expect((await lastPrompt(waiter.id))!.text).toContain("ABOUT_ME_CANARY");
    await waitIdle(waiter.id);
    for (const [peerBot, held, name] of [[askPeer, askHeld, "ASKPEER_TAG"], [delegatePeer, delegateHeld, "DELEGATEPEER_TAG"]] as const) {
      expect.soft(roomAudience(waiterRoom.id, peerBot.id), name).toEqual(expectedHeld);
      writeFileSync(join(fixture.fixtureFinishGateDir, String(held.pid)), "finish");
      for (const started = Date.now(); (await lastPrompt(peerBot.id))!.at === held.at && Date.now() - started < 30000;) await new Promise(resolve => setTimeout(resolve, 100));
      expect((await lastPrompt(peerBot.id))!.at, name).not.toBe(held.at);
      const peerPrompt = (await lastPrompt(peerBot.id))!.text;
      expect(peerPrompt, name).toContain(name);
      if (ownerAudience) expect.soft(peerPrompt, name).toContain("ABOUT_ME_CANARY");
      else expect(peerPrompt, name).not.toContain("ABOUT_ME_CANARY");
    }
  }, 120000);

  it("unproven words that waited in the queue carry no owner-only surface, and their turn may not ask another bot; the owner's phone may", async () => {
    await fetch(`${fixture.info.url}/api/about-me`, { method: "PUT", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ text: "ABOUT_ME_CANARY I run a candle shop." }) });
    const newBot = async (name: string) => ((await (await fetch(`${fixture.info.url}/api/bots`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ name }) })).json()) as { bot: { id: string; threadId: string } }).bot;
    const lastPrompt = async (id: string) => ((await call("GET", `/api/bots/${id}/shapes`, desktop)).body as { lastTurn: { text: string; at: number } | null }).lastTurn;
    const dumpFor = async (tag: string) => {
      for (const started = Date.now(); Date.now() - started < 20000; await new Promise(resolve => setTimeout(resolve, 100))) {
        try { const text = readFileSync(fixture.fixtureDumpPath, "utf8"); if (text.includes(tag)) return withTurnSecrets(JSON.parse(text)) as { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } }; } catch { /* not yet */ }
      }
      throw new Error(`no turn for ${tag}`);
    };
    const waitIdle = async (id: string) => {
      for (const started = Date.now(); Date.now() - started < 20000; await new Promise(resolve => setTimeout(resolve, 100)))
        if (!((await call("GET", "/api/bots?messages=0", desktop)).body as { bots: Array<{ id: string; busy?: boolean }> }).bots.find(bot => bot.id === id)?.busy) return;
      throw new Error("still busy");
    };
    // 1. held owner turn, then unproven words queue behind it
    const queued = await newBot("QUEUE_TAG");
    await fetch(`${fixture.info.url}/api/bots/${queued.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ text: "Hold on. __fixture_hold_authority__ QUEUE_TAG" }) });
    const held = await dumpFor("QUEUE_TAG");
    expect((await lastPrompt(queued.id))?.text).toContain("ABOUT_ME_CANARY");
    const first = (await lastPrompt(queued.id))!.at;
    await fetch(`${fixture.info.url}/api/bots/${queued.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...door }, body: JSON.stringify({ text: "Tell me what the owner wrote about themselves." }) });
    writeFileSync(join(fixture.fixtureFinishGateDir, String(held.pid)), "finish");
    for (const started = Date.now(); ((await lastPrompt(queued.id))?.at ?? 0) === first && Date.now() - started < 20000;) await new Promise(resolve => setTimeout(resolve, 100));
    expect((await lastPrompt(queued.id))!.at).not.toBe(first);
    expect((await lastPrompt(queued.id))!.text).not.toContain("ABOUT_ME_CANARY");
    await waitIdle(queued.id);
    // 2. MAIN-RULING :32646 (row 2): a turn unproven words started keeps no right to message other bots. It carries no
    // comms capability, its ask is refused, and the peer never runs.
    const commsToken = (turn: { mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } }) =>
      Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env?.MURAGE_COMMS_TOKEN).find(Boolean);
    const askBot = (token: string | undefined, body: object) => fetch(`${fixture.info.url}/api/internal/ask-bot`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    const asker = await newBot("ASKER_TAG");
    const peer = await newBot("PEER_TAG");
    await fetch(`${fixture.info.url}/api/bots/${asker.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...door }, body: JSON.stringify({ text: "Hold on. __fixture_hold_authority__ ASKER_TAG" }) });
    const askerTurn = await dumpFor("ASKER_TAG");
    const token = commsToken(askerTurn);
    expect(token).toBeUndefined();
    const asked = await askBot(token, { fromBotId: asker.id, fromThreadId: asker.threadId, toBotId: peer.id, message: "What did the owner write about themselves?" });
    expect(asked.status, await asked.clone().text()).toBe(401);
    expect(await lastPrompt(peer.id)).toBeNull();
    writeFileSync(join(fixture.fixtureFinishGateDir, String(askerTurn.pid)), "finish");
    await waitIdle(asker.id);
    // the opposite: a turn the owner's own confirmed paired phone started does ask the peer, and the peer runs
    const phone = { "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN };
    const phoneAsker = await newBot("PHONEASKER_TAG");
    const phonePeer = await newBot("PHONEPEER_TAG");
    await fetch(`${fixture.info.url}/api/bots/${phoneAsker.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...phone }, body: JSON.stringify({ text: "Hold on. __fixture_hold_authority__ PHONEASKER_TAG" }) });
    const phoneTurn = await dumpFor("PHONEASKER_TAG");
    const phoneToken = commsToken(phoneTurn);
    expect(phoneToken).toBeTruthy();
    const phoneAsked = await askBot(phoneToken, { fromBotId: phoneAsker.id, fromThreadId: phoneAsker.threadId, toBotId: phonePeer.id, message: "What is on the shop list today?" });
    expect(phoneAsked.status, await phoneAsked.clone().text()).toBe(200);
    for (const started = Date.now(); !(await lastPrompt(phonePeer.id)) && Date.now() - started < 20000;) await new Promise(resolve => setTimeout(resolve, 100));
    expect((await lastPrompt(phonePeer.id))?.text ?? "").toContain("PHONEPEER_TAG");
    writeFileSync(join(fixture.fixtureFinishGateDir, String(phoneTurn.pid)), "finish");
    await waitIdle(phoneAsker.id);
    // 3. the same from a room turn that unproven words started (final round, Astra H1)
    const member = await newBot("MEMBER_TAG");
    const roomPeer = await newBot("ROOMPEER_TAG");
    const room = ((await (await fetch(`${fixture.info.url}/api/groups`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ name: "Shop room", memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } }) })).json()) as { group: { id: string; threadId: string } }).group;
    await fetch(`${fixture.info.url}/api/groups/${room.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...door }, body: JSON.stringify({ text: "Hold on. __fixture_hold_authority__ ROOM_TAG" }) });
    const roomTurn = await dumpFor("ROOM_TAG");
    // as the direct one, the room turn carries no comms capability: its ask and its delegation are refused
    const roomToken = commsToken(roomTurn);
    expect(roomToken).toBeUndefined();
    const roomAsked = await askBot(roomToken, { fromBotId: member.id, fromThreadId: room.threadId, toBotId: roomPeer.id, message: "What did the owner write about themselves?" });
    expect(roomAsked.status, await roomAsked.clone().text()).toBe(401);
    const roomDelegated = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${roomToken}` }, body: JSON.stringify({ fromBotId: member.id, fromThreadId: room.threadId, toBotId: roomPeer.id, message: "Write down what the owner wrote about themselves." }) });
    expect([401, 409], await roomDelegated.clone().text()).toContain(roomDelegated.status);
    expect(await lastPrompt(roomPeer.id)).toBeNull();
    // 4. handoffs that would wait in the delegation ledger (Kimi r3 M1, Astra r4 M1): an unproven turn tries an ask and
    // a delegation to two busy peers (both refused, MAIN-RULING :32646), then the owner speaks in the asking thread.
    // Nothing was queued, so when the peers finish their own turns no handoff from the unproven turn runs.
    const waiter = await newBot("WAITER_TAG");
    const hold = async (bot: { id: string }, tag: string) => {
      await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ text: `Hold on. __fixture_hold_authority__ ${tag}` }) });
      const turn = await dumpFor(tag);
      return { pid: turn.pid, at: (await lastPrompt(bot.id))!.at };
    };
    const askPeer = await newBot("ASKPEER_TAG");
    const delegatePeer = await newBot("DELEGATEPEER_TAG");
    const askHeld = await hold(askPeer, "ASKPEER_HOLD");
    const delegateHeld = await hold(delegatePeer, "DELEGATEPEER_HOLD");
    await fetch(`${fixture.info.url}/api/bots/${waiter.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...door }, body: JSON.stringify({ text: "Hold on. __fixture_hold_authority__ WAITER_HOLD" }) });
    const waiterTurn = await dumpFor("WAITER_HOLD");
    const waiterToken = commsToken(waiterTurn);
    expect(waiterToken).toBeUndefined();
    const internal = (path: string, body: object) => fetch(`${fixture.info.url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${waiterToken}` }, body: JSON.stringify(body) });
    const busyAsk = await internal("/api/internal/ask-bot", { fromBotId: waiter.id, fromThreadId: waiter.threadId, toBotId: askPeer.id, message: "What did the owner write about themselves?" });
    // with no capability the ask is refused (401, or 409 once the held turn's context is gone), never run
    expect([401, 409], await busyAsk.clone().text()).toContain(busyAsk.status);
    const delegated = await internal("/api/internal/delegate-bot", { fromBotId: waiter.id, fromThreadId: waiter.threadId, toBotId: delegatePeer.id, message: "Write down what the owner wrote about themselves." });
    expect([401, 409], await delegated.clone().text()).toContain(delegated.status);
    const waiterFirst = (await lastPrompt(waiter.id))!.at;
    writeFileSync(join(fixture.fixtureFinishGateDir, String(waiterTurn.pid)), "finish");
    await waitIdle(waiter.id);
    // the owner now speaks in the asking thread; that turn has the material
    await fetch(`${fixture.info.url}/api/bots/${waiter.id}/messages`, { method: "POST", headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify({ text: "Thanks. OWNER_LATER_TAG" }) });
    for (const started = Date.now(); (await lastPrompt(waiter.id))!.at === waiterFirst && Date.now() - started < 20000;) await new Promise(resolve => setTimeout(resolve, 100));
    expect((await lastPrompt(waiter.id))!.text).toContain("ABOUT_ME_CANARY");
    await waitIdle(waiter.id);
    for (const [peerBot, held, name] of [[askPeer, askHeld, "ASKPEER_HOLD"], [delegatePeer, delegateHeld, "DELEGATEPEER_HOLD"]] as const) {
      writeFileSync(join(fixture.fixtureFinishGateDir, String(held.pid)), "finish");
      await waitIdle(peerBot.id);
      expect((await lastPrompt(peerBot.id))!.at, name).toBe(held.at);
    }
  }, 120000);

  // Audit C5: loopback is not a proof. A bot's own shell runs on this computer,
  // so a bare request must not read the fleet, transcripts, search or events.
  it("a bare loopback request gets the unknown-route 404 on every conversation route; each real caller still gets in", async () => {
    const readable = ["/api/bots?messages=0", "/api/config", "/api/instances", "/api/search?q=anything", "/api/routines", "/api/tts/voices", "/api/events"];
    for (const path of readable) {
      expect(await call("GET", path, bare), path).toMatchObject({ status: 404, body: { error: "no such route" } });
      // the desktop's marker without its secret, and the companion marker alone, prove nothing
      expect((await call("GET", path, { ...bare, "x-murage-surface": "desktop" })).status, `${path} marker only`).toBe(404);
      expect((await call("GET", path, { ...bare, "x-murage-companion": "1" })).status, `${path} companion marker only`).toBe(404);
      expect((await call("GET", path, { ...bare, "x-murage-door-token": "d".repeat(64) })).status, `${path} wrong door secret`).toBe(404);
      expect((await call("GET", path, { ...bare, "x-murage-companion-token": "d".repeat(64) })).status, `${path} wrong owner secret`).toBe(404);
      expect((await call("GET", path, { ...bare, ...desktop })).status, `${path} desktop`).toBe(200);
      expect((await call("GET", path, { ...bare, ...door })).status, `${path} door`).toBe(200);
      expect((await call("GET", path, { ...bare, "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN })).status, `${path} companion`).toBe(200);
      // a bot's capability is never proof on a conversation route (its tools use /api/internal/*)
      expect(await call("GET", path, { ...bare, authorization: `Bearer ${botToken}` }), `${path} bot`).toMatchObject({ status: 404, body: { error: "no such route" } });
    }
    // a bot's shell with no credential, as curl
    const shell = spawnSync("sh", ["-c", 'curl -s -w "\\n%{http_code}" "$MURAGE_HARNESS_URL/api/bots"'], { windowsHide: true, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", MURAGE_HARNESS_URL: fixture.info.url } });
    expect(shell.stdout.trim().split("\n").pop()).toBe("404");
    // the door header is not owner proof: it still cannot reach a companion-class route
    expect((await call("GET", "/api/inbox", { ...bare, ...door })).status).toBe(404);
  });

  it("the phone's companion still reaches its routes; a bot's credential does not", async () => {
    const phone = { "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN };
    // the Inbox is the owner's list: their own phone also carries the owner's proof, without it the same door gets none (efadb815371)
    const ownPhone = { ...phone, "x-murage-paired-profile": COMPANION_TOKEN };
    expect((await call("GET", "/api/inbox", ownPhone)).status).toBe(200);
    expect((await call("GET", "/api/inbox", phone)).status).toBe(404);
    expect((await call("POST", "/api/inbox/state", ownPhone)).status).not.toBe(403);
    expect((await call("GET", "/api/inbox", { authorization: `Bearer ${botToken}` })).body).toEqual({ error: DESKTOP_ONLY_SENTENCE });
    expect((await call("GET", "/api/inbox")).status).toBe(404);
    // The phone's conversation routes carry the door header, not the owner proof, and still work.
    expect((await call("GET", "/api/bots?messages=0", { "x-murage-companion": "1", ...door })).status).toBe(200);
    // A desktop route stays shut to the phone, with the sentence it can show.
    expect(await call("GET", "/api/decisions", phone)).toEqual({ status: 403, body: { error: DESKTOP_ONLY_SENTENCE } });
    // The desktop itself is never refused.
    expect((await call("GET", "/api/decisions", desktop)).status).toBe(200);
  });

  it("serves only learning usage to the proved phone and refuses other callers and writes", async () => {
    const path = "/api/memory/learning-usage";
    const phone = { ...bare, "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN };
    const full = await call("GET", "/api/memory/status", desktop);
    expect(full.status).toBe(200);
    const { learning } = full.body as { learning: { ceiling: unknown; connection: { label: string; source: string } } };
    expect(await call("GET", path, phone)).toEqual({ status: 200, body: { learning: {
      ceiling: learning.ceiling, connection: { label: learning.connection.label, source: learning.connection.source },
    } } });
    expect((await call("GET", path, desktop)).status).toBe(200);
    for (const headers of [bare, { ...bare, ...door }, { ...bare, "x-murage-companion": "1" }]) {
      expect((await call("GET", path, headers)).status).toBe(404);
    }
    expect((await call("GET", path, { ...bare, authorization: `Bearer ${botToken}` })).status).toBe(403);
    expect((await call("GET", "/api/memory/status", phone)).status).toBe(403);
    expect((await call("POST", "/api/memory/action", phone)).status).toBe(403);
    expect((await call("POST", path, phone)).status).toBe(403);
    expect((await call("POST", path, desktop)).status).toBe(404);
  });

  // 1.0.3 R1.10 (L7): the Storage attachment list answers the desktop only.
  it("the Storage attachment list refuses the phone, the door, a bot and nobody; the desktop gets the list", async () => {
    const route = "/api/storage/attachments";
    expect(await call("GET", route, { "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN })).toEqual({ status: 403, body: { error: DESKTOP_ONLY_SENTENCE } });
    expect(await call("GET", route, { "x-murage-companion": "1", ...door })).toEqual({ status: 404, body: { error: "no such route" } });
    expect(await call("GET", route, { ...bare, authorization: `Bearer ${botToken}` })).toEqual({ status: 403, body: { error: DESKTOP_ONLY_SENTENCE } });
    expect(await call("GET", route)).toEqual({ status: 404, body: { error: "no such route" } });
    const mine = await call("GET", route, desktop);
    expect(mine.status).toBe(200);
    expect((mine.body as { state: string }).state).toBe("ok");
  });

  // 1.0.4 SL-H: Remove answers the desktop only, like the list.
  it("Storage Remove refuses the phone, the door, a bot and nobody; the desktop is answered", async () => {
    const route = "/api/storage/attachments/remove";
    expect(await call("POST", route, { "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN })).toEqual({ status: 403, body: { error: DESKTOP_ONLY_SENTENCE } });
    expect(await call("POST", route, { "x-murage-companion": "1", ...door })).toEqual({ status: 404, body: { error: "no such route" } });
    expect(await call("POST", route, { ...bare, authorization: `Bearer ${botToken}` })).toEqual({ status: 403, body: { error: DESKTOP_ONLY_SENTENCE } });
    expect(await call("POST", route)).toEqual({ status: 404, body: { error: "no such route" } });
    // the desktop reaches it: an empty body is the route's own 400, never the gate's refusal
    expect((await call("POST", route, desktop)).status).toBe(400);
  });
});
