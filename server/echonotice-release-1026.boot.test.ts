// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-ownerverb F1 S14b (_small/DESIGN-OWNERVERB-F1-1026.md S14: "Check reply-derived errorDetails before storage, keeping the owner's
// bound view"). Owners: build + witnesses = q1026-ownerverb, design = q1026-ownerverb-f1design. A BOOTED server: an owner turn runs
// through POST /api/bots/:id/messages on the repository fake Claude CLI. Its only reply is provenance JSON (memory/provenance-echo.ts), so
// the turn ends failed with the retryable echo notice, whose errorDetails is that reply. Nothing leaves the machine.
// W-ECHONOTICE-VALUE: the echoed record's text names a word that a tool of the SAME turn prints as a password; the stored notice every
// strict reader takes (script grants, export, search, member engines) never carries that word, while the owner still reads it as written.
// CONTROL: an echo with nothing withheld keeps its details word for word (memory-echo-reply-api.test.ts).
import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
// generated fixture word, assembled at run time
const WORD = ["orch", "ids"].join("");
const echoOf = (text: string) => JSON.stringify([{ id: "fact-1", version: 1, scopeId: "bot", text, evidence: [{ sourceId: "message:reply", revision: 1, startByte: 0, endByte: 4 }] }]);
const VALUE_ECHO = echoOf(`The word for today is ${WORD}.`);
const PLAIN_ECHO = echoOf("Indigo waterfall over the golden garden.");
const SCRIPTS: Record<string, Array<[string, string]>> = {
  value: [["text", VALUE_ECHO], ["tool", `config dump:\n  password: ${WORD}\n`]],
  plain: [["text", PLAIN_ECHO]],
};

let fixture: VerificationServer;
let desktop: Record<string, string>;

beforeAll(async () => {
  chmodSync(FAKE_CLAUDE, 0o755);
  const instances = Object.fromEntries(Object.entries(SCRIPTS).map(([name, steps]) => [name, { driver: "claudeAgent", displayName: `Claude fixture ${name}`, config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify([steps]) } }]));
  fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
    const fs = await import('node:fs'); const path = await import('node:path');
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(cfg.instances, ${JSON.stringify(instances)});
    fs.writeFileSync(file, JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  desktop = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 90_000);

afterAll(async () => { await fixture?.close(); });

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const response = await fetch(fixture.info.url + path, { method, headers: desktop, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: response.status, body: parsed, text };
}

const isNotice = (row: any) => row?.role === "bot" && row.kind === "activity" && row.tool?.ok === false && /memory references/i.test(String(row.tool?.name));

/** One owner turn; the echo notice as stored (the strict row) and as the owner's own desktop reads it. */
async function echoTurn(script: string): Promise<{ stored: any; owner: any }> {
  const made = await api("POST", "/api/bots", { name: `Echo fixture ${script}`, modelSelection: { instanceId: script, model: "claude-sonnet-5" } });
  expect(made.status, made.text).toBe(201);
  const bot = made.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "What is the word for today?", threadId: bot.threadId })).status).toBeLessThan(300);
  const ownerRows = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages as any[];
  await expect.poll(async () => (await ownerRows()).some(isNotice), { timeout: 60_000 }).toBe(true);
  await expect.poll(async () => (await api("GET", "/api/bots")).body.bots.find((row: { id: string }) => row.id === bot.id)?.busy, { timeout: 30_000 }).toBeFalsy();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  let stored: any;
  try {
    stored = db.prepare("SELECT json FROM messages WHERE thread_id = ? AND role = 'bot' ORDER BY rowid").all(bot.threadId)
      .map(row => JSON.parse(String(row.json))).find(isNotice);
  } finally { db.close(); }
  return { stored, owner: (await ownerRows()).find(isNotice) };
}

describe.skipIf(process.platform === "win32")("q1026-ownerverb F1 S14b the echo notice's details are checked against the turn's withheld values before storage", () => {
  it("W-ECHONOTICE-VALUE a word a tool of the same turn prints as a password never reaches the stored echo notice", async () => {
    const { stored, owner } = await echoTurn("value");
    expect(stored, "stored echo notice").toBeTruthy();
    expect(String(stored.tool.name)).toMatch(/retry/i);
    expect(JSON.stringify(stored.tool), "stored strict echo notice").not.toContain(WORD);
    // the owner's own chat still reads the echo as written (his bound view; a fix that drops the details for everyone cannot pass)
    expect(String(owner?.tool?.errorDetails), "owner's echo notice").toContain(WORD);
  }, 120_000);

  it("CONTROL an echo with nothing withheld keeps its details word for word", async () => {
    const { stored, owner } = await echoTurn("plain");
    expect(stored?.tool?.errorDetails, "stored echo notice").toBe(PLAIN_ECHO);
    expect(owner?.tool?.errorDetails, "owner's echo notice").toBe(PLAIN_ECHO);
  }, 120_000);
});
