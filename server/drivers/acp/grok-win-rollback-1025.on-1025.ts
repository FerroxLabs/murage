// SP01 rollback rows W12-W14, the 1.0.25 half (_small DESIGN-SP01-1026 :77-79): run ON THE 1.0.25 SHA (47871449ff), never on 1.0.26.
// It is not collected here (no .test.ts name). To run it: copy it into a 1.0.25 checkout as
// server/drivers/acp/grok-win-rollback-1025.test.ts and run vitest with SP01_ROLLBACK_IN naming the folder that
// grok-win-rollback-1026.test.ts wrote on the 1.0.26 sha with SP01_ROLLBACK_OUT. Each row restores the folders a 1.0.26 Windows
// turn left (the owner's folder at its own path, the scope at its place in the data folder) and runs one 1.0.25 turn on them.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, ensureDirs } from "../../config.ts";
import { bindFixtureAdapter } from "../../testing/mcp-admission-fixture.ts";
import { recordEvents } from "../../testing/events.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { safeWipeSync } from "../../testing/safe-wipe.mjs";
import { resetIsolationCache } from "../isolation-cache.ts";
import { GENERATION_PREFIX, resetScopeBookkeeping, setLinkIo } from "../scoped-cli-home.ts";
import { nodeLinkIo, type LinkIo } from "../shared-login-link.ts";

let platform: NodeJS.Platform = process.platform;
vi.mock("./grok-scope.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./grok-scope.ts")>();
  return { ...real, scopeGrokHome: (...args: Parameters<typeof real.scopeGrokHome>) => {
    const saved = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...saved, value: platform });
    try { return real.scopeGrokHome(...args); } finally { Object.defineProperty(process, "platform", saved); }
  } };
});
const { GrokAgentDriver } = await import("./grok.ts");

const cli = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));
const idle = fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url));
const refuseSymlinks: LinkIo = { ...nodeLinkIo, symlinkSync: () => { throw Object.assign(new Error("A required privilege is not held by the client"), { code: "EPERM" }); } };
const owners: string[] = [];
// The owner's folder comes from the handed-over JSON, under the temp folder of the 1.0.26 run; anything outside the OS temp folder is refused.
const osTmp = (globalThis as Record<symbol, unknown>)[Symbol.for("murage.test.osTmpdir")] as string;
const wipe = (dir: string) => safeWipeSync(dir, { tmpdir: osTmp });

type Entry = { root: "owner" | "scope"; path: string; kind: "dir" | "file" | "link"; data?: string; target?: string };
/** The folders the 1.0.26 row left, put back where they were (the scope under this run's data folder). */
function restore(row: string): { home: string; auth: string; scope: string } {
  const file = join(process.env.SP01_ROLLBACK_IN ?? "", `${row}.json`);
  expect(existsSync(file)).toBe(true); // FIXTURE-FROM-1026: never run without the 1.0.26 half
  const fixture = JSON.parse(readFileSync(file, "utf8")) as { ownerHome: string; scopeFromData: string; entries: Entry[] };
  const scope = join(DATA_DIR, fixture.scopeFromData);
  wipe(fixture.ownerHome); wipe(scope);
  owners.push(fixture.ownerHome);
  for (const entry of fixture.entries) {
    const full = join(entry.root === "owner" ? fixture.ownerHome : scope, entry.path);
    mkdirSync(dirname(full), { recursive: true });
    if (entry.kind === "dir") mkdirSync(full, { recursive: true });
    else if (entry.kind === "link") symlinkSync(entry.target!, full);
    else writeFileSync(full, Buffer.from(entry.data!, "base64"));
  }
  return { home: fixture.ownerHome, auth: join(fixture.ownerHome, ".grok", "auth.json"), scope };
}
const generations = (scope: string) => readdirSync(scope).filter((n) => n.startsWith(GENERATION_PREFIX)).sort();

async function turn(home: string, threadId: string): Promise<{ refused: unknown; env?: Record<string, string> }> {
  const dump = join(home, `${threadId}.json`);
  const instance = await GrokAgentDriver.create({ instanceId: `grok-rb25-${threadId}`, displayName: "Grok", enabled: true,
    config: GrokAgentDriver.decodeConfig({ cli, fullAuto: true }),
    environment: { HOME: home, USERPROFILE: home, FAKE_ACP_MODE: "happy", FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_DUMP: dump, FAKE_ACP_VERSION: "grok 1.0.106 (fixture)",
      FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized" } });
  bindFixtureAdapter(instance.adapter);
  const recorder = recordEvents(instance.adapter);
  try {
    let refused: unknown;
    try {
      await instance.adapter.sendTurn({ threadId, text: "hello", cwd: home,
        integrations: { agents: { command: process.execPath, args: [idle, "fixture-agents"], env: {} } } } as Parameters<typeof instance.adapter.sendTurn>[0]);
    } catch (error) { refused = error; }
    if (refused) return { refused };
    const end = await recorder.until((event) => event.threadId === threadId && (event.type === "turn.completed" || event.type === "runtime.error"), 15000);
    expect(end.type, JSON.stringify(recorder.events.filter((e) => e.type === "runtime.error"))).toBe("turn.completed");
    return { refused, env: (JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env };
  } finally { recorder.stop(); await instance.dispose(); }
}

beforeEach(() => { ensureDirs(); resetScopeBookkeeping(); resetIsolationCache(); platform = "win32"; });
afterEach(() => { setLinkIo(null); platform = process.platform; for (const home of owners.splice(0)) wipe(home); });

describe("SP01 rollback: 1.0.25 on the Grok scope a 1.0.26 Windows turn left", () => {
  it("W12: the W2 scope, symlinks refused: 1.0.25 shows its shipped symlink sentence and the owner's file is untouched", async () => {
    const r = restore("w2");
    setLinkIo(refuseSymlinks);
    const run = await turn(r.home, "sp01-rb25-w12");
    expect((run.refused as { code?: string } | undefined)?.code).toBe("symlink-required"); // SHIPPED-SENTENCE
    expect(String(run.refused)).toContain("The engine replaces its login file by renaming over it, so the login can only be shared through a symlink, and this account may not create one.");
    expect(lstatSync(r.auth).isSymbolicLink()).toBe(false);
    expect(readFileSync(r.auth, "utf8")).toBe("OWNER-LOGIN");
  }, 60000);

  it("W13: the W2 scope, symlinks allowed: 1.0.25 links a new generation to the owner's login and answers", async () => {
    const r = restore("w2");
    setLinkIo(null);
    const run = await turn(r.home, "sp01-rb25-w13");
    expect(String(run.refused ?? "")).toBe(""); // TURN-NOT-REFUSED
    expect(generations(r.scope)).toEqual([`${GENERATION_PREFIX}1`]);
    expect(run.env!.GROK_HOME).toBe(join(r.scope, `${GENERATION_PREFIX}1`));
    expect(readlinkSync(join(run.env!.GROK_HOME!, "auth.json"))).toBe(r.auth);
    expect(run.env!.GROK_AUTH_PATH).toBeUndefined();
    expect(readFileSync(r.auth, "utf8")).toBe("OWNER-LOGIN");
  }, 60000);

  it("W14: the W10 scope, symlinks allowed: 1.0.25 answers on its old links", async () => {
    const r = restore("w10");
    setLinkIo(null);
    const run = await turn(r.home, "sp01-rb25-w14");
    expect(String(run.refused ?? "")).toBe(""); // TURN-NOT-REFUSED
    expect(run.env!.GROK_HOME).toBe(r.scope);
    expect(readlinkSync(join(r.scope, "auth.json"))).toBe(r.auth);
    expect(generations(r.scope)).toEqual([]);
    expect(readFileSync(r.auth, "utf8")).toBe("OWNER-LOGIN");
  }, 60000);
});

useOutsideStoreFixture();
