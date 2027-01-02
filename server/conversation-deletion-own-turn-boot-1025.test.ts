// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// delsimple 1.0.25 (MAIN-RULING 2026-12-02T00:15:53Z on ASTRA :12957): the own-turn wake and the growing hold-wait are deleted. The real
// server, spawned as the app spawns it, with one engine (the fake Claude CLI). Bot A's turn on it is held open by a gate file, so the hold
// the deletion takes (index.ts holdHomes, registry.holdInstances) finds Murage's own turn running. Bot B is deleted through DELETE
// /api/bots/:id and Try again now (POST /api/deletions/retry) is pressed twice while A's first turn runs; that turn ends; A's second turn
// starts and a third press is still out when it ends.
//   - The own-turn wake (q1025-int whenEnginesFree) tried the deletion again when the first turn ended.
//   - The hold-wait ladder (holdWaitMs 250 ms, 1 s, 4 s, 15 s ..., one rung per attempt lost to Murage's own turn) made the third
//     press, after three losses, wait 15 s for the second turn, so it was still waiting when that turn ended. (While the turn that beat a
//     hold is still running, a new hold skips at once without waiting, instance-holds.ts stillLostTo, so the ladder shows on a new turn.)
// Either one tries the Claude home again past the hold the moment a turn ends. Now every hold waits the same short time and nothing
// wakes on a turn end: the home stays owed as in use until the owner presses again (or the next start), and that press gets past the hold.
// The observable is the journal's owed item for the Claude home: "using" (engine-running) until an attempt gets past the hold; after one
// it is gone, or "helper-unloadable" where the engine-exclusion helper is not built (the test container).
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { removeTempDir } from "./testing/cleanup.ts";
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const DESKTOP_SECRET = randomBytes(32).toString("hex");
const DESKTOP = { "x-murage-surface": "desktop", "x-murage-surface-secret": DESKTOP_SECRET } as const;
const HOLD_MARKER = "__own_turn_hold__";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let child: ChildProcess | undefined;
let home = "", base = "", stderr = "";
const release = () => join(home, "turn-release");
const seen = () => join(home, "turn-seen");

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, { method, headers: { ...DESKTOP, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}
/** The deletions still owed, from the real journal the server keeps (pending-deletions.json). */
function pending(): Array<{ id: string; owed?: { items?: Array<{ engine: string; code: string }> } }> {
  const file = join(home, ".murage", "pending-deletions.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
}
/** What the deletion still owes on the held engine's home (the other built-in engines' homes owe their own, unrelated, lines). */
const owedOnClaude = () => pending().flatMap((entry) => (entry.owed?.items ?? []).filter((item) => item.engine === "claude").map((item) => `${entry.id}:${item.code}`));
async function makeBot(name: string): Promise<{ id: string; threadId: string }> {
  const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
  const created = await api("POST", "/api/bots", { name, modelSelection, requireAvailableModel: true });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect((await api("PATCH", `/api/bots/${created.body.bot.id}`, { modelSelection, computer: "off" })).status).toBe(200);
  return created.body.bot;
}
const busy = async (id: string) => ((await api("GET", "/api/bots?messages=0")).body.bots as Array<{ id: string; busy: boolean }>).find((bot) => bot.id === id)?.busy;

beforeAll(async () => {
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  chmodSync(FAKE_CLAUDE, 0o755);
  home = mkdtempSync(join(tmpdir(), "murage-own-turn-"));
  mkdirSync(join(home, ".murage"), { recursive: true });
  writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
    instances: {
      claude: {
        driver: "claudeAgent",
        environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_HOLD_MARKER: HOLD_MARKER, FAKE_CLAUDE_HOLD_GATE: release(), FAKE_CLAUDE_HOLD_SEEN: seen() },
        config: { cli: FAKE_CLAUDE },
      },
    },
  }));
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: { ...fixturePlatformEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), NODE_ENV: "test", HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_DEV_DESKTOP_SECRET: DESKTOP_SECRET },
    stdio: process.platform === "win32" ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
  });
  child.stdout!.on("data", () => {});
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 60_000;
  for (;;) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr.slice(-2000)}`);
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr.slice(-2000)}`);
    await sleep(150);
  }
}, 90_000);

afterAll(async () => {
  await stopFixtureServer(child);
  if (home) await removeTempDir(home);
});

/** Bot A's next turn on the engine, held until `release()` exists (the fake CLI notes each held turn in `seen()`). */
async function heldTurn(botId: string, nth: number): Promise<void> {
  rmSync(release(), { force: true });
  expect((await api("POST", `/api/bots/${botId}/messages`, { text: `${HOLD_MARKER} turn ${nth}` })).status).toBe(202);
  await expect.poll(() => existsSync(seen()) ? readFileSync(seen(), "utf8").split("\n").filter(Boolean).length : 0, { timeout: 30_000 }).toBe(nth);
  expect(await busy(botId)).toBe(true);
}
/** Waits up to 8 s for anything to change what is owed on the Claude home: long enough for a wake on a turn's end (base: 1 s), or a
 * press still waiting for the turn, to try it past the hold. */
async function owedAfterTurnEnds(owed: string[]): Promise<string[]> {
  for (let waited = 0; waited < 8_000 && JSON.stringify(owedOnClaude()) === JSON.stringify(owed); waited += 200) await sleep(200);
  return owedOnClaude();
}

it("a deletion Murage's own turn held stays owed when that turn ends and when the next one does, with Try again now pressed during them; the press after them gets past the hold", async () => {
  const a = await makeBot("Long turn");
  const b = await makeBot("Deleted");
  await heldTurn(a.id, 1);

  // the owner deletes bot B: its engine home is held, A's running turn keeps it, the deletion is owed for Murage's own turn
  const deleted = await api("DELETE", `/api/bots/${b.id}`);
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  // (engine-running is owed as "using": Murage's own turn keeps the home in use)
  await expect.poll(() => owedOnClaude().length, { timeout: 30_000 }).toBe(1);
  const owed = owedOnClaude();
  expect(owed[0]).toMatch(/:using$/);

  // Try again now twice while A's first turn runs, each one lost to it again
  for (let press = 1; press <= 2; press++) {
    const pressed = await api("POST", "/api/deletions/retry");
    expect(pressed.status).toBe(200);
    expect(await busy(a.id)).toBe(true);
    expect(owedOnClaude(), `press ${press} during the turn leaves it owed: ${stderr.slice(-2_000)}`).toEqual(owed);
  }
  // A's first turn ends
  writeFileSync(release(), "");
  await expect.poll(() => busy(a.id), { timeout: 30_000 }).toBe(false);
  expect(await owedAfterTurnEnds(owed), "nothing tries the deletion again when Murage's own turn ends").toEqual(owed);

  // A's second turn; the third press is out when it ends (at once if the press answered, after 3 s if it is still waiting for the turn)
  await heldTurn(a.id, 2);
  let answered = false;
  const third = api("POST", "/api/deletions/retry").then((pressed) => { answered = true; return pressed; });
  for (let waited = 0; !answered && waited < 3_000; waited += 50) await sleep(50);
  writeFileSync(release(), "");
  expect((await third).status).toBe(200);
  await expect.poll(() => busy(a.id), { timeout: 30_000 }).toBe(false);
  expect(await owedAfterTurnEnds(owed), "a press during Murage's own turn waits the same short time however often it lost").toEqual(owed);

  // the hold was the only thing in the way: the next press, with no turn running, gets past it and the home is no longer owed as in
  // use (it is cleared, or, where the engine-exclusion helper is not built as in the test container, owed to the next update)
  const after = await api("POST", "/api/deletions/retry");
  expect(after.status).toBe(200);
  expect(owedOnClaude().filter((item) => item.endsWith(":using")), "the press after the turns gets past the hold").toEqual([]);
}, 180_000);
