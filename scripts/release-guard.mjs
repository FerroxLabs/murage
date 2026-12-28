import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { requireRepositoryCustody } from "./release-ci-gate.mjs";

// Bootstrap must work in a clean checkout before zod/vitest exist. No lifecycle
// scripts or release credentials are used here; every mutation still imports
// and calls the unchanged prerequisite below.
export function bootstrapDependencies(run = spawnSync) {
  const result = run("npm", ["exec", "--yes", "--ignore-scripts", "--package=pnpm@10.33.0", "--",
    "pnpm", "install", "--frozen-lockfile", "--ignore-scripts"], { stdio: "inherit", timeout: 10 * 60_000 });
  if (result.error || result.status !== 0) throw new Error("release dependency bootstrap failed");
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href && process.argv[2] === "bootstrap") {
  bootstrapDependencies();
  process.exit(0);
}
const { assertSignalReleaseReady } = await import("./signal-release-prerequisites.mjs");

export const RELEASE_REPO = "FerroxLabs/murage-releases";

// This release lane ships stable versions. BigInt avoids silently rounding
// large components, and canonical syntax excludes leading zeros and v prefixes.
export function parseVersion(value) {
  if (typeof value !== "string" || value.trim() !== value ||
      !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) {
    throw new Error("expected a canonical stable X.Y.Z version");
  }
  return value.split(".").map(BigInt);
}

export function shouldRelease(current, previous) {
  const after = parseVersion(current);
  const before = parseVersion(previous);
  for (let i = 0; i < 3; i++) {
    if (after[i] < before[i]) throw new Error(`${current} is a downgrade from ${previous}`);
    if (after[i] > before[i]) return true;
  }
  return false;
}

export function nextVersion(current, bump, requested) {
  const next = parseVersion(current);
  if (bump === "patch") next[2]++;
  else if (bump === "minor") { next[1]++; next[2] = 0n; }
  else if (bump === "custom") {
    const custom = String(requested ?? "").replace(/^v/, "");
    if (!shouldRelease(custom, current)) throw new Error("next version must be newer");
    return custom;
  } else throw new Error("unknown version bump");
  return next.join(".");
}

const execute = (command, args, options) => spawnSync(command, args, {
  encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
  timeout: (args[0] === "run" && args[1] === "download") || args.some(arg => arg.startsWith("https://uploads.github.com/")) ? 10 * 60_000 : 30_000,
  ...options,
});

export const DRAFT_CONFIRM_ATTEMPTS = 6;
export const DRAFT_CONFIRM_BACKOFF_MS = 2_000;
// Synchronous wait (the guard is synchronous end to end). Test runners pass a
// fake `run` and get a no-op so the suite never sleeps.
function pause(ms, run) {
  if (run !== execute) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function checked(command, args, run) {
  const result = run(command, args);
  if (result.error || result.status !== 0) {
    // CLI errors can include response bodies, paths, or credentials. Emit only
    // numeric status and fixed classifications, never the raw stdout/stderr.
    const text = `${String(result.stderr ?? "").slice(0, 65536)}\n${String(result.stdout ?? "").slice(0, 65536)}`;
    const http = text.match(/\bHTTP(?:\/\S+)?\s+([45]\d{2})\b/)?.[1] ?? "unknown";
    const reasons = [
      [/resource not accessible/i, "resource-access-denied"],
      [/bad credentials/i, "invalid-credentials"],
      [/workflow.*scope|scope.*workflow/i, "workflow-scope-required"],
      [/repository is empty/i, "empty-repository"],
      [/validation failed/i, "validation-failed"],
      [/already exists/i, "already-exists"],
      [/could not resolve host|no such host/i, "dns-failure"],
      [/no such file or directory/i, "local-file-missing"],
    ];
    const reason = reasons.find(([pattern]) => pattern.test(text))?.[1] ?? "unclassified";
    const processError = ["ETIMEDOUT", "ENOENT", "EACCES", "ENOBUFS"].includes(result.error?.code)
      ? result.error.code : result.error ? "other" : "none";
    const operation = command === "gh" && args[0] === "release" && args[1] === "create" ? "gh release create" : `${command} ${args[0]}`;
    throw new Error(`${operation} failed (exit=${Number.isInteger(result.status) ? result.status : "none"}, HTTP=${http}, reason=${reason}, process=${processError}); refusing to proceed`);
  }
  return result.stdout;
}

/** Read the HTTP status itself, never interpret arbitrary gh failure as 404. */
export function apiGet(endpoint, { allow404 = false, run = execute } = {}) {
  const result = run("gh", ["api", "--include", "--method", "GET", endpoint]);
  const text = String(result.stdout ?? "");
  const status = Number(text.match(/^HTTP\/\S+ (\d{3})\b/)?.[1]);
  if (!result.error && status === 404 && result.status !== 0 && allow404) return null;
  if (result.error || result.status !== 0 || status !== 200) {
    throw new Error(`GitHub lookup failed (HTTP ${status || "unknown"}); refusing to proceed`);
  }
  const separator = text.match(/\r?\n\r?\n/);
  if (!separator) throw new Error("GitHub lookup returned malformed HTTP output");
  return JSON.parse(text.slice(separator.index + separator[0].length));
}

function releaseRecord(value, version, id) {
  if (!value || !Number.isSafeInteger(value.id) || value.id <= 0 ||
      value.tag_name !== `v${version}` || typeof value.draft !== "boolean" ||
      !Array.isArray(value.assets) || (id !== undefined && value.id !== id)) {
    throw new Error("GitHub returned an invalid or different release");
  }
  return value;
}

export function findRelease(version, run = execute) {
  parseVersion(version);
  // Anonymous/read-only views can omit drafts. Require a repository view
  // proving push access before interpreting a missing release as absence.
  const repo = apiGet(`repos/${RELEASE_REPO}`, { run });
  if (repo?.permissions?.push !== true) throw new Error("release token must have push access to the releases repository");
  const release = apiGet(`repos/${RELEASE_REPO}/releases/tags/v${version}`, { allow404: true, run });
  if (release) return releaseRecord(release, version);
  // The tag endpoint documents published releases. Search authenticated draft
  // listings too; a 404 alone must never cause creation over an existing draft.
  for (let page = 1; page <= 100; page++) {
    const releases = apiGet(`repos/${RELEASE_REPO}/releases?per_page=100&page=${page}`, { run });
    if (!Array.isArray(releases)) throw new Error("invalid release listing");
    const matches = releases.filter(item => item?.tag_name === `v${version}`);
    if (matches.length > 1) throw new Error("multiple releases claim the same version");
    if (matches.length) return releaseRecord(matches[0], version);
    if (releases.length < 100) return null;
  }
  throw new Error("release listing exceeded its bound; refusing to assume absence");
}

export function assertDraft(version, id, run = execute) {
  parseVersion(version);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("invalid release ID");
  const release = releaseRecord(apiGet(`repos/${RELEASE_REPO}/releases/${id}`, { run }), version, id);
  if (!release.draft || release.immutable === true) throw new Error(`v${version} is published or immutable; refusing to mutate it`);
  return release;
}

const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const digestPending = (asset) => asset?.digest === null || asset?.digest === undefined || asset?.digest === "";

/** sha256 digests of the staged release assets, in GitHub's `sha256:<hex>` form. */
export function stagedDigests(directory) {
  const names = readdirSync(directory).sort();
  if (!names.length) throw new Error("no release assets staged");
  return new Map(names.map(name => {
    const file = join(directory, name);
    if (!statSync(file).isFile()) throw new Error("release assets must be regular files");
    return [name, `sha256:${createHash("sha256").update(readFileSync(file)).digest("hex")}`];
  }));
}

/** Compare one draft metadata view with the staged digests. `unreported` lists
 * assets GitHub has not yet computed a digest for (it does so asynchronously);
 * every other list is a failure that waiting cannot repair. */
export function compareDraftAssets(expected, assets) {
  if (!(expected instanceof Map) || expected.size === 0) throw new Error("no staged release assets to compare");
  if (!Array.isArray(assets)) throw new Error("draft metadata has no asset list");
  const names = assets.map(asset => String(asset?.name));
  return {
    missing: [...expected.keys()].filter(name => !names.includes(name)),
    unexpected: names.filter(name => !expected.has(name)),
    duplicated: [...new Set(names.filter((name, index) => names.indexOf(name) !== index))],
    notUploaded: assets.filter(asset => asset?.state !== "uploaded").map(asset => String(asset?.name)),
    unreported: assets.filter(digestPending).map(asset => String(asset?.name)),
    mismatched: assets.filter(asset => !digestPending(asset) && (typeof asset.digest !== "string" ||
      !SHA256_DIGEST.test(asset.digest) || expected.get(String(asset.name)) !== asset.digest)).map(asset => String(asset?.name)),
  };
}

/** The non-waitable failures of a comparison, or null. */
export function draftAssetFailure(report) {
  const parts = [
    ["missing", report.missing], ["unexpected", report.unexpected], ["duplicated", report.duplicated],
    ["not finished uploading", report.notUploaded], ["digest mismatch", report.mismatched],
  ].filter(([, names]) => names.length).map(([label, names]) => `${label}: ${names.join(", ")}`);
  return parts.length ? parts.join("; ") : null;
}

/** Publication gate: every staged asset is on the draft, uploaded, and carries
 * a GitHub digest equal to the staged bytes. A missing digest holds. */
export function assertCompleteDraftDigests(expected, assets) {
  const report = compareDraftAssets(expected, assets);
  const failure = draftAssetFailure(report);
  if (failure) throw new Error(`draft assets do not match the staged bytes (${failure}); refusing to publish`);
  if (report.unreported.length) {
    throw new Error(`GitHub has not reported a digest for ${report.unreported.length} asset(s): ${report.unreported.join(", ")}; holding publication`);
  }
}

/** Asset authorization owner: win-sac-sign; publication consumer owner: MAIN.
 * Publish only the exact local bytes validated by the promotion gate. */
export function publishDraft(version, id, assetsDir, run = execute, authenticatedDigests, env = process.env) {
  assertSignalReleaseReady();
  if (!assetsDir) throw new Error("local release assets required; holding publication");
  const staged = stagedDigests(assetsDir), expected = authenticatedDigests ?? staged;
  if (!(expected instanceof Map) || expected.size !== staged.size || [...staged].some(([name, digest]) => expected.get(name) !== digest)) {
    throw new Error("local assets differ from authenticated bytes; refusing to publish");
  }
  requireRepositoryCustody({ repository: env.GITHUB_REPOSITORY, sha: env.SHA }, (command, args, options) =>
    run(command, args, { ...options, env: env.RELEASE_CI_TOKEN ? { ...env, GH_TOKEN: env.RELEASE_CI_TOKEN } : env }));
  const draft = assertDraft(version, id, run);
  assertCompleteDraftDigests(expected, draft.assets);
  // Rings B6 (designs/RINGS-DESIGN.md section 5): publishing is day 0 of the calendar. The release is always a
  // prerelease that is NOT latest, so no shipped client and no README button sees it; only the ring manifest
  // names it, and only `ring promote-all` with its gates makes it latest.
  checked("gh", ["api", "--method", "PATCH", `repos/${RELEASE_REPO}/releases/${id}`,
    "--field", "draft=false", "--field", "prerelease=true", "--raw-field", "make_latest=false"], run);
  const release = releaseRecord(apiGet(`repos/${RELEASE_REPO}/releases/${id}`, { run }), version, id);
  if (release.draft) throw new Error("publication was not confirmed");
  if (release.prerelease !== true) throw new Error("the published release is not a prerelease; refusing to report day 0");
}

/** Any edit of a release body clears its tag: GitHub turns the release into "untagged-<hash>" (seen on 1.0.3 and 1.0.3.1).
 * So the body PATCH is always followed at once, even when it failed part way, by a PATCH that sets tag_name,
 * target_commitish and name again, and then the release is verified: its record, and for a published release the tag
 * on the remote (git ls-remote) and the releases/latest API. */
export function setReleaseBody(version, id, notesFile, target, run = execute) {
  assertSignalReleaseReady();
  parseVersion(version);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("release id must be a positive integer");
  if (!/^[A-Za-z0-9._/-]+$/.test(String(target ?? ""))) throw new Error("target_commitish must be a branch name or commit SHA");
  if (!statSync(notesFile).isFile()) throw new Error("release notes must be a regular file");
  const endpoint = `repos/${RELEASE_REPO}/releases/${id}`;
  try {
    checked("gh", ["api", "--method", "PATCH", endpoint, "--field", `body=@${notesFile}`], run);
  } finally {
    checked("gh", ["api", "--method", "PATCH", endpoint, "--raw-field", `tag_name=v${version}`,
      "--raw-field", `target_commitish=${target}`, "--raw-field", `name=Murage ${version}`], run);
  }
  return verifyReleaseTag(version, id, run);
}

/** The release still carries its tag and title; a published one also has the tag on the remote. Rings (B6): a
 * prerelease (day 0/1) must NOT be releases/latest; a promoted release (prerelease=false) must be. */
export function verifyReleaseTag(version, id, run = execute) {
  const release = releaseRecord(apiGet(`repos/${RELEASE_REPO}/releases/${id}`, { run }), version, id);
  if (release.name !== `Murage ${version}`) throw new Error(`release ${id} is titled ${JSON.stringify(release.name)}, not "Murage ${version}"`);
  if (release.draft) return release;
  const refs = String(checked("git", ["ls-remote", "--tags", `https://github.com/${RELEASE_REPO}.git`, `refs/tags/v${version}`], run));
  if (!refs.split("\n").some(line => line === `${line.slice(0, 40)}\trefs/tags/v${version}` && /^[0-9a-f]{40}$/.test(line.slice(0, 40)))) {
    throw new Error(`tag v${version} is not on ${RELEASE_REPO}; refusing to report the release as published`);
  }
  const latest = apiGet(`repos/${RELEASE_REPO}/releases/latest`, { run });
  if (release.prerelease === true) {
    if (latest?.id === id || latest?.tag_name === `v${version}`) throw new Error(`v${version} is a prerelease but releases/latest; refusing`);
    return release;
  }
  if (latest?.id !== id || latest?.tag_name !== `v${version}`) {
    throw new Error(`releases/latest is ${latest?.tag_name ?? "missing"}, not v${version}`);
  }
  return release;
}

/** Capability-db diff baseline (B6): the newest PUBLISHED release older than `version`, prereleases included, so
 * an N+1 cut during N's day 0-2 diffs against N, not N-1. Returns {tag, url} (url "" = that release has no export). */
export function capabilityBaseline(releases, version) {
  parseVersion(version);
  if (!Array.isArray(releases)) throw new Error("release listing is not an array");
  const older = releases.filter(r => r && r.draft === false && /^v\d+\.\d+\.\d+$/.test(String(r.tag_name)) && Array.isArray(r.assets))
    .map(r => ({ r, v: parseVersion(r.tag_name.slice(1)) }))
    .filter(({ v }) => compareParsed(v, parseVersion(version)) < 0)
    .sort((a, b) => compareParsed(b.v, a.v));
  if (!older.length) throw new Error(`no published release older than v${version}`);
  const { r } = older[0];
  return { tag: r.tag_name, url: r.assets.find(a => /^capability-db-.*\.json$/.test(a.name))?.browser_download_url ?? "" };
}
function compareParsed(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  return 0;
}

// Rings (designs/RINGS-DESIGN.md sections 5-6; MAIN-RULING 2026-11-27 option A). Every GitHub write a ring op makes
// lives here, behind the same release prerequisite as every other release mutation: the promote flip, pin-latest
// and the one-commit rings branch write. scripts/release-rings.mjs holds the gates and the order and reaches these
// only as `ringWriters`; release.yml reaches them only through the fixed commands `ring-publish-internal` and
// `ring-op`, which also import the signing key themselves (no shell step holds it).
const RINGS_BRANCH = "rings", RINGS_MANIFEST = "rings/rings.json", RINGS_SIGNATURE = "rings/rings.json.asc";

/** promote-all's flip: v stops being a prerelease and becomes releases/latest (release-rings.mjs gates it). */
export function promoteRingRelease(id, run = execute) {
  assertSignalReleaseReady();
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("release id must be a positive integer");
  checked("gh", ["api", "--method", "PATCH", `repos/${RELEASE_REPO}/releases/${id}`, "--field", "prerelease=false", "--raw-field", "make_latest=true"], run);
}

/** Section 6 pin-latest: the previous release becomes latest, the bad one goes back to prerelease, then both are verified.
 * Each half is written only when it is still missing, so running it again finishes a try that stopped half way.
 * A rollback only goes back to an older release that was already promoted: never a D0/D1 prerelease (Astra r4). */
export function pinLatest(bad, previous, run = execute) {
  assertSignalReleaseReady();
  parseVersion(bad); parseVersion(previous);
  if (compareParsed(parseVersion(previous), parseVersion(bad)) >= 0) throw new Error(`ring-op refused: previous ${previous} must be older than ${bad}`);
  const badRelease = apiGet(`repos/${RELEASE_REPO}/releases/tags/v${bad}`, { run });
  const previousRelease = apiGet(`repos/${RELEASE_REPO}/releases/tags/v${previous}`, { run });
  if (badRelease?.tag_name !== `v${bad}` || previousRelease?.tag_name !== `v${previous}` || previousRelease.draft !== false) throw new Error("ring-op refused: pin-latest needs both published releases");
  if (previousRelease.prerelease !== false) throw new Error(`ring-op refused: v${previous} is a prerelease; pin-latest never makes an unpromoted release latest`);
  // A rollback run again after a newer release became latest must never replace it.
  const before = apiGet(`repos/${RELEASE_REPO}/releases/latest`, { run });
  if (compareParsed(parseVersion(String(before?.tag_name ?? "").replace(/^v/, "")), parseVersion(bad)) > 0) throw new Error(`ring-op refused: releases/latest is ${before.tag_name}, newer than v${bad}; nothing was changed`);
  if (![`v${bad}`, `v${previous}`].includes(before.tag_name)) throw new Error(`ring-op refused: releases/latest is ${before.tag_name}, neither v${bad} nor v${previous}; run it again with previous=${before.tag_name.replace(/^v/, "")}`);
  if (before.tag_name !== `v${previous}`) checked("gh", ["api", "--method", "PATCH", `repos/${RELEASE_REPO}/releases/${previousRelease.id}`, "--field", "prerelease=false", "--raw-field", "make_latest=true"], run);
  if (badRelease.prerelease !== true) checked("gh", ["api", "--method", "PATCH", `repos/${RELEASE_REPO}/releases/${badRelease.id}`, "--field", "prerelease=true", "--raw-field", "make_latest=false"], run);
  const latest = apiGet(`repos/${RELEASE_REPO}/releases/latest`, { run });
  if (latest?.tag_name !== `v${previous}`) throw new Error(`releases/latest is ${latest?.tag_name ?? "missing"}, not v${previous}`);
  if (apiGet(`repos/${RELEASE_REPO}/releases/tags/v${bad}`, { run })?.prerelease !== true) throw new Error(`v${bad} is not a prerelease again; run it again`);
}

/** Write rings.json + rings.json.asc in ONE commit on the rings branch (git data API). `parent` = the commit the op
 * read its manifest from; the ref update is fast-forward only, so if another op wrote since, GitHub refuses it and
 * this op fails red instead of overwriting (Astra r4 pass 1). */
export function writeRingsBranch({ bytes, signature }, { message, parent, run = execute }) {
  assertSignalReleaseReady();
  if (parent === undefined) throw new Error("writeRingsBranch needs the commit the manifest was read from");
  const post = (args) => JSON.parse(String(checked("gh", ["api", "--method", "POST", ...args], run)));
  const manifestBlob = post([`repos/${RELEASE_REPO}/git/blobs`, "--raw-field", `content=${Buffer.from(bytes).toString("base64")}`, "--raw-field", "encoding=base64"]).sha;
  const signatureBlob = post([`repos/${RELEASE_REPO}/git/blobs`, "--raw-field", `content=${Buffer.from(signature).toString("base64")}`, "--raw-field", "encoding=base64"]).sha;
  const parentTree = parent ? apiGet(`repos/${RELEASE_REPO}/git/commits/${parent}`, { run }).tree.sha : null;
  const entry = (path, sha) => ["--raw-field", `tree[][path]=${path}`, "--raw-field", "tree[][mode]=100644", "--raw-field", "tree[][type]=blob", "--raw-field", `tree[][sha]=${sha}`];
  const tree = post([`repos/${RELEASE_REPO}/git/trees`, ...(parentTree ? ["--raw-field", `base_tree=${parentTree}`] : []), ...entry(RINGS_MANIFEST, manifestBlob), ...entry(RINGS_SIGNATURE, signatureBlob)]).sha;
  const commit = post([`repos/${RELEASE_REPO}/git/commits`, "--raw-field", `message=${message}`, "--raw-field", `tree=${tree}`, ...(parent ? ["--raw-field", `parents[]=${parent}`] : [])]).sha;
  if (parent) checked("gh", ["api", "--method", "PATCH", `repos/${RELEASE_REPO}/git/refs/heads/${RINGS_BRANCH}`, "--raw-field", `sha=${commit}`, "--field", "force=false"], run);
  else post([`repos/${RELEASE_REPO}/git/refs`, "--raw-field", `ref=refs/heads/${RINGS_BRANCH}`, "--raw-field", `sha=${commit}`]);
  return commit;
}

/** The writers release-rings.mjs runRingOp may use, bound to one command runner. */
export function ringWriters(run = execute) {
  return {
    promoteRelease: (id) => promoteRingRelease(id, run),
    pinLatest: (bad, previous) => pinLatest(bad, previous, run),
    writeRingsBranch: (signed, { message, parent }) => writeRingsBranch(signed, { message, parent, run }),
  };
}

/** The ring signing key: imported from RELEASE_GPG_PRIVATE_KEY into a private GNUPGHOME made here, used for one op,
 * then removed. The passphrase goes on stdin, never argv. No shell step of release.yml touches the key. */
export function withRingSigner(env, use, spawn = spawnSync) {
  assertSignalReleaseReady();
  if (!env.GPG_PRIVATE_KEY) throw new Error("RELEASE_GPG_PRIVATE_KEY is not set; no ring manifest can be signed");
  const home = mkdtempSync(join(tmpdir(), "rings-gnupg-"));
  chmodSync(home, 0o700);
  const gpg = (step, args, input) => {
    const result = spawn("gpg", ["--homedir", home, "--batch", "--quiet", ...args], { input, encoding: "utf8", timeout: 60_000 });
    if (result.error || result.status !== 0) throw new Error(`gpg ${step} failed (exit=${Number.isInteger(result.status) ? result.status : "none"}); refusing to proceed`);
  };
  try {
    gpg("import", ["--import"], `${env.GPG_PRIVATE_KEY}\n`);
    return use((bytes) => {
      const dir = mkdtempSync(join(tmpdir(), "rings-sign-"));
      try {
        writeFileSync(join(dir, "rings.json"), bytes);
        gpg("sign", ["--yes", "--pinentry-mode", "loopback", "--passphrase-fd", "0", "--armor", "--detach-sign", "--output", join(dir, "rings.json.asc"), join(dir, "rings.json")], env.GPG_PASSPHRASE ?? "");
        return readFileSync(join(dir, "rings.json.asc"), "utf8");
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  } finally {
    spawn("gpgconf", ["--homedir", home, "--kill", "gpg-agent"], { encoding: "utf8", timeout: 30_000 });
    rmSync(home, { recursive: true, force: true });
  }
}

/** Exercise the token against a unique throwaway draft after qualification. */
export function probeReleaseToken(probe, run = execute) {
  assertSignalReleaseReady();
  if (!/^release-preflight-\d+-\d+$/.test(probe ?? "")) throw new Error("invalid release probe name");
  const draft = JSON.parse(checked("gh", ["api", "--method", "POST", `repos/${RELEASE_REPO}/releases`,
    "--raw-field", `tag_name=${probe}`, "--raw-field", `name=${probe}`, "--field", "draft=true"], run));
  if (!Number.isSafeInteger(draft.id) || draft.id <= 0 || draft.tag_name !== probe || draft.draft !== true) {
    throw new Error("release token probe returned an invalid draft");
  }
  // Bind deletion to the exact draft just created and recheck its identity.
  const current = apiGet(`repos/${RELEASE_REPO}/releases/${draft.id}`, { run });
  if (current.id !== draft.id || current.tag_name !== probe || current.draft !== true || current.immutable === true) {
    throw new Error("release probe changed; refusing deletion");
  }
  checked("gh", ["api", "--method", "DELETE", `repos/${RELEASE_REPO}/releases/${draft.id}`], run);
  return draft.id;
}

/** GitHub's notes endpoint uses POST too; keep it at the same boundary. */
export function generateReleaseNotes(version, repository, target, run = execute) {
  assertSignalReleaseReady();
  parseVersion(version);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") || !/^[a-f0-9]{40}$/.test(target ?? "")) throw new Error("invalid notes source");
  return checked("gh", ["api", "--method", "POST", `repos/${repository}/releases/generate-notes`,
    "--raw-field", `tag_name=v${version}`, "--raw-field", `target_commitish=${target}`, "--jq", ".body"], run);
}

export function uploadDraft(version, directory, notesFile, run = execute) {
  assertSignalReleaseReady();
  parseVersion(version);
  const files = readdirSync(directory).sort().map(name => {
    const file = join(directory, name);
    if (!statSync(file).isFile()) throw new Error("release assets must be regular files");
    const bytes = readFileSync(file);
    return { name, file, size: bytes.length, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
  });
  if (!files.length) throw new Error("no release assets staged");
  let release = findRelease(version, run);
  if (!release) {
    checked("gh", ["release", "create", `v${version}`, "--repo", RELEASE_REPO,
      "--draft", "--title", `Murage ${version}`, "--notes-file", notesFile], run);
    // The draft listing is eventually consistent: run 34655404559 created the
    // draft at 23:11:35Z and the listing one second later did not carry it yet.
    // Re-read with a short backoff before treating the draft as absent; a
    // second `release create` over an unseen draft is exactly what this guard
    // exists to prevent, so absence after the retries is still an error.
    for (let attempt = 0; !release && attempt < DRAFT_CONFIRM_ATTEMPTS; attempt++) {
      if (attempt) pause(DRAFT_CONFIRM_BACKOFF_MS * attempt, run);
      release = findRelease(version, run);
    }
    if (!release) throw new Error("created draft could not be confirmed");
  }
  const id = release.id;
  for (const file of files) {
    // Check immediately before EACH mutation, after long builds and any prior
    // upload. The numeric ID also prevents a changed tag targeting another draft.
    const draft = assertDraft(version, id, run);
    const existing = draft.assets.filter(asset => asset.name === file.name);
    if (existing.length) {
      // A retained upload whose digest GitHub has not computed yet is neither
      // replaced nor trusted here: resuming the job keeps it, and the bounded
      // digest verification that follows holds publication until its digest
      // matches. A digest that is reported must already match.
      if (existing.length !== 1 || existing[0].state !== "uploaded" || existing[0].size !== file.size ||
          (!digestPending(existing[0]) && existing[0].digest !== file.digest)) {
        throw new Error(`existing asset ${file.name} differs from the staged bytes; use a new version or explicitly repair the stopped draft`);
      }
      continue;
    }
    // Never delete or --clobber: a name collision must fail without replacing
    // bytes, even if an external publisher races the draft check.
    checked("gh", ["api", "--method", "POST",
      `https://uploads.github.com/repos/${RELEASE_REPO}/releases/${id}/assets?name=${encodeURIComponent(file.name)}`,
      "--header", "Content-Type: application/octet-stream", "--input", file.file], run);
    assertDraft(version, id, run);
  }
  assertDraft(version, id, run);
  return id;
}

export function inspectReleaseBranch(version, repository, run = execute) {
  parseVersion(version);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "")) throw new Error("invalid source repository");
  const branch = `release/v${version}`;
  const result = run("git", ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]);
  if (result.error || ![0, 2].includes(result.status)) throw new Error("could not inspect the release branch");
  if (result.status === 2) return { branch_exists: false, pr_url: "" };
  const blob = apiGet(`repos/${repository}/contents/package.json?ref=${encodeURIComponent(branch)}`, { run });
  if (blob?.encoding !== "base64" || typeof blob.content !== "string" ||
      JSON.parse(Buffer.from(blob.content, "base64").toString("utf8")).version !== version) {
    throw new Error("existing release branch does not carry the requested version; inspect it before retrying");
  }
  const prs = JSON.parse(checked("gh", ["pr", "list", "--repo", repository, "--head", branch,
    "--base", "main", "--state", "open", "--json", "url"], run));
  if (!Array.isArray(prs) || prs.length > 1 ||
      (prs.length === 1 && !new RegExp(`^https://github\\.com/${repository.replaceAll(".", "\\.")}/pull/\\d+$`).test(prs[0]?.url))) {
    throw new Error("could not identify a unique open release PR");
  }
  return { branch_exists: true, pr_url: prs[0]?.url ?? "" };
}

/** The only updater feed a release build may carry: the public GitHub
 * releases repo, read from the packaged app-update.yml. A qualification
 * build (electron-builder.qualification.yml) carries a generic feed and a
 * qualification cache folder, and is refused here, whatever else it says. */
export function assertReleaseUpdateFeed(text) {
  const fields = new Map();
  let last = "";
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    // A signed Windows build lists its publisher names under publisherName.
    if (last === "publisherName" && /^\s+-\s+\S/.test(line)) continue;
    const match = /^([A-Za-z]+):\s*(.*?)\s*$/.exec(line);
    if (!match) throw new Error("app-update.yml has an unexpected line");
    if (fields.has(match[1])) throw new Error(`app-update.yml repeats ${match[1]}`);
    fields.set(match[1], match[2].replace(/^(['"])(.*)\1$/, "$2"));
    last = match[1];
  }
  if (/qualification/i.test(String(text))) throw new Error("app-update.yml carries a qualification feed");
  if (fields.get("provider") !== "github") throw new Error("app-update.yml is not the GitHub releases feed");
  if (fields.get("owner") !== "FerroxLabs" || fields.get("repo") !== "murage-releases") throw new Error("app-update.yml does not point at FerroxLabs/murage-releases");
  for (const key of fields.keys()) {
    if (!["provider", "owner", "repo", "updaterCacheDirName", "publisherName", "releaseType", "vPrefixedTagName", "private"].includes(key)) {
      throw new Error(`app-update.yml carries ${key}`);
    }
  }
  if (fields.has("private") && fields.get("private") !== "false") throw new Error("app-update.yml asks for a private feed");
  return true;
}

function output(values) {
  if (!process.env.GITHUB_OUTPUT) throw new Error("GITHUB_OUTPUT is required");
  for (const [key, value] of Object.entries(values)) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

/** Poll the jobs API for this exact attempt, without giving the build gate a
 * write token. Step completion opens preflight; completed staging proves all
 * build/CI dependencies and artifact validation finished successfully. */
export function waitForReleaseBarrier(kind, env = process.env, run = execute, attempts = 660) {
  if (!['probe', 'stage', 'extract-publish'].includes(kind) || !/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? '') ||
      !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID ?? '') || !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ATTEMPT ?? '')) throw new Error("invalid release barrier source");
  const name = kind === 'probe' ? 'Release the verified assets' : kind === 'stage' ? 'Stage and verify the release assets' : 'Fresh SAC extraction for publish';
  let last;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) pause(30_000, run);
    const jobs = [];
    for (let page = 1; page <= 10; page++) {
      const response = apiGet(`repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}/jobs?per_page=100&page=${page}`, {run});
      if (!Array.isArray(response?.jobs) || !Number.isSafeInteger(response.total_count)) throw new Error('invalid release jobs response');
      jobs.push(...response.jobs);
      if (jobs.length >= response.total_count) break;
      if (page === 10 || response.jobs.length === 0) throw new Error('release jobs pagination incomplete');
    }
    const sameAttempt = job => String(job.run_id) === env.GITHUB_RUN_ID && String(job.run_attempt) === env.GITHUB_RUN_ATTEMPT;
    const matches = jobs.filter(job => job.name === name && sameAttempt(job));
    if (matches.length > 1) throw new Error('ambiguous release barrier job');
    const job = matches[0];
    last = job;
    // Stage needs the CI gate, so a finished gate that is not green means stage
    // will be skipped. Stop now instead of waiting for every platform build:
    // this job holds the per-version assemble lock, and the next release run's
    // probe times out queued behind it.
    if (kind === 'stage' && job?.status !== 'completed' && jobs.some(job => job.name === 'CI must have passed on the pinned commit' &&
      sameAttempt(job) && job.status === 'completed' && job.conclusion !== 'success')) {
      throw new Error('CI gate failed; release stopped');
    }
    if (!job) continue;
    const target = kind === 'probe' ? job.steps?.find(step => step.name === 'Probe release token before builds') : job;
    if (target?.status === 'completed') {
      if (kind === 'stage' && target.conclusion === 'skipped') {
        const ciFailed = jobs.some(job => job.name === 'CI must have passed on the pinned commit' &&
          sameAttempt(job) && job.status === 'completed' && job.conclusion === 'failure');
        throw new Error(ciFailed ? 'stage skipped after CI gate failure; release stopped' : 'stage skipped; release stopped');
      }
      if (target.conclusion !== 'success') throw new Error(`${kind} failed; release stopped`);
      if (kind === 'probe' && job.status === 'completed' && job.conclusion !== 'success') throw new Error('probe job failed; release stopped');
      return;
    }
    if (job.status === 'completed') throw new Error(`${kind} never completed; release stopped`);
  }
  if (kind === 'probe' && last && last.status !== 'in_progress') {
    throw new Error('probe timed out: the release job never started (another release run of this version may still hold it); release stopped');
  }
  throw new Error(`${kind} timed out; release stopped`);
}

/** Download data only, into a dedicated directory, from this run. Never
 * extract dependency/code artifacts into the privileged checkout. */
export function downloadPreparedAssets(env = process.env, run = execute) {
  if (!/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID ?? "") || !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ATTEMPT ?? "") || !/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? "")) throw new Error("invalid artifact source");
  mkdirSync("assets");
  checked("gh", ["run", "download", env.GITHUB_RUN_ID, "--repo", env.GITHUB_REPOSITORY,
    "--name", `release-staged-assets-${env.GITHUB_RUN_ATTEMPT}`, "--dir", "assets"], run);
  // Fail closed on an empty or non-file payload before any release call.
  stagedDigests("assets");
  // The review record is data from stage (which depends on the CI gate), not
  // code or environment text. Keep it outside the release asset set.
  mkdirSync("release-review");
  checked("gh", ["run", "download", env.GITHUB_RUN_ID, "--repo", env.GITHUB_REPOSITORY,
    "--name", `release-ci-review-${env.GITHUB_RUN_ATTEMPT}`, "--dir", "release-review"], run);
}

export function prepareReleaseNotes(env = process.env, run = execute) {
  assertSignalReleaseReady();
  parseVersion(env.VERSION);
  const file = join(env.RUNNER_TEMP, "release-notes.md");
  let notes;
  try { notes = generateReleaseNotes(env.VERSION, env.GITHUB_REPOSITORY, env.SHA, run); }
  catch { notes = ""; }
  if (!notes?.trim()) notes = `Built by the release workflow from ${env.GITHUB_REPOSITORY}@${env.SHA}.\n`;
  if (env.REVIEW_FILE) {
    const review = JSON.parse(readFileSync(env.REVIEW_FILE, "utf8"));
    const keys = ['SHA','WAIVER_PATH','WAIVER_SHA256','WAIVER_RUN','WAIVER_RUN_URL','WAIVER_APPROVAL'];
    if (Object.keys(review).some(key => !keys.includes(key)) || keys.some(key => typeof review[key] !== 'string') || review.SHA !== env.SHA) throw new Error('invalid CI review record');
    env = {...env, ...review};
  }
  if (env.WAIVER_PATH) {
    const record = `\n## CI review record\n\nBuilt from ${env.GITHUB_REPOSITORY}@${env.SHA}. CI run ${env.WAIVER_RUN} (${env.WAIVER_RUN_URL}) was reviewed and released under the approved waiver \`${env.WAIVER_PATH}\` (sha256 \`${env.WAIVER_SHA256}\`), approved by ${env.WAIVER_APPROVAL}.\n`;
    notes += record;
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, record);
  }
  writeFileSync(file, notes);
  return file;
}

/** MAIN-RULING R13E: right before anything goes public, the five real-engine canary receipts in ./real-engine-receipts
 * must be for RC $SHA and name packages with exactly the bytes about to be published. No receipts, no publish. */
async function requireRealEngineReceipts(assetsDir) {
  const { requireReceipts } = await import("./release-canary/real-engine-receipts.mjs");
  const sums = new Map([...stagedDigests(assetsDir)].map(([name, digest]) => [name, digest.replace(/^sha256:/, "")]));
  console.log(`REAL-ENGINE RECEIPTS: ${requireReceipts(resolve("real-engine-receipts"), process.env.SHA, sums)}`);
}

async function main([command, ...args]) {
  let validatedAssetsDir;
  // Option A (Sean 2026-11-18T06:42Z): 1.0.19 ships Windows signed exactly as
  // 1.0.18 was, so no SAC promotion exists to consume; SAC qualification is the
  // first item after release. Every stage/upload/publish entry point still refuses an
  // unready Signal release and qualification-only assets.
  if (["stage", "upload", "upload-prepared", "publish", "publish-prepared"].includes(command)) {
    assertSignalReleaseReady();
    const { refuseQualificationAssets } = await import("./qualsign-release-exclusion.mjs");
    refuseQualificationAssets(validatedAssetsDir = resolve(command === "upload" ? args[1] ?? "assets" : command === "publish" ? args[2] ?? "assets" : "assets"));
    // `stage` is the exclusion alone: it admits the staged asset set and touches no network.
    if (command === "stage") { stagedDigests(validatedAssetsDir); return; }
  }
  if (command === "probe-prepared") {
    probeReleaseToken(`release-preflight-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`);
    const release = findRelease(process.env.VERSION);
    if (release && (!release.draft || release.immutable === true)) throw new Error('version is already published or immutable');
  }
  else if (command === "wait-probe") waitForReleaseBarrier('probe', process.env, execute, 24);
  else if (command === "wait-stage") waitForReleaseBarrier('stage');
  else if (command === "download") {
    // G-A: data from this run only; no OIDC or verifier in the download command.
    downloadPreparedAssets();
  }
  else if (command === "notes-file") prepareReleaseNotes();
  else if (command === "upload-prepared") output({ release_id: uploadDraft(process.env.VERSION, "assets", join(process.env.RUNNER_TEMP, "release-notes.md")) });
  else if (command === "verify-digests") {
    assertSignalReleaseReady();
    const { verifyReleaseCommand } = await import("./release-digests.mjs");
    await verifyReleaseCommand(process.env.VERSION, process.env.RELEASE_ID, "assets");
  } else if (command === "publish-prepared") {
    await requireRealEngineReceipts(validatedAssetsDir);
    publishDraft(process.env.VERSION, Number(process.env.RELEASE_ID), validatedAssetsDir, execute);
    console.log(`v${process.env.VERSION} is live`);
  }
  else if (command === "version") {
    const version = JSON.parse(readFileSync("package.json", "utf8")).version;
    parseVersion(version); console.log(version);
  } else if (command === "should-release") console.log(shouldRelease(...args));
  else if (command === "next-version") console.log(nextVersion(...args));
  else if (command === "absent" || command === "available") {
    const release = findRelease(args[0]);
    if (release && (command === "absent" || !release.draft || release.immutable === true)) {
      throw new Error(`v${args[0]} already exists${release.draft ? " as a draft" : " as a published release"}`);
    }
  } else if (command === "branch") output(inspectReleaseBranch(args[0], process.env.GITHUB_REPOSITORY));
  else if (command === "probe") console.log(probeReleaseToken(args[0]));
  else if (command === "notes") process.stdout.write(generateReleaseNotes(...args));
  else if (command === "upload") console.log(uploadDraft(...args));
  else if (command === "body") {
    const [version, rawId, notesFile, target] = args;
    setReleaseBody(version, Number(rawId), notesFile, target);
  } else if (command === "verify-tag") verifyReleaseTag(args[0], Number(args[1]));
  else if (command === "publish") {
    const [version, rawId] = args;
    await requireRealEngineReceipts(validatedAssetsDir);
    publishDraft(version, Number(rawId), validatedAssetsDir, execute);
  } else if (command === "browser-extension" || command === "browser-extension-optional") {
    // Prints the packaging env line for $GITHUB_ENV. A release needs the real
    // Murage for Chrome identity; a qualification build before the store
    // item exists goes without one (Use my browser then says so).
    const { readBrowserExtensionReleaseConfig } = await import("./browser-extension-release-config.mjs");
    const config = readBrowserExtensionReleaseConfig(resolve(args[0]));
    if (config.status === "ready") console.log(`MURAGE_BROWSER_EXTENSION_RELEASE_CONFIG=${config.path}`);
    else if (config.status === "placeholder" && command === "browser-extension-optional") console.error("::warning::Murage for Chrome release identity is not set yet; this build carries no extension identity");
    else if (config.status === "placeholder") throw new Error(`Murage for Chrome release identity is not set: replace the placeholders in ${args[0]} with the Chrome Web Store item ID and public key`);
    else throw new Error(`Murage for Chrome ${config.reason}`);
  } else if (command === "browser-extension-build") {
    const { checkBrowserExtensionBuild } = await import("./browser-extension-release-config.mjs");
    const problems = checkBrowserExtensionBuild(resolve(args[0]), resolve(args[1]));
    if (problems.length) throw new Error(`packaged Murage for Chrome identity: ${problems.join("; ")}`);
  } else if (command === "ring-publish-internal" || command === "ring-op" || command === "rings-floor" || command === "rings-floor-check") {
    const rings = await import("./release-rings.mjs");
    const publicKey = readFileSync(new URL("../electron/release-key.asc", import.meta.url), "utf8");
    if (command === "rings-floor-check") rings.assertRingsFloorFile(readFileSync(args[0], "utf8"));
    else if (command === "rings-floor") {
      // Anonymous read of the live manifest; 404 on both files = no manifest yet = floor 0. Anything else fails the build.
      const { downloadWithRetry, FinalDownloadError, requireOkResponse } = await import("./fetch-build-input.mjs");
      const get = name => downloadWithRetry(name, [`https://raw.githubusercontent.com/${rings.RINGS_REPO}/${rings.RINGS_BRANCH}/${name}`], async url => {
        const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
        if (response.status === 404) return null;
        await requireOkResponse(response);
        if (response.status !== 200) throw new FinalDownloadError(`HTTP ${response.status}`);
        return Buffer.from(await response.arrayBuffer());
      });
      const bytes = await get(rings.MANIFEST_PATH), signature = await get(rings.SIGNATURE_PATH);
      if ((bytes === null) !== (signature === null)) throw new Error("rings floor: only one of rings.json / rings.json.asc exists");
      const floor = rings.ringsFloor(bytes, signature?.toString("utf8") ?? null, publicKey);
      writeFileSync(args[0], `${JSON.stringify(floor)}\n`);
      rings.assertRingsFloorFile(readFileSync(args[0], "utf8"));
      console.log(`rings floor seq ${floor.seq}`);
    } else {
      // Fixed commands, no arguments: everything comes from the step env the capability audit admits.
      if (args.length) throw new Error(`${command} takes no arguments`);
      const env = process.env, writers = ringWriters(execute);
      const op = command === "ring-publish-internal" ? "publish-internal" : env.RING_OP;
      if (op === "pin-latest") {
        writers.pinLatest(env.RING_VERSION, rings.parseRingArgs(env.RING_ARGS ?? "").previous);
        return;
      }
      if (!rings.RING_OPS.includes(op)) throw new Error(`unknown ring op ${JSON.stringify(op)}`);
      const input = command === "ring-publish-internal" ? { version: env.VERSION || undefined } : {
        version: env.RING_VERSION || undefined, ...rings.parseRingArgs(env.RING_ARGS ?? ""),
        receipts: String(env.RING_RECEIPTS ?? "").split(" | ").map(line => line.trim()).filter(Boolean) };
      const ruling = command === "ring-op" ? String(env.RING_RULING ?? "").trim() : "";
      // A bootstrap line that also names the waiver is both (MAIN-RULING 2026-12-04 :14865); release-rings.mjs still
      // demands SEAN YES rings bootstrap <v> for the bootstrap and SEAN plus <v> for the waiver.
      if (op === "promote-all" && ruling) {
        const bootstrap = /\bbootstrap\b/.test(ruling);
        if (bootstrap) input.bootstrap = ruling;
        if (!bootstrap || /\bwaiver\b/.test(ruling)) input.waiver = ruling;
      }
      const next = withRingSigner(env, sign => rings.runRingOp(op, input, { apiGet, run: execute, publicKey, sign, writers, log: line => console.log(line) }));
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `ring-op ${op}: ${next ? `seq ${next.seq}` : "already in effect"}${input.waiver ? ` (waiver: ${input.waiver})` : ""}\n`);
    }
  } else if (command === "capability-baseline") {
    const { tag, url } = capabilityBaseline(JSON.parse(readFileSync(args[1], "utf8")), args[0]);
    console.error(`capability baseline ${tag}`);
    process.stdout.write(url);
  } else if (command === "update-feed") {
    if (!args.length) throw new Error("name at least one packaged app-update.yml");
    for (const file of args) assertReleaseUpdateFeed(readFileSync(file, "utf8"));
  } else throw new Error("unknown release guard command");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // The browser-extension commands load their module on demand, so the other
  // commands do not load the browser-extension module.
  main(process.argv.slice(2)).catch(error => { console.error(`::error::${error.message}`); process.exitCode = 1; });
}
