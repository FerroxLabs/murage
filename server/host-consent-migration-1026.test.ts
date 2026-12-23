// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MAIN-RULING n4:13486 B (owner: q1026-browser-rung3 build seat; ruling = MAIN): Auto reaches this computer on Windows and Linux as on
// macOS, behind the same one-time card. Before 1.0.26 Auto never reached it there, so no owner on those platforms saw the Auto-mode
// warning or the card, yet the store's grandfathering wrote hostComputerConsent "allowed" for every Auto bot with Auto mode on. On a
// real boot of a legacy store fixture that "allowed" goes back to "ask" once per record, so the bot's first touch shows the card.
// Each behaviour is its own test, so the base run reaches every assertion. RED on base db10be67cc (no migration) at
// "R3M persisted allowed -> ask" and "R3M grandfathered -> ask".
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { Store, type BotRecord } from "./store.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const BOTS = join(DATA_DIR, "bots.json");
/** Only Windows and Linux are migrated; a Mac's answers were real (the warning or the card). */
const MIGRATES = process.platform === "linux" || process.platform === "win32";

/** What a pre-1.0.26 build wrote: no marker; each bot edited into its legacy shape, then a real boot of the store. */
function bootLegacy(edit: Record<string, (record: BotRecord & Record<string, unknown>) => void>) {
  const store = new Store(selection);
  const ids = Object.fromEntries(Object.keys(edit).map(name => [name, store.createBot({ name }, { seedMessages: false }).id]));
  const legacy = JSON.parse(readFileSync(BOTS, "utf8")) as Array<BotRecord & Record<string, unknown>>;
  for (const record of legacy) {
    const name = Object.keys(ids).find(key => ids[key] === record.id);
    if (!name) continue;
    delete record.hostConsentMigrated;
    edit[name]!(record);
  }
  writeFileSync(BOTS, JSON.stringify(legacy));
  const reloaded = new Store(selection);
  return { ids, reloaded, persisted: () => JSON.parse(readFileSync(BOTS, "utf8")) as Array<Record<string, unknown>> };
}

it.runIf(MIGRATES)("R3M boot: a legacy Auto bot whose grandfathered 'allowed' was already saved -> ask, saved", () => {
  const { ids, reloaded, persisted } = bootLegacy({ Auto: r => { delete r.computer; r.autoApprove = true; r.hostComputerConsent = "allowed"; } });
  expect(reloaded.bot(ids.Auto!)?.hostComputerConsent, "R3M persisted allowed -> ask").toBe("ask");
  expect(persisted().find(r => r.id === ids.Auto)).toMatchObject({ hostComputerConsent: "ask", hostConsentMigrated: true });
});

it.runIf(MIGRATES)("R3M boot: a legacy Auto bot never evaluated (Auto mode on) is grandfathered and still asked", () => {
  const { ids, reloaded } = bootLegacy({ Fresh: r => { delete r.computer; r.autoApprove = true; delete r.hostComputerConsent; } });
  expect(reloaded.bot(ids.Fresh!)?.hostComputerConsent, "R3M grandfathered -> ask").toBe("ask");
});

// GUARD (GREEN on base by nature): a "declined" stays declined; a bot born in this build keeps a real card answer; the migration runs
// once, so an "allowed" answered after it survives the next boot.
it.runIf(MIGRATES)("R3M boot GUARD: declined stays, a born-migrated answer stays, and the second boot keeps a later Allow", () => {
  const { ids, reloaded } = bootLegacy({
    Declined: r => { delete r.computer; r.hostComputerConsent = "declined"; },
    Born: r => { delete r.computer; r.hostComputerConsent = "allowed"; r.hostConsentMigrated = true; },
    Later: r => { delete r.computer; r.autoApprove = true; r.hostComputerConsent = "allowed"; },
  });
  expect(reloaded.bot(ids.Declined!)?.hostComputerConsent, "R3M declined stays").toBe("declined");
  expect(reloaded.bot(ids.Born!)?.hostComputerConsent, "R3M born-migrated keeps allowed").toBe("allowed");
  reloaded.patchBot(ids.Later!, { hostComputerConsent: "allowed" });
  const again = new Store(selection);
  expect(again.bot(ids.Later!)?.hostComputerConsent, "R3M second boot keeps a later Allow").toBe("allowed");
});
