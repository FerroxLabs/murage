// H67 "Meet Concierge" (_small/DESIGN-CONCIERGE-OFFER-1026.md section 8). Entry points: a booted server, the offer reached
// only by boot or GET /api/owner-prefs/today-view, answered only by POST /api/concierge-offer.
// Owners: server/concierge-offer.ts + this file = q1026-features; the first-run readers it reuses = q1026-small-firstrun.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { SETUP_STEPS, emptySetupState } from "../shared/setup.ts";
import { writeBotPackageArchive } from "./bot-package-archive.ts";
import { createBotPackageEntry } from "./bot-package-manifest.ts";
import { answerConciergeOffer, libraryConciergeAdd, type ConciergeOfferDeps, type ConciergeOfferRecord } from "./concierge-offer.ts";

const PROOF = "ab".repeat(32);
const desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": PROOF, "content-type": "application/json" };
type Fixture = Awaited<ReturnType<typeof launchVerificationServer>>;

async function boot(seedFiles?: Record<string, string>, instrumentation = ""): Promise<Fixture> {
  return launchVerificationServer(process.env, undefined, { seedFiles, instrumentationSource: `process.env.MURAGE_DEV_DESKTOP_SECRET = ${JSON.stringify(PROOF)};\n${instrumentation}` });
}
/** Holds a package import right after its archive is read (past its look at the team, before its commit) while the file
 *  fixture-import-hold exists in the data folder; writes fixture-import-hold.hit when it gets there. */
const importHold = `
  const { existsSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = process.env.MURAGE_DATA_DIR;
  globalThis[Symbol.for("murage.fixture.importHold")] = () => new Promise(resolve => {
    if (!existsSync(join(root, "fixture-import-hold"))) return resolve();
    writeFileSync(join(root, "fixture-import-hold.hit"), "held");
    const timer = setInterval(() => { if (!existsSync(join(root, "fixture-import-hold"))) { clearInterval(timer); resolve(); } }, 20);
  });
  const { registerHooks } = await import("node:module");
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/server/bot-package-import.ts")) return loaded;
    const anchor = "const intake = await load();";
    const source = String(loaded.source);
    if (!source.includes(anchor)) throw new Error("Package import hold seam moved");
    return { ...loaded, source: source.replace(anchor, anchor + ' await globalThis[Symbol.for("murage.fixture.importHold")]();') };
  } });
`;

async function api(fixture: Fixture, method: string, path: string, body?: unknown, headers: Record<string, string> = desktop) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> };
}

async function bots(fixture: Fixture): Promise<Array<Record<string, any>>> {
  const listed = await api(fixture, "GET", "/api/bots");
  expect(listed.status).toBe(200);
  return listed.body.bots as Array<Record<string, any>>;
}
/** C: the offer cards in the Chief's thread. */
async function cards(fixture: Fixture): Promise<Array<Record<string, any>>> {
  const chief = (await bots(fixture)).find(bot => bot.chiefOfStaff === true);
  return ((chief?.messages ?? []) as Array<Record<string, any>>).filter(message => message.id === "concierge-offer");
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
  for (const step of SETUP_STEPS) expect((await api(fixture, "POST", "/api/setup/skip", { step })).status).toBe(200);
  expect((await api(fixture, "POST", "/api/setup/backup", { choice: "off" })).status).toBe(200);
  expect((await api(fixture, "GET", "/api/setup")).body.complete, "setup: the first run must be finished before the rows run").toBe(true);
}

describe("H67 a new install", () => {
  let fixture: Fixture;
  beforeAll(async () => { fixture = await boot(); }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("W2 first run not finished: no card at any step, nor while the first backup choice is still open", async () => {
    expect((await api(fixture, "GET", "/api/setup")).status).toBe(200);
    expect((await bots(fixture)).some(bot => bot.chiefOfStaff === true), "setup: opening setup seats the Chief").toBe(true);
    for (const step of SETUP_STEPS) {
      await todayRead(fixture);
      expect(await cards(fixture), `before step ${step}`).toHaveLength(0);
      expect((await api(fixture, "POST", "/api/setup/skip", { step })).status).toBe(200);
    }
    // Every step past: the card follows the server's own answer. (This fixture never owes a first backup, so the
    // "backup still pending" state is not reachable here; open in SELFCHECK.)
    const complete = (await api(fixture, "GET", "/api/setup")).body.complete === true;
    await todayRead(fixture);
    expect(await cards(fixture), "every step past: a card only when setup itself says complete").toHaveLength(complete ? 1 : 0);
  });

  it("W1 first run just finished: one open card, record open, no Concierge yet", async () => {
    await finishFirstRun(fixture);
    await todayRead(fixture);
    const offer = await cards(fixture);
    expect(offer).toHaveLength(1);
    expect(offer[0].card).toMatchObject({ title: "Meet Concierge", answered: "offer", conciergeOffer: { phase: "open" } });
    expect(offer[0].card.requestId).toBeUndefined();
    expect(record(fixture)).toBe("open");
    expect(await concierges(fixture)).toBe(0);
  });

  it("W3 read again 5 times: still one card", async () => {
    for (let i = 0; i < 5; i++) await todayRead(fixture);
    expect(await cards(fixture)).toHaveLength(1);
  });

  it("W12 a phone surface cannot answer: nothing added", async () => {
    const phone = await api(fixture, "POST", "/api/concierge-offer", { choice: "add" }, { "content-type": "application/json" });
    expect(phone.status).toBe(404);
    expect(await concierges(fixture)).toBe(0);
    expect(record(fixture)).toBe("open");
  });

  it("W6+W7 Add, pressed twice at once: one Concierge, record added, card added", async () => {
    const [a, b] = await Promise.all([
      api(fixture, "POST", "/api/concierge-offer", { choice: "add" }),
      api(fixture, "POST", "/api/concierge-offer", { choice: "add" }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.body.phase, b.body.phase]).toEqual(["added", "added"]);
    expect(await concierges(fixture)).toBe(1);
    expect(record(fixture)).toBe("added");
    expect((await cards(fixture))[0].card.conciergeOffer).toEqual({ phase: "added" });
  });
});

describe("H67 Not now is final", () => {
  let fixture: Fixture;
  beforeAll(async () => { fixture = await boot(); await finishFirstRun(fixture); }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("W9 Not now: card declined, record declined, no Concierge, a later Add changes nothing", async () => {
    await todayRead(fixture);
    expect(await cards(fixture)).toHaveLength(1);
    const answer = await api(fixture, "POST", "/api/concierge-offer", { choice: "not-now" });
    expect(answer.status).toBe(200);
    expect(answer.body.phase).toBe("declined");
    await todayRead(fixture);
    expect(record(fixture)).toBe("declined");
    expect((await cards(fixture)).map(card => card.card.conciergeOffer)).toEqual([{ phase: "declined" }]);
    expect((await api(fixture, "POST", "/api/concierge-offer", { choice: "add" })).body.phase).toBe("declined");
    expect(await concierges(fixture)).toBe(0);
  });
});

describe("H67 an install from before this build", () => {
  let fixture: Fixture;
  beforeAll(async () => {
    const state = emptySetupState(Date.now() - 86_400_000);
    for (const step of SETUP_STEPS) state.steps[step] = { done: false, skipped: true, at: Date.now() - 86_400_000 };
    fixture = await boot({ "setup.json": JSON.stringify(state) });
  }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("W4 setup finished before the update: no card, no record, no Concierge", async () => {
    await api(fixture, "POST", "/api/setup/backup", { choice: "off" });
    expect((await api(fixture, "GET", "/api/setup")).body.complete, "setup: finished before this build").toBe(true);
    await todayRead(fixture);
    expect(await cards(fixture)).toHaveLength(0);
    expect(record(fixture)).toBeUndefined();
    expect(await concierges(fixture)).toBe(0);
  });

  it("W4 control: the same Today read on a new install does offer (the guard above is not vacuous)", async () => {
    const fresh = await boot();
    try {
      await finishFirstRun(fresh);
      await todayRead(fresh);
      expect(await cards(fresh)).toHaveLength(1);
    } finally { await fresh.close(); }
  }, 180_000);
});

/** The Library's own add, as NewFromTemplateDialog does it: read the package, then POST /api/teams/import?mode=add. */
async function libraryAdd(fixture: Fixture) {
  const doc = await api(fixture, "GET", "/api/team-library/teams/concierge");
  expect(doc.status).toBe(200);
  return api(fixture, "POST", "/api/teams/import?mode=add", doc.body);
}

describe("H67 Concierge already there", () => {
  let fixture: Fixture;
  beforeAll(async () => { fixture = await boot(); }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("W11 added from the Library before setup finished: no card, record added, still one Concierge", async () => {
    expect((await libraryAdd(fixture)).status).toBe(201);
    expect(await concierges(fixture)).toBe(1);
    await finishFirstRun(fixture);
    await todayRead(fixture);
    expect(await cards(fixture)).toHaveLength(0);
    expect(record(fixture)).toBe("added");
    expect(await concierges(fixture)).toBe(1);
  });
});

describe("H67 Add after a stop mid-add, and alongside the Library (design review H1, H3)", () => {
  let fixture: Fixture;
  beforeAll(async () => { fixture = await boot(); await finishFirstRun(fixture); await todayRead(fixture); }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("H1 a bot left by an add that stopped before it became a Concierge is removed, and one Concierge is made", async () => {
    const model = (await api(fixture, "GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const stray = (await api(fixture, "POST", "/api/bots", { name: "Concierge", modelSelection: { instanceId: "verification", model } })).body.bot;
    expect(stray?.id).toBeTruthy();
    // The disk as a stop after the journal write and the bot's creation leaves it (server/concierge-offer.ts beforeCreate).
    const prefs = join(fixture.info.dataDir, "owner-prefs.json");
    const before = (() => { try { return JSON.parse(readFileSync(prefs, "utf8")); } catch { return {}; } })();
    writeFileSync(prefs, JSON.stringify({ ...before, conciergeOfferBots: [stray.id] }));
    const answer = await api(fixture, "POST", "/api/concierge-offer", { choice: "add" });
    expect(answer.body.phase).toBe("added");
    const after = await bots(fixture);
    expect(after.some(bot => bot.id === stray.id && !bot.hidden), "the half-made bot is gone").toBe(false);
    expect(await concierges(fixture)).toBe(1);
  });
});

describe("H67 the Library adds Concierge while the offer is open (design review H3)", () => {
  let fixture: Fixture;
  beforeAll(async () => { fixture = await boot(); await finishFirstRun(fixture); await todayRead(fixture); }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("H3 Library add first, then Add on the card: one Concierge, the offer is answered as added", async () => {
    expect(record(fixture)).toBe("open");
    expect((await libraryAdd(fixture)).status).toBe(201);
    const answer = await api(fixture, "POST", "/api/concierge-offer", { choice: "add" });
    expect(answer.body.phase).toBe("added");
    expect(await concierges(fixture)).toBe(1);
  });
});

describe("H67 the Library and the card add Concierge at the same time (design review H3, Astra precheck H3)", () => {
  let fixture: Fixture;
  beforeAll(async () => { fixture = await boot(); await finishFirstRun(fixture); await todayRead(fixture); }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("H3b Add on the card, and the Library add pressed while it runs: one Concierge, the Library add is refused with N2", async () => {
    expect(record(fixture)).toBe("open");
    const doc = await api(fixture, "GET", "/api/team-library/teams/concierge");
    expect(doc.status).toBe(200);
    // Both presses before either answers; the Library was pressed while it still showed no Concierge.
    const [card, library] = await Promise.all([
      api(fixture, "POST", "/api/concierge-offer", { choice: "add" }),
      api(fixture, "POST", "/api/teams/import?mode=add", doc.body),
    ]);
    expect(card.body.phase).toBe("added");
    expect(await concierges(fixture), "two presses at once never give two Concierges").toBe(1);
    // Whichever ran first made the one Concierge: the Library (201) or the card (the Library is then refused with N2).
    if (library.status !== 201) expect(library).toEqual({ status: 409, body: { error: "Concierge is on your team." } });
    expect(record(fixture)).toBe("added");
  });

  it("H3c a Library add pressed knowingly after Concierge is there still makes the second copy the Library offers", async () => {
    expect(await concierges(fixture)).toBe(1);
    expect((await libraryAdd(fixture)).status).toBe(201);
    expect(await concierges(fixture)).toBe(2);
  });
});

describe("H67 the order of the two adds (Astra precheck H3: the shared queue, held mid-import so the timing is fixed)", () => {
  it("H3d a Library add asked while the card's Add is importing waits for it, then makes nothing", async () => {
    // The real queue and answer code of server/concierge-offer.ts; only the store behind them is in memory, and the
    // card's import is held open, which the HTTP rows above cannot do.
    let present = false;
    let record: ConciergeOfferRecord | undefined = "open";
    let journal: string[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let importing!: () => void;
    const started = new Promise<void>(resolve => { importing = resolve; });
    const deps: ConciergeOfferDeps = {
      record: () => record, writeRecord: next => { record = next; }, preexisting: () => false, onboardingFinished: () => true,
      conciergePresent: () => present, chief: () => null, postCard: () => undefined, settleCard: () => undefined,
      journal: () => journal, writeJournal: ids => { journal = ids; }, rollback: async () => undefined, isConcierge: () => present,
      addConcierge: async beforeCreate => { beforeCreate("concierge-1"); importing(); await held; present = true; },
    };
    const card = answerConciergeOffer("add", deps);
    await started;
    let libraryMade = 0;
    const library = libraryConciergeAdd(deps, false, async () => { libraryMade += 1; return "made"; }, () => "refused");
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(libraryMade, "the Library add waits while the card's Add is importing").toBe(0);
    release();
    expect(await card).toBe("added");
    expect(await library).toBe("refused");
    expect(libraryMade).toBe(0);
  });
});

/** A team exported under the name "Concierge" gets the package id concierge (server/package-export.ts portableKey). */
async function conciergeArchive(soul: string) {
  const archivePath = join(mkdtempSync(join(tmpdir(), "concierge-archive-")), "exported.zip");
  const payloads = new Map([["bots/helper/SOUL.md", soul]]);
  const manifest = { format: "murage.package.bundle", version: 1,
    definition: { format: "murage.package", version: 1, package: {
      id: "concierge", release: "1.0.0", name: "Concierge", tagline: "An exported team", summary: "Fixture export", category: "Starter",
      author: { name: "Fixture" }, license: "MIT", outcomes: ["A fixture answer"], setupMinutes: 2, requirements: { apps: [], capabilities: [] },
      agents: [{ key: "helper", name: "Exported helper", appearance: { color: "green" } }],
    } }, skills: [], instructions: [{ agent: "helper", path: "bots/helper/SOUL.md" }],
    entries: [...payloads].map(([path, content]) => createBotPackageEntry(path, content)),
  };
  await writeBotPackageArchive(archivePath, { manifest, payloads });
  return { archivePath, selection: { agents: ["helper"], skills: [], routines: [], instructions: ["helper"] } };
}

describe("H67 a package file whose id is concierge, imported while the card's Add runs (Opus r5 site: POST /api/packages/import)", () => {
  let fixture: Fixture;
  beforeAll(async () => { fixture = await boot(undefined, importHold); await finishFirstRun(fixture); await todayRead(fixture); }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("H3e the import pressed before the card's Add finished is refused with N2 at its commit: one Concierge", async () => {
    const { archivePath, selection } = await conciergeArchive("Answer questions about the fixture workspace.");
    const preview = await api(fixture, "POST", "/api/packages/import", { archivePath, selection, action: "preview" });
    expect(preview.status).toBe(200);
    expect(preview.body.scan.blocked).toBe(false);
    expect(await concierges(fixture)).toBe(0);
    // The import is pressed while Concierge is absent and held after its archive read; the card's Add runs to the end.
    const hold = join(fixture.info.dataDir, "fixture-import-hold");
    writeFileSync(hold, "hold");
    const importing = api(fixture, "POST", "/api/packages/import", { archivePath, selection, action: "import", archiveSha256: preview.body.archiveSha256, reviewHash: preview.body.reviewHash, acknowledgeWarnings: true });
    await expect.poll(() => existsSync(`${hold}.hit`), { timeout: 20_000 }).toBe(true);
    const card = await api(fixture, "POST", "/api/concierge-offer", { choice: "add" });
    expect(card.body.phase).toBe("added");
    expect(await concierges(fixture)).toBe(1);
    rmSync(hold);
    const imported = await importing;
    expect(await concierges(fixture), "an import pressed before Concierge arrived never makes a second one").toBe(1);
    expect(imported).toEqual({ status: 409, body: { error: "Concierge is on your team." } });
  });

  it("H3f the same file imported knowingly after Concierge is there still imports (no over-refusal of an exported team)", async () => {
    expect(await concierges(fixture)).toBe(1);
    const { archivePath, selection } = await conciergeArchive("Answer questions about the fixture workspace, again.");
    const preview = await api(fixture, "POST", "/api/packages/import", { archivePath, selection, action: "preview" });
    const imported = await api(fixture, "POST", "/api/packages/import", { archivePath, selection, action: "import", archiveSha256: preview.body.archiveSha256, reviewHash: preview.body.reviewHash, acknowledgeWarnings: true });
    expect(imported.status).toBe(201);
    expect(await concierges(fixture)).toBe(2);
  });
});
