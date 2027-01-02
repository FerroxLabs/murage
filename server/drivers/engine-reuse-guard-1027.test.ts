// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Real drivers and guards, inert peers. Each No limits prompt has its own guard, including on a kept ACP process.
import { chmodSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import type { ProviderInstance, SendTurnInput } from "../contracts.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { admittedFixtureInstance, bindFixtureAdapter } from "../testing/mcp-admission-fixture.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import * as procs from "../procs.ts";
import { createAcpDriver, type AcpSupport } from "./acp/core.ts";
import { CodexDriver } from "./codex.ts";

useOutsideStoreFixture();
let instance: ProviderInstance | undefined, scratch: string | undefined;
afterEach(async () => {
  await instance?.dispose(); instance = undefined;
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  if (scratch) await removeTempDir(scratch);
});

const pooled = (driverKind: string) => createAcpDriver({ driverKind, displayName: "Pool fixture", defaultCli: "fixture", nativeSource: "fixture.acp",
  fluxReach: () => "elsewhere" as const, models: { default: "m-one", options: [{ id: "m-one", label: "One" }] }, loginNote: "Fixture",
  spawnArgs: () => ["agent", "stdio"], pickAuthMethod: methods => methods[0]?.id ?? null, authFailure: "continue", isAuthenticated: () => true,
  mcpReadyNotification: "_fuigo/mcp_initialized", pooledSessions: true } satisfies AcpSupport);
const rows = [
  ["Codex", CodexDriver, "fake-codex-app-server.ts"],
  ["The ACP pool", pooled("poolFixture"), "fake-acp-cli.ts"],
] as const;

for (const [name, driver, peer] of rows) for (const noLimits of [false, true]) {
  const keptGuard = name === "The ACP pool" && noLimits;
  const expectation = keptGuard ? "No limits: three prompts each get their own guard on one process"
    : noLimits ? "No limits: each of three turns starts a process with its own readable guard" : "Full access: three turns share one process";
  it(`${name}, ${expectation}`, async () => {
    scratch = mkdtempSync(join(tmpdir(), "guard-reuse-"));
    for (const [key, value] of Object.entries({ MURAGE_ACP_POOL: "1", FAKE_ACP_MCP_READY: "1", FAKE_CODEX_WARM: "1", FAKE_CODEX_MODE: "resume", FAKE_CODEX_DUMP: join(scratch, "dump.json") })) vi.stubEnv(key, value);
    const cli = fileURLToPath(new URL(`../testing/${peer}`, import.meta.url));
    chmodSync(cli, 0o755);
    const made = driver.create({ instanceId: "guard-reuse", displayName: "Fixture", environment: {}, enabled: true, config: { cli, fullAuto: false } } as never) as Promise<ProviderInstance>;
    instance = name === "Codex" ? await admittedFixtureInstance(made) : await made;
    if (name === "Codex") bindFixtureAdapter(instance.adapter);
    const starts: Array<{ guard: string | undefined; readable: boolean }> = [];
    const promptGuards: Array<string | undefined> = [];
    const spawnCli = procs.spawnCli;
    vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
      const guard = args[2]?.env?.MURAGE_WIPE_GUARD;
      starts.push({ guard, readable: !!guard && existsSync(guard) });
      const child = spawnCli(...args);
      if (keptGuard) {
        const write = child.stdin.write.bind(child.stdin);
        vi.spyOn(child.stdin, "write").mockImplementation((...input: Parameters<typeof child.stdin.write>) => {
          if (String(input[0]).includes('"method":"session/prompt"')) {
            promptGuards.push(guard && existsSync(guard) ? (JSON.parse(readFileSync(guard, "utf8")) as { token?: string }).token : undefined);
          }
          return write(...input);
        });
      }
      return child;
    });
    const recorder = recordEvents(instance.adapter);
    try {
      let resumeCursor: string | undefined;
      for (const text of ["one", "two", "three"]) {
        const input: SendTurnInput = { threadId: "guard-reuse", cwd: fixtureBotFolder(), text, fullAccess: true, noLimits, ...(resumeCursor ? { resumeCursor } : {}),
          warmIdentity: { botId: "guard-bot", audience: "owner", decidedOwner: true } } as SendTurnInput;
        const { turnId } = await instance.adapter.sendTurn(input);
        expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
        await instance.adapter.awaitTurnTeardown?.("guard-reuse", turnId);
        const session = [...recorder.events].reverse().find(event => event.type === "session.started") as { sessionId?: string } | undefined;
        resumeCursor = session?.sessionId;
      }
      if (!noLimits) { expect(starts).toEqual([{ guard: undefined, readable: false }]); return; }
      if (keptGuard) {
        expect(starts.map(start => start.readable)).toEqual([true]);
        expect(promptGuards.map(token => typeof token === "string" && token.length > 0)).toEqual([true, true, true]);
        expect(new Set(promptGuards).size).toBe(3);
        return;
      }
      expect(starts.map(start => start.readable)).toEqual([true, true, true]);
      expect(new Set(starts.map(start => start.guard)).size).toBe(3);
    } finally { recorder.stop(); }
  }, 60_000);
}
