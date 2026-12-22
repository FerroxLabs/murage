// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SWEEP-1210 SC03/SC04 control (FABLE :21219 HIGH-2, ASTRA :21222): the Grok move-in (POST /api/move-in/grok) shares the importer with
// the first-run Hire, but only the Hire joins the Chief's team and takes the owner's new-bot level. A moved-in bot keeps its package
// team (a roster bot's team is its own name) and starts on Ask (bot-package-import.ts); both hire options ride one parameter (index.ts importReviewedContents). Desktop shell over HTTP, the roster fixture of
// move-in-roster.e2e.test.ts. Owners: fix + witness = q1026-fix-configs1.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startDesktopShell } from "./testing/desktop-shell.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { TERMS_VERSION } from "../shared/terms.ts";

it("a moved-in Grok bot keeps its package team and starts on Ask, where an owner-made bot would start at Full access", async () => {
  const home = mkdtempSync(join(tmpdir(), "murage-grok-team-"));
  let shell: Awaited<ReturnType<typeof startDesktopShell>> | undefined;
  try {
    mkdirSync(join(home, ".murage"));
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
    const folder = join(home, ".config", "Grok Bot", "sand-client-persistence");
    mkdirSync(folder, { recursive: true });
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    let value = 0, bits = 0, name = "";
    for (const byte of Buffer.from("sand.client.slice.account.user%2E1.roster.last-roster")) {
      value = (value << 8) | byte; bits += 8;
      while (bits >= 5) { name += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
      value &= (1 << bits) - 1;
    }
    if (bits) name += alphabet[(value << (5 - bits)) & 31];
    writeFileSync(join(folder, `${name}.blob`), JSON.stringify({ schemaVersion: 1, value: { rows: [{ id: "b1", name: "Drew" }] } }));
    shell = await startDesktopShell({ home, env: { MURAGE_TERMS_ACCEPTED: TERMS_VERSION } });
    const chiefId = (await shell.desktop("GET", "/api/setup")).body.chiefBotId as string;
    expect(chiefId, "the install seats a Chief").toBeTruthy();
    const moved = await shell.desktop("POST", "/api/move-in/grok", {});
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.moved).toEqual(["Drew"]);
    const drew = (await shell.desktop("GET", "/api/bots")).body.bots.find((bot: { name: string }) => bot.name === "Drew");
    // its package team, as before the Hire fix (616cdc2117 put it in the Chief's team, "" here: no team)
    expect(drew.section, "a moved-in bot keeps its package team, not the Chief's").toBe("Drew");
    expect({ autoApprove: drew.autoApprove === true, fullAccess: drew.fullAccess === true }, "a moved-in bot starts on Ask").toEqual({ autoApprove: false, fullAccess: false });
    // the control is live: on this install the owner's own new bot does start at Full access, so Ask above is the importer's pin
    const own = await shell.desktop("POST", "/api/bots", { name: "Owner Made" });
    expect(own.status, JSON.stringify(own.body)).toBeLessThan(300);
    const made = (await shell.desktop("GET", "/api/bots")).body.bots.find((bot: { name: string }) => bot.name === "Owner Made");
    expect(made.fullAccess, "an owner-made bot here starts at Full access").toBe(true);
  } finally {
    await shell?.stop();
    await removeTempDir(home);
  }
}, 90_000);
