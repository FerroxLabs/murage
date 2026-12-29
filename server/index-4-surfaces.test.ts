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
import { describe, expect, it, vi } from "vitest";

// These cases need connected apps, which run through Flux Router only: the
// harness points its build at a fake broker when this is set.
vi.hoisted(() => { process.env.MURAGE_TEST_FAKE_FLUX_BROKER = "1"; });
import { openSse } from "./testing/sse.ts";
import { BASE, DESKTOP_HEADERS, DESKTOP_QUERY, DOOR_HEADERS, desktopTicketed, PAIRED_PHONE, STATE_ONLY_SELECTION, indexDisplayApis } from "./testing/index-harness.ts";
// MAIN RULING 2026-11-14 INT-CONFLICT-DEFAULT c9db6389b64 a62419d6d5 3ad2b8f428: native execution evidence belongs to durable rows actually displayed; normal actions use their opaque public handles.
const { api, desktopApi } = indexDisplayApis();

// The transcript-disclosure holes, closed end to end against the real
// harness. Each of these was reachable with nothing but a paired device
// token: hold /api/events open and every message on every thread arrives in
// real time, then read or grep whatever ids that stream just handed you.
describe("remote surfaces see only the conversations a person can see", () => {
  /** A bot with one distinctive line in its transcript, then hidden. */
  const seedHiddenBot = async (needle: string) => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    const posted = await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: needle });
    expect(posted.status).toBe(202);
    // the user's own message is persisted before the turn is dispatched, so
    // the transcript is searchable without waiting on a provider
    await expect
      .poll(async () => (await desktopApi("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .some((message: { text?: string }) => message.text === needle))
      .toBe(true);
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { hidden: true })).status).toBe(200);
    return bot;
  };

  it("does not push a hidden bot's frames to a stream that did not opt out", async () => {
    const bot = await seedHiddenBot("firehose probe alpha");

    // Two streams, one workspace, one event: the only difference is the
    // marker. Opening the desktop stream second and waiting on IT proves the
    // scoped stream was given a real chance to receive the frame.
    const scoped = await openSse(`${BASE}/api/events`);
    const desktop = await openSse(`${BASE}${await desktopTicketed("/api/events")}`);
    try {
      await scoped.until((f) => f.kind === "hello");
      await desktop.until((f) => f.kind === "hello");

      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { unread: true })).status).toBe(200);
      await desktop.until((f) => f.kind === "bot" && f.bot?.id === bot.id);
      expect(scoped.frames.some((f) => f.kind === "bot" && f.bot?.id === bot.id)).toBe(false);

      // and the scoped stream is not merely dead — a visible bot still lands
      const open = (await api("GET", "/api/bots")).body.bots.find((b: any) => !b.hidden);
      expect((await desktopApi("PATCH", `/api/bots/${open.id}`, { unread: true })).status).toBe(200);
      await scoped.until((f) => f.kind === "bot" && f.bot?.id === open.id);
    } finally {
      scoped.close();
      desktop.close();
    }
  });

  it("filters the replay buffer too, so a reconnect is not the way back in", async () => {
    // Scoping only the live write would mean a phone that dropped its
    // connection for one second got the firehose back on resume.
    const bot = await seedHiddenBot("firehose probe beta");

    const first = await openSse(`${BASE}${await desktopTicketed("/api/events")}`);
    const hello = await first.until((f) => f.kind === "hello");
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { unread: true })).status).toBe(200);
    await first.until((f) => f.kind === "bot" && f.bot?.id === bot.id);
    first.close();

    const since = encodeURIComponent(hello.cursor);
    const resumed = await openSse(`${BASE}/api/events?since=${since}`);
    const resumedDesktop = await openSse(`${BASE}${await desktopTicketed(`/api/events?since=${since}`)}`);
    try {
      expect((await resumed.until((f) => f.kind === "hello")).resumed).toBe(true);
      // the desktop's replay carries the frame, so it really was in the
      // buffer and really was withheld from the other one
      await resumedDesktop.until((f) => f.kind === "bot" && f.bot?.id === bot.id);
      expect(resumed.frames.some((f) => f.kind === "bot" && f.bot?.id === bot.id)).toBe(false);
    } finally {
      resumed.close();
      resumedDesktop.close();
    }
  });

  it("scopes /api/search in SQL rather than after LIMIT", async () => {
    const needle = "firehose probe gamma";
    const bot = await seedHiddenBot(needle);

    const q = `/api/search?q=${encodeURIComponent(needle)}`;
    const desktop = await api("GET", await desktopTicketed(q));
    expect(desktop.status).toBe(200);
    expect(desktop.body.hits.some((hit: any) => hit.threadId === bot.threadId)).toBe(true);

    const scoped = await api("GET", q);
    expect(scoped.status).toBe(200);
    expect(scoped.body.hits.some((hit: any) => hit.threadId === bot.threadId)).toBe(false);

    // asking for the thread by name is answered as "no hits", not as a
    // different status — the route must not become a membership oracle
    const named = await api("GET", `${q}&threadId=${bot.threadId}`);
    expect(named.status).toBe(200);
    expect(named.body.hits).toEqual([]);
  });

  it("refuses the direct reads that a harvested thread id used to unlock", async () => {
    const bot = await seedHiddenBot("firehose probe delta");

    for (const path of [
      `/api/threads/${bot.threadId}/messages`,
      `/api/threads/${bot.threadId}/export`,
      `/api/threads/${bot.threadId}/export?format=json`,
      // the inspector: the turn's prompts and tool traffic, which is
      // transcript content under another name and on the same thread
      `/api/threads/${bot.threadId}/events`,
    ]) {
      // 404, not 403: the two answers are the same fact, and distinguishing
      // them would hand back exactly the ids the scoping just withheld
      const scoped = await fetch(`${BASE}${path}`);
      expect(scoped.status, path).toBe(404);
      const desktop = await fetch(`${BASE}${await desktopTicketed(path)}`);
      expect(desktop.status, path).toBe(200);
    }
  });

  it("does not lose the first messages of a brand-new conversation", async () => {
    // The staleness direction, and the likelier bug of the two. A frame that
    // outruns the store's thread→bot mapping is indistinguishable, at the
    // filter, from a conversation the person may not see — so the fix for a
    // leak becomes a phone that silently misses the opening lines of every
    // new chat and nobody finds out until someone is looking at a phone.
    const scoped = await openSse(`${BASE}/api/events`, {
      ...DOOR_HEADERS, ...PAIRED_PHONE, "x-murage-paired-profile": DOOR_HEADERS["x-murage-door-token"],
    });
    try {
      await scoped.until((f) => f.kind === "hello");
      const before = (await api("GET", "/api/health")).body.unresolvedFrameDrops;

      const bot = (await desktopApi("POST", "/api/bots", { name: "Brand New" })).body.bot;
      const needle = "opening line of a new conversation";
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: needle })).status).toBe(202);

      // The update puts a later frame on this same stream even if the opening message was lost.
      const renamed = "Brand New, Renamed";
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { name: renamed })).status).toBe(200);
      await scoped.until((f) => f.kind === "bot" && f.bot?.id === bot.id && f.bot.name === renamed, 20_000);
      const first = scoped.frames.find((f) => f.kind === "message" && f.threadId === bot.threadId && f.message?.role === "user");
      expect(first?.message.text).toContain(needle);

      // and nothing was withheld because it could not be resolved — the
      // counter exists so this is observable instead of inferred
      const after = (await api("GET", "/api/health")).body.unresolvedFrameDrops;
      expect(after).toBe(before);
    } finally {
      scoped.close();
    }
  }, 40_000);

  it("hydrates /api/bots with the same workspace the stream describes", async () => {
    // The widest read on the port: every bot and room with a page of
    // transcript inline. Scoping the stream while this answered for
    // everything would have been theatre — one request gets the content back.
    const bot = await seedHiddenBot("firehose probe zeta");

    const scoped = await api("GET", "/api/bots?messages=20");
    expect(scoped.status).toBe(200);
    expect(scoped.body.bots.some((b: any) => b.id === bot.id)).toBe(false);
    expect(JSON.stringify(scoped.body)).not.toContain("firehose probe zeta");
    expect(scoped.body.computerControl[bot.id]).toBeUndefined();
    // still a working hydration, not an empty one
    expect(scoped.body.bots.length).toBeGreaterThan(0);

    const desktop = await api("GET", await desktopTicketed("/api/bots?messages=20"));
    expect(desktop.body.bots.some((b: any) => b.id === bot.id)).toBe(true);
    expect(JSON.stringify(desktop.body)).toContain("firehose probe zeta");
  }, 40_000);

  // The renderer cannot tell which door it came through on its own —
  // `window.muragebox` is absent whenever the desktop runs against the Vite
  // dev server, which is how it is developed — so the harness, which is the
  // thing that read the markers, reports the answer here. Both surfaces may
  // call this route, which is what makes it usable as the seam.
  it("tells the renderer which surface it is on, and cannot be talked out of it", async () => {
    const desktop = await desktopApi("GET", "/api/config");
    expect(desktop.status).toBe(200);
    expect(desktop.body.surface).toBe("desktop");

    // What the door actually sends: it stamps the companion marker into a
    // fresh header object, so the renderer's own desktop marker rides along
    // and must lose.
    const throughTheDoor = await fetch(`${BASE}/api/config?${DESKTOP_QUERY}`, {
      headers: { "x-murage-companion": "1", ...DESKTOP_HEADERS },
    });
    expect(((await throughTheDoor.json()) as { surface: string }).surface).toBe("remote");

    // Node joins duplicate headers into "1, 1"; a value check read that as
    // "not a companion" and handed back "desktop".
    const duplicated = await fetch(`${BASE}/api/config?${DESKTOP_QUERY}`, {
      headers: [
        ["x-murage-companion", "1"],
        ["x-murage-companion", "1"],
      ] as [string, string][],
    });
    expect(((await duplicated.json()) as { surface: string }).surface).toBe("remote");
  });

  it("keeps a companion scoped even when it appends the desktop marker itself", async () => {
    // proxy.ts forwards req.url whole, so the query string is the device's
    // to write. The header is checked first for exactly this reason.
    const bot = await seedHiddenBot("firehose probe epsilon");
    const res = await fetch(`${BASE}/api/threads/${bot.threadId}/export?${DESKTOP_QUERY}`, {
      headers: { "x-murage-companion": "1" },
    });
    expect(res.status).toBe(404);
  });
});

// For the Inbox and for calls the harness, not the door, is the boundary: the
// door only adds the launch credential. These drive the composition in
// index.ts (the desktop-authority gate, inboxDoor, callAccess) with the real
// companionAuthorized, over a socket. The marker alone proves nothing.
describe("the Inbox, calls and image uploads open only to a proven companion", () => {
  const send = async (method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const inboxThreads = (body: any) => new Set((body.items as Array<{ id: string }>).map((item) => JSON.parse(Buffer.from(item.id, "base64url").toString())[0]));
  const MARKER_ONLY = { "x-murage-companion": "1" };
  const WRONG_TOKEN = { "x-murage-companion": "1", "x-murage-companion-token": "e".repeat(64) };

  it("refuses the Inbox to the marker alone or a guessed credential, and scopes it for the real one", async () => {
    expect((await send("GET", "/api/inbox?view=all", MARKER_ONLY)).status).toBe(404);
    expect((await send("GET", "/api/inbox?view=all", WRONG_TOKEN)).status).toBe(404);

    const desktop = await send("GET", "/api/inbox?view=all&pageSize=100", DESKTOP_HEADERS);
    expect(desktop.status).toBe(200);
    expect(inboxThreads(desktop.body).has("test-inbox-open-room-thread")).toBe(true);
    expect(inboxThreads(desktop.body).has("test-inbox-dm-thread")).toBe(true);

    // the proven door without the owner's proof is another person: no list. The owner's phone carries both.
    expect((await send("GET", "/api/inbox?view=all", PAIRED_PHONE)).status).toBe(404);
    const OWNER_PHONE = { ...PAIRED_PHONE, "x-murage-paired-profile": PAIRED_PHONE["x-murage-companion-token"] };
    const phone = await send("GET", "/api/inbox?view=all&pageSize=100", OWNER_PHONE);
    expect(phone.status).toBe(200);
    expect(inboxThreads(phone.body).has("test-inbox-open-room-thread")).toBe(true);
    // the private room is absent, not merely unlabeled, and not searchable
    expect(inboxThreads(phone.body).has("test-inbox-dm-thread")).toBe(false);
    expect(JSON.stringify(phone.body)).not.toContain("Inbox private channel");
    const searched = await send("GET", "/api/inbox?view=all&query=private", OWNER_PHONE);
    expect(inboxThreads(searched.body).has("test-inbox-dm-thread")).toBe(false);

    // A state write is scoped the same way: the private room's item is not
    // found for the phone, and the marker alone never reaches the route.
    const privateItem = desktop.body.items.find((item: { id: string }) => inboxThreads({ items: [item] }).has("test-inbox-dm-thread"));
    const openItem = phone.body.items.find((item: { id: string }) => inboxThreads({ items: [item] }).has("test-inbox-open-room-thread"));
    const mark = (item: { id: string; version: string }) => ({ id: item.id, version: item.version, read: true });
    expect((await send("POST", "/api/inbox/state", MARKER_ONLY, mark(openItem))).status).toBe(404);
    expect(await send("POST", "/api/inbox/state", OWNER_PHONE, mark(privateItem))).toEqual({ status: 404, body: { error: "Inbox item is unavailable." } });
    expect(await send("POST", "/api/inbox/state", OWNER_PHONE, mark(openItem))).toEqual({ status: 200, body: { ok: true } });

    // the rest of the /api/inbox prefix stays desktop-only for the phone too
    // (0.1.61: a proven phone hears why, route-policy.ts)
    expect(await send("GET", "/api/inbox/other", OWNER_PHONE)).toEqual({ status: 403, body: { error: "This needs the Murage app on your computer." } });
  });

  it("answers a call to a hidden bot exactly like a missing one, and refuses the marker alone", async () => {
    const visible = (await desktopApi("POST", "/api/bots", { modelSelection: STATE_ONLY_SELECTION })).body.bot;
    const hidden = (await desktopApi("POST", "/api/bots", { modelSelection: STATE_ONLY_SELECTION })).body.bot;
    try {
      expect((await desktopApi("PATCH", `/api/bots/${hidden.id}`, { hidden: true, chiefOfStaff: false })).status).toBe(200);
      for (const route of ["voice-host", "call-note"]) {
        const marker = await send("POST", `/api/bots/${visible.id}/${route}`, MARKER_ONLY, {});
        // 0.1.61: the gate (route-policy.ts, class companion) answers first,
        // and a caller that proved nothing learns nothing.
        expect(marker).toMatchObject({ status: 404, body: { error: "no such route" } });
        expect((await send("POST", `/api/bots/${visible.id}/${route}`, WRONG_TOKEN, {})).status).toBe(404);

        const hiddenCall = await send("POST", `/api/bots/${hidden.id}/${route}`, PAIRED_PHONE, {});
        const missingCall = await send("POST", `/api/bots/no-such-bot/${route}`, PAIRED_PHONE, {});
        expect(hiddenCall).toEqual({ status: 404, body: { error: "no such bot" } });
        expect(hiddenCall).toEqual(missingCall);
      }
      // A visible bot reaches each handler, which answers its own next error
      // (voice-host needs something said) or writes nothing for an empty log.
      expect(await send("POST", `/api/bots/${visible.id}/voice-host`, PAIRED_PHONE, {})).toEqual({ status: 400, body: { error: "text required" } });
      expect(await send("POST", `/api/bots/${visible.id}/call-note`, PAIRED_PHONE, { log: [] })).toEqual({ status: 200, body: { ok: true, written: false } });
    } finally {
      await desktopApi("DELETE", `/api/bots/${visible.id}`);
      await desktopApi("DELETE", `/api/bots/${hidden.id}`);
    }
  });

  it("takes a phone's image for a conversation it can see, and answers a hidden one like a missing one", async () => {
    const visible = (await desktopApi("POST", "/api/bots", { modelSelection: STATE_ONLY_SELECTION })).body.bot;
    const hidden = (await desktopApi("POST", "/api/bots", { modelSelection: STATE_ONLY_SELECTION })).body.bot;
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD1sAAAAASUVORK5CYII=", "base64");
    const upload = async (threadId: string, headers: Record<string, string>) => {
      const res = await fetch(`${BASE}/api/attachments?threadId=${threadId}`, { method: "POST", headers: { ...headers, "content-type": "image/png" }, body: png });
      return { status: res.status, body: await res.json().catch(() => null) as any };
    };
    try {
      expect((await desktopApi("PATCH", `/api/bots/${hidden.id}`, { hidden: true, chiefOfStaff: false })).status).toBe(200);
      expect(await upload(visible.threadId, MARKER_ONLY)).toEqual({ status: 404, body: { error: "no such conversation" } });
      expect((await upload(visible.threadId, WRONG_TOKEN)).status).toBe(404);

      const taken = await upload(visible.threadId, PAIRED_PHONE);
      expect(taken.status).toBe(201);
      expect(taken.body).toMatchObject({ mime: "image/png", bytes: png.byteLength });
      const hiddenUpload = await upload(hidden.threadId, PAIRED_PHONE);
      expect(hiddenUpload).toEqual({ status: 404, body: { error: "no such conversation" } });
      expect(hiddenUpload).toEqual(await upload("no-such-thread", PAIRED_PHONE));
      // the private bot-to-bot room is not the phone's either
      expect((await upload("test-inbox-dm-thread", PAIRED_PHONE)).status).toBe(404);
    } finally {
      await desktopApi("DELETE", `/api/bots/${visible.id}`);
      await desktopApi("DELETE", `/api/bots/${hidden.id}`);
    }
  });
});

describe("the Chief of Staff is not replaced by accident", () => {
  // Every other role in this chart is a handover: electing a team lead stands
  // the previous one down and the UI says whose role moved. The Chief is the
  // bot the whole workspace routes through, and every surface that could
  // elect a second one did it silently — a mis-click on a role control, a
  // package naming a coordinator. Sean asked for a refusal instead, and a
  // refusal is only worth having if it changes nothing when it fires.
  const makeBot = async (name: string) =>
    (await desktopApi("POST", "/api/bots", { name, title: "Test", description: "t", color: "purple" })).body.bot;

  /** CHIEF-TRANSFER-1023: with a workspace Chief seated the role only moves through the transfer sheet's endpoint (a direct PATCH election,
   * demotion or hide is a 409 chief-transfer-required), and a workspace can never be left with no Chief. So these tests no longer clear the
   * chair first: each one seats the bot it needs, by a direct election when the chair is empty and by a transfer when it is not. */
  const botsNow = async (): Promise<Array<{ id: string; chiefOfStaff?: boolean; chiefScope?: string; section?: string }>> =>
    (await api("GET", "/api/bots")).body.bots;

  const transferChief = async (fromId: string, toId: string) => {
    const preview = await desktopApi("GET", `/api/chief-transfer/preview?from=${fromId}&to=${toId}`);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    return desktopApi("POST", "/api/chief-transfer", { fence: preview.body.fence, move: [] });
  };
  const seatChief = async (botId: string, extra: Record<string, unknown> = {}) => {
    const sitting = (await botsNow()).find((bot) => bot.chiefScope === "workspace");
    if (!sitting) expect((await desktopApi("PATCH", `/api/bots/${botId}`, { ...extra, chiefOfStaff: true, chiefScope: "workspace" })).status).toBe(200);
    else if (sitting.id !== botId) {
      expect((await transferChief(sitting.id, botId)).status).toBe(200);
      if (Object.keys(extra).length) expect((await desktopApi("PATCH", `/api/bots/${botId}`, extra)).status).toBe(200);
    } else if (Object.keys(extra).length) expect((await desktopApi("PATCH", `/api/bots/${botId}`, extra)).status).toBe(200);
  };

  it("hands the Chief role over in one step and keeps the former Chief as its team's leader", async () => {
    const first = await makeBot("Single Holder Sable");
    const second = await makeBot("Single Holder Rex");
    await seatChief(first.id);

    const handed = await transferChief(first.id, second.id);
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    const bots = await botsNow();
    const incoming = bots.find((bot) => bot.id === second.id)!;
    const former = bots.find((bot) => bot.id === first.id)!;
    expect(incoming.chiefOfStaff).toBe(true);
    expect(incoming.chiefScope).toBe("workspace");
    // the former Chief is not fired: it leads its own team now
    expect(former.chiefOfStaff).toBe(true);
    expect(former.chiefScope).toBeUndefined();
    expect(bots.filter((bot) => bot.chiefScope === "workspace").map((bot) => bot.id)).toEqual([second.id]);
  });

  it("makes the former Chief a team member when its team already has a leader", async () => {
    // one leader per team: the former Chief cannot take a second seat
    const section = "Handover Team";
    const first = await makeBot("Seated Chief");
    const leader = await makeBot("Seated Leader");
    const second = await makeBot("Seated Successor");
    await seatChief(first.id, { section });
    await desktopApi("PATCH", `/api/bots/${leader.id}`, { section, chiefOfStaff: true, chiefScope: "section" });

    const handed = await transferChief(first.id, second.id);
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    const bots = await botsNow();
    expect(bots.find((bot) => bot.id === second.id)!.chiefScope).toBe("workspace");
    const former = bots.find((bot) => bot.id === first.id)!;
    expect(former.chiefOfStaff).toBeFalsy();
    expect(former.chiefScope).toBeUndefined();
    expect(bots.find((bot) => bot.id === leader.id)!.chiefOfStaff).toBe(true);
  });

  it("still lets the SAME bot re-assert the role", async () => {
    // The guard compares ids. Without that, re-saving a role control on the
    // incumbent would refuse her her own job.
    const chief = await makeBot("Re-asserting Chief");
    await seatChief(chief.id);
    expect((await desktopApi("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: "workspace" })).status).toBe(200);
    expect((await desktopApi("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: "workspace" })).status).toBe(200);
  });

  it("moves the role only through the transfer: a direct election or a stand-down is refused", async () => {
    const outgoing = await makeBot("Outgoing Chief");
    const incoming = await makeBot("Incoming Chief");
    await seatChief(outgoing.id);

    const stand = await desktopApi("PATCH", `/api/bots/${outgoing.id}`, { chiefOfStaff: false, chiefScope: null, individual: false });
    expect(stand.status).toBe(409);
    expect(stand.body.code).toBe("chief-transfer-required");
    const direct = await desktopApi("PATCH", `/api/bots/${incoming.id}`, { chiefOfStaff: true, chiefScope: "workspace" });
    expect(direct.status).toBe(409);
    expect((await botsNow()).filter((bot) => bot.chiefScope === "workspace").map((bot) => bot.id)).toEqual([outgoing.id]);
    expect((await transferChief(outgoing.id, incoming.id)).status).toBe(200);
    expect((await botsNow()).filter((bot) => bot.chiefScope === "workspace").map((bot) => bot.id)).toEqual([incoming.id]);
  });

  it("does not block a TEAM LEAD, which is an ordinary handover", async () => {
    // The asymmetry is deliberate. A team's lead changing is reversible and
    // local; blocking it would make the sidebar's own menu item fail.
    const chief = await makeBot("Guarding Chief");
    await seatChief(chief.id);
    const lead = await makeBot("Ordinary Lead");
    expect((await desktopApi("PATCH", `/api/bots/${lead.id}`, { chiefOfStaff: true, chiefScope: "section" })).status).toBe(200);
  });
});
