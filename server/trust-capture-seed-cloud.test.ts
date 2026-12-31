import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1025-trustemit owns the `seed` line and this witness; q1024-trustcapture's assembler reads it; checker: MAIN.
// E2 `seed` on a Cloud home (TRUST-DESIGN-1024 s3, ASTRA 1b634a34e1 High at core.ts:4027): an unrouted Fuigo turn with
// MURAGE_CLOUD_ROLE=home runs the real core and Fuigo support against the fake ACP CLI, as folder-trust-v2-seeds-cloud.test.ts
// does: only the launcher hand-off (root and a turn namespace) is stubbed, so the engine starts directly with the env the core built.
// Entry point: FuigoAgentDriver adapter.sendTurn (driver dispatch) -> core.ts generation 2 seed gate -> cloudRenderFuigoSeed.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as cloudTurnProcess from "./cloud-home/turn-process.ts";
import { TURN_RENDER, TURN_MARKER } from "./cloud-home/turn-process.ts";
import { ensureDirs } from "./config.ts";
import type { FolderTrustTurnInput, ProviderInstance } from "./contracts.ts";
import { FuigoAgentDriver } from "./drivers/acp/fuigo.ts";
import { FolderTrustStore } from "./folder-trust.ts";
import { removeTempDir, removeTempDirSync } from "./testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "./testing/events.ts";
import { withTrustSnapshot } from "./testing/turn-gate-snapshot.ts";

// The capture switch is read once per process, at the first line written (no import reads it): it is on before any driver runs.
const CAPTURE_DIR = mkdtempSync(join(tmpdir(), "murage-trust-capture-cloud-"));
writeFileSync(join(CAPTURE_DIR, "CAPTURE"), "");
process.env.MURAGE_TRUST_CAPTURE_DIR = CAPTURE_DIR;
afterAll(() => removeTempDirSync(CAPTURE_DIR));

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-acp-cli.ts");
const posixOnly = process.platform === "win32" ? describe.skip : describe;
const lines = () => readdirSync(CAPTURE_DIR).filter((name) => name.endsWith(".jsonl"))
  .flatMap((name) => readFileSync(join(CAPTURE_DIR, name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>));

posixOnly("E2 seed on a Cloud home (real Fuigo driver, launcher stubbed)", () => {
  let scratch: string;
  let cwd: string;
  let dump: string;
  let store: FolderTrustStore;
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder;

  beforeEach(() => {
    vi.spyOn(cloudTurnProcess, "cloudTurnEnvironment").mockImplementation((engine, source) => ({ ...source,
      ...(process.env.MURAGE_CLOUD_ROLE === "home" ? { [TURN_MARKER]: engine } : {}),
    }));
    vi.spyOn(cloudTurnProcess, "cloudTurnLaunch").mockImplementation(() => null);
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "murage-trust-seed-cloud-")));
    cwd = join(scratch, "work");
    mkdirSync(cwd);
    mkdirSync(join(scratch, "home"));
    dump = join(scratch, "dump.json");
    store = new FolderTrustStore(join(scratch, "folder-trust.json"));
  });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await removeTempDir(scratch);
  });

  const create = async () => {
    instance = await FuigoAgentDriver.create({
      instanceId: `fuigo-cloud-seed-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      displayName: "Fuigo",
      environment: { HOME: join(scratch, "home"), FUIGO_HOME: join(scratch, "home"), FUIGO_API_KEY: "sk-flux-fixture-only", FAKE_ACP_MODE: "folder-trust", FAKE_ACP_TRUST_V: "2", FAKE_ACP_MCP_READY: "1", FAKE_ACP_TRUST_LOG: join(scratch, "trust.log"), FAKE_ACP_DUMP: dump },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
  };
  const render = () => (existsSync(dump) ? JSON.parse((JSON.parse(readFileSync(dump, "utf8")).env as Record<string, string>)[TURN_RENDER] ?? "{}") : null) as { fuigoDeclinedFolders?: string[] } | null;
  const gate = (): FolderTrustTurnInput => withTrustSnapshot({ key: cwd, folder: cwd, sources: [], ...store.turnRecords() });

  // 1 saved decline: the seed runs and the launcher render carries it (the Cloud branch ran in this turn); complete=true.
  // Over the cap, only a decline inside the trusted folder holds its saved answer (Rule 3).
  for (const [count, complete, nested] of [[1, true, false], [1025, false, true], [1025, false, false]] as const) it(`(${count} saved declines) the Cloud turn's seed line carries complete=${complete} and the saved decline count (nested=${nested})`, async () => {
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    await create();
    store.remember(cwd, "trust", "card", { key: cwd, consent: 2 });
    const declined = Array.from({ length: count }, (_, i) => join(nested && i === 0 ? cwd : scratch, "declined", `c-${String(i).padStart(4, "0")}`));
    for (const key of declined) mkdirSync(key, { recursive: true });
    for (const key of declined) store.remember(key, "reject", "card", { key, consent: 2 });
    const threadId = `cloud-seed-${count}-${nested}`;
    const { turnId } = await instance!.adapter.sendTurn({ threadId, text: "go", cwd, folderTrust: gate() });
    const result = await recorder.until((e) => (e.type === "turn.completed" || e.type === "request.opened") && e.turnId === turnId);
    expect(result).toMatchObject(nested ? { type: "request.opened", folderTrust: { key: cwd, v2: true } } : { type: "turn.completed", ok: true });
    expect({ launched: render() !== null, render: render()?.fuigoDeclinedFolders, card: recorder.events.some((e) => e.type === "request.opened" && e.turnId === turnId),
      seed: lines().filter((l) => l.kind === "seed" && l.threadId === threadId).map((l) => ({ turnId: l.turnId, complete: l.complete, rejectCount: l.rejectCount })) })
      .toEqual({ launched: true, render: complete ? declined : undefined, card: nested, seed: [{ turnId, complete, rejectCount: count }] });
  }, 120_000);
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
