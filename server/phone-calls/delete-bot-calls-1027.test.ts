// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// The real DELETE /api/bots/:id route on a launched server, with an offline vendor and the server's own call store.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer } from "../../scripts/control-murage.ts";
import { DatabaseSync } from "../testing/sqlite-metered.ts";
import type { CallRow } from "./contracts.ts";
import { PHONE_KEY_ORIGIN, PHONE_SECRETS_ENV } from "./phone-secrets.ts";
import { SqliteCallStore } from "./store.ts";
import { startFakeVapi } from "./testing/fake-vapi-server.ts";

const HOUR = 3_600_000;
const SERVICE = new URL("./service.ts", import.meta.url).href;
const refused = new Set<string>();
let vendor: Awaited<ReturnType<typeof startFakeVapi>>;
let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;
let headers: Record<string, string>;
/** Set: runs after the vendor has worked out an answer and before it is sent. */
let beforeReply: ((request: { method: string; path: string; query: URLSearchParams }) => void | Promise<void>) | undefined;

beforeAll(async () => {
  vendor = await startFakeVapi({ beforeBody: ({ method, path }) => method === "DELETE" && refused.has(path) ? 500 : undefined,
    beforeReply: request => beforeReply?.(request) });
  // the account the stored rows' calls were made on
  vendor.assistants.set("assistant-fixture", {});
  fixture = await launchVerificationServer(process.env, undefined, {
    instrumentationSource: `
      process.env[${JSON.stringify(PHONE_SECRETS_ENV)}] = ${JSON.stringify(JSON.stringify({ key: "fixture", origin: PHONE_KEY_ORIGIN }))};
      const upstreamFetch = globalThis.fetch;
      globalThis.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin === ${JSON.stringify(PHONE_KEY_ORIGIN)}) {
          const local = new URL(${JSON.stringify(vendor.origin)});
          local.pathname = url.pathname;
          local.search = url.search;
          return upstreamFetch(local, init);
        }
        return upstreamFetch(input, init);
      };
      // the server's own bot fence, asked by bot id through two files
      const fs = await import("node:fs"), path = await import("node:path");
      const file = name => path.join(process.env.MURAGE_DATA_DIR, name);
      const { PhoneCallService } = await import(${JSON.stringify(SERVICE)});
      const setFence = PhoneCallService.prototype.setBotFence;
      PhoneCallService.prototype.setBotFence = function (fence) {
        setInterval(() => {
          if (!fs.existsSync(file("fence-query"))) return;
          const id = fs.readFileSync(file("fence-query"), "utf8");
          if (!id) return;
          fs.rmSync(file("fence-query"));
          fs.writeFileSync(file("fence-answer"), String(fence(id)));
        }, 20).unref();
        return setFence.call(this, fence);
      };
    `,
  });
  const desktop = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": desktop.secret, "content-type": "application/json" };
}, 120_000);

afterAll(async () => { await fixture?.close(); await vendor?.close(); });

async function makeBot(name: string): Promise<string> {
  const made = await fetch(fixture.info.url + "/api/bots", {
    method: "POST", headers, body: JSON.stringify({ name, modelSelection: { instanceId: "verification", model: "fixture" } }),
  });
  expect(made.status).toBe(201);
  return (await made.json() as { bot: { id: string } }).bot.id;
}
const remove = (botId: string) => fetch(`${fixture.info.url}/api/bots/${botId}`, { method: "DELETE", headers });
const botIds = async () => ((await (await fetch(fixture.info.url + "/api/bots", { headers })).json()) as { bots: { id: string }[] }).bots.map(bot => bot.id);
function withStore<T>(use: (store: SqliteCallStore) => T): T {
  const db = new DatabaseSync(join(fixture.info.dataDir, "phone-calls.db"));
  try { return use(new SqliteCallStore(db)); } finally { db.close(); }
}
async function mayPhone(botId: string): Promise<boolean> {
  const answer = join(fixture.info.dataDir, "fence-answer");
  rmSync(answer, { force: true });
  writeFileSync(join(fixture.info.dataDir, "fence-query"), botId);
  await expect.poll(() => existsSync(answer) && readFileSync(answer, "utf8"), { timeout: 5_000 }).toMatch(/^(true|false)$/);
  return readFileSync(answer, "utf8") === "false";
}
const row = (id: string, botId: string, extra: Partial<CallRow>): CallRow => ({
  id, botId, vendorId: "", revision: 1, assistantId: "assistant-fixture", createdAt: Date.now(), status: "scheduled",
  language: "en", to: "+12025550100", goal: "Ask about opening hours", details: "", limits: "", ...extra,
});
const later = () => new Date(Date.now() + 48 * HOUR).toISOString();
const scheduled = (id: string, name?: string) => vendor.calls.set(id, { id, ...(name ? { name } : {}), status: "scheduled", createdAt: new Date().toISOString() });

it("a deleted bot's scheduled call is over at the vendor, and another bot's call stays", async () => {
  const bot = await makeBot("Scheduled fixture"), other = await makeBot("Other fixture");
  scheduled("vendor-mine");
  scheduled("vendor-other");
  withStore(store => {
    store.put(row("call_mine", bot, { vendorId: "vendor-mine", when: later() }));
    store.put(row("call_other", other, { vendorId: "vendor-other", when: later() }));
  });
  expect((await remove(bot)).status).toBe(200);
  expect(vendor.calls.get("vendor-mine")?.status).toBe("ended");
  expect(withStore(store => store.get("call_mine")?.status)).toBe("cancelled");
  expect(vendor.calls.get("vendor-other")?.status).toBe("scheduled");
  expect(await botIds()).not.toContain(bot);
}, 60_000);

it("a call the vendor did not stop keeps the bot, and deleting again finishes", async () => {
  const bot = await makeBot("Refused fixture");
  scheduled("vendor-refused");
  withStore(store => store.put(row("call_refused", bot, { vendorId: "vendor-refused", when: later() })));
  refused.add("/call/vendor-refused");
  const first = await remove(bot);
  expect(first.status).toBe(409);
  expect(await first.json()).toMatchObject({ code: "delete_stop_unconfirmed", error: expect.stringContaining("Phone calls") });
  expect(await botIds()).toContain(bot);
  expect(await mayPhone(bot)).toBe(true);
  // after an unfinished Archive the bot still may not phone, whatever Delete answers
  const archive = await fetch(`${fixture.info.url}/api/bots/${bot}`, { method: "PATCH", headers, body: JSON.stringify({ hidden: true, chiefOfStaff: false, settingsScope: "defaults" }) });
  expect(archive.status).toBe(409);
  expect((await remove(bot)).status).toBe(409);
  expect(await mayPhone(bot)).toBe(false);
  refused.clear();
  expect((await remove(bot)).status).toBe(200);
  expect(vendor.calls.get("vendor-refused")?.status).toBe("ended");
  expect(await botIds()).not.toContain(bot);
}, 60_000);

it("a new call without an answer keeps the bot until it is found and over", async () => {
  const bot = await makeBot("Unanswered fixture");
  withStore(store => store.put(row("call_unanswered", bot, { status: "uncertain", when: later() })));
  expect((await remove(bot)).status).toBe(409);
  expect(await botIds()).toContain(bot);
  scheduled("vendor-unanswered", "call_unanswered");
  expect((await remove(bot)).status).toBe(200);
  expect(vendor.calls.get("vendor-unanswered")?.status).toBe("ended");
}, 60_000);

it("a call the vendor removed does not keep the bot", async () => {
  const bot = await makeBot("Removed fixture"), old = await makeBot("Long past fixture");
  withStore(store => {
    store.put(row("call_removed", bot, { vendorId: "vendor-removed", when: later() }));
    store.put(row("call_past", old, { vendorId: "vendor-gone", createdAt: Date.now() - 60 * 24 * HOUR }));
  });
  expect((await remove(bot)).status).toBe(200);
  expect(withStore(store => store.get("call_removed")?.status)).toBe("cancelled");
  expect((await remove(old)).status).toBe(200);
}, 60_000);

// Lane ruling for round 2: "An empty or partial list, an age of 24 hours or 15 minutes, or a list from another account is never
// proof for a call we know or may have made." An unanswered create of an hour ago therefore keeps the bot; it did not before.
it("a create without an answer keeps the bot however old it is, until the call is found and over", async () => {
  const bot = await makeBot("Never answered fixture");
  withStore(store => store.put(row("call_never", bot, { status: "uncertain", createdAt: Date.now() - 60 * 24 * HOUR })));
  const held = await remove(bot);
  expect(held.status).toBe(409);
  expect((await held.json() as { error: string }).error).toContain("call_never");
  expect(withStore(store => store.get("call_never")?.status)).toBe("abandoned");
  expect(await botIds()).toContain(bot);
  scheduled("vendor-never", "call_never");
  expect((await remove(bot)).status).toBe(200);
  expect(vendor.calls.get("vendor-never")?.status).toBe("ended");
}, 60_000);

it("a call found only by the second lookup, whose cancel fails, keeps the bot", async () => {
  const bot = await makeBot("Second lookup fixture");
  withStore(store => store.put(row("call_second", bot, { status: "uncertain", createdAt: Date.now() - HOUR, when: later() })));
  refused.add("/call/vendor-second");
  beforeReply = ({ method, path, query }) => {
    if (method === "GET" && path === "/call" && query.has("createdAtGe")) scheduled("vendor-second", "call_second");
  };
  const first = await remove(bot).finally(() => { beforeReply = undefined; });
  expect(first.status).toBe(409);
  expect(vendor.calls.get("vendor-second")?.status).toBe("scheduled");
  expect(await botIds()).toContain(bot);
  refused.clear();
  expect((await remove(bot)).status).toBe(200);
  expect(vendor.calls.get("vendor-second")?.status).toBe("ended");
}, 60_000);

it("a call the vendor still reads scheduled or in progress keeps the bot, however long past it is", async () => {
  for (const status of ["scheduled", "in-progress"]) {
    const bot = await makeBot(`Past but ${status} fixture`), id = `vendor-past-${status}`;
    vendor.calls.set(id, { id, status, createdAt: new Date(Date.now() - 72 * HOUR).toISOString() });
    withStore(store => store.put(row(`call_past_${status}`, bot, { vendorId: id, createdAt: Date.now() - 72 * HOUR, when: new Date(Date.now() - 48 * HOUR).toISOString() })));
    refused.add(`/call/${id}`);
    expect((await remove(bot)).status, status).toBe(409);
    expect(await botIds()).toContain(bot);
    // the vendor says it ended: that is the proof
    vendor.calls.set(id, { ...vendor.calls.get(id)!, status: "ended", endedReason: "customer-ended-call" });
    expect((await remove(bot)).status, status).toBe(200);
  }
  refused.clear();
}, 60_000);

it("another vendor account proves nothing about a call, whether it lists nothing or answers 404", async () => {
  const lost = await makeBot("Lost answer fixture"), known = await makeBot("Known call fixture");
  withStore(store => {
    store.put(row("call_lost", lost, { status: "uncertain", createdAt: Date.now() - HOUR, when: later() }));
    store.put(row("call_known", known, { vendorId: "vendor-known", createdAt: Date.now() - HOUR, when: later() }));
  });
  // the key now held is another account's: it has neither the calls nor the assistant they were made with
  const held = [...vendor.calls]; vendor.calls.clear(); vendor.assistants.delete("assistant-fixture");
  expect((await remove(lost)).status).toBe(409);
  expect((await remove(known)).status).toBe(409);
  // the first account's key is back
  for (const [id, call] of held) vendor.calls.set(id, call);
  vendor.assistants.set("assistant-fixture", {});
  scheduled("vendor-lost", "call_lost");
  expect((await remove(lost)).status).toBe(200);
  expect(vendor.calls.get("vendor-lost")?.status).toBe("ended");
  expect((await remove(known)).status).toBe(200);
}, 60_000);

it("a refused Delete names the call, its time and where to end it, and says which calls are already cancelled", async () => {
  const bot = await makeBot("Named call fixture");
  scheduled("vendor-named"); scheduled("vendor-planned");
  const when = later();
  withStore(store => {
    store.put(row("call_a_planned", bot, { vendorId: "vendor-planned", when }));
    store.put(row("call_named", bot, { vendorId: "vendor-named", to: "+12025550177", when }));
  });
  refused.add("/call/vendor-named");
  const error = async () => (await (await remove(bot)).json() as { error: string }).error;
  const first = await error();
  expect(first).toContain("+12025550177");
  expect(first).toContain(String(new Date(when).getFullYear()));
  expect(first).toContain("https://dashboard.vapi.ai/calls/vendor-named");
  expect(first).toContain("already cancelled");
  // nothing more was cancelled by the second try
  expect(await error()).not.toContain("already cancelled");
  refused.clear();
  expect((await remove(bot)).status).toBe(200);
}, 60_000);

it("a Delete refused after the calls were cancelled says so", async () => {
  const bot = await makeBot("New Chief fixture"), chief = await makeBot("Old Chief fixture");
  const lead = (id: string) => fetch(`${fixture.info.url}/api/bots/${id}`, { method: "PATCH", headers, body: JSON.stringify({ chiefOfStaff: true, chiefScope: "workspace", settingsScope: "defaults" }) });
  const list = await (await fetch(fixture.info.url + "/api/bots", { headers })).json() as { bots: { id: string; chiefScope?: string }[] };
  let from = list.bots.find(entry => entry.chiefScope === "workspace")?.id;
  if (!from) { expect((await lead(chief)).status).toBe(200); from = chief; }
  scheduled("vendor-chief");
  withStore(store => store.put(row("call_chief", bot, { vendorId: "vendor-chief", when: later() })));
  // the bot is made Chief while the vendor is still answering the cancel
  let moved: number | undefined;
  beforeReply = async ({ method, path }) => {
    if (method !== "DELETE" || path !== "/call/vendor-chief") return;
    const { fence } = await (await fetch(`${fixture.info.url}/api/chief-transfer/preview?from=${from}&to=${bot}`, { headers })).json() as { fence: unknown };
    moved = (await fetch(fixture.info.url + "/api/chief-transfer", { method: "POST", headers, body: JSON.stringify({ fence, move: [] }) })).status;
  };
  const answer = await remove(bot).finally(() => { beforeReply = undefined; });
  expect(moved).toBe(200);
  expect(answer.status).toBe(409);
  const { code, error } = await answer.json() as { code: string; error: string };
  expect(code).toBe("chief-transfer-required");
  expect(error).toBe("Choose a new Chief first. One planned phone call of this bot was already cancelled.");
  expect(await botIds()).toContain(bot);
}, 60_000);

it("a call in a window with more calls than one page holds is still found and over", async () => {
  const bot = await makeBot("Full page fixture");
  const createdAt = Date.now() - HOUR;
  const held = [...vendor.calls]; vendor.calls.clear();
  for (let i = 0; i < 100; i++) vendor.calls.set(`vendor-near-${i}`, { id: `vendor-near-${i}`, status: "ended", createdAt: new Date(createdAt + 60_000 + i * 1000).toISOString() });
  vendor.calls.set("vendor-crowded", { id: "vendor-crowded", name: "call_crowded", status: "scheduled", createdAt: new Date(createdAt).toISOString() });
  withStore(store => store.put(row("call_crowded", bot, { status: "uncertain", createdAt, when: later() })));
  expect((await remove(bot)).status).toBe(200);
  expect(vendor.calls.get("vendor-crowded")?.status).toBe("ended");
  for (const [id, call] of held) vendor.calls.set(id, call);
}, 60_000);

it("a call beyond the vendor's first page is still found and over", async () => {
  const bot = await makeBot("Busy account fixture");
  const createdAt = Date.now() - HOUR;
  // the vendor lists newest first: 100 newer calls fill the page an unfiltered read returns
  const held = [...vendor.calls]; vendor.calls.clear();
  for (let i = 0; i < 100; i++) scheduled(`vendor-newer-${i}`);
  vendor.calls.set("vendor-early", { id: "vendor-early", name: "call_early", status: "scheduled", createdAt: new Date(createdAt).toISOString() });
  withStore(store => store.put(row("call_early", bot, { status: "uncertain", createdAt, when: later() })));
  expect((await remove(bot)).status).toBe(200);
  expect(vendor.calls.get("vendor-early")?.status).toBe("ended");
  for (const [id, call] of held) vendor.calls.set(id, call);
}, 60_000);

/** A server whose call history cannot be read until `mend` takes the damaged file away, with one bot on it. */
async function unreadHistory() {
  const own = await launchVerificationServer(process.env, undefined, {
    instrumentationSource: `
      process.env[${JSON.stringify(PHONE_SECRETS_ENV)}] = ${JSON.stringify(JSON.stringify({ key: "fixture", origin: PHONE_KEY_ORIGIN }))};
      const fs = await import("node:fs"), path = await import("node:path");
      fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, "phone-calls.db"), "not a database ".repeat(400));
    `,
  });
  try {
    const { secret } = await (await fetch(own.info.url + "/api/desktop-secret")).json() as { secret: string };
    const as = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret, "content-type": "application/json" };
    const made = await fetch(own.info.url + "/api/bots", { method: "POST", headers: as, body: JSON.stringify({ name: "Unread history fixture", modelSelection: { instanceId: "verification", model: "fixture" } }) });
    const { bot } = await made.json() as { bot: { id: string } };
    return { own,
      go: () => fetch(`${own.info.url}/api/bots/${bot.id}`, { method: "DELETE", headers: as }),
      archive: (hidden: boolean) => fetch(`${own.info.url}/api/bots/${bot.id}`, { method: "PATCH", headers: as, body: JSON.stringify({ hidden }) }),
      mend: () => { for (const end of ["", "-wal", "-shm"]) rmSync(join(own.info.dataDir, `phone-calls.db${end}`), { force: true }); } };
  } catch (error) { await own.close(); throw error; }
}

it("Delete opens a mended call history again by itself, without a restart and without Archive", async () => {
  const { own, go, mend } = await unreadHistory();
  try {
    const first = await go();
    expect(first.status).toBe(409);
    expect((await first.json() as { error: string }).error).toContain("call history");
    mend();
    expect((await go()).status).toBe(200);
  } finally { await own.close(); }
}, 120_000);

it("a call history that opens again lets the bot go without a restart", async () => {
  const { own, go, archive, mend } = await unreadHistory();
  try {
    const first = await go();
    expect(first.status).toBe(409);
    const kept = await archive(true);
    expect(kept.status).toBe(409);
    // both name the file and what to do next
    for (const [answer, outcome] of [[first, "nothing was deleted"], [kept, "this bot was not archived"]] as const) {
      const { error } = await answer.json() as { error: string };
      for (const part of ["call history", "phone-calls.db", outcome, "Restart Murage and try again", "restore a backup"]) expect(error).toContain(part);
    }
    mend();
    // Archive opens it again too, without a restart
    expect((await archive(true)).status).toBe(200);
    expect((await go()).status).toBe(200);
  } finally { await own.close(); }
}, 120_000);
