// H67 "Meet Concierge" design rows W3, W5, W8 and W13 (and W13's push check) (_small/DESIGN-CONCIERGE-OFFER-1026.md section 8). Entry points: a booted
// server and its restarts; the offer is reached only by boot or GET /api/owner-prefs/today-view and answered only by
// POST /api/concierge-offer. This file imports nothing from the offer itself, so a build without it fails at the rows.
// Owners: this file = q1026-features; the first-run routes it drives = q1026-small-firstrun.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { SETUP_STEPS, emptySetupState } from "../shared/setup.ts";
import { openSse } from "./testing/sse.ts";

const PROOF = "ab".repeat(32);
const desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": PROOF, "content-type": "application/json" };
type Fixture = Awaited<ReturnType<typeof launchVerificationServer>>;

/** At boot, while the file fixture-chief-fill is in the data folder, the server's own store appends 1000 lines to the
 *  Chief's thread (after the boot look at the offer) and removes the file: a long Chief thread made by the real writer. */
const chiefFill = `
  const { registerHooks } = await import("node:module");
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/server/index.ts")) return loaded;
    return { ...loaded, source: String(loaded.source) + \`
;{
  const fill = (await import("node:path")).join(process.env.MURAGE_DATA_DIR, "fixture-chief-fill");
  const fs = await import("node:fs");
  const chief = fs.existsSync(fill) ? dayWatchDeps.chief() : null;
  if (chief) {
    for (let i = 0; i < 1000; i++) store.appendMessage(chief.threadId, murageLine({ role: "bot", kind: "text", text: "Fixture line " + i }));
    fs.rmSync(fill);
  }
}
\` };
  } });
`;
/** While the file fixture-library-unreadable is in the data folder, reading the shipped Concierge package fails as an
 *  unreadable file does (EACCES), at the library's own read; the shared library tree itself is never touched. */
const unreadableLibrary = String.raw`
  const { registerHooks } = await import("node:module");
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/server/team-library.ts")) return loaded;
    const anchor = 'const raw = readFileSync(file, "utf8");';
    const source = String(loaded.source);
    if (!source.includes(anchor)) throw new Error("Library read seam moved");
    const fail = 'if (/[\\\\/]concierge[.](json|md)$/.test(file) && existsSync(join(process.env.MURAGE_DATA_DIR, "fixture-library-unreadable"))) throw Object.assign(new Error("EACCES: permission denied, open " + file), { code: "EACCES" }); ';
    return { ...loaded, source: source.replace(anchor, fail + anchor) };
  } });
`;

async function boot(seedFiles?: Record<string, string>, instrumentation = ""): Promise<Fixture> {
  return launchVerificationServer(process.env, undefined, { seedFiles, instrumentationSource: `process.env.MURAGE_DEV_DESKTOP_SECRET = ${JSON.stringify(PROOF)};\n${instrumentation}` });
}
async function api(fixture: Fixture, method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: desktop, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> };
}
async function bots(fixture: Fixture): Promise<Array<Record<string, any>>> {
  const listed = await api(fixture, "GET", "/api/bots");
  expect(listed.status).toBe(200);
  return listed.body.bots as Array<Record<string, any>>;
}
async function chiefThread(fixture: Fixture): Promise<string> {
  const chief = (await bots(fixture)).find(bot => bot.chiefOfStaff === true);
  expect(chief?.threadId, "setup: the Chief is seated").toBeTruthy();
  return chief!.threadId as string;
}
/** C: every offer card in the Chief's whole thread, walked page by page from the newest (not only the bot list's window). */
async function cards(fixture: Fixture): Promise<Array<Record<string, any>>> {
  const threadId = await chiefThread(fixture);
  const found: Array<Record<string, any>> = [];
  let before: string | undefined;
  for (let pages = 0; pages < 100; pages++) {
    const page = await api(fixture, "GET", `/api/threads/${threadId}/messages?limit=200${before ? `&before=${before}` : ""}`);
    expect(page.status).toBe(200);
    const messages = (page.body.messages ?? []) as Array<Record<string, any>>;
    found.push(...messages.filter(message => message.card?.conciergeOffer !== undefined));
    if (!messages.length || page.body.hasMore === false) return found;
    before = messages[0]!.id as string;
  }
  throw new Error("setup: the Chief thread did not end within 100 pages");
}
async function chiefLines(fixture: Fixture): Promise<number> {
  const threadId = await chiefThread(fixture);
  let count = 0;
  let before: string | undefined;
  for (let pages = 0; pages < 100; pages++) {
    const page = await api(fixture, "GET", `/api/threads/${threadId}/messages?limit=200${before ? `&before=${before}` : ""}`);
    const messages = (page.body.messages ?? []) as Array<Record<string, any>>;
    count += messages.length;
    if (!messages.length || page.body.hasMore === false) return count;
    before = messages[0]!.id as string;
  }
  return count;
}
/** B: bots from the Concierge package. */
async function concierges(fixture: Fixture): Promise<number> {
  return (await bots(fixture)).filter(bot => !bot.hidden && bot.installedPackage?.id === "concierge").length;
}
/** R: the record in owner-prefs.json. */
function record(fixture: Fixture): unknown {
  try { return JSON.parse(readFileSync(join(fixture.info.dataDir, "owner-prefs.json"), "utf8")).conciergeOffer; } catch { return undefined; }
}
const todayRead = async (fixture: Fixture) => expect((await api(fixture, "GET", "/api/owner-prefs/today-view")).status).toBe(200);
async function finishFirstRun(fixture: Fixture): Promise<void> {
  expect((await api(fixture, "GET", "/api/setup")).status).toBe(200);
  for (const step of SETUP_STEPS) await api(fixture, "POST", "/api/setup/skip", { step });
  expect((await api(fixture, "POST", "/api/setup/backup", { choice: "off" })).status).toBe(200);
  expect((await api(fixture, "GET", "/api/setup")).body.complete, "setup: the first run must be finished before the rows run").toBe(true);
}

describe("H67 W3 restart", () => {
  let fixture: Fixture;
  beforeAll(async () => { fixture = await boot(undefined, chiefFill); await finishFirstRun(fixture); await todayRead(fixture); }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("W3 restart twice, a Today read each time: one open card, record open", async () => {
    for (let restart = 1; restart <= 2; restart++) {
      await fixture.restart();
      await todayRead(fixture);
      const offer = await cards(fixture);
      expect(offer.map(card => card.card.conciergeOffer), `after restart ${restart}`).toEqual([{ phase: "open" }]);
      expect(record(fixture), `after restart ${restart}`).toBe("open");
    }
  }, 180_000);

  it("W3 again with 1000 other lines in the Chief's thread: still one open card, record open", async () => {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(fixture.info.dataDir, "fixture-chief-fill"), "fill");
    await fixture.restart();
    expect(await chiefLines(fixture), "setup: the Chief's thread holds the 1000 extra lines").toBeGreaterThanOrEqual(1000);
    for (let restart = 1; restart <= 2; restart++) {
      if (restart === 2) await fixture.restart();
      await todayRead(fixture);
      expect((await cards(fixture)).map(card => card.card.conciergeOffer), `long thread, read ${restart}`).toEqual([{ phase: "open" }]);
      expect(record(fixture)).toBe("open");
    }
  }, 300_000);
});

describe("H67 W5 an update in the middle of a first run", () => {
  let fixture: Fixture;
  beforeAll(async () => {
    // The data folder an earlier build leaves with two of the five steps done: setup.json exists at this build's first boot.
    const state = emptySetupState(Date.now() - 3_600_000);
    for (const step of SETUP_STEPS.slice(0, 2)) state.steps[step] = { done: true, skipped: false, at: Date.now() - 3_600_000 };
    fixture = await boot({ "setup.json": JSON.stringify(state) });
  }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("W5 the owner finishes setup on this build: no card, no record, no Concierge, also after a restart", async () => {
    expect((await api(fixture, "GET", "/api/setup")).body.complete, "setup: the first run is not finished at the update").toBe(false);
    await finishFirstRun(fixture);
    await todayRead(fixture);
    expect(await cards(fixture)).toEqual([]);
    expect(record(fixture)).toBeUndefined();
    await fixture.restart();
    await todayRead(fixture);
    expect(await cards(fixture), "after a restart").toEqual([]);
    expect(await concierges(fixture)).toBe(0);
  }, 180_000);
});

describe("H67 W13 not an approval", () => {
  let fixture: Fixture;
  beforeAll(async () => { fixture = await boot(); await finishFirstRun(fixture); await todayRead(fixture); }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("W13 the open card is in neither the Approvals list, the Decisions list nor Approve all", async () => {
    expect(record(fixture), "setup: the offer is open (W1)").toBe("open");
    // An Inbox row links its message; an Approve all entry names its requestId (and carries its card).
    const isOffer = (row: any) => [row?.link?.messageId, row?.messageId, row?.requestId].includes("concierge-offer") || row?.card?.conciergeOffer !== undefined;
    // The Inbox projection follows a new card a moment later: read for a while, and it must never list the offer.
    const deadline = Date.now() + 3_000;
    do {
      for (const view of ["approvals", "decisions"]) {
        const inbox = await api(fixture, "GET", `/api/inbox?${new URLSearchParams({ view, query: "", pageSize: "100" })}`);
        expect(inbox.status).toBe(200);
        expect((inbox.body.items ?? []).filter(isOffer), `Inbox ${view}`).toEqual([]);
      }
      const preview = await api(fixture, "POST", "/api/inbox/approve-all/preview", {});
      expect(preview.status).toBe(200);
      expect([...(preview.body.eligible ?? []), ...(preview.body.excluded ?? [])].filter(isOffer), "Approve all").toEqual([]);
      await new Promise(resolve => setTimeout(resolve, 250));
    } while (Date.now() < deadline);
    expect((await cards(fixture)).map(card => card.card.conciergeOffer), "the card itself is in the Chief's thread, open").toEqual([{ phase: "open" }]);
  }, 60_000);
});

describe("H67 W13 no push is queued", () => {
  let fixture: Fixture;
  beforeAll(async () => { fixture = await boot(); await finishFirstRun(fixture); }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("W13 the offer raises no notification: nothing for the desktop banner and so nothing for the phone push queue", async () => {
    // notify() is the one door to both: it broadcasts the notify frame, then hands the same notification to the push outbox.
    const stream = await openSse(`${fixture.info.url}/api/events`, desktop);
    try {
      await todayRead(fixture);
      expect((await cards(fixture)).map(card => card.card.conciergeOffer), "setup: the offer is open (W1)").toEqual([{ phase: "open" }]);
      const chief = (await bots(fixture)).find(bot => bot.chiefOfStaff === true)!;
      // notify() broadcasts at once, in the same call that writes the card; two seconds is ample for the frame to arrive
      await new Promise(resolve => setTimeout(resolve, 2_000));
      const raised = stream.frames.filter(frame => frame.kind === "notify" && (frame.notification?.messageId === "concierge-offer" || frame.notification?.botId === chief.id));
      expect(raised.map(frame => ({ kind: frame.notification?.kind, messageId: frame.notification?.messageId })), "notifications for the offer").toEqual([]);
    } finally { stream.close(); }
  }, 60_000);
});

describe("H67 W8 the add fails", () => {
  let fixture: Fixture;
  beforeAll(async () => { fixture = await boot(undefined, unreadableLibrary); await finishFirstRun(fixture); await todayRead(fixture); }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("W8 the shipped package cannot be read: an error, no Concierge, no stray bot, record and card still open; repaired, Add makes one", async () => {
    const { rmSync, writeFileSync } = await import("node:fs");
    expect((await cards(fixture)).map(card => card.card.conciergeOffer)).toEqual([{ phase: "open" }]);
    const before = (await bots(fixture)).map(bot => bot.id).sort();
    const flag = join(fixture.info.dataDir, "fixture-library-unreadable");
    writeFileSync(flag, "unreadable");
    const failed = await api(fixture, "POST", "/api/concierge-offer", { choice: "add" });
    expect(failed).toEqual({ status: 500, body: { error: "Couldn't add Concierge." } });
    expect((await bots(fixture)).map(bot => bot.id).sort(), "no stray bot").toEqual(before);
    expect(record(fixture)).toBe("open");
    expect((await cards(fixture)).map(card => card.card.conciergeOffer), "the card is still open to try again").toEqual([{ phase: "open" }]);
    rmSync(flag);
    const added = await api(fixture, "POST", "/api/concierge-offer", { choice: "add" });
    expect(added).toEqual({ status: 200, body: { phase: "added" } });
    expect(await concierges(fixture)).toBe(1);
  }, 120_000);
});
