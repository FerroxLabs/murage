// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { ensureDirs } from "../config.ts";
import { recordMountedFixtureEvents } from "../testing/admitted-events.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { AntigravityDriver } from "./antigravity.ts";

const power = vi.hoisted(() => ({ refuse: 0 }));
vi.mock("../procs.ts", async (original) => {
  const actual = await original<typeof import("../procs.ts")>();
  return { ...actual, hostPowerRefused: (child: Parameters<typeof actual.hostPowerRefused>[0]) => power.refuse > 0 ? power.refuse-- > 0 : actual.hostPowerRefused(child) };
});
vi.mock("../host-power.ts", async (original) => {
  const actual = await original<typeof import("../host-power.ts")>();
  return { ...actual, noLimitsPowerRetry: () => true };
});

const FAKE_AGY = fileURLToPath(new URL("../testing/fake-agy-cli.ts", import.meta.url));

it("the start after a host power refusal gets mounted tools of its own too, and the first start's own wait does not end it", async () => {
  ensureDirs();
  const scratch = mkdtempSync(join(tmpdir(), "murage-power-"));
  const file = (name: string) => join(scratch, name);
  try {
    mkdirSync(file("home"));
    chmodSync(FAKE_AGY, 0o755);
    vi.stubEnv("FAKE_AGY_TOOL_CALLS", "[]");
    vi.stubEnv("FAKE_AGY_RUN_HOOKS", "1");
    vi.stubEnv("FAKE_AGY_RESULT_FAILED", "");
    writeFileSync(file("agy.mjs"), `#!/usr/bin/env node
      import { appendFileSync, existsSync } from "node:fs";
      if (process.argv.includes("--input-format")) {
        const first = !existsSync(${JSON.stringify(file("tries"))});
        appendFileSync(${JSON.stringify(file("tries"))}, "launch\\n");
        if (first) process.exit(1);
      }
      process.argv[1] = ${JSON.stringify(FAKE_AGY)};
      await import(${JSON.stringify(new URL("../testing/fake-agy-cli.ts", import.meta.url).href)});`, { mode: 0o755 });
    const instance = await AntigravityDriver.create({ instanceId: "agy-second", displayName: "Antigravity", enabled: true,
      environment: { HOME: file("home"), FAKE_AGY_MCP_DUMP: file("mounts") }, config: { cli: file("agy.mjs"), fullAuto: true } });
    const recorder = recordMountedFixtureEvents(instance.adapter);
    try {
      power.refuse = 1;
      const notes = { command: process.execPath, env: {}, args: ["-e", `
        const end = () => setTimeout(() => process.exit(0), 400);
        process.on("SIGTERM", end); process.stdin.on("end", end); process.stdin.resume();`] };
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-second", text: "go", cwd: scratch, noLimits: true, stopLine: true, integrations: { custom: { notes } } });
      expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId, 20_000)).toMatchObject({ ok: true });
      expect(readFileSync(file("tries"), "utf8")).toBe("launch\nlaunch\n");
      expect(JSON.parse(readFileSync(file("mounts"), "utf8")).mcpServers["murage-custom-notes"]).toBeDefined();
      expect(recorder.events.filter(event => event.type === "turn.completed")).toHaveLength(1);
    } finally { recorder.stop(); await instance.dispose(); }
  } finally { vi.unstubAllEnvs(); await removeTempDir(scratch); }
}, 30_000);
