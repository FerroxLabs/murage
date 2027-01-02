// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SC01/SC02: every route the harness gives the paired phone
// (server/route-policy.ts, class "companion" or "conversation") is either
// admitted by the device and browser doors, with the proof the class needs,
// or named below with the reason it stays on the computer. A route added to
// the server for the phone and forgotten here fails this file.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { ROUTE_POLICY, routePolicy, type RoutePolicyEntry } from "../../server/route-policy.ts";
import { createBrowserHandler } from "../src/browser.ts";
import { DeviceRegistry } from "../src/devices.ts";
import { createProxyHandler } from "../src/proxy.ts";
import { browserProofHeaders, denyReason, deviceProofHeaders, needsLaunchProof, type Surface } from "../src/routes.ts";

const TOKEN = "a".repeat(64);
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/** Concrete paths for one route pattern: ids become a fixed token, alternations and optional groups expand. */
function samples(path: string | RegExp): string[] {
  if (typeof path === "string") return [path];
  const src = path.source.replace(/^\^/, "").replace(/\$$/, "");
  let i = 0;
  const cross = (a: string[], b: string[]) => a.flatMap(x => b.map(y => x + y));
  const classToken = (body: string, count: string) => {
    const n = /^\{(\d+)/.exec(count)?.[1];
    if (body === "0-9a-f-" && n === "36") return "00000000-0000-4000-8000-000000000000";
    if (body === "0-9a-f" && n) return "0".repeat(Number(n));
    if (body === "0-9") return "1";
    return count ? "abcd1" : "a";
  };
  function alt(): string[] {
    let out: string[] = [];
    for (;;) {
      out = out.concat(seq());
      if (src[i] === "|") { i++; continue; }
      return out;
    }
  }
  function seq(): string[] {
    let acc = [""];
    while (i < src.length && src[i] !== "|" && src[i] !== ")") {
      let part: string[];
      const c = src[i]!;
      if (c === "\\") { part = [src[i + 1]!]; i += 2; }
      else if (c === "[") {
        const end = src.indexOf("]", i);
        const body = src.slice(i + 1, end).replace(/\\w/g, "\\w");
        i = end + 1;
        const q = /^(\+|\*|\{\d+(?:,\d+)?\})/.exec(src.slice(i))?.[0] ?? "";
        i += q.length;
        part = [classToken(body.replace(/\\\\/g, "\\"), q)];
      } else if (c === "(") {
        i += src.startsWith("(?:", i) ? 3 : 1;
        part = alt();
        i++; // ")"
      } else if (c === "$") { part = [""]; i++; }
      else { part = [c]; i++; }
      if (src[i] === "?") { part = [...part, ""]; i++; }
      acc = cross(acc, part);
    }
    return acc;
  }
  const all = alt().map(s => s === "" ? s : s.endsWith("/") ? `${s}abcd1` : s);
  return [...new Set(all)].filter(s => s.startsWith("/api/"));
}

/** Phone-class routes the doors deliberately keep on the computer, per surface, with the reason.
 * Key: `${METHOD} ${sample path}`. */
/** BASELINE-1210: phone-class routes neither door admitted (with proof) on dev/1026-next 4f7ef3666e, apart from the SC01/SC02 ones.
 * Opening a route to a paired phone or browser widens what a lost device can reach, so each needs its own decision; they are listed
 * here as found, not as decided, and reported to MAIN. Removing a line once its route is opened is the expected edit; adding one is not. */
const BASELINE_1210 = "not opened by SC01/SC02; this door's decision for the route is open (BASELINE-1210)";
const baseline = (keys: string[]) => Object.fromEntries(keys.map(key => [key, BASELINE_1210]));
const phoneOffer = { "GET /api/phones/offered": "The page reads phoneJobs from /healthz instead. The host's settings stay private." };
const KEPT_OFF: Record<Surface, Record<string, string>> = {
  device: { ...phoneOffer, ...baseline([
    "GET /api/inbox", "POST /api/inbox/state", "POST /api/bots/abcd1/call-note", "GET /api/mcp-grants", "POST /api/mcp-grants",
    "DELETE /api/mcp-grants/abcd1", "POST /api/feedback", "GET /api/help/search", "GET /api/engine-health",
    "POST /api/engine-health/recheck", "* /api/bots/abcd1/browser/frame", "* /api/bots/abcd1/browser", "GET /api/browser-choice/setup-list",
    "* /api/bots/abcd1/browser-choice/preview", "* /api/bots/abcd1/browser-choice/preflight", "* /api/bots/abcd1/browser-choice/retry",
    "* /api/bots/abcd1/browser-choice/cancel", "* /api/bots/abcd1/browser-choice/switch-now", "* /api/bots/abcd1/browser-choice/setup",
    "* /api/bots/abcd1/browser-choice/open-chrome", "GET /api/calls/active", "GET /api/calls/history", "POST /api/calls/off-today",
    "POST /api/calls/turn-end", "POST /api/calls/rearm", "POST /api/calls/00000000-0000-4000-8000-000000000000/answer",
    "POST /api/calls/00000000-0000-4000-8000-000000000000/decline", "POST /api/calls/00000000-0000-4000-8000-000000000000/text-instead",
    "POST /api/calls/00000000-0000-4000-8000-000000000000/never-again", "POST /api/calls/00000000-0000-4000-8000-000000000000/seen",
    "GET /api/calls/00000000-0000-4000-8000-000000000000/opener", "GET /api/calls/00000000-0000-4000-8000-000000000000",
    "GET /api/bots/abcd1/calls/rules", "PUT /api/bots/abcd1/calls/rules", "* /api/calls/sessions/abcd1/live",
    "PATCH /api/phone/bindings/abcd1", "POST /api/presence", "POST /api/phones/revoke", "POST /api/phones/ask-revoke",
    "POST /api/phones/minted", "* /api/email/abcd1", "* /api/email", "* /api/mobile/push/abcd1",
    "* /api/threads/abcd1/browser-setup/abcd1", "* /api/bots/abcd1/browser-extension", "* /api/bots/abcd1/browser-extension/activity",
    "* /api/bots/abcd1/browser-extension/mode", "* /api/bots/abcd1/browser-extension/sites", "* /api/delegation-packs/abcd1",
    "POST /api/bots/abcd1/warm", "POST /api/bots/abcd1/typing", "GET /api/bots/abcd1/postable-venues", "GET /api/bots/abcd1/skills",
    "GET /api/sends/abcd1/abcd1", "GET /api/threads/abcd1/open-cards",
    "GET /api/threads/abcd1/messages/abcd1/original", "POST /api/threads/abcd1/messages/abcd1/resend-used", "POST /api/bots/abcd1/respond",
    "GET /api/owner/first-run-jobs", "POST /api/owner/first-run-jobs", "GET /api/owner-prefs/today-view",
    "POST /api/owner-prefs/today-view", "GET /api/attachments/abcd1", "POST /api/tts/call/heard", "POST /api/tts/prepare",
    "* /api/voice/stream", "GET /api/connectors/catalog/cached", "GET /api/connectors/catalog/search", "GET /api/connectors/catalog/page",
    "GET /api/connector-incidents", "GET /api/connector-incidents/00000000-0000-4000-8000-000000000000",
    "POST /api/connector-incidents/00000000-0000-4000-8000-000000000000", "GET /api/library/suggest", "GET /api/library/search",
    "GET /api/library/browse", "GET /api/team-library/catalog", "GET /api/team-library/teams/aabcd1", "POST /api/terms", "PUT /api/terms",
    "PATCH /api/terms", "DELETE /api/terms", "GET /api/bots/abcd1/review", "POST /api/bots/abcd1/review",
  ]) },
  browser: { ...phoneOffer, ...baseline([
    "POST /api/feedback", "GET /api/help/search", "GET /api/engine-health", "POST /api/engine-health/recheck",
    "GET /api/browser-choice/setup-list", "* /api/bots/abcd1/browser-choice/preview", "* /api/bots/abcd1/browser-choice/preflight",
    "* /api/bots/abcd1/browser-choice/retry", "* /api/bots/abcd1/browser-choice/cancel", "* /api/bots/abcd1/browser-choice/switch-now",
    "* /api/bots/abcd1/browser-choice/setup", "* /api/bots/abcd1/browser-choice/open-chrome", "GET /api/calls/active",
    "GET /api/calls/history", "POST /api/calls/off-today", "POST /api/calls/turn-end", "POST /api/calls/rearm",
    "POST /api/calls/00000000-0000-4000-8000-000000000000/answer", "POST /api/calls/00000000-0000-4000-8000-000000000000/decline",
    "POST /api/calls/00000000-0000-4000-8000-000000000000/text-instead", "POST /api/calls/00000000-0000-4000-8000-000000000000/never-again",
    "POST /api/calls/00000000-0000-4000-8000-000000000000/seen", "GET /api/calls/00000000-0000-4000-8000-000000000000/opener",
    "GET /api/calls/00000000-0000-4000-8000-000000000000", "GET /api/bots/abcd1/calls/rules", "PUT /api/bots/abcd1/calls/rules",
    "* /api/calls/sessions/abcd1/live", "PATCH /api/phone/bindings/abcd1", "POST /api/phones/revoke", "POST /api/phones/ask-revoke",
    "POST /api/phones/minted", "* /api/email/abcd1", "* /api/email", "* /api/mobile/push/abcd1",
    "GET /api/threads/abcd1/skill-switch-review/abcd1", "* /api/threads/abcd1/browser-setup/abcd1", "* /api/bots/abcd1/browser-extension",
    "* /api/bots/abcd1/browser-extension/activity", "* /api/bots/abcd1/browser-extension/mode", "* /api/bots/abcd1/browser-extension/sites",
    "* /api/delegation-packs/abcd1", "POST /api/bots/abcd1/warm", "POST /api/bots/abcd1/typing", "GET /api/bots/abcd1/postable-venues",
    "GET /api/bots/abcd1/mcp-servers", "GET /api/sends/abcd1/abcd1",
    "GET /api/threads/abcd1/open-cards", "GET /api/threads/abcd1/messages/abcd1/original",
    "POST /api/threads/abcd1/messages/abcd1/resend-used", "POST /api/bots/abcd1/respond", "POST /api/inbox/approve-all/preview",
    "POST /api/inbox/approve-all/surface", "POST /api/inbox/approve-all/caution", "GET /api/owner/first-run-jobs",
    "POST /api/owner/first-run-jobs", "GET /api/owner-prefs/today-view", "POST /api/owner-prefs/today-view",
    "POST /api/inbox/approve-all/apply", "POST /api/threads/abcd1/widgets/abcd1/respond", "POST /api/threads/abcd1/widgets/abcd1/reopen",
    "GET /api/attachments/abcd1", "POST /api/tts/call/heard", "* /api/voice/stream", "GET /api/connectors/catalog/cached",
    "GET /api/connectors/catalog/search", "GET /api/connectors/catalog/page", "GET /api/connector-incidents",
    "GET /api/connector-incidents/00000000-0000-4000-8000-000000000000",
    "POST /api/connector-incidents/00000000-0000-4000-8000-000000000000", "POST /api/terms", "PUT /api/terms", "PATCH /api/terms",
    "DELETE /api/terms", "POST /api/routines/abcd1/always-allow/remove", "POST /api/routines/abcd1/always-allow",
    "POST /api/bots/abcd1/task-allow/remove", "POST /api/bots/abcd1/task-allow/clear", "GET /api/bots/abcd1/review",
    "POST /api/bots/abcd1/review",
  ]) },
};

type Row = { method: string; path: string; entry: RoutePolicyEntry; star: boolean };
const rows: Row[] = ROUTE_POLICY.filter(e => e.class === "companion" || e.class === "conversation").flatMap(entry =>
  samples(entry.path).flatMap(path => (entry.methods === "*" ? METHODS : entry.methods).map(method => ({ method, path, entry, star: entry.methods === "*" }))));

function admitted(surface: Surface, { method, path, entry }: Row): string | null {
  const denial = denyReason({ method, path, authenticated: true, surface, chatsReader: true, search: "view=chats&q=abcd&limit=10" });
  if (denial) return `door ${denial.status} ${denial.error}`;
  if (entry.class === "companion") {
    const proof = (surface === "device" ? deviceProofHeaders : browserProofHeaders)(method, path, TOKEN);
    const browserCarries = surface === "browser" && needsLaunchProof(method, path);
    if (proof["x-murage-companion-token"] !== TOKEN && !browserCarries) return "door admits it but forwards no launch proof, so the harness answers 403";
  }
  return null;
}

describe("SC01/SC02: every phone-class route answers through the door", () => {
  it("each sample path is decided by the entry it was made from", () => {
    expect(rows.length).toBeGreaterThan(100);
    for (const row of rows) expect(routePolicy(row.method, row.path), `${row.method} ${row.path}`).toBe(row.entry);
  });
  for (const surface of ["device", "browser"] as const) {
    it(`${surface} door: admitted with its proof, or kept off with a reason`, () => {
      const gaps: string[] = [];
      const byEntry = new Map<RoutePolicyEntry, Row[]>();
      for (const row of rows) byEntry.set(row.entry, [...(byEntry.get(row.entry) ?? []), row]);
      for (const [, entryRows] of byEntry) {
        // A "*" entry names the route, not the verbs the app sends: one admitted verb per path is enough, else the path is kept off as "* <path>".
        for (const path of new Set(entryRows.map(r => r.path))) {
          const here = entryRows.filter(r => r.path === path);
          const results = here.map(row => ({ row, why: admitted(surface, row) }));
          if (here[0]!.star) {
            if (results.some(r => !r.why) || KEPT_OFF[surface][`* ${path}`]) continue;
            gaps.push(`* ${path}: ${results[0]!.why}`);
            continue;
          }
          for (const r of results) if (r.why && !KEPT_OFF[surface][`${r.row.method} ${path}`]) gaps.push(`${r.row.method} ${path}: ${r.why}`);
        }
      }
      expect(gaps).toEqual([]);
    });
  }
  it("every kept-off key still names a phone-class route (no stale reasons)", () => {
    const keys = new Set(rows.map(r => `${r.star ? "*" : r.method} ${r.path}`));
    for (const surface of ["device", "browser"] as const) for (const key of Object.keys(KEPT_OFF[surface])) expect(keys.has(key), `${surface} ${key}`).toBe(true);
  });
});

// The real door: a stub harness behind the device door (proxy.ts) and the browser door (browser.ts). Each SC01/SC02 request goes
// through the door the app uses and must arrive at the harness with the proof its class needs (companion: the launch proof).
const DOOR_TOKEN = "c".repeat(64);
const BEARER = "murage_test_token";
const SC_ROWS: { row: string; method: string; path: string; proof: "x-murage-companion-token" | "x-murage-door-token" }[] = [
  // D9 paired owner read, board :28103.
  { row: "D9", method: "GET", path: "/api/threads/thread_1/suggested-next", proof: "x-murage-companion-token" },
  { row: "STEP", method: "GET", path: "/api/threads/thread_1/steps/m_1/detail", proof: "x-murage-companion-token" },
  { row: "SC01", method: "GET", path: "/api/room-shares/share_1", proof: "x-murage-companion-token" },
  { row: "SC01", method: "POST", path: "/api/room-shares/share_1/share", proof: "x-murage-companion-token" },
  { row: "SC01", method: "POST", path: "/api/room-shares/share_1/decline", proof: "x-murage-companion-token" },
  { row: "SC01", method: "GET", path: "/api/groups/room_1/room-shares", proof: "x-murage-companion-token" },
  { row: "SC01", method: "POST", path: "/api/groups/room_1/room-shares", proof: "x-murage-companion-token" },
  { row: "SC01", method: "PATCH", path: "/api/bots/bot_1/cards/card_1", proof: "x-murage-companion-token" },
  { row: "SC01", method: "PATCH", path: "/api/bots/bot_1/message-allow", proof: "x-murage-companion-token" },
  { row: "SC02", method: "POST", path: "/api/bots/bot_1/browser-off", proof: "x-murage-companion-token" },
  { row: "SC02", method: "GET", path: `/api/triage/tp-${"0123456789abcdef".repeat(2)}`, proof: "x-murage-companion-token" },
  // H211 (b2) S5: the paired owner's page reads the Forget stamp before an automatic retry (server/index.ts ownerSurfaceReader).
  { row: "H211", method: "GET", path: "/api/forget-stamp", proof: "x-murage-companion-token" },
];
const servers: Server[] = [];
const listen = async (server: Server) => { servers.push(server); await new Promise<void>(r => server.listen(0, "127.0.0.1", r)); return (server.address() as { port: number }).port; };
let seen: { method: string; url: string; headers: IncomingMessage["headers"]; body: string }[] = [];
let devicePort = 0, browserPort = 0, cookie = "", demoCookie = "";
const registry = new DeviceRegistry();
const browser = (harnessPort: number) => listen(createServer(createBrowserHandler({ harnessPort, companionToken: DOOR_TOKEN, devices: registry, identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }) })));
beforeAll(async () => {
  const harnessPort = await listen(createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => { body += chunk; });
    req.on("end", () => { seen.push({ method: req.method!, url: req.url!, headers: req.headers, body }); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  }));
  devicePort = await listen(createServer(createProxyHandler({ harnessPort, companionToken: DOOR_TOKEN, authenticate: t => t === BEARER ? { id: "phone", cloudDesktopAccess: false } : t === `${BEARER}_demo` ? { cloudDesktopAccess: false, demo: true } : null, redeem: () => ({ error: "not used here" }), serverName: () => "Test computer" })));
  const resolveSession = registry.resolveSession.bind(registry);
  registry.resolveSession = value => {
    const result = resolveSession(value);
    return result && `murage_session=${value}` === demoCookie ? { ...result, device: { ...result.device, demo: true } } : result;
  };
  browserPort = await browser(harnessPort);
  const paired = registry.redeem(registry.openPairing().code, "Laptop");
  if ("error" in paired) throw new Error(paired.error);
  cookie = `murage_session=${registry.openSession(paired.device.id, "Fixture")!.value}`;
  demoCookie = `murage_session=${registry.openSession(paired.device.id, "Demo fixture")!.value}`;
});
afterAll(async () => { for (const s of servers.splice(0).reverse()) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); } });
beforeEach(() => { seen = []; });

describe("SC01/SC02 through the real doors", () => {
  it.each([true, false])("a paired phone sees only the public offer through /healthz (offered: %s)", async offered => {
    const harnessPort = await listen(createServer((req, res) => {
      if (req.url !== "/api/phones/offered") return res.writeHead(404).end();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ offered, flag: true, shareAskFlag: true, blocked: !offered }));
    }));
    const base = `http://127.0.0.1:${await browser(harnessPort)}`;
    const headers = { cookie, origin: base, "sec-fetch-site": "same-origin" };
    const hello = await (await fetch(base + "/healthz", { headers })).json() as { ok: boolean; phoneJobs?: number };
    expect(hello.ok).toBe(true);
    if (offered) expect(hello.phoneJobs).toBe(1);
    else expect(hello).not.toHaveProperty("phoneJobs");
    for (const key of ["flag", "shareAskFlag", "blocked"]) expect(hello).not.toHaveProperty(key);
    expect((await fetch(base + "/api/phones/offered", { headers })).status).toBe(404);
  });
  for (const door of ["device", "browser"] as const) {
    it.each([
      ["Check and continue", "GET", "earlier-run"],
      ["Check and continue", "POST", "earlier-run"],
      ["Read the starting account", "GET", "start-route"],
    ] as const)(`%s through the ${door} door preserves the thread and sender on %s`, async (_label, method, route) => {
      const base = `http://127.0.0.1:${door === "device" ? devicePort : browserPort}`;
      const path = `/api/bots/bot_1/${route}`;
      const url = method === "GET" ? path + "?threadId=t1" : path;
      const body = method === "GET" ? undefined : JSON.stringify({ threadId: "t1" });
      const paired: Record<string, string> = door === "device" ? { authorization: `Bearer ${BEARER}` } : { cookie };
      const demo: Record<string, string> = door === "device" ? { authorization: `Bearer ${BEARER}_demo` } : { cookie: demoCookie };
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (door === "browser") Object.assign(headers, { origin: base, "sec-fetch-site": "same-origin" });
      const request = (auth: Record<string, string>, target = url, verb: string = method) => fetch(base + target, {
        method: verb, body, headers: { ...headers, ...auth },
      });
      expect((await request({})).status).toBe(401);
      expect((await request(demo)).status).toBe(404);
      expect((await request(paired, path + "/extra")).status).toBe(404);
      expect((await request(paired, path, "PUT")).status).toBe(404);
      if (route === "start-route") expect((await request(paired, url, "POST")).status).toBe(404);
      expect(seen).toEqual([]);
      expect((await request(paired)).status).toBe(200);
      expect(seen.map(s => [s.method, s.url, s.body])).toEqual([[method, url, body ?? ""]]);
      expect(seen[0]!.headers["x-murage-door-token"]).toBe(DOOR_TOKEN);
      expect(seen[0]!.headers["x-murage-paired-profile"]).toBe(DOOR_TOKEN);
      expect(seen[0]!.headers["x-murage-companion-token"]).toBeUndefined();
    });
    it(`room Stop through the ${door} door preserves current and older requests with bot Stop proof`, async () => {
      const base = `http://127.0.0.1:${door === "device" ? devicePort : browserPort}`;
      const path = "/api/groups/room_1/interrupt";
      const paired: Record<string, string> = door === "device" ? { authorization: `Bearer ${BEARER}` } : { cookie };
      const demo: Record<string, string> = door === "device" ? { authorization: `Bearer ${BEARER}_demo` } : { cookie: demoCookie };
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (door === "browser") Object.assign(headers, { origin: base, "sec-fetch-site": "same-origin" });
      const post = (auth: Record<string, string>, body?: string, suffix = "") =>
        fetch(base + path + suffix, { method: "POST", headers: { ...headers, ...auth }, body });
      expect((await post({})).status).toBe(401);
      expect((await post(demo)).status).toBe(404);
      expect((await post(paired, "{}", "/extra")).status).toBe(404);
      expect((await fetch(base + path, { headers: paired })).status).toBe(404);
      expect(seen).toEqual([]);

      const bodies = [{ threadId: "t1" }, { threadId: "t1", queueIds: ["q1"] }, undefined, { queueIds: ["q1"] }];
      for (const body of bodies) expect((await post(paired, JSON.stringify(body))).status).toBe(200);
      expect(seen.map(s => [s.method, s.url, s.body])).toEqual(bodies.map(body => ["POST", path, JSON.stringify(body) ?? ""]));
      for (const request of seen) {
        expect(request.headers["x-murage-door-token"]).toBe(DOOR_TOKEN);
        expect(request.headers["x-murage-companion-token"]).toBeUndefined();
      }
    });
    it(`H211 ${door} door: the Forget stamp stays closed to an unpaired caller and to other verbs and paths`, async () => {
      const base = `http://127.0.0.1:${door === "device" ? devicePort : browserPort}`;
      const paired: Record<string, string> = door === "device" ? { authorization: `Bearer ${BEARER}` } : { cookie, origin: base, "sec-fetch-site": "same-origin" };
      const answers = [
        (await fetch(`${base}/api/forget-stamp`, { headers: door === "device" ? { authorization: "Bearer not_paired" } : {} })).status,
        (await fetch(`${base}/api/forget-stamp`, { method: "POST", headers: { ...paired, "content-type": "application/json" }, body: "{}" })).status,
        (await fetch(`${base}/api/forget-stamp/extra`, { headers: paired })).status,
      ];
      expect({ answers, seen }).toEqual({ answers: [401, 404, 404], seen: [] });
    });
  }
  for (const door of ["device", "browser"] as const) {
    it(`D9 ${door} door: demo pairing cannot request owner suggestions`, async () => {
      const base = `http://127.0.0.1:${door === "device" ? devicePort : browserPort}`;
      const headers = door === "device" ? { authorization: `Bearer ${BEARER}_demo` } : { cookie: demoCookie };
      expect((await fetch(`${base}/api/threads/thread_1/suggested-next`, { headers })).status).toBe(404);
      expect(seen).toEqual([]);
    });
  }
  for (const { row, method, path, proof } of SC_ROWS) {
    for (const door of ["device", "browser"] as const) {
      it(`${row} ${door} door: ${method} ${path} reaches the harness with ${proof}`, async () => {
        const port = door === "device" ? devicePort : browserPort;
        const base = `http://127.0.0.1:${port}`;
        const headers: Record<string, string> = door === "device"
          ? { authorization: `Bearer ${BEARER}` }
          : { cookie, origin: base, "sec-fetch-site": "same-origin" };
        const body = method === "GET" ? undefined : "{}";
        if (body) headers["content-type"] = "application/json";
        const res = await fetch(base + path, { method, headers, body });
        const text = await res.text();
        expect(`${res.status} ${text}`).toBe("200 {}");
        expect(seen.map(s => `${s.method} ${s.url}`)).toEqual([`${method} ${path}`]);
        expect(seen[0]!.headers[proof]).toBe(DOOR_TOKEN);
      });
    }
  }
});
