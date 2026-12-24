// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Reviewed build inputs. Both endpoints must yield the same pinned bytes.
// Alternate endpoints can share an upstream service; they are not an outage SLA.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BUILD_INPUTS = JSON.parse(readFileSync(new URL("./build-inputs.json", import.meta.url), "utf8"));

export function buildInputUrls(url, sha256, pins = BUILD_INPUTS) {
  const pin = Object.values(pins).find(pin => pin.urls.includes(url));
  if (pin && pin.sha256 !== sha256) throw Error("Build input sha256 disagrees with reviewed pin");
  return pin ? [url, ...pin.urls.filter(source => source !== url)] : [url];
}

/** Waits between the five rounds: about 2 minutes in total, like download-retry.mjs. */
const RETRY_WAITS_MS = [8_000, 16_000, 32_000, 60_000];
/** The same request would fail the same way again (a 4xx, bad bytes, a refused URL). Every other failure is transport trouble. */
export class FinalDownloadError extends Error {}

/** Throw for a response that carries no input. Only 429 and 5xx may pass on a later try. */
export async function requireOkResponse(response) {
  if (response.ok) return;
  await response.body?.cancel?.();
  // A model file is served by a CDN host behind a redirect: name that host, never its signed URL.
  const message = `HTTP ${response.status}${response.redirected ? ` at ${new URL(response.url).hostname}` : ""}`;
  throw response.status === 429 || response.status >= 500 ? Error(message) : new FinalDownloadError(message);
}

/**
 * Ask every source once per round until one attempt(source) succeeds, with a bounded number of rounds. A source that
 * failed for good is not asked again. Kept free of other script imports: CI jobs check this file out on its own.
 */
export async function downloadWithRetry(input, sources, attempt, {
  sleep = ms => new Promise(done => setTimeout(done, ms)), log = message => console.warn(message) } = {}) {
  let left = sources;
  const failures = new Map(), tries = RETRY_WAITS_MS.length + 1;
  for (let round = 1; ; round++) {
    for (const source of left) {
      try { return await attempt(source); }
      catch (error) {
        const final = error instanceof FinalDownloadError;
        if (final) left = left.filter(other => other !== source);
        // fetch() reports a reset as "fetch failed"; the socket's own code is on the cause.
        const reason = `${new URL(source).hostname}: ${error?.cause?.code ?? error?.message ?? error}`;
        failures.set(source, reason);
        log(`Build input ${input}: try ${round} of ${tries} failed, ${reason}${final ? " (not retried)" : ""}`);
      }
    }
    if (!left.length || round === tries) break;
    await sleep(RETRY_WAITS_MS[round - 1]);
  }
  throw Error(`Build input download failed: ${input} (${[...failures.values()].join("; ") || "no sources"})`);
}

/** Never return or write partial, oversized, or unverified input, from either source. */
export async function fetchBuildInput(url, { sha256, bytes, maxBytes = bytes ?? 256 * 1024 ** 2,
  fetchImpl = globalThis.fetch, timeoutMs = 180_000, pins = BUILD_INPUTS, sleep, log } = {}) {
  if (!/^[0-9a-f]{64}$/.test(sha256 ?? "")) throw Error("Build input requires a pinned sha256");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw Error("Invalid build input bytes limit");
  const id = Object.keys(pins).find(key => pins[key].urls.includes(url));
  const input = [id, posix.basename(new URL(url).pathname)].filter(Boolean).join(" ");
  return downloadWithRetry(input, buildInputUrls(url, sha256, pins), async source => {
    if (new URL(source).protocol !== "https:") throw new FinalDownloadError("Build inputs require HTTPS");
    const headers = new URL(source).hostname === "api.github.com" ? { Accept: "application/octet-stream" } : {};
    const response = await fetchImpl(source, { headers, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    await requireOkResponse(response);
    if (response.url && new URL(response.url).protocol !== "https:") throw new FinalDownloadError("Build input redirect requires HTTPS");
    const chunks = []; let size = 0;
    if (response.body) {
      for await (const part of response.body) {
        size += part.length;
        if (size > maxBytes) { throw new FinalDownloadError("Build input bytes limit exceeded"); }
        chunks.push(Buffer.from(part));
      }
    } else {
      const part = Buffer.from(await response.arrayBuffer()); size = part.length;
      if (size > maxBytes) throw new FinalDownloadError("Build input bytes limit exceeded");
      chunks.push(part);
    }
    if (bytes !== undefined && size !== bytes) throw new FinalDownloadError("Build input verification failed: bytes mismatch");
    const body = Buffer.concat(chunks);
    if (createHash("sha256").update(body).digest("hex") !== sha256) throw new FinalDownloadError("Build input verification failed: sha256 (SHA-256) mismatch");
    return new Response(body);
  }, { sleep, log });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [id, output, ...extra] = process.argv.slice(2);
    const pin = BUILD_INPUTS[id];
    if (!pin || !output || extra.length) throw Error("usage: node scripts/fetch-build-input.mjs INPUT_ID OUTPUT");
    const response = await fetchBuildInput(pin.urls[0], pin);
    writeFileSync(output, Buffer.from(await response.arrayBuffer()), { flag: "wx" });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
