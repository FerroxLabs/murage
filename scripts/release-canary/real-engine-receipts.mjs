// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING R13E: the real-engine verdict for a release comes from our own real canary turns on the RC's signed
// packages. Each engine's canary (scripts/smoothness/real-engine.mjs) writes one receipt; this checks them against the
// staged SHA256SUMS. Missing, old, foreign, failed or unmatched = refused. There is no waiver and no free-text input.
// Each receipt names its evidence file (the canary's tool-turn counts, no message text) and that file's sha256; a
// receipt whose evidence is missing, does not match, or shows no tool turn for this engine and RC is refused. The evidence
// also names the package the canary unpacked and drove; it must be the receipt's package, the staged asset for its OS.
// NAMED LIMIT (MAIN-RULING R13E): receipts are not signed. This gate protects us from FORGETTING an engine or using an
// old or foreign package, not from the person who runs our own release.
//
// Usage: SHA=<40-hex RC sha> node scripts/release-canary/real-engine-receipts.mjs <receipts-dir> <SHA256SUMS>
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

export const RECEIPT_SCHEMA = "murage-real-engine-receipt/1";
export const RECEIPT_ENGINES = ["claude", "codex", "gemini", "fuigo", "opencode"];
export const RECEIPT_MAX_AGE_MS = 72 * 3_600_000;
const OSES = ["linux", "darwin", "win32"];
/** The one staged asset per OS a canary unpacks and runs (scripts/smoothness/real-engine.mjs unpackPackage). */
export const PACKAGE_KINDS = { linux: /\.AppImage$/, darwin: /\.zip$/, win32: /-setup\.exe$/ };

/** "<sha256>  <name>" lines -> Map(name -> sha256). */
export function parseSums(text) {
  const sums = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^([0-9a-f]{64}) [ *]?(\S.*)$/.exec(line.trim());
    if (match) sums.set(match[2], match[1]);
  }
  return sums;
}

export function verifyReceipts({ receipts, sha, sums, dir, now = Date.now() }) {
  const refuse = reason => ({ ok: false, reason });
  if (!/^[0-9a-f]{40}$/.test(String(sha))) return refuse("RC SHA is not 40 hex");
  if (!Array.isArray(receipts)) return refuse("receipts are not a list");
  const byEngine = new Map();
  for (const receipt of receipts) {
    const engine = receipt?.engine;
    if (!RECEIPT_ENGINES.includes(engine)) return refuse(`receipt for unknown engine ${JSON.stringify(engine)}`);
    if (byEngine.has(engine)) return refuse(`${engine}: more than one receipt`);
    byEngine.set(engine, receipt);
  }
  for (const engine of RECEIPT_ENGINES) {
    const receipt = byEngine.get(engine);
    if (!receipt) return refuse(`${engine}: no receipt`);
    if (receipt.schema !== RECEIPT_SCHEMA) return refuse(`${engine}: not a ${RECEIPT_SCHEMA} receipt`);
    if (receipt.rc_sha !== sha) return refuse(`${engine}: receipt is for ${JSON.stringify(receipt.rc_sha)}, not RC ${sha}`);
    if (receipt.pass !== true) return refuse(`${engine}: canary did not pass`);
    const file = receipt.evidence?.file;
    if (typeof file !== "string" || basename(file) !== file || !/^evidence-real-engine-[a-z]+\.json$/.test(file)) return refuse(`${engine}: receipt names no evidence file`);
    let bytes;
    try { bytes = readFileSync(join(dir, file)); } catch { return refuse(`${engine}: evidence ${file} is missing`); }
    if (createHash("sha256").update(bytes).digest("hex") !== receipt.evidence.sha256) return refuse(`${engine}: evidence ${file} does not match its receipt`);
    let evidence;
    try { evidence = JSON.parse(bytes.toString("utf8")); } catch { return refuse(`${engine}: evidence ${file} is unreadable`); }
    if (evidence?.engine !== engine || evidence?.tree !== sha || evidence.realEngine?.engine !== engine) return refuse(`${engine}: evidence ${file} is for another engine or RC`);
    if (evidence.mode !== "packaged" || evidence.engines !== "real") return refuse(`${engine}: evidence ${file} is not a real engine on a packaged app`);
    if (!(evidence.realEngine.cards >= 1 && evidence.realEngine.completed >= 1)) return refuse(`${engine}: no real turn with a tool`);
    if (!OSES.includes(receipt.os)) return refuse(`${engine}: OS ${JSON.stringify(receipt.os)} is not one of ${OSES.join(", ")}`);
    if (typeof receipt.engine_version !== "string" || !receipt.engine_version.trim()) return refuse(`${engine}: no engine version`);
    const age = now - Date.parse(receipt.at);
    if (!Number.isFinite(age) || age < 0 || age > RECEIPT_MAX_AGE_MS) return refuse(`${engine}: receipt time ${JSON.stringify(receipt.at)} is invalid, in the future or older than 72 h`);
    const name = receipt.package?.name, hash = receipt.package?.sha256;
    if (!PACKAGE_KINDS[receipt.os].test(String(name))) return refuse(`${engine}: package ${JSON.stringify(name)} is not a ${receipt.os} package`);
    if (!sums.has(name)) return refuse(`${engine}: package ${JSON.stringify(name)} is not a staged asset`);
    if (sums.get(name) !== hash) return refuse(`${engine}: package ${name} sha256 differs from the staged asset`);
    // The canary unpacks and drives the package it names (real-engine.mjs unpackPackage); evidence without it ran another app.
    if (evidence.package?.name !== name || evidence.package?.sha256 !== hash) return refuse(`${engine}: the app the canary ran was not unpacked from the package its receipt names`);
  }
  return { ok: true, reason: `all five real engines passed a tool turn on the staged packages of RC ${sha} within 72 h` };
}

/** Throws unless the receipts in `dir` pass for RC `sha` against `sums` (name -> sha256 hex). Used before publish. */
export function requireReceipts(dir, sha, sums) {
  let verdict;
  try {
    verdict = verifyReceipts({ receipts: readReceipts(dir), sha, sums, dir });
  } catch (error) {
    verdict = { ok: false, reason: `receipts unreadable: ${error.code ?? error.name}` };
  }
  if (!verdict.ok) throw new Error(`REAL-ENGINE RECEIPTS: ${verdict.reason}; refusing release`);
  return verdict.reason;
}

export function readReceipts(dir) {
  return readdirSync(dir).filter(name => /^real-engine-.*\.json$/.test(name)).sort()
    .map(name => JSON.parse(readFileSync(join(dir, name), "utf8")));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, sumsFile] = process.argv.slice(2);
  try {
    console.log(`REAL-ENGINE RECEIPTS: ${requireReceipts(dir, process.env.SHA, parseSums(readFileSync(sumsFile, "utf8")))}`);
  } catch (error) {
    console.error(`::error::${error.message.startsWith("REAL-ENGINE RECEIPTS:") ? error.message : `REAL-ENGINE RECEIPTS: SHA256SUMS unreadable: ${error.code ?? error.name}; refusing release`}`);
    process.exit(1);
  }
}
