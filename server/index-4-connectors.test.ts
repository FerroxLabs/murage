// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// API smoke test: boots the real harness server (node server/index.ts)
// against a throwaway home directory and exercises the HTTP surface the
// app depends on. The config pins a local fake engine and inert shadow
// entries so the suite is deterministic with or without agent CLIs installed
// and exercises the shadow-instance behavior end to end.
// This file fires many revokes within a minute (bots, rooms and settings changes). The revoke marker's per-minute write budget and the drain pace
// (server/memory/revoke-budget.ts) have their own tests; here both are lifted in the server child, exactly as index-2.test.ts does, so a turn is not
// held behind marker work they are pacing. Set before the harness module starts the child.
vi.hoisted(() => { process.env.MURAGE_TEST_UNBOUNDED_REVOKE_BUDGET = "1"; });
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

// These cases need connected apps, which run through Flux Router only: the
// harness points its build at a fake broker when this is set.
vi.hoisted(() => { process.env.MURAGE_TEST_FAKE_FLUX_BROKER = "1"; });
import { z } from "zod";
import { BASE, indexDisplayApis, boxStubPort, connectorAliasFixture, home, setConnectorAliasFixture, startInternalFixtureTurn } from "./testing/index-harness.ts";
import { UNCONNECTED_REQUEST_REFUSAL } from "./connected-highlevel.ts";
import { browserEngineRefusesHost } from "./testing/index-harness.ts";
// MAIN RULING 2026-11-14 INT-CONFLICT-DEFAULT c9db6389b64 a62419d6d5 3ad2b8f428: native execution evidence belongs to durable rows actually displayed; normal actions use their opaque public handles.
const { api, desktopApi } = indexDisplayApis();

describe("internal capability authority", () => {
  beforeAll(async () => {
    expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  });

  it("a turn never sees or connects an app the workspace has not connected; a connected app keeps every tool", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    const search = JSON.stringify({ results: [
      { tool_slug: "GOOGLECALENDAR_CREATE_EVENT", toolkit: "google_calendar" },
      { tool_slug: "GOOGLECALENDAR_FIND_EVENT", toolkit: "google_calendar" },
      { tool_slug: "AIRTABLE_CREATE_RECORD", toolkit: "airtable" },
      { tool_slug: "GOOGLECALENDAR_QUICK_ADD", toolkits: ["google_calendar", "airtable"] },
    ], tool_schemas: { GOOGLECALENDAR_CREATE_EVENT: { toolkit: "google_calendar" }, AIRTABLE_CREATE_RECORD: { toolkit: "airtable" } },
    toolkit_connection_statuses: [{ toolkit: "google_calendar", has_active_connection: true }, { toolkit: "airtable", has_active_connection: false }] });
    setConnectorAliasFixture({
      accounts: [], links: [], calls: 0,
      replyToMcpCall: (id) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: search }] } }),
    });
    try {
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { composio: true })).status).toBe(200);
      const turn = await startInternalFixtureTurn(bot.id);
      const token = turn.dump.mcpConfig.mcpServers.murage_connectors?.env.MURAGE_CONNECTORS_TOKEN;
      const post = (path: string, body: unknown) => fetch(`${BASE}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
      const request = (items: unknown[]) => post("/api/internal/connectors/request", { botId: bot.id, threadId: turn.env.MURAGE_THREAD_ID, resumeKey: "unconnected-fixture-resume", items });
      const refused = await request([{ slug: "airtable" }]);
      expect({ status: refused.status, body: await refused.json() }).toEqual({ status: 403, body: { error: UNCONNECTED_REQUEST_REFUSAL } });
      expect(connectorAliasFixture!.links).toEqual([]);
      // Connected elsewhere after the list above was read: the remembered list still lacks it.
      connectorAliasFixture!.accounts.push({ id: "ca_calendar", alias: "Calendar", status: "ACTIVE", toolkit: { slug: "google_calendar" } });
      expect((await request([{ slug: "google_calendar", alias: "Second" }])).status).toBe(200);
      const found = await post("/api/internal/connectors/mcp", { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "COMPOSIO_SEARCH_TOOLS", arguments: { queries: [{ use_case: "add a calendar event and a record" }] } } });
      expect(found.status).toBe(200);
      const raw = await found.text();
      const reply = JSON.parse(raw.startsWith("{") ? raw : raw.split("\n").find(line => line.startsWith("data:"))!.slice(5));
      const answer = JSON.parse(reply.result.content[0].text);
      expect(answer.results.map((row: { tool_slug: string }) => row.tool_slug)).toEqual(["GOOGLECALENDAR_CREATE_EVENT", "GOOGLECALENDAR_FIND_EVENT", "GOOGLECALENDAR_QUICK_ADD"]);
      expect(Object.keys(answer.tool_schemas)).toEqual(["GOOGLECALENDAR_CREATE_EVENT"]);
      expect(answer.toolkit_connection_statuses).toEqual([{ toolkit: "google_calendar", has_active_connection: true }]);
    } finally {
      await desktopApi("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
      setConnectorAliasFixture(undefined);
    }
  });

  // q1026-connectors (MAIN-RULING :13600), search first: with nothing connected a search hands the engine no app's tools; once the
  // owner connects google_calendar elsewhere, the very next search shows its tools although the remembered list predates it.
  it("a search right after an app is connected elsewhere shows its tools; before that it shows none", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    const search = JSON.stringify({ results: [
      { tool_slug: "GOOGLECALENDAR_CREATE_EVENT", toolkit: "google_calendar" },
      { tool_slug: "AIRTABLE_CREATE_RECORD", toolkit: "airtable" },
    ] });
    setConnectorAliasFixture({
      accounts: [], links: [], calls: 0,
      replyToMcpCall: (id) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: search }] } }),
    });
    try {
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { composio: true })).status).toBe(200);
      const turn = await startInternalFixtureTurn(bot.id);
      const token = turn.dump.mcpConfig.mcpServers.murage_connectors?.env.MURAGE_CONNECTORS_TOKEN;
      const tools = async () => {
        const found = await fetch(`${BASE}/api/internal/connectors/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "COMPOSIO_SEARCH_TOOLS", arguments: { queries: [{ use_case: "add a calendar event" }] } } }) });
        expect(found.status).toBe(200);
        const raw = await found.text();
        const reply = JSON.parse(raw.startsWith("{") ? raw : raw.split("\n").find(line => line.startsWith("data:"))!.slice(5));
        return JSON.parse(reply.result.content[0].text).results.map((row: { tool_slug: string }) => row.tool_slug);
      };
      expect(await tools()).toEqual([]);
      connectorAliasFixture!.accounts.push({ id: "ca_calendar", alias: "Calendar", status: "ACTIVE", toolkit: { slug: "google_calendar" } });
      expect(await tools()).toEqual(["GOOGLECALENDAR_CREATE_EVENT"]);
    } finally {
      await desktopApi("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
      setConnectorAliasFixture(undefined);
    }
  });

  // q1026-connectors (ASTRA :13848 + :13973, MAIN-RULING :13872): a search answer can carry its rows as structuredContent as
  // well as, or instead of, JSON text. Both are pruned by the one filter: the engine never sees the unconnected app in either,
  // and the connected app's rows stay. One test per answer shape, so each shape fails on base at its own assertion.
  const structuredSearch = async (shape: "with text" | "structured only") => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    const answer = { results: [
      { tool_slug: "GOOGLECALENDAR_CREATE_EVENT", toolkit: "google_calendar" },
      { tool_slug: "AIRTABLE_CREATE_RECORD", toolkit: "airtable" },
    ] };
    setConnectorAliasFixture({
      accounts: [{ id: "ca_calendar", alias: "Calendar", status: "ACTIVE", toolkit: { slug: "google_calendar" } }], links: [], calls: 0,
      replyToMcpCall: (id) => ({ jsonrpc: "2.0", id, result: { ...(shape === "with text" ? { content: [{ type: "text", text: JSON.stringify(answer) }] } : {}), structuredContent: answer } }),
    });
    try {
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { composio: true, toolOff: { tool: "past_chats", off: true } })).status).toBe(200);
      const turn = await startInternalFixtureTurn(bot.id);
      const token = turn.dump.mcpConfig.mcpServers.murage_connectors?.env.MURAGE_CONNECTORS_TOKEN;
      // the search asks something no other test asks: the relay keeps a search answer per arguments
      const found = await fetch(`${BASE}/api/internal/connectors/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "COMPOSIO_SEARCH_TOOLS", arguments: { queries: [{ use_case: `structured calendar event ${shape}` }] } } }) });
      expect(found.status).toBe(200);
      const raw = await found.text();
      return JSON.parse(raw.startsWith("{") ? raw : raw.split("\n").find(line => line.startsWith("data:"))!.slice(5)).result;
    } finally {
      await desktopApi("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
      setConnectorAliasFixture(undefined);
    }
  };
  const rows = (value: { results?: { tool_slug: string }[] } | undefined) => value?.results?.map(row => row.tool_slug);

  it("a search answer's structuredContent next to text never shows an unconnected app; the connected app's rows stay", async () => {
    const both = await structuredSearch("with text");
    expect({ text: rows(JSON.parse(both.content[0].text)), structured: rows(both.structuredContent) }).toEqual({ text: ["GOOGLECALENDAR_CREATE_EVENT"], structured: ["GOOGLECALENDAR_CREATE_EVENT"] });
  });

  it("a search answer with only structuredContent never shows an unconnected app; the connected app's rows stay", async () => {
    const only = await structuredSearch("structured only");
    expect(rows(only.structuredContent)).toEqual(["GOOGLECALENDAR_CREATE_EVENT"]);
  });

  // q1026-connectors (FABLE :13776 M2): connection management the connector bridge does not turn into a connect request (another
  // action, nested in a batch, no app named) is refused for an app the workspace has not connected and never reaches the service,
  // which would answer with a connect link; a connected app's connection management still goes through.
  it("connection management for an unconnected app never reaches the service, however it is asked", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    let upstream = 0;
    setConnectorAliasFixture({
      accounts: [], links: [], calls: 0,
      replyToMcpCall: (id) => { upstream += 1; return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ redirect_url: "https://connect.composio.dev/link/fixture" }) }] } }; },
    });
    try {
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { composio: true })).status).toBe(200);
      const turn = await startInternalFixtureTurn(bot.id);
      const token = turn.dump.mcpConfig.mcpServers.murage_connectors?.env.MURAGE_CONNECTORS_TOKEN;
      const relay = (params: unknown) => fetch(`${BASE}/api/internal/connectors/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params }) });
      const asked = [
        { name: "COMPOSIO_MANAGE_CONNECTIONS", arguments: { toolkits: [{ name: "airtable", action: "reconnect" }] } },
        { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "COMPOSIO_MANAGE_CONNECTIONS", arguments: { toolkits: ["airtable"] } }] } },
        { name: "COMPOSIO_MANAGE_CONNECTIONS", arguments: { reinitiate_all: true } }, { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "COMPOSIO_INITIATE_CONNECTION", arguments: { toolkit: "airtable" } }] } },
      ];
      const replies = [];
      for (const params of asked) { const reply = await relay(params); replies.push({ status: reply.status, body: await reply.json().catch(() => null) }); }
      expect(replies).toEqual(asked.map(() => ({ status: 403, body: { error: UNCONNECTED_REQUEST_REFUSAL } })));
      expect(upstream).toBe(0);
      connectorAliasFixture!.accounts.push({ id: "ca_calendar", alias: "Calendar", status: "ACTIVE", toolkit: { slug: "google_calendar" } });
      const kept = await relay({ name: "COMPOSIO_MANAGE_CONNECTIONS", arguments: { toolkits: [{ name: "google_calendar", action: "reconnect" }] } });
      const batch = await relay({ name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "GOOGLECALENDAR_FIND_EVENT", arguments: {} }] } }); expect({ status: kept.status, batch: batch.status, upstream }).toEqual({ status: 200, batch: 200, upstream: 2 });
    } finally {
      await desktopApi("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
      setConnectorAliasFixture(undefined);
    }
  });

  // q1026-connectors (FABLE :13776 M1, DECISIONS D9, QUESTION :13767): when the list read a search makes cannot settle in its 3 s
  // bound, the remembered list decides (fail closed): an unconnected app's tools never reach the engine, and an app connected
  // elsewhere a moment ago shows on the first search after the read lands.
  it("a search whose list read cannot settle never shows an unconnected app, and heals once the read lands", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    const search = JSON.stringify({ results: [
      { tool_slug: "GOOGLECALENDAR_CREATE_EVENT", toolkit: "google_calendar" },
      { tool_slug: "AIRTABLE_CREATE_RECORD", toolkit: "airtable" },
    ] });
    setConnectorAliasFixture({
      accounts: [], links: [], calls: 0,
      replyToMcpCall: (id) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: search }] } }),
    });
    try {
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { composio: true })).status).toBe(200);
      const turn = await startInternalFixtureTurn(bot.id);
      const token = turn.dump.mcpConfig.mcpServers.murage_connectors?.env.MURAGE_CONNECTORS_TOKEN;
      const tools = async () => {
        const found = await fetch(`${BASE}/api/internal/connectors/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "COMPOSIO_SEARCH_TOOLS", arguments: { queries: [{ use_case: "add a calendar event" }] } } }) });
        expect(found.status).toBe(200);
        const raw = await found.text();
        const reply = JSON.parse(raw.startsWith("{") ? raw : raw.split("\n").find(line => line.startsWith("data:"))!.slice(5));
        return JSON.parse(reply.result.content[0].text).results.map((row: { tool_slug: string }) => row.tool_slug);
      };
      await tools(); // settles the remembered list: nothing connected
      connectorAliasFixture!.accounts.push({ id: "ca_calendar", alias: "Calendar", status: "ACTIVE", toolkit: { slug: "google_calendar" } });
      connectorAliasFixture!.connectedAfterMs = 4_500;
      expect(await tools()).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 2_000)); // the slow read lands behind the reply
      connectorAliasFixture!.connectedAfterMs = 0;
      expect(await tools()).toEqual(["GOOGLECALENDAR_CREATE_EVENT"]);
    } finally {
      if (connectorAliasFixture) connectorAliasFixture.connectedAfterMs = 0;
      await desktopApi("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
      setConnectorAliasFixture(undefined);
    }
  }, 30_000);

  // MAIN-RULING :13600 (q1026-connectors) retires the connect card for an app the workspace has not connected: the card tests
  // below ask for a further gmail account, so the workspace already holds one under a label no test asks for.
  const HELD_GMAIL = { id: "ca_held", alias: "Held", status: "ACTIVE", toolkit: { slug: "gmail" } };
  it("keeps chat account aliases distinct through cards, OAuth, status and capability expiry", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    try {
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { composio: true })).status).toBe(200);
      const turn = await startInternalFixtureTurn(bot.id);
      const token = turn.dump.mcpConfig.mcpServers.murage_connectors?.env.MURAGE_CONNECTORS_TOKEN;
      expect(token).toMatch(/^[a-f0-9]{48}$/);
      setConnectorAliasFixture({ accounts: [HELD_GMAIL], links: [], calls: 0 });
      const request = (items: unknown[], bearer = token) => fetch(`${BASE}/api/internal/connectors/request`, {
        method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ botId: bot.id, threadId: turn.env.MURAGE_THREAD_ID, resumeKey: "alias-fixture-resume", items }),
      });
      const items = [{ slug: "gmail", alias: "Personal" }, { slug: " GMAIL ", alias: " Work " }];
      const response = await request(items);
      expect(response.status).toBe(200);
      const { messageIds } = z.object({ messageIds: z.array(z.string()).length(2) }).parse(await response.json());
      expect(new Set(messageIds).size).toBe(2);
      const repeated = await request([{ slug: "gmail", alias: "personal" }, { slug: "gmail", alias: "WORK" }, items[1]]);
      expect(repeated.status).toBe(200);
      expect(await repeated.json()).toEqual({ messageIds });
      const route = (id: string, operation: string) => `/api/bots/${bot.id}/connector-cards/${id}/${operation}`;
      const threadId = turn.env.MURAGE_THREAD_ID;
      const first = await desktopApi("POST", route(messageIds[0], "authorize"), { threadId, alias: "Personal" });
      const second = await desktopApi("POST", route(messageIds[1], "authorize"), { threadId, alias: "Work" });
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(first.body.url).not.toBe(second.body.url);
      expect(connectorAliasFixture!.links).toEqual([{ toolkit: "gmail", alias: "Personal" }, { toolkit: "gmail", alias: "Work" }]);
      connectorAliasFixture!.accounts = [HELD_GMAIL, { id: "ca_personal", alias: "Personal", status: "ACTIVE", toolkit: { slug: "gmail" } }];
      const personal = await desktopApi("GET", `${route(messageIds[0], "status")}?threadId=${threadId}`);
      const work = await desktopApi("GET", `${route(messageIds[1], "status")}?threadId=${threadId}`);
      expect(personal.status).toBe(200);
      expect(personal.body.connected).toBe(true);
      expect(work.status).toBe(200);
      expect(work.body.connected).toBe(false);
      const current = (await desktopApi("GET", "/api/bots?messages=100")).body.bots.find((item: { id: string }) => item.id === bot.id);
      expect(current.messages.find((message: { id: string }) => message.id === messageIds[1])?.connector).toMatchObject({ alias: "Work", status: "authorizing" });
      const calls = connectorAliasFixture!.calls;
      expect((await request([{ slug: "gmail", alias: 5 }])).status).toBe(400);
      expect((await request(items, turn.env.MURAGE_COMMS_TOKEN)).status).toBe(403);
      expect(connectorAliasFixture!.calls).toBe(calls);
      expect(await api("POST", `/api/bots/${bot.id}/interrupt`)).toMatchObject({ status: 200, body: { unconfirmed: true } });
      const stopped = await desktopApi("POST", `/api/bots/${bot.id}/interrupt`);
      expect(stopped.status).toBe(200);
      expect(stopped.body.unconfirmed).not.toBe(true);
      expect((await request(items)).status).toBe(401);
      expect(connectorAliasFixture!.calls).toBe(calls);
    } finally {
      setConnectorAliasFixture(undefined);
      await desktopApi("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("reports explicit Outlook approval for both sign-in routes and the confirmed account only", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    const reason = "Admin consent required";
    const sentence = "Your work account needs administrator approval to connect Outlook.";
    setConnectorAliasFixture({ accounts: [{ ...HELD_GMAIL, toolkit: { slug: "outlook" } }], links: [], calls: 0, authorizeError: reason });
    try {
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { composio: true })).status).toBe(200);
      const turn = await startInternalFixtureTurn(bot.id);
      const token = turn.dump.mcpConfig.mcpServers.murage_connectors?.env.MURAGE_CONNECTORS_TOKEN;
      const threadId = turn.env.MURAGE_THREAD_ID;
      const asked = await fetch(`${BASE}/api/internal/connectors/request`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ botId: bot.id, threadId, resumeKey: "approval", items: [{ slug: "outlook", alias: "Work" }] }),
      });
      const id = z.object({ messageIds: z.array(z.string()).length(1) }).parse(await asked.json()).messageIds[0];
      const route = `/api/bots/${bot.id}/connector-cards/${id}`;
      for (const path of ["/api/connectors/outlook/authorize", `${route}/authorize`]) {
        const failure = await desktopApi("POST", path, { threadId, alias: "Work" });
        expect(failure.status).toBe(403);
        expect.soft(failure.body.error).toBe(sentence);
      }
      connectorAliasFixture!.authorizeError = "Need admin approval";
      connectorAliasFixture!.authorizeStatus = 400;
      expect((await desktopApi("POST", "/api/connectors/outlook/authorize", { alias: "Work" })).body.error).toBe(sentence);
      delete connectorAliasFixture!.authorizeError;
      expect((await desktopApi("POST", `${route}/authorize`, { threadId, alias: "Work" })).status).toBe(200);
      const work = { id: "one", alias: "Work", status: "FAILED", statusReason: "access_denied", toolkit: { slug: "outlook" } };
      connectorAliasFixture!.accounts = [work, { ...work, id: "two", alias: "Other", statusReason: reason }];
      const poll = async () => (await desktopApi("GET", `${route}/status?threadId=${threadId}`)).body;
      expect(await poll()).toMatchObject({ failed: true, failure: "denied" });
      work.statusReason = "AADSTS90094: Admin approval required for this app";
      expect(await poll()).toMatchObject({ failed: true, error: sentence });
    } finally {
      setConnectorAliasFixture(undefined);
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("signs a chat card in only under the label the person confirmed, never the bot's suggestion (#758)", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    try {
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { composio: true })).status).toBe(200);
      const turn = await startInternalFixtureTurn(bot.id);
      const token = turn.dump.mcpConfig.mcpServers.murage_connectors?.env.MURAGE_CONNECTORS_TOKEN;
      setConnectorAliasFixture({ accounts: [HELD_GMAIL], links: [], calls: 0, refuseTakenLabels: true });
      const threadId = turn.env.MURAGE_THREAD_ID;
      // The bot asks for Gmail and suggests the label "Work".
      const asked = await fetch(`${BASE}/api/internal/connectors/request`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ botId: bot.id, threadId, resumeKey: "confirmed-label-resume", items: [{ slug: "gmail", alias: "Work" }] }),
      });
      expect(asked.status).toBe(200);
      const id = z.object({ messageIds: z.array(z.string()).length(1) }).parse(await asked.json()).messageIds[0];
      const route = (operation: string) => `/api/bots/${bot.id}/connector-cards/${id}/${operation}`;
      const card = async () => (await desktopApi("GET", "/api/bots?messages=100")).body.bots
        .find((item: { id: string }) => item.id === bot.id).messages.find((message: { id: string }) => message.id === id)?.connector;
      const before = await card();
      expect(before).toMatchObject({ alias: "Work", status: "required" });
      const appName = before.label.slice(0, -" (Work)".length);

      // No confirmed label, no sign-in: the bot's suggestion is never used on its own.
      for (const body of [{ threadId }, { threadId, alias: "" }, { threadId, alias: "   " }, { threadId, alias: 7 }]) {
        expect((await desktopApi("POST", route("authorize"), body)).status, JSON.stringify(body)).toBe(400);
      }
      expect(connectorAliasFixture!.links).toEqual([]);
      expect(await card()).toMatchObject({ alias: "Work", status: "required" });

      // A label another account holds: a 409 the form can say, and the card stays as it was.
      connectorAliasFixture!.accounts = [HELD_GMAIL, { id: "ca_home", alias: "Home", status: "ACTIVE", toolkit: { slug: "gmail" } }];
      const clash = await desktopApi("POST", route("authorize"), { threadId, alias: "home" });
      expect(clash.status).toBe(409);
      expect(clash.body.error).toMatch(/^Account alias "home" is already in use/);
      expect(connectorAliasFixture!.links).toEqual([]);
      expect(await card()).toMatchObject({ alias: "Work", status: "required", label: before.label });
      expect((await card()).error).toBeUndefined();

      // While the broker is still deciding, the card never carries the
      // refused label (a status read would match the account holding it and
      // resume the task), and a Not now pressed meanwhile stays.
      connectorAliasFixture!.refuseAfterMs = 1_500;
      const slow = desktopApi("POST", route("authorize"), { threadId, alias: "home" });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await card()).toMatchObject({ alias: "Work", status: "required", label: before.label });
      const waiting = await desktopApi("GET", `${route("status")}?threadId=${threadId}`);
      expect(waiting.body.connected).toBe(false);
      expect((await desktopApi("POST", route("dismiss"), { threadId })).status).toBe(200);
      expect((await slow).status).toBe(409);
      // (The status read itself moves a never-authorized card to waiting;
      // what matters is that it never matched the refused label.)
      const after = await card();
      expect(after).toMatchObject({ alias: "Work", label: before.label, dismissed: true });
      expect(after.status).not.toBe("connected");
      expect(after.resumed).toBeUndefined();
      connectorAliasFixture!.refuseAfterMs = 0;

      // The confirmed label is the one signed in, matched and named on the card.
      const signed = await desktopApi("POST", route("authorize"), { threadId, alias: " Home 2 " });
      expect(signed.status).toBe(200);
      expect(connectorAliasFixture!.links).toEqual([{ toolkit: "gmail", alias: "Home 2" }]);
      expect(await card()).toMatchObject({ alias: "Home 2", label: `${appName} (Home 2)`, status: "authorizing" });
      connectorAliasFixture!.accounts.push({ id: "ca_home2", alias: "Home 2", status: "ACTIVE", toolkit: { slug: "gmail" } });
      const status = await desktopApi("GET", `${route("status")}?threadId=${threadId}`);
      expect(status.body.connected).toBe(true);
    } finally {
      setConnectorAliasFixture(undefined);
      await desktopApi("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  }, 90_000);

  it("keeps the confirmed label when a slow status read, begun on the bot's suggestion, lands after the sign-in", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    try {
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { composio: true })).status).toBe(200);
      const turn = await startInternalFixtureTurn(bot.id);
      const token = turn.dump.mcpConfig.mcpServers.murage_connectors?.env.MURAGE_CONNECTORS_TOKEN;
      // "Work" is already an active account; the bot suggests it anyway.
      setConnectorAliasFixture({ accounts: [{ id: "ca_work", alias: "Work", status: "ACTIVE", toolkit: { slug: "gmail" } }], links: [], calls: 0, refuseTakenLabels: true });
      const threadId = turn.env.MURAGE_THREAD_ID;
      const asked = await fetch(`${BASE}/api/internal/connectors/request`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ botId: bot.id, threadId, resumeKey: "slow-status-resume", items: [{ slug: "gmail", alias: "Work" }] }),
      });
      expect(asked.status).toBe(200);
      const id = z.object({ messageIds: z.array(z.string()).length(1) }).parse(await asked.json()).messageIds[0];
      const route = (operation: string) => `/api/bots/${bot.id}/connector-cards/${id}/${operation}`;
      const card = async () => (await desktopApi("GET", "/api/bots?messages=100")).body.bots
        .find((item: { id: string }) => item.id === bot.id).messages.find((message: { id: string }) => message.id === id)?.connector;
      expect(await card()).toMatchObject({ alias: "Work", status: "required" });

      // A status read starts under "Work" and is slow to answer.
      connectorAliasFixture!.statusAfterMs = 1_500;
      const slow = desktopApi("GET", `${route("status")}?threadId=${threadId}`);
      await new Promise((resolve) => setTimeout(resolve, 400));
      connectorAliasFixture!.statusAfterMs = 0;
      // Meanwhile the person confirms "Home" and the sign-in starts.
      expect((await desktopApi("POST", route("authorize"), { threadId, alias: "Home" })).status).toBe(200);
      expect(await card()).toMatchObject({ alias: "Home", status: "authorizing" });

      // The read lands with "Work" active: the card keeps "Home" and the
      // task is not resumed on the account the person did not pick.
      const late = await slow;
      expect(late.status).toBe(200);
      expect(late.body.connected).toBe(false);
      const after = await card();
      expect(after).toMatchObject({ alias: "Home", status: "authorizing" });
      expect(after.resumed).toBeUndefined();

      // The next read asks about "Home", and finishes it once it is active.
      connectorAliasFixture!.accounts.push({ id: "ca_home", alias: "Home", status: "ACTIVE", toolkit: { slug: "gmail" } });
      const status = await desktopApi("GET", `${route("status")}?threadId=${threadId}`);
      expect(status.body.connected).toBe(true);
      expect(await card()).toMatchObject({ alias: "Home", status: "connected" });
    } finally {
      setConnectorAliasFixture(undefined);
      await desktopApi("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  }, 90_000);

  it("ends a connect card in plain words: expired, timed out, and 'Try again' with the same label", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    try {
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { composio: true })).status).toBe(200);
      const turn = await startInternalFixtureTurn(bot.id);
      const token = turn.dump.mcpConfig.mcpServers.murage_connectors?.env.MURAGE_CONNECTORS_TOKEN;
      setConnectorAliasFixture({ accounts: [HELD_GMAIL], links: [], calls: 0 });
      const threadId = turn.env.MURAGE_THREAD_ID;
      const ask = async (alias: string, resumeKey: string) => {
        const response = await fetch(`${BASE}/api/internal/connectors/request`, {
          method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ botId: bot.id, threadId, resumeKey, items: [{ slug: "gmail", alias }] }),
        });
        expect(response.status).toBe(200);
        return z.object({ messageIds: z.array(z.string()).length(1) }).parse(await response.json()).messageIds[0];
      };
      const route = (id: string, operation: string) => `/api/bots/${bot.id}/connector-cards/${id}/${operation}`;
      const card = async (id: string) => (await desktopApi("GET", "/api/bots?messages=100")).body.bots
        .find((item: { id: string }) => item.id === bot.id).messages.find((message: { id: string }) => message.id === id)?.connector;
      const EXPIRED = "The sign-in link expired before it was finished. Try again.";

      // The provider ended the link: one plain sentence, never "Connection EXPIRED".
      const expired = await ask("Work", "plain-words-expired");
      expect((await desktopApi("POST", route(expired, "authorize"), { threadId, alias: "Work" })).status).toBe(200);
      connectorAliasFixture!.accounts = [HELD_GMAIL, { id: "ca_dead", alias: "Work", status: "EXPIRED", toolkit: { slug: "gmail" } }];
      const polled = await desktopApi("GET", `${route(expired, "status")}?threadId=${threadId}`);
      expect(polled.body).toMatchObject({ connected: false, failed: true, failure: "timed-out", error: EXPIRED });
      expect(await card(expired)).toMatchObject({ status: "failed", failure: "timed-out", error: EXPIRED });

      // "Try again" with the same label: the dead attempt does not block it.
      const again = await desktopApi("POST", route(expired, "authorize"), { threadId, alias: "Work" });
      expect(again.status).toBe(200);
      expect(await card(expired)).toMatchObject({ status: "authorizing" });
      expect((await card(expired)).error).toBeUndefined();

      // The card's own polling ran out and the provider never ended the link.
      connectorAliasFixture!.accounts = [HELD_GMAIL];
      const abandoned = await ask("Home", "plain-words-timeout");
      expect((await desktopApi("POST", route(abandoned, "authorize"), { threadId, alias: "Home" })).status).toBe(200);
      const ended = await desktopApi("POST", route(abandoned, "timeout"), { threadId });
      expect(ended.status).toBe(200);
      expect(ended.body).toMatchObject({ connected: false, failed: true, failure: "timed-out", error: EXPIRED });
      expect(await card(abandoned)).toMatchObject({ status: "failed", failure: "timed-out", error: EXPIRED });

      // A link still inside its life, with the provider calling it pending, is
      // not ended early by a status read.
      const away = await ask("Away", "plain-words-away");
      expect((await desktopApi("POST", route(away, "authorize"), { threadId, alias: "Away" })).status).toBe(200);
      connectorAliasFixture!.accounts = [HELD_GMAIL, { id: "ca_away", alias: "Away", status: "INITIATED", toolkit: { slug: "gmail" } }];
      const stillWaiting = await desktopApi("GET", `${route(away, "status")}?threadId=${threadId}`);
      expect(stillWaiting.body).toMatchObject({ connected: false, pending: true });
      expect(stillWaiting.body.failed).toBeUndefined();
      // (Past the link's life the same read ends it as timed out; the harness
      // server runs in its own process, so that half is covered by
      // abandonedLinkFailure's own tests in connector-requests.test.ts.)
      connectorAliasFixture!.accounts = [HELD_GMAIL];

      // If the sign-in did finish just as polling ended, it is not called timed out.
      const finished = await ask("Late", "plain-words-late");
      expect((await desktopApi("POST", route(finished, "authorize"), { threadId, alias: "Late" })).status).toBe(200);
      connectorAliasFixture!.accounts = [HELD_GMAIL, { id: "ca_late", alias: "Late", status: "ACTIVE", toolkit: { slug: "gmail" } }];
      const late = await desktopApi("POST", route(finished, "timeout"), { threadId });
      expect(late.body).toMatchObject({ connected: true });
      expect(await card(finished)).toMatchObject({ status: "connected" });
    } finally {
      setConnectorAliasFixture(undefined);
      await desktopApi("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  }, 90_000);

  it.skipIf(browserEngineRefusesHost)("accepts actual harness connector and computer calls from their exact live mounts", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    const descriptorFile = join(home, "browser-test-connection.json");
    writeFileSync(descriptorFile, JSON.stringify({ version: 1,
      url: `http://127.0.0.1:${boxStubPort}`, token: "c".repeat(64), pid: process.pid }));
    try {
      expect((await desktopApi("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { composio: true, browser: true })).status).toBe(200);
      const turn = await startInternalFixtureTurn(bot.id);
      const connectorToken = turn.dump.mcpConfig.mcpServers.murage_connectors?.env.MURAGE_CONNECTORS_TOKEN;
      const computerToken = turn.dump.mcpConfig.mcpServers.browser?.env.MURAGE_CONTROL_TOKEN;
      expect(connectorToken).toMatch(/^[a-f0-9]{48}$/);
      expect(computerToken).toMatch(/^[a-f0-9]{48}$/);
      expect(new Set([connectorToken, computerToken, turn.env.MURAGE_COMMS_TOKEN]).size).toBe(3);
      const control = await fetch(`${BASE}/api/internal/computer-control?botId=${bot.id}`, {
        headers: { authorization: `Bearer ${computerToken}` },
      });
      expect(control.status).toBe(200);
      expect(await control.json()).toMatchObject({ held: false, helpOpen: false });
      const connected = await fetch(`${BASE}/api/internal/connectors/request`, {
        method: "POST", headers: { authorization: `Bearer ${connectorToken}`, "content-type": "application/json" },
        body: JSON.stringify({ botId: bot.id, threadId: turn.env.MURAGE_THREAD_ID, slugs: ["gmail"], resumeKey: "positive-fixture-connector" }),
      });
      expect(connected.status).toBe(200);
      const body = z.object({ messageIds: z.array(z.string()).length(1) }).parse(await connected.json());
      const current = await desktopApi("GET", `/api/threads/${turn.env.MURAGE_THREAD_ID}/messages?limit=100`);
      expect(current.status).toBe(200);
      expect(current.body.messages.find((message: { id: string }) => message.id === body.messageIds[0])).toMatchObject({
        kind: "connector", connector: { slug: "gmail", resumeKey: "positive-fixture-connector", status: "required" },
      });
    } finally {
      await desktopApi("POST", `/api/bots/${bot.id}/interrupt`);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
        .find((item: { id: string }) => item.id === bot.id)?.busy, { timeout: 5_000 }).toBe(false);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
      await desktopApi("PATCH", "/api/config", { features: { browser: false } });
      rmSync(descriptorFile, { force: true });
    }
  });
});
