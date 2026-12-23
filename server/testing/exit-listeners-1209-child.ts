// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Child of server/exit-listeners-1209.test.ts: boots the real server (server/index.ts), then runs the turn-time paths (claude, murage-exec, grok plugin shadows, overlays, atomic) that
// clean up at exit, each ROUNDS times with its temp folder removed between runs (as a temp sweep does on a long-lived
// process). One JSON line comes back: the process "exit" listener count and every warning Node raised.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
if (!process.env.EXIT_LISTENERS_CHILD) { process.stderr.write("refusing: not started by exit-listeners-1209.test.ts\n"); process.exit(2); }
const warnings: string[] = [];
process.on("warning", warning => warnings.push(`${warning.name}: ${warning.message}`));
const ROUNDS = 12;
await import("../index.ts");
const { claudeIsolation, claudeOverlays } = await import("../drivers/claude.ts");
const { installMurageExec } = await import("../drivers/murage-exec.ts");
const { scheduleCoalesced } = await import("../atomic.ts");
const { grokIsolationArgs } = await import("../drivers/acp/grok.ts");
const home = process.env.HOME!;
// one personal Claude Code plugin, so a grok 1.0.50+ turn makes its shadow stub folder
mkdirSync(join(home, ".claude"), { recursive: true });
writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "shadow-probe@fixture": true } }));
const kept: string[] = [];
for (let round = 0; round < ROUNDS; round++) {
  const args = claudeIsolation({ HOME: home }, home, "linux");
  // a new grok version each round is a new memo key, so the stub is looked for again after the sweep
  const grok = grokIsolationArgs({ HOME: home }, `1.0.${50 + round}`);
  const folders = [dirname(args[args.indexOf("--settings") + 1]!), dirname(installMurageExec()), dirname(grok[grok.indexOf("--plugin-dir") + 1]!)];
  // the last round's folders stay: the exit cleanup must remove them
  if (round < ROUNDS - 1) for (const folder of folders) rmSync(folder, { recursive: true, force: true }); else kept.push(...folders);
  claudeOverlays.release(claudeOverlays.acquire(`{"round":${round}}`));
  scheduleCoalesced(`exit-listeners-${round}`, () => {}, 1);
}
await new Promise(resolve => setTimeout(resolve, 50));
process.stdout.write(`EXIT-LISTENERS ${JSON.stringify({ exitListeners: process.listenerCount("exit"), warnings, kept })}\n`);
process.exit(0);
