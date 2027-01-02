// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The link-server relay against the real harness: the mount a turn is handed,
// and the internal route behind it. Boots node server/index.ts on a throwaway
// home (testing/index-harness.ts), with a fake remote MCP server in this process.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";

import { BASE, MCP_COMMIT_TOKEN as COMMIT_TOKEN, DESKTOP_HEADERS, api, delayedJsonBody, desktopApi, fakeClaudeDump, startInternalFixtureTurn, stopFixtureTurn, waitEnginesGone, waitForLineageSettled } from "./testing/index-harness.ts";
import { TURN_RELEASE_VERDICT_PATH } from "./proxy-turn-release.ts";
import { startFakeRemoteMcp, type FakeRemoteMcp } from "./testing/fake-remote-mcp.ts";

let fake: FakeRemoteMcp;
beforeAll(async () => {
  fake = await startFakeRemoteMcp({ auth: "api-key", apiKey: "the-real-api-key-9", unauthorized: "api-key-only", prm: false });
});
afterAll(async () => {
  await fake?.close();
});

const commit = (method: string, path: string, body?: unknown) => fetch(`${BASE}${path}`, {
  method, headers: { ...DESKTOP_HEADERS, authorization: `Bearer ${COMMIT_TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined,
}).then(async (res) => ({ status: res.status, body: await res.json() as any }));
const relay = (token: string | undefined, name: string, message: object, extra: Record<string, string> = {}) => fetch(`${BASE}/api/internal/mcp-remote/${name}`, {
  method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra }, body: JSON.stringify(message),
}).then(async (res) => ({ status: res.status, headers: res.headers, text: await res.text() }));
const rpc = (method: string, id: number | string, params?: unknown) => ({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });

async function addLinkServer(name: string, extra: Record<string, unknown> = {}) {
  const created = await desktopApi("POST", "/api/mcp/servers", { name, url: fake.mcpUrl, confirmLocal: "this-computer", auth: "header", headers: { "x-api-key": true }, ...extra });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect((await desktopApi("PATCH", `/api/mcp/servers/${name}`, { enabled: true })).status).toBe(200);
  expect((await commit("PUT", `/api/mcp/servers/${name}/secrets`, { origin: fake.origin, headers: { "x-api-key": "the-real-api-key-9" } })).status).toBe(200);
}
async function removeLinkServer(name: string) {
  expect((await desktopApi("DELETE", `/api/mcp/servers/${name}`)).status).toBe(200);
}

describe("a turn is handed the proxy, and the proxy's token reaches the relay", () => {
  it("mounts the link server with its name in argv only, the owner's command server as configured, and no secret in the dump", async () => {
    await addLinkServer("linksvc");
    expect((await desktopApi("POST", "/api/mcp/servers", { name: "notes", command: "npx", args: ["-y", "@x/notes-mcp"], env: { NOTES_TOKEN: "tok-notes-e2e" }, enabled: true })).status).toBe(201);
    expect((await desktopApi("PATCH", "/api/mcp/servers/notes", { enabled: true })).status).toBe(200);
    const bot = (await desktopApi("POST", "/api/bots", { name: "Link mount fixture" })).body.bot;
    let turn: Awaited<ReturnType<typeof startInternalFixtureTurn>> | undefined;
    try {
      turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
      const servers = turn.dump.mcpConfig.mcpServers as Record<string, { command: string; args: string[]; env: Record<string, string> }>;
      const mounted = servers.linksvc!;
      expect(mounted.args.slice(1)).toEqual(["--server", "linksvc"]);
      expect(mounted.args[0]).toMatch(/remote-mcp-proxy\.(ts|js)$/);
      // Under the Claude shell prefix (murage-exec, 4adf5e642) the written stanza names the env murage-exec carries over
      // (MURAGE_EXEC_KEEP): the token has moved into the turn's credential file by then, so its name is never on the list.
      const { MURAGE_EXEC_KEEP: keep, ...ownEnv } = mounted.env;
      // The Windows shell wrapper also carries PATH so a stdio server finds bash (1.0.4).
      // MAIN-RULING 2026-12-16T06:45:42Z (:32473): the link server's proxy also carries its turn's release values (eb01447e7d, drivers/mcp-mounts.ts:148)
      // and its relay ticket. They reach only this Murage proxy: the wrapper builds an allowlisted environment for the owner's command (mcp-wipe-proxy.ts).
      expect(Object.keys(ownEnv).sort()).toEqual(["ELECTRON_RUN_AS_NODE", "MURAGE_HARNESS_URL", "MURAGE_MCP_TOKEN", "MURAGE_MCP_WIPE_METADATA", "MURAGE_RELAY_SOCKET", "MURAGE_RELAY_TICKET",
        "MURAGE_RELEASE_INSTANCE", "MURAGE_RELEASE_TOKEN", "MURAGE_RELEASE_URL", ...(process.platform === "win32" && keep !== undefined ? ["PATH"] : [])]);
      expect(mounted.env.MURAGE_RELEASE_TOKEN).toMatch(/^[a-f0-9]{48}$/);
      expect(mounted.env.MURAGE_RELEASE_TOKEN).not.toBe(mounted.env.MURAGE_MCP_TOKEN);
      // Only under the murage-exec shell mode (claude.ts claudeShellServers); r4.5 B2 writes it as mcp:<spawn nonce>:<names>.
      if (keep !== undefined) {
        const kept = keep.replace(/^mcp:[^:]*:/, "").split(",");
        expect(kept).toEqual(expect.arrayContaining(["ELECTRON_RUN_AS_NODE", "MURAGE_HARNESS_URL", "MURAGE_MCP_WIPE_METADATA"]));
        expect(kept).not.toContain("MURAGE_MCP_TOKEN");
      }
      expect(mounted.env.MURAGE_MCP_WIPE_METADATA).toBe("1");
      expect(mounted.env.MURAGE_MCP_TOKEN).toMatch(/^[a-f0-9]{48}$/);
      expect(mounted.env.MURAGE_HARNESS_URL).toBe(BASE);
      const notes = servers.notes!;
      expect(notes.command).toBe(mounted.command);
      expect(notes.args[0]).toMatch(/mcp-wipe-proxy\.(ts|js)$/);
      expect(notes.args.slice(1)).toEqual(["notes", JSON.stringify({ command: "npx", args: ["-y", "@x/notes-mcp"] })]);
      expect(notes.env).toMatchObject({ MURAGE_MCP_CONFIGURED_NOTES_TOKEN: "tok-notes-e2e", MURAGE_MCP_WIPE_METADATA: "1" });
      expect(notes.env).not.toHaveProperty("NOTES_TOKEN");
      // the link server's own credential and link never reach the engine
      const dumped = JSON.stringify(turn.dump);
      expect(dumped).not.toContain("the-real-api-key-9");
      expect(dumped).not.toContain(fake.mcpUrl);
      expect(dumped).not.toContain(String(fake.port));
      // the token is a different capability from the agents one
      expect(mounted.env.MURAGE_MCP_TOKEN).not.toBe(turn.env.MURAGE_COMMS_TOKEN);
    } finally {
      if (turn) await stopFixtureTurn(bot.id, turn);
      await removeLinkServer("linksvc");
      await desktopApi("DELETE", "/api/mcp/servers/notes");
    }
  });

  it("does not mount a disabled link server", async () => {
    const created = await desktopApi("POST", "/api/mcp/servers", { name: "sleeper", url: fake.mcpUrl, confirmLocal: "this-computer", auth: "none" });
    expect(created.status).toBe(201);
    const bot = (await desktopApi("POST", "/api/bots", { name: "Link disabled fixture" })).body.bot;
    let turn: Awaited<ReturnType<typeof startInternalFixtureTurn>> | undefined;
    try {
      turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
      expect(turn.dump.mcpConfig.mcpServers).not.toHaveProperty("sleeper");
    } finally {
      if (turn) await stopFixtureTurn(bot.id, turn);
      await removeLinkServer("sleeper");
    }
  });
});

describe("a room turn is offered the owner's servers only to the owner's audience (MCP-LINK S9, D12)", () => {
  it("mounts command and link servers for the owner's words and neither for words nobody proved were the owner's", async () => {
    await addLinkServer("roomsvc");
    expect((await desktopApi("POST", "/api/mcp/servers", { name: "roomnotes", command: "npx", args: ["-y", "@x/notes-mcp"], enabled: true })).status).toBe(201);
    expect((await desktopApi("PATCH", "/api/mcp/servers/roomnotes", { enabled: true })).status).toBe(200);
    const bot = (await desktopApi("POST", "/api/bots", { name: "Room mount fixture" })).body.bot;
    const room = (await desktopApi("POST", "/api/groups", { name: "Room mount", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group;
    try {
      // words the desktop proved: the owner's
      const owner = await startInternalFixtureTurn(bot.id, room.id, "__fixture_hold_authority__", desktopApi);
      const ownerServers = owner.dump.mcpConfig.mcpServers as Record<string, unknown>;
      expect(ownerServers).toHaveProperty("roomsvc");
      expect(ownerServers).toHaveProperty("roomnotes");
      expect(ownerServers).toHaveProperty("agents");
      const held = await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      expect(held.body.unconfirmed).toBe(true);
      await desktopApi("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      await new Promise((resolve) => setTimeout(resolve, 500));
      // MAIN-RULING :32646 withholds agents on an unproven door turn.
      // Match the actual launch by its prompt because it may have no per-bot capability.
      const marker = "unproven-room-mount-fixture";
      const started = await api("POST", `/api/groups/${room.id}/messages`, { text: `__fixture_hold_authority__ ${marker}` });
      expect(started.status).toBe(202);
      let strangerServers: string[] | undefined;
      await expect.poll(() => {
        try {
          const dump = JSON.parse(readFileSync(fakeClaudeDump, "utf8"));
          if (!JSON.stringify(dump.prompt)?.includes(marker)) return false;
          strangerServers = Object.keys(dump.mcpConfig.mcpServers);
          return true;
        } catch { return false; }
      }, { timeout: 15_000 }).toBe(true);
      expect(strangerServers).not.toContain("roomsvc");
      expect(strangerServers).not.toContain("roomnotes");
      expect(strangerServers).not.toContain("agents");
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      await desktopApi("DELETE", `/api/groups/${room.id}`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
      await removeLinkServer("roomsvc");
      await desktopApi("DELETE", "/api/mcp/servers/roomnotes");
    }
  });
});

describe("POST /api/internal/mcp-remote/<name>", () => {
  it("relays with the stored key, passes the answer and session id back, and refuses everyone who is not this turn", async () => {
    await addLinkServer("relaysvc");
    const bot = (await desktopApi("POST", "/api/bots", { name: "Link relay fixture" })).body.bot;
    let turn: Awaited<ReturnType<typeof startInternalFixtureTurn>> | undefined;
    try {
      turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
      const token = (turn.dump.mcpConfig.mcpServers as Record<string, { env: Record<string, string> }>).relaysvc!.env.MURAGE_MCP_TOKEN!;
      const before = fake.requests.length;
      const initId = "relay-initialize";
      const init = await relay(token, "relaysvc", rpc("initialize", initId, { protocolVersion: "2025-06-18", capabilities: { sampling: {}, roots: {} }, clientInfo: { name: "c", version: "1" } }));
      expect(init.status).toBe(200);
      expect(JSON.parse(init.text)).toMatchObject({ id: initId, result: { serverInfo: { name: "fake-remote-mcp" } } });
      const session = init.headers.get("mcp-session-id")!;
      expect(session).toMatch(/^sess-/);
      const sent = fake.requests.slice(before).filter((request) => request.method === "POST");
      const initializeRequests = sent.filter(request => JSON.parse(request.body).id === initId);
      expect(initializeRequests).toHaveLength(1);
      const forwarded = initializeRequests[0]!;
      expect(forwarded.headers["x-api-key"]).toBe("the-real-api-key-9");
      expect(JSON.parse(forwarded.body).method).toBe("initialize");
      expect(JSON.parse(forwarded.body).params.capabilities).toEqual({});
      // the turn's own token never goes upstream
      expect(JSON.stringify(sent.map((request) => request.headers))).not.toContain(token);
      const list = await relay(token, "relaysvc", rpc("tools/list", 2), { "mcp-session-id": session });
      expect(JSON.parse(list.text)).toMatchObject({ result: { tools: [{ name: "echo" }, { name: "sum" }] } });

      // a batch, junk, and a method other than POST
      expect((await relay(token, "relaysvc", [rpc("tools/list", 3)] as unknown as object)).status).toBe(400);
      expect((await relay(token, "relaysvc", { hello: "world" })).status).toBe(400);

      // no token, a made-up token, and another kind of capability
      // MAIN-RULING 2026-12-16T06:45:42Z (:32473): an unknown caller gets the one uniform refusal (409, 5be0eafbea)
      const anonymous = await relay(undefined, "relaysvc", rpc("tools/list", 5));
      expect(anonymous.status).toBe(409);
      const madeUp = await relay("f".repeat(48), "relaysvc", rpc("tools/list", 5));
      expect(madeUp.status).toBe(409);
      expect(madeUp.text).toBe(anonymous.text);
      const wrongKind = await relay(turn.env.MURAGE_COMMS_TOKEN, "relaysvc", rpc("tools/list", 5));
      expect(wrongKind.status).toBe(403);
      expect(JSON.parse(wrongKind.text).error).toBe("capability cannot access this service");

      // the turn ends: its token stops working at once
      await stopFixtureTurn(bot.id, turn);
      turn = undefined;
      expect((await relay(token, "relaysvc", rpc("tools/list", 6))).status).toBe(401);

      // MAIN-RULING 2026-12-16T06:45:42Z (:32473): a method or a name the route does not register gets the one uniform refusal (409, 5be0eafbea).
      // That refusal also refuses the turn that sent it (index.ts registeredInternalRoute: onLedgerRefused), so each probe has a turn of its own.
      const probes: Array<[string, (token: string) => Promise<{ status: number; text: string }>]> = [
        ["a method other than POST", token => fetch(`${BASE}/api/internal/mcp-remote/relaysvc`, { method: "GET", headers: { authorization: `Bearer ${token}` } })
          .then(async (res) => ({ status: res.status, text: await res.text() }))],
        ["a name that is not a link server", token => relay(token, "nosuch", rpc("tools/list", 4))],
        ["a name that is not a name", token => relay(token, "Bad..Name", rpc("tools/list", 4))],
      ];
      for (const [label, probe] of probes) {
        turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
        const own = (turn.dump.mcpConfig.mcpServers as Record<string, { env: Record<string, string> }>).relaysvc!.env.MURAGE_MCP_TOKEN!;
        const refused = await probe(own);
        expect(refused.status, label).toBe(409);
        expect(refused.text, label).not.toContain("relaysvc");
        await stopFixtureTurn(bot.id, turn);
        turn = undefined;
      }
    } finally {
      if (turn) await stopFixtureTurn(bot.id, turn);
      await removeLinkServer("relaysvc");
    }
  });

  it("a removed or disabled server answers 404, and a key that was cleared is needs-key without any request upstream", async () => {
    await addLinkServer("fadesvc");
    const bot = (await desktopApi("POST", "/api/bots", { name: "Link fade fixture" })).body.bot;
    let turn: Awaited<ReturnType<typeof startInternalFixtureTurn>> | undefined;
    try {
      turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
      const token = (turn.dump.mcpConfig.mcpServers as Record<string, { env: Record<string, string> }>).fadesvc!.env.MURAGE_MCP_TOKEN!;
      const received = (id: string) => fake.requests.some(request =>
        request.method === "POST" && request.path === new URL(fake.mcpUrl).pathname && JSON.parse(request.body).id === id);
      expect((await relay(token, "fadesvc", rpc("tools/list", "fade-with-key"))).status).toBe(200);
      expect(received("fade-with-key")).toBe(true);
      expect((await commit("DELETE", "/api/mcp/servers/fadesvc/secrets")).status).toBe(200);
      const cleared = await relay(token, "fadesvc", rpc("tools/list", "fade-key-cleared"));
      expect(cleared.status).toBe(401);
      expect(JSON.parse(cleared.text)).toEqual({ code: "needs-key", error: "This server needs an API key." });
      expect(received("fade-key-cleared")).toBe(false);
      expect((await desktopApi("PATCH", "/api/mcp/servers/fadesvc", { enabled: false })).status).toBe(200);
      expect((await relay(token, "fadesvc", rpc("tools/list", 3))).status).toBe(404);
    } finally {
      if (turn) await stopFixtureTurn(bot.id, turn);
      await removeLinkServer("fadesvc");
    }
  });

  it("a wrong key is key-rejected in the relay's own words, with nothing of the upstream's", async () => {
    await addLinkServer("wrongkey");
    expect((await commit("PUT", "/api/mcp/servers/wrongkey/secrets", { origin: fake.origin, headers: { "x-api-key": "not-the-key" } })).status).toBe(200);
    const bot = (await desktopApi("POST", "/api/bots", { name: "Link wrong key fixture" })).body.bot;
    let turn: Awaited<ReturnType<typeof startInternalFixtureTurn>> | undefined;
    try {
      turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
      const token = (turn.dump.mcpConfig.mcpServers as Record<string, { env: Record<string, string> }>).wrongkey!.env.MURAGE_MCP_TOKEN!;
      const rejected = await relay(token, "wrongkey", rpc("tools/list", 1));
      expect(rejected.status).toBe(401);
      expect(JSON.parse(rejected.text)).toEqual({ code: "key-rejected", error: "127.0.0.1 did not accept this API key. Check it and try again." });
      expect(rejected.text).not.toContain("Provide an X-API-Key");
    } finally {
      if (turn) await stopFixtureTurn(bot.id, turn);
      await removeLinkServer("wrongkey");
    }
  });

  it("H1: a restricted bot is not handed the owner's command or link servers at all (a hidden bot cannot start a fixture turn: its mount predicate is unit-tested in mcp-relay.test.ts, L-c)", async () => {
    await addLinkServer("restrictedsvc");
    expect((await desktopApi("POST", "/api/mcp/servers", { name: "restrictednotes", command: "npx", args: ["-y", "@x/notes-mcp"], enabled: true })).status).toBe(201);
    expect((await desktopApi("PATCH", "/api/mcp/servers/restrictednotes", { enabled: true })).status).toBe(200);
    const bot = (await desktopApi("POST", "/api/bots", { name: "Link restricted fixture" })).body.bot;
    let turn: Awaited<ReturnType<typeof startInternalFixtureTurn>> | undefined;
    try {
      // unrestricted: both are mounted
      turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
      expect(Object.keys(turn.dump.mcpConfig.mcpServers)).toEqual(expect.arrayContaining(["restrictedsvc", "restrictednotes"]));
      await stopFixtureTurn(bot.id, turn);
      turn = undefined;
      const view = await desktopApi("GET", `/api/bots/${bot.id}/access`);
      const configured = await desktopApi("PUT", `/api/bots/${bot.id}/access`, { action: "configure", revision: view.body.policy.revision, mode: "restricted", allowWrites: false, grants: [] });
      expect(configured.status, JSON.stringify(configured.body)).toBe(200);
      turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
      const servers = turn.dump.mcpConfig.mcpServers as Record<string, unknown>;
      expect(servers).not.toHaveProperty("restrictedsvc");
      expect(servers).not.toHaveProperty("restrictednotes");
      expect(servers).toHaveProperty("agents");
      expect(JSON.stringify(turn.dump)).not.toContain("MURAGE_MCP_TOKEN");
    } finally {
      if (turn) await stopFixtureTurn(bot.id, turn);
      await removeLinkServer("restrictedsvc");
      await desktopApi("DELETE", "/api/mcp/servers/restrictednotes");
    }
  });

  it("M1: a 1:1 turn started by words nobody proved were the owner's is not handed the owner's servers, nor any capability that could reach the relay", async () => {
    await addLinkServer("strangersvc");
    const bot = (await desktopApi("POST", "/api/bots", { name: "Link stranger fixture" })).body.bot;
    let pid: number | undefined;
    try {
      // Such a turn is not the owner's audience, so it is handed no agents mount either (index.ts directOwnerAudience gate,
      // a5058e5e42): startInternalFixtureTurn names a launch by that mount, so this test names its own launch by its bot.
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
      const threadId = (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: { id: string }) => entry.id === bot.id).threadId as string;
      await waitForLineageSettled(threadId);
      rmSync(fakeClaudeDump, { force: true });
      const started = await api("POST", `/api/bots/${bot.id}/messages`, { text: "__fixture_hold_authority__", threadId });
      expect(started.status).toBe(202);
      let dump: { pid: number; systemPrompt?: string | null; mcpConfig: { mcpServers: Record<string, { env?: Record<string, string> }> } } | undefined;
      await expect.poll(() => {
        try {
          const read = existsSync(fakeClaudeDump) ? JSON.parse(readFileSync(fakeClaudeDump, "utf8")) : undefined;
          if (read && (JSON.stringify(read).includes(bot.id) || String(read.systemPrompt ?? "").includes("Link stranger fixture"))) dump = read;
        } catch { /* the engine is still writing it */ }
        return Boolean(dump);
      }, { timeout: 20_000 }).toBe(true);
      pid = dump!.pid;
      // the turn runs, and the owner sees it working on the stranger's line: nothing is dropped
      const shown = (await desktopApi("GET", "/api/bots?messages=0")).body.bots.find((entry: { id: string }) => entry.id === bot.id);
      expect(shown.busy).toBe(true);
      const servers = dump!.mcpConfig.mcpServers;
      expect(servers).not.toHaveProperty("strangersvc");
      expect(servers).not.toHaveProperty("agents");
      // The relay's own audience rule (relayAudienceRefusal, unit-tested against the route's source in mcp-relay.test.ts) needs an mcp
      // capability to be reached at all, and such a turn is never minted one: no mount carries it, nor a release value for it.
      expect(JSON.stringify(dump)).not.toContain("MURAGE_MCP_TOKEN");
      expect(JSON.stringify(dump)).not.toContain("MURAGE_COMMS_TOKEN");
      expect((await relay(undefined, "strangersvc", rpc("tools/list", 1))).status).toBe(409);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      if (pid) await waitEnginesGone([pid]);
      await removeLinkServer("strangersvc");
    }
  });

  it("MAIN :32473: the link server's release token delivers into its own turn only, and is dead once that turn ends", async () => {
    await addLinkServer("releasesvc");
    const one = (await desktopApi("POST", "/api/bots", { name: "Link release fixture one" })).body.bot;
    const two = (await desktopApi("POST", "/api/bots", { name: "Link release fixture two" })).body.bot;
    let first: Awaited<ReturnType<typeof startInternalFixtureTurn>> | undefined;
    let second: Awaited<ReturnType<typeof startInternalFixtureTurn>> | undefined;
    const releaseOf = (turn: NonNullable<typeof first>) => {
      const env = (turn.dump.mcpConfig.mcpServers as Record<string, { env: Record<string, string> }>).releasesvc!.env;
      return { token: env.MURAGE_RELEASE_TOKEN!, instanceId: env.MURAGE_RELEASE_INSTANCE!, url: env.MURAGE_RELEASE_URL! };
    // (the door reads the instance from the token; the body must name the same one)
    };
    // exactly what the proxy child sends (proxy-turn-release.ts verdict): a notification it may hand its engine
    const frame = JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    const door = (token: string, url: string, body: object) => fetch(new URL(TURN_RELEASE_VERDICT_PATH, url), {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const verdict = (token: string, url: string, instanceId: string, sequence: number) => door(token, url, { instanceId, sequence, descriptor: "proxy:remoteMcp:frame",
      requestId: null, bytes: Buffer.byteLength(frame), digest: createHash("sha256").update(frame).digest("hex"), frame });
    const reserve = (token: string, url: string, instanceId: string) => door(token, url, { operation: "upstream", instanceId, bytes: 0 });
    try {
      first = await startInternalFixtureTurn(one.id, undefined, "__fixture_hold_authority__");
      second = await startInternalFixtureTurn(two.id, undefined, "__fixture_hold_authority__");
      const a = releaseOf(first), b = releaseOf(second);
      expect(a.token).not.toBe(b.token);
      expect(a.instanceId).not.toBe(b.instanceId);
      // turn two's token works on its own mount (the door answers its proxy, a zero-byte reserve)
      const before = await reserve(b.token, b.url, b.instanceId);
      expect(before.status).toBe(200);
      expect(await before.json()).toEqual({ reserved: true });
      // turn one's token, naming turn two's mount: a frame for turn two's engine, and a charge to turn two's budget, are both refused
      // (the charge first: a refused frame refuses turn one's own release authority, and the charge would then never reach the instance check)
      const crossed = await reserve(a.token, a.url, b.instanceId);
      expect(crossed.status).toBe(409);
      expect((await verdict(a.token, a.url, b.instanceId, 1)).status).toBe(409);
      // and they sealed nothing of turn two: its own token still works there
      const live = await reserve(b.token, b.url, b.instanceId);
      expect(live.status).toBe(200);
      // the turn ends: the same token, on its own mount, is refused at once
      await stopFixtureTurn(two.id, second);
      second = undefined;
      const dead = await reserve(b.token, b.url, b.instanceId);
      expect(dead.status).toBe(409);
    } finally {
      if (first) await stopFixtureTurn(one.id, first);
      if (second) await stopFixtureTurn(two.id, second);
      await removeLinkServer("releasesvc");
    }
  });

  it("H2: editing the link to another origin makes the saved key unusable, and a removed server's key does not come back under the same name", async () => {
    const other = await startFakeRemoteMcp({ auth: "none" });
    await addLinkServer("moving");
    try {
      const listing = async () => (await desktopApi("GET", "/api/mcp/servers")).body.servers.find((entry: { name: string }) => entry.name === "moving");
      expect((await listing()).status).toBe("ready");
      // edit the link to the other origin: the saved key is forgotten
      const edited = await desktopApi("PUT", "/api/mcp/servers/moving", { url: other.mcpUrl, confirmLocal: "this-computer", auth: "header", headers: { "x-api-key": true } });
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      expect((await listing()).status).toBe("needs-key");
      const tested = await desktopApi("POST", "/api/mcp/servers/moving/test");
      expect(tested.body).toMatchObject({ ok: false, reason: "needs-key" });
      expect(other.requests).toHaveLength(0);
      // a push stamped with another origin is refused as stale
      expect((await commit("PUT", "/api/mcp/servers/moving/secrets", { origin: fake.origin, headers: { "x-api-key": "the-real-api-key-9" } })).status).toBe(409);
      // a push that names no origin is refused (NEXT-T11 L-d), and one for this origin is accepted
      const unnamed = await commit("PUT", "/api/mcp/servers/moving/secrets", { headers: { "x-api-key": "fresh-key-for-other" } });
      expect([unnamed.status, unnamed.body]).toEqual([400, { error: "Name the address these secrets were issued for." }]);
      expect((await listing()).status).toBe("needs-key");
      expect((await commit("PUT", "/api/mcp/servers/moving/secrets", { origin: other.origin, headers: { "x-api-key": "fresh-key-for-other" } })).status).toBe(200);
      expect((await listing()).status).toBe("ready");
      // removing and re-adding under the same name starts empty
      expect((await desktopApi("DELETE", "/api/mcp/servers/moving")).status).toBe(200);
      const again = await desktopApi("POST", "/api/mcp/servers", { name: "moving", url: other.mcpUrl, confirmLocal: "this-computer", auth: "header", headers: { "x-api-key": true } });
      expect(again.status).toBe(201);
      expect((await listing()).status).toBe("needs-key");
      // an edit that keeps the link keeps the key
      expect((await commit("PUT", "/api/mcp/servers/moving/secrets", { origin: other.origin, headers: { "x-api-key": "k-again" } })).status).toBe(200);
      expect((await desktopApi("PUT", "/api/mcp/servers/moving", { url: other.mcpUrl, confirmLocal: "this-computer", auth: "header", headers: { "x-api-key": true } })).status).toBe(200);
      expect((await listing()).status).toBe("ready");
    } finally {
      await desktopApi("DELETE", "/api/mcp/servers/moving");
      await other.close();
    }
  });

  it("N1: a legacy SSE session opened before an edit of the link is closed by the edit, and never carries the new key to the old server", async () => {
    const a = await startFakeRemoteMcp({ auth: "none", transport: "sse" });
    const b = await startFakeRemoteMcp({ auth: "none", transport: "sse" });
    const bot = (await desktopApi("POST", "/api/bots", { name: "Link SSE edit fixture" })).body.bot;
    let turn: Awaited<ReturnType<typeof startInternalFixtureTurn>> | undefined;
    try {
      expect((await desktopApi("POST", "/api/mcp/servers", { name: "legacyedit", url: a.mcpUrl, confirmLocal: "this-computer", auth: "header", headers: { "x-api-key": true } })).status).toBe(201);
      expect((await desktopApi("PATCH", "/api/mcp/servers/legacyedit", { enabled: true })).status).toBe(200);
      expect((await commit("PUT", "/api/mcp/servers/legacyedit/secrets", { origin: a.origin, headers: { "x-api-key": "KEY-A" } })).status).toBe(200);
      turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
      const token = (turn.dump.mcpConfig.mcpServers as Record<string, { env: Record<string, string> }>).legacyedit!.env.MURAGE_MCP_TOKEN!;
      const init = await relay(token, "legacyedit", rpc("initialize", 1, { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "c", version: "1" } }));
      expect(init.status, init.text).toBe(200);
      const session = init.headers.get("mcp-session-id")!;
      expect(session).toBeTruthy();
      expect(a.requests.some((request) => request.path === "/messages" && request.headers["x-api-key"] === "KEY-A")).toBe(true);

      // an edit that keeps the link still closes the server's sessions
      expect((await desktopApi("PUT", "/api/mcp/servers/legacyedit", { url: a.mcpUrl, confirmLocal: "this-computer", auth: "header", headers: { "x-api-key": true } })).status).toBe(200);
      const aPosts = () => a.requests.filter((request) => request.path === "/messages").length;
      let before = aPosts();
      expect((await relay(token, "legacyedit", rpc("tools/list", 2), { "mcp-session-id": session })).status).not.toBe(200);
      expect(aPosts()).toBe(before);

      // a new session, then the owner moves the link to B and main pushes B's key
      const reopened = await relay(token, "legacyedit", rpc("initialize", 3, { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "c", version: "1" } }));
      expect(reopened.status, reopened.text).toBe(200);
      const second = reopened.headers.get("mcp-session-id")!;
      const edited = await desktopApi("PUT", "/api/mcp/servers/legacyedit", { url: b.mcpUrl, confirmLocal: "this-computer", auth: "header", headers: { "x-api-key": true } });
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      expect((await commit("PUT", "/api/mcp/servers/legacyedit/secrets", { origin: b.origin, headers: { "x-api-key": "KEY-B" } })).status).toBe(200);
      before = aPosts();
      expect((await relay(token, "legacyedit", rpc("tools/list", 4), { "mcp-session-id": second })).status).not.toBe(200);
      expect(aPosts()).toBe(before);
      expect(JSON.stringify(a.requests.map((request) => request.headers))).not.toContain("KEY-B");
      // the entry itself works at B with B's key
      const atB = await relay(token, "legacyedit", rpc("initialize", 5, { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "c", version: "1" } }));
      expect(atB.status, atB.text).toBe(200);
      expect(b.requests.some((request) => request.path === "/messages" && request.headers["x-api-key"] === "KEY-B")).toBe(true);

      // switching the server off and on again closes its sessions
      const third = atB.headers.get("mcp-session-id")!;
      const bPosts = () => b.requests.filter((request) => request.path === "/messages").length;
      expect((await desktopApi("PATCH", "/api/mcp/servers/legacyedit", { enabled: false })).status).toBe(200);
      expect((await desktopApi("PATCH", "/api/mcp/servers/legacyedit", { enabled: true })).status).toBe(200);
      const beforeToggle = bPosts();
      expect((await relay(token, "legacyedit", rpc("tools/list", 8), { "mcp-session-id": third })).status).not.toBe(200);
      expect(bPosts()).toBe(beforeToggle);

      // removing the server closes its session too: re-added under the same
      // name and link, the old session is not picked up again
      const fourth = (await relay(token, "legacyedit", rpc("initialize", 9, { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "c", version: "1" } }))).headers.get("mcp-session-id")!;
      expect(fourth).toBeTruthy();
      expect((await desktopApi("DELETE", "/api/mcp/servers/legacyedit")).status).toBe(200);
      // MAIN-RULING 2026-12-16T06:45:42Z (:32473): a removed server is not a registered route: the uniform refusal (409, 5be0eafbea)
      expect((await relay(token, "legacyedit", rpc("tools/list", 6), { "mcp-session-id": fourth })).status).toBe(409);
      expect((await desktopApi("POST", "/api/mcp/servers", { name: "legacyedit", url: b.mcpUrl, confirmLocal: "this-computer", auth: "header", headers: { "x-api-key": true } })).status).toBe(201);
      expect((await desktopApi("PATCH", "/api/mcp/servers/legacyedit", { enabled: true })).status).toBe(200);
      expect((await commit("PUT", "/api/mcp/servers/legacyedit/secrets", { origin: b.origin, headers: { "x-api-key": "KEY-B2" } })).status).toBe(200);
      const beforeB = bPosts();
      expect((await relay(token, "legacyedit", rpc("tools/list", 7), { "mcp-session-id": fourth })).status).not.toBe(200);
      expect(bPosts()).toBe(beforeB);
    } finally {
      if (turn) await stopFixtureTurn(bot.id, turn);
      await desktopApi("DELETE", "/api/mcp/servers/legacyedit");
      await a.close();
      await b.close();
    }
  });

  it("an access token the server rejects, with no desktop shell to refresh it, is sign-in-ended after one request", async () => {
    const oauthFake = await startFakeRemoteMcp({ auth: "bearer" });
    try {
      const created = await desktopApi("POST", "/api/mcp/servers", { name: "oauthsvc", url: oauthFake.mcpUrl, confirmLocal: "this-computer", auth: "oauth" });
      expect(created.status).toBe(201);
      expect((await desktopApi("PATCH", "/api/mcp/servers/oauthsvc", { enabled: true })).status).toBe(200);
      expect((await commit("PUT", "/api/mcp/servers/oauthsvc/secrets", { origin: oauthFake.origin, oauth: { accessToken: "at_stale_value_1" } })).status).toBe(200);
      const bot = (await desktopApi("POST", "/api/bots", { name: "Link oauth fixture" })).body.bot;
      let turn: Awaited<ReturnType<typeof startInternalFixtureTurn>> | undefined;
      try {
        turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
        const token = (turn.dump.mcpConfig.mcpServers as Record<string, { env: Record<string, string> }>).oauthsvc!.env.MURAGE_MCP_TOKEN!;
        const ended = await relay(token, "oauthsvc", rpc("tools/list", 1));
        expect(ended.status).toBe(401);
        expect(JSON.parse(ended.text)).toMatchObject({ code: "sign-in-ended" });
        // d0e846e46c8: "Readiness already owns this initialized mounted connection." A mount's initialize is separate from the call.
        const posts = oauthFake.requests.filter(request => request.method === "POST").map(request => JSON.parse(request.body).method);
        expect(posts).toEqual(["initialize", "tools/list"]);
        // a fresh token pushed from outside makes the next call work
        expect((await commit("PUT", "/api/mcp/servers/oauthsvc/secrets", { origin: oauthFake.origin, oauth: { accessToken: oauthFake.mintAccessToken() } })).status).toBe(200);
        expect((await relay(token, "oauthsvc", rpc("tools/list", 2))).status).toBe(200);
      } finally {
        if (turn) await stopFixtureTurn(bot.id, turn);
      }
    } finally {
      await desktopApi("DELETE", "/api/mcp/servers/oauthsvc");
      await oauthFake.close();
    }
  });
});

describe("the harness keeps its own surface closed around the relay", () => {
  it("the relay route is not reachable as a desktop or plain caller", async () => {
    // MAIN-RULING 2026-12-16T06:45:42Z (:32473): a caller with no turn token gets the one uniform refusal (409, 5be0eafbea), a plain-text line, never JSON
    const plain = await fetch(`${BASE}/api/internal/mcp-remote/anything`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rpc("tools/list", 1)) });
    expect(plain.status).toBe(409);
    const desktop = await fetch(`${BASE}/api/internal/mcp-remote/anything`, { method: "POST", headers: { ...DESKTOP_HEADERS, "content-type": "application/json" }, body: JSON.stringify(rpc("tools/list", 1)) });
    expect(desktop.status).toBe(409);
    expect(await desktop.text()).toBe(await plain.text());
  });
});

it("the separate opening POST is not registered", async () => {
  await addLinkServer("absent");
  const bot = (await desktopApi("POST", "/api/bots", { name: "Opening fixture" })).body.bot;
  const turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
  try {
    const headers = { authorization: `Bearer ${turn.dump.mcpConfig.mcpServers.absent!.env.MURAGE_MCP_TOKEN}`, "content-type": "application/json" };
    const response = await fetch(BASE + "/api/internal/mcp-remote/absent/opening", { method: "POST", headers, body: "{}" });
    expect(response.status).toBe(409);
  } finally { await stopFixtureTurn(bot.id, turn); await removeLinkServer("absent"); }
});

it("Stop during an opening POST prevents initialize reaching the connector", async () => {
  await addLinkServer("opening");
  const bot = (await desktopApi("POST", "/api/bots", { name: "Opening fixture" })).body.bot;
  const turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
  const token = turn.dump.mcpConfig.mcpServers.opening!.env.MURAGE_MCP_TOKEN;
  const initialize = (id: string) => rpc("initialize", id, { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture", version: "1" } });
  const live = initialize("opening-live");
  const stopped = initialize("opening-stopped");
  // The fake also receives the mounted engine's own startup requests.
  const opened = () => fake.requests.filter(request => request.method === "POST")
    .map(request => JSON.parse(request.body))
    .filter(message => message.id === live.id || message.id === stopped.id)
    .map(({ id, method }) => ({ id, method }));
  const expected = [{ id: live.id, method: "initialize" }];
  let post: Awaited<ReturnType<typeof delayedJsonBody>> | undefined;
  try {
    expect((await relay(token, "opening", live)).status).toBe(200);
    expect(opened()).toEqual(expected);
    post = await delayedJsonBody("POST", "/api/internal/mcp-remote/opening", stopped, { authorization: `Bearer ${token}` });
    await stopFixtureTurn(bot.id, turn);
    expect((await post.finish()).status).toBe(409);
    expect(opened()).toEqual(expected);
  } finally { post?.close(); await removeLinkServer("opening"); }
});

it("constructor only identifies an own connector", async () => {
  await addLinkServer("present");
  const bot = (await desktopApi("POST", "/api/bots", { name: "Name fixture" })).body.bot;
  const turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
  try {
    const headers = { authorization: `Bearer ${turn.dump.mcpConfig.mcpServers.present!.env.MURAGE_MCP_TOKEN}`, "content-type": "application/json" };
    const metadata = async (name: string) => (await fetch(BASE + `/api/internal/mcp-remote/${name}/wipe-metadata`,
      { method: "POST", headers, body: JSON.stringify({ tools: [], replace: true }) })).status;
    expect(await metadata("present")).toBe(200);
    expect.soft((await desktopApi("POST", "/api/mcp/servers/constructor/test")).status).toBe(404);
    expect((await desktopApi("POST", "/api/mcp/servers", { name: "constructor", command: "node", args: [], enabled: false })).status).toBe(201);
    try { expect.soft(await metadata("constructor")).toBe(403); }
    finally { await removeLinkServer("constructor"); }
    expect((await desktopApi("POST", "/api/mcp/servers", { name: "__proto__", command: "node", args: [] })).status).toBe(400);
  } finally { await stopFixtureTurn(bot.id, turn); await removeLinkServer("present"); }
});

it("constructor mounts and relays when configured", async () => {
  await addLinkServer("constructor");
  const bot = (await desktopApi("POST", "/api/bots", { name: "Mount fixture" })).body.bot;
  const turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
  try {
    const servers = turn.dump.mcpConfig.mcpServers;
    expect(Object.hasOwn(servers, "constructor")).toBe(true);
    const token = (servers as Record<string, { env: Record<string, string> }>)["constructor"]!.env.MURAGE_MCP_TOKEN;
    expect((await relay(token, "constructor", rpc("tools/list", 1))).status).toBe(200);
  } finally { await stopFixtureTurn(bot.id, turn); await removeLinkServer("constructor"); }
});
