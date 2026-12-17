// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-pwmask (MAIN-RULING 2026-12-05T20:44:56Z (2), canary row 05j-J6-l). Owners: lane q1025-pwmask owns this witness and the
// spoken-password rule in shared/redact.ts (SPOKEN_PASSWORD); rulings = MAIN; the owner stream itself = q1025-ownerstream.
//
// Real server (scripts/control-murage.ts), real dispatch (POST /api/bots/:id/messages), the real Claude driver over the fake CLI. A
// password said in words (`password hunter2`, `password is hunter2`, `passcode: 4471`) is masked in the owner's chat while the bot
// types and in the stored reply, as a key is; a word split over two deltas is masked whole; prose with no password token stays readable.
// Live, a reply whose own words carry a key or a password latches the turn's scan and streams as the mask (as the J6 key did on v6a:
// the owner stream masks in place only once a turn is latched, q1025-ownerstream); the stored reply is masked in place.
import { chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
// the J6 kit's fixed fake key (journeys/J6.jrow), built in pieces so no scanner reads it in this file
const KEY = "sk-test-" + "AbCdEfGhIjKlMnOpQrStUvWxYz" + "0123456789AbCd";
// as the J6 canary streamed it: the key line first (the turn's scan latches on it, so the owner's chat streams in place), then the password
// over two deltas split mid-word, then the fruit words
const J6 = [`Joined: ${KEY}\n`, "Then password hun", "ter2 apple+banana"];
const SAID = ["First line stays.\nYour password is hun", "ter2. I forgot my password yesterday. The pass", "code: 4471 opens it. Backup passcode: !!! too. Plain words stay."];
// prose that only talks about passwords, with the shapes a looser rule would take for one (a number, a path, a bracket, capitals)
const PROSE = ["I forgot my password yesterday. Your password is wrong. ", "Reset your password, then the passcode works. Run pwd /home/x first; a password (at least 8 characters) is OK, the password is NOT stored, password 1 of 2."];
// ARBITER arb-pwmask-r2: `passcode:` is a label like `pin:` and `pwd:`, split over two deltas
const PASSCODE = ["Door code below.\nThe pass", "code: 4471\nPlain words stay."];
const turn = (deltas: string[]) => [[...deltas.map(d => ["delta", d]), ["text", deltas.join("")]]];
const INSTANCES = Object.fromEntries(([["j6", J6], ["said", SAID], ["prose", PROSE], ["passcode", PASSCODE]] as const).map(([id, deltas]) =>
  [id, { driver: "claudeAgent", displayName: `Claude fixture ${id}`, config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify(turn([...deltas])) } }]));

let fixture: VerificationServer, headers: Record<string, string> = {}, stream: SseRecorder;
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
async function poll<T>(read: () => Promise<T | null> | T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = await read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}
/** One turn of the bot on `instanceId`: the reply as it streamed live and the stored reply rows' text. */
async function run(instanceId: string): Promise<{ live: string; stored: string }> {
  const created = await api("POST", "/api/bots", { name: `Fixture ${instanceId}`, modelSelection: { instanceId, model: "claude-sonnet-5" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const from = stream.frames.length;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Say it." })).status).toBe(202);
  const mine = () => stream.frames.slice(from).filter(f => f?.kind === "runtime" && f.event?.threadId === bot.threadId);
  expect(await poll(() => mine().some(f => f.event?.type === "turn.completed") ? true : null, 90_000)).toBe(true);
  const live = () => mine().filter(f => f.event?.type === "content.delta" && f.event?.streamKind === "assistant_text").map(f => String(f.event.delta)).join("");
  await poll(() => /stay\.|works\.|banana/.test(live()) ? true : null, 5_000);
  const rows = await poll(async () => {
    const page = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body;
    const replies = (page?.messages ?? []).filter((row: { role: string; kind: string; provenance?: string }) => row.role === "bot" && row.kind === "text" && row.provenance === "provider");
    return replies.length ? replies : null;
  }, 15_000);
  return { live: live(), stored: (rows ?? []).map((row: { text: string }) => row.text).join("\n") };
}

describe("q1025-pwmask: a password said in words is masked in the owner's chat while the bot types and in the stored reply", () => {
  const seen: Record<string, { live: string; stored: string }> = {};
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      const fs=await import('node:fs'); const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      Object.assign(cfg.instances, ${JSON.stringify(INSTANCES)});
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    stream = await openSse(`${fixture.info.url}/api/events`, headers);
  }, 90_000);
  afterAll(async () => { stream?.close(); await fixture?.close(); });

  it("TURNS the four replies run to their end and stream", async () => {
    for (const id of ["j6", "said", "prose", "passcode"]) seen[id] = await run(id);
    // reach guard: each reply streamed live and was stored, so the rows below read the real stream and the real row
    for (const id of ["j6", "said", "prose", "passcode"]) { expect(seen[id]!.live, id).not.toBe(""); expect(seen[id]!.stored, id).not.toBe(""); }
  }, 400_000);

  it("J6-LIVE the J6 reply streams in place with the key and the password masked, never any part of them, and the fruit words shown", () => {
    expect(seen.j6!.live).not.toMatch(/hun|AbCdEfGh/);
    expect(seen.j6!.live).toContain("Then password «redacted 7 chars» apple+banana");
  });

  it("J6-STORED the stored J6 reply keeps the password masked and the fruit words readable", () => {
    expect(seen.j6!.stored).not.toMatch(/hunter2|AbCdEfGh/);
    expect(seen.j6!.stored).toContain("password «redacted 7 chars» apple+banana");
  });

  it("SAID-LIVE `password is hunter2` and `passcode: 4471`, each split over two deltas, are never shown, nor any part of them, while it streams", () => {
    expect(seen.said!.live).not.toMatch(/hun|4471|!!!/);
    expect(seen.said!.live).toContain("«redacted");
  });

  // the `passcode:` label masks its phrase up to the full stop, as `pin: 4471 opens it.` does on v6a (label rule, ARBITER arb-pwmask-r2)
  it("SAID-STORED the stored reply masks the same two tokens in place and keeps every other word", () => {
    expect(seen.said!.stored).toBe("First line stays.\nYour password is «redacted 7 chars». I forgot my password yesterday. The passcode: «redacted 13 chars». Backup passcode: «redacted 3 chars» too. Plain words stay.");
  });

  it("PASSCODE `passcode: 4471` split over two deltas is never shown while it streams, and the stored reply masks it in place", () => {
    expect(seen.passcode!.live).not.toMatch(/4471/);
    expect(seen.passcode!.live).toContain("«redacted");
    expect(seen.passcode!.stored).toBe("Door code below.\nThe passcode: «redacted 4 chars»\nPlain words stay.");
  });

  it("PROSE a reply that only talks about passwords (no password in it) stays readable word for word, live and stored (no turn latch)", () => {
    expect(seen.prose!.live).toBe(PROSE.join(""));
    expect(seen.prose!.stored).toBe(PROSE.join(""));
  });
});
