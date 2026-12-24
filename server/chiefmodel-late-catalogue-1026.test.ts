// q1026-chiefmodel: a Fuigo catalogue that forms after the key-save ladder (0, 2, 6, 15 s) still gives the empty Chief a model, with no
// setup read in between, and never moves a model the owner chose. Real ProviderRegistry (its catalogue refresh and reload are the
// triggers), real Store, real engine pass; only the Fuigo engine itself is a fake whose catalogue lands when the test says so.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flushCoalesced } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelCatalog } from "./contracts.ts";
import { closeDatabase, database } from "./database.ts";
import { REPICK_LADDER_MS, createEngineRepick } from "./engine-repick.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { Store, type BotRecord } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); database(); });
afterEach(() => { flushCoalesced(); });

const EMPTY = { instanceId: "", model: "" };
const FORMED: ModelCatalog = { default: "login/m1", options: [{ id: "login/m1", label: "M1" }, { id: "login/m2", label: "M2" }] };

/** A desktop after a key save: Fuigo is configured, its catalogue is empty until `form()`; the clock moves only with the ladder's sleeps. */
async function desktop(options: { followCatalog?: boolean; fuigoAtBoot?: boolean } = {}) {
  let clock = 1000;
  const fuigoDriver = makeFakeDriver({ kind: "fuigoAgent" });
  const claudeDriver = makeFakeDriver({ kind: "claudeAgent" });
  const registry = new ProviderRegistry([fuigoDriver.driver, claudeDriver.driver], () => clock);
  const configs = { claude: { driver: "claudeAgent" }, ...(options.fuigoAtBoot === false ? {} : { fuigo: { driver: "fuigoAgent" } }) };
  await registry.load(configs);
  // Flux answers once `landed` is set; the catalogue changes only inside a refresh, as Fuigo's resolveModels does (acp/core.ts refreshModels).
  let formed = false, landed = false;
  const empty: ModelCatalog = { default: "", options: [] };
  const catalogue = () => formed ? FORMED : empty;
  const fuigo = registry.get("fuigo");
  if (fuigo) Object.defineProperty(fuigo, "models", { get: catalogue, configurable: true });
  if (fuigo) Object.assign(fuigo, { refreshModels: async () => { if (landed) formed = true; } });
  const store = new Store(() => EMPTY);
  let scans = 0;
  const repick = createEngineRepick({
    store, registry, describe: o => { scans++; return registry.describe(o); }, log: () => {},
    ladder: REPICK_LADDER_MS, sleep: async ms => { clock += ms; },
    ...(options.followCatalog === undefined ? {} : { followCatalog: options.followCatalog }),
  });
  const chief = store.createBot({ name: "Chief", modelSelection: EMPTY }, { seedMessages: false, engineAutoPicked: true });
  const onDisk = (id: string) => (JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8")) as BotRecord[]).find(bot => bot.id === id)!;
  return {
    registry, store, repick, chief, onDisk, fuigoDriver,
    scans: () => scans,
    /** The owner saved the key: the pass runs its whole ladder and the catalogue is still empty at 15 s. */
    async keySavedLadderEnds() {
      await repick.request("key");
      await repick.idle();
      expect(clock - 1000).toBe(15000);
      expect(store.bot(chief.id)!.modelSelection).toEqual(EMPTY);
    },
    /** 20 s after the save the catalogue forms and the minute poll's due refresh reads it (server/index.ts modelCatalogRefresh). */
    async catalogueFormsAt20s() {
      clock = 1000 + 20000;
      landed = true;
      await registry.refreshModelCatalogs();
      await repick.idle();
    },
    async dispose() { await repick.idle(); await registry.disposeAll(); },
  };
}

describe("a Fuigo catalogue that forms after the key-save ladder (q1026-chiefmodel)", () => {
  it("key saved, catalogue arrives 20 s later: the empty Chief gets Fuigo's model with no setup read", async () => {
    const d = await desktop();
    await d.keySavedLadderEnds();
    await d.catalogueFormsAt20s();
    expect(d.store.bot(d.chief.id)!.modelSelection).toEqual({ instanceId: "fuigo", model: "login/m1" });
    expect(d.onDisk(d.chief.id).modelSelection).toEqual({ instanceId: "fuigo", model: "login/m1" });
    // Murage still owns the choice: the mark stays, so a later owner pick is what ends it.
    expect(d.store.bot(d.chief.id)!.engineAutoPicked).toBe(true);
    await d.dispose();
  });

  it("Fuigo itself registered 20 s after the key save (an engine reload): the empty Chief gets its model", async () => {
    const d = await desktop({ fuigoAtBoot: false });
    await d.keySavedLadderEnds();
    await d.registry.reload(new Set(["fuigo"]), { claude: { driver: "claudeAgent" }, fuigo: { driver: "fuigoAgent" } });
    await d.repick.idle();
    expect(d.store.bot(d.chief.id)!.modelSelection).toEqual({ instanceId: "fuigo", model: "fuigoAgent-1" });
    await d.dispose();
  });

  it("an owner-chosen model is never changed when the catalogue forms, on the Chief or on another bot", async () => {
    const d = await desktop();
    await d.keySavedLadderEnds();
    // The owner picks Claude for the Chief while it waits, and has an unmarked bot they left empty on purpose.
    d.store.patchBot(d.chief.id, { modelSelection: { instanceId: "claude", model: "claudeAgent-1" } });
    const own = d.store.createBot({ name: "Own", modelSelection: EMPTY }, { seedMessages: false });
    // A second marked bot keeps a pass worth starting, so the owner's two bots are really read by a pass.
    const marked = d.store.createBot({ name: "Helper", modelSelection: EMPTY }, { seedMessages: false, engineAutoPicked: true });
    const scansBefore = d.scans();
    await d.catalogueFormsAt20s();
    expect(d.scans()).toBeGreaterThan(scansBefore);
    expect(d.store.bot(marked.id)!.modelSelection).toEqual({ instanceId: "fuigo", model: "login/m1" });
    expect(d.store.bot(d.chief.id)!.modelSelection).toEqual({ instanceId: "claude", model: "claudeAgent-1" });
    expect(d.onDisk(d.chief.id).modelSelection).toEqual({ instanceId: "claude", model: "claudeAgent-1" });
    expect(d.store.bot(own.id)!.modelSelection).toEqual(EMPTY);
    await d.dispose();
  });

  it("idempotent and no loop: a refresh that changes nothing and a refresh with nobody waiting start no pass", async () => {
    const d = await desktop();
    await d.keySavedLadderEnds();
    await d.catalogueFormsAt20s();
    expect(d.store.bot(d.chief.id)!.modelSelection).toEqual({ instanceId: "fuigo", model: "login/m1" });
    const settled = d.scans();
    // the same catalogue read again (a manual refresh, the picker opening) and an engine reload: nobody waits, so no scan
    await d.registry.refreshModelCatalogs(false);
    await d.registry.reload(new Set(["claude"]), { claude: { driver: "claudeAgent" }, fuigo: { driver: "fuigoAgent" } });
    await d.repick.idle();
    expect(d.scans()).toBe(settled);
    expect(d.store.bot(d.chief.id)!.modelSelection).toEqual({ instanceId: "fuigo", model: "login/m1" });
    expect(d.store.bot(d.chief.id)!.engineRev).toBe(1);
    await d.dispose();
  });

  it("a Cloud home (followCatalog false) starts no pass from a catalogue change", async () => {
    const d = await desktop({ followCatalog: false });
    await d.keySavedLadderEnds();
    const before = d.scans();
    await d.catalogueFormsAt20s();
    expect(d.scans()).toBe(before);
    expect(d.store.bot(d.chief.id)!.modelSelection).toEqual(EMPTY);
    await d.dispose();
  });
});
