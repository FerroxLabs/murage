// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// SE15 (SWEEP-1210): when one Grok Bot export moved and another failed, POST /api/move-in/grok answered 500 "That did not
// work. Try again." and dropped the names that moved. The real desktop server now answers the moved names and names the rest.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startDesktopShell } from "./testing/desktop-shell.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { TERMS_VERSION } from "../shared/terms.ts";

it("a partial move answers the bots that moved and names the one that did not", async () => {
  const home = mkdtempSync(join(tmpdir(), "murage-grok-partial-"));
  let shell: Awaited<ReturnType<typeof startDesktopShell>> | undefined;
  try {
    mkdirSync(join(home, ".murage"));
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
    mkdirSync(join(home, "Downloads"));
    writeFileSync(join(home, "Downloads", "grok-bot-export.json"), JSON.stringify({ name: "Helper", instructions: "Help.", skills: [], routines: [] }));
    // A sign-in written into a link fails this computer's content check, so this one export does not move.
    writeFileSync(join(home, "Downloads", "grok-agents-export.json"), JSON.stringify({ name: "Fetcher", instructions: "Read ftp://reader:opensesame@files.example.invalid/daily each morning.", skills: [], routines: [] }));
    shell = await startDesktopShell({ home, env: { MURAGE_TERMS_ACCEPTED: TERMS_VERSION } });
    const answer = await shell.desktop("POST", "/api/move-in/grok", {});
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body.moved).toEqual(["Helper"]);
    expect(answer.body.failed).toBe("Murage could not move Fetcher. Try again; if it still does not move, check that export in your Downloads folder.");
    const names = (await shell.desktop("GET", "/api/bots")).body.bots.map((bot: { name: string }) => bot.name);
    expect(names).toContain("Helper");
    expect(names).not.toContain("Fetcher");
  } finally {
    await shell?.stop();
    await removeTempDir(home);
  }
}, 120_000);
