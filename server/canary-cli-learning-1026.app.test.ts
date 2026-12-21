// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// E11 (2)/M09 witness, path (d) CLI/ACP learning (MAIN-RULING :19822 (3); ASTRA :20288 High; owners: label + gates = q1026-testcleanup,
// M09 canary run = q1026-logsweep1209). On a booted server with the verification engine (the Claude driver over the fake CLI, wrapped by
// drivers/cli-memory-learning.ts withCliMemoryLearning) chosen as the memory extractor in Settings, owner lines are learned by a hidden CLI
// turn on a "memory-learning-" thread. CL1: a canary line's words never reach that turn; the plain line said after it does (the guard that
// CLI learning ran on this path).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

// written out, not imported: the witness runs unchanged on the pre-fix sha
const PREFIX = "CANARY TEST (automated, not Sean): ";
let fixture: VerificationServer, desktop: Record<string, string>, bot: { id: string; threadId: string };

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = desktop): Promise<{ status: number; body: any }> {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text }; }
}
// the fake CLI logs every one-shot prompt (the learning call) here and answers it with an empty fact list
const instrumentation = `
await import(${JSON.stringify(new URL("./testing/idle-load-preload.mjs", import.meta.url).href)});
process.env.FAKE_CLAUDE_ONE_SHOT_SEEN = (await import("node:path")).join(process.env.MURAGE_DATA_DIR, "one-shot-seen.jsonl");
process.env.FAKE_CLAUDE_ONE_SHOT_TEXT = "[]";
`;
/** Every prompt the fake CLI was handed in a one-shot call. */
const learningPrompts = (): string[] => {
  const path = join(fixture.info.dataDir, "one-shot-seen.jsonl");
  return !existsSync(path) ? [] : readFileSync(path, "utf8").trim().split("\n").flatMap(line => { try { return [JSON.stringify(JSON.parse(line).prompt)]; } catch { return []; } });
};
/** ASTRA r7 pass 1: learning runs off the turn, and the worker defers it while an owner turn runs ("[owner-first] deferring memory-extract").
 * So each line's learning is let settle before the next line is sent and before the absence check: no capture job still open, then no new
 * learning prompt for a quiet window. */
const openCaptureJobs = (): number => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { db.exec("PRAGMA busy_timeout=10000"); return Number((db.prepare("SELECT count(*) AS n FROM memory_jobs WHERE status NOT IN ('complete','cancelled','failed','skipped')").get() as { n: number }).n); } finally { db.close(); }
};
async function learningSettled(quietMs = 8000) {
  await expect.poll(openCaptureJobs, { timeout: 60000, message: "every capture job finished" }).toBe(0);
  for (let seen = -1, since = Date.now(); ; await new Promise(resolve => setTimeout(resolve, 500))) {
    const now = learningPrompts().length;
    if (now !== seen) { seen = now; since = Date.now(); } else if (Date.now() - since >= quietMs) return;
  }
}
const idle = async () => !(await api("GET", "/api/bots?messages=0")).body.bots.some((b: any) => b.busy);
async function ownerTurn(text: string) {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  await expect.poll(idle, { timeout: 60000 }).toBe(true);
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  const instances = (await api("GET", "/api/instances")).body.instances, model = instances.find((x: any) => x.instanceId === "verification").models.options[0].id;
  const configured = await api("POST", "/api/memory/action", { action: "configure", mode: "active", extractorInstanceId: "verification" });
  expect(configured.status).toBe(200);
  bot = (await api("POST", "/api/bots", { name: "Canary learning fixture", modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
}, 120000);

afterAll(async () => { await fixture?.close(); });

it("CL1 a canary line's words never reach CLI learning; the plain line said after it does", async () => {
  await ownerTurn(`${PREFIX}Please remember this. The fixture keeps violet spoons in the top drawer.`);
  await learningSettled();
  await ownerTurn("Please remember this. The fixture keeps cerulean ladles in the second drawer.");
  await expect.poll(() => learningPrompts().some(prompt => prompt.includes("cerulean ladles")), { timeout: 90000, message: "CLI learning was handed the plain line" }).toBe(true);
  await learningSettled();
  expect(learningPrompts().filter(prompt => prompt.includes("violet spoons")).length, "CLI learning was never handed the canary line").toBe(0);
}, 360000);
