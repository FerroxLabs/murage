// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Test fixture (owner q1026-realengine): five real-engine canary receipts plus their evidence files, written into a
// receipts dir the way scripts/smoothness/real-engine.mjs writes them. `over(engine)` changes one receipt,
// `evidenceOver(engine)` changes one evidence file before it is hashed, `after(dir)` tampers once everything is written.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FULL_RUN_JOBS, REQUIRED_JOB } from "../release-ci-gate.mjs";

export const FIXTURE_ENGINES = ["claude", "codex", "gemini", "fuigo", "opencode"];
export const sha256 = value => createHash("sha256").update(value).digest("hex");

/** GitHub CLI responses for the release's source repository and CI attempt. */
export function custodyResponses(repository, sha, { headSha = sha, custody = "success" } = {}) {
  const jobs = [...FULL_RUN_JOBS, REQUIRED_JOB]
    .filter(name => name !== "repository custody" || custody !== null)
    .map(name => ({ name, conclusion: name === "repository custody" ? custody : "success" }));
  return {
    [`repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=50`]:
      JSON.stringify([{ id: 11, run_attempt: 2, head_sha: headSha, status: "completed", conclusion: "success" }]),
    [`repos/${repository}/actions/runs/11/attempts/2/jobs?per_page=100`]: jobs.map(job => JSON.stringify(job)).join("\n"),
  };
}

export function fixtureEvidence(engine, sha, over = {}) {
  return { schema: "murage-real-engine-evidence/1", engine, tree: sha, mode: "packaged", engines: "real",
    realEngine: { engine, cards: 1, steers: 1, stopped: 1, completed: 1 }, ...over };
}

export function fixtureReceipt(engine, sha, packageName, packageBytes, evidenceBytes, over = {}) {
  const os = packageName.endsWith("-setup.exe") ? "win32" : packageName.endsWith(".zip") ? "darwin" : "linux";
  return { schema: "murage-real-engine-receipt/1", engine, sha, status: "PASS", rc_sha: sha, os, engine_version: `${engine} 1.0.0`,
    at: new Date(Date.now() - 3_600_000).toISOString(), pass: true,
    // A self-declared tool turn, which b88ce68d79 accepted on its own; the checker now reads the evidence file instead.
    tool_turn: { cards: 1, completed: 1 },
    evidence: { file: `evidence-real-engine-${engine}.json`, sha256: sha256(evidenceBytes) },
    package: { name: packageName, sha256: sha256(packageBytes) }, ...over };
}

/** Writes real-engine-<engine>.json + evidence-real-engine-<engine>.json for every engine in `engines`. */
export function writeReceipts(dir, { sha, packageName, packageBytes, engines = FIXTURE_ENGINES, over = () => ({}), evidenceOver = () => ({}) }) {
  mkdirSync(dir, { recursive: true });
  for (const engine of engines) {
    const evidenceBytes = JSON.stringify(fixtureEvidence(engine, sha, { package: { name: packageName, sha256: sha256(packageBytes) }, ...evidenceOver(engine) }));
    writeFileSync(join(dir, `evidence-real-engine-${engine}.json`), evidenceBytes);
    writeFileSync(join(dir, `real-engine-${engine}.json`), JSON.stringify(fixtureReceipt(engine, sha, packageName, packageBytes, evidenceBytes, over(engine))));
  }
}
