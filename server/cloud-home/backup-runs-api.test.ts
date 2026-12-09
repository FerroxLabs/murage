// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The owner's log of staff "back up now" triggers, over real HTTP on a booted server: only the owner's desktop proof reads it, and an
// entry shows the run id, times, outcome and verify booleans, never a path, a snapshot id or anything else the file might hold.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
// The runner publishes the owner copy into the home server's own data folder (BACKUP_RUNS_NAME); the test seeds exactly that file.
const file = () => join(fixture.info.dataDir, "backup-runs.json");
const entry = (runId: string, at: number, extra: Record<string, unknown> = {}) => ({ runId, requestId: runId, at, finishedAt: at + 5, trigger: "staff", outcome: "done", joined: false, verify: { ok: true, snapshot: true, checked: true }, ...extra });
const read = (authorized = true) => fetch(fixture.info.url + "/api/cloud/backup-runs", { headers: authorized ? headers : {} });

beforeAll(async () => {
  const seeded = JSON.stringify({ runs: [
    entry("run-old", 1000),
    entry("run-new", 2000, { joined: true, path: "/data/home/private-notes.txt", snapshotId: "f".repeat(64), outcome: "failed", verify: { ok: false, snapshot: false, checked: false, repository: "sftp:secret@host" } }),
    { runId: "../escape", requestId: "x", at: 1, finishedAt: 2, trigger: "staff", outcome: "done" },
    { runId: "run-other", requestId: "x", at: 1, finishedAt: 2, trigger: "owner", outcome: "done" },
  ] });
  fixture = await launchVerificationServer(process.env, undefined, { seedFiles: { "backup-runs.json": seeded } });
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 60000);
afterAll(async () => { await fixture?.close(); });

describe("GET /api/cloud/backup-runs", () => {
  it("lists the staff triggers newest first with only the run id, times, outcome and verify booleans", async () => {
    const res = await read();
    expect(res.status).toBe(200);
    const body = await res.json() as { runs: Record<string, unknown>[] };
    expect(body.runs.map(r => r.runId)).toEqual(["run-new", "run-old"]);
    expect(body.runs[0]).toEqual({ runId: "run-new", requestId: "run-new", at: 2000, finishedAt: 2005, trigger: "staff", outcome: "failed", joined: true, ran: false, verify: { ok: false, snapshot: false, checked: false } });
    expect(JSON.stringify(body)).not.toMatch(/private-notes|sftp:|ffffffff|escape/);
  });
  it("is the owner's alone: no desktop proof is refused", async () => {
    expect((await read()).status).toBe(200);
    expect((await read(false)).status).toBe(404);
  });
  it("answers an empty list when the runner has written nothing yet", async () => {
    writeFileSync(file(), "not json");
    expect(await (await read()).json()).toEqual({ runs: [] });
  });
});
