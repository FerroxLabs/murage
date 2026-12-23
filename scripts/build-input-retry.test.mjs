// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// r216 (1): one HTTP 504 from the model host killed a signed macOS release job. Every witness drives the real release
// entry point against a local server that fails on the socket (504, reset, cut body, no answer), never the network.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTempDirSync } from "../server/testing/cleanup.ts";
import { fetchBuildInput } from "./fetch-build-input.mjs";
import { registryBytes, tarballUrls } from "./prepare-fuigo.mjs";
import { stageMemoryModel } from "./stage-memory-model.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WAITS = [8_000, 16_000, 32_000, 60_000];
const good = Buffer.from("the pinned model bytes"), wrong = Buffer.alloc(good.length, 120);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const manifest = { model: "Org/model", revision: "a".repeat(40), files: [{ path: "onnx/model.onnx", bytes: good.length, sha256: sha(good) }] };
const modelUrl = `https://huggingface.co/Org/model/resolve/${manifest.revision}/onnx/model.onnx`;

let server, origin, answers, hits;
const roots = [];
const temp = () => { const root = mkdtempSync(path.join(tmpdir(), "murage-input-retry-")); roots.push(root); return root; };

function answer(response, kind) {
  if (typeof kind === "number") response.writeHead(kind).end("upstream error page");
  else if (Buffer.isBuffer(kind)) response.writeHead(200, { "content-length": kind.length }).end(kind);
  else if (kind === "reset") response.socket.resetAndDestroy();
  else if (kind === "cut") { response.writeHead(200, { "content-length": good.length }); response.write(good.subarray(0, 5), () => response.socket.destroy()); }
  else if (kind !== "hang") throw Error(`unknown answer ${kind}`);
}

beforeEach(async () => {
  hits = [];
  // answers(host, path, n): what the n-th request (from 1) for that URL gets.
  server = createServer((request, response) => {
    const [, host, ...rest] = request.url.split("/");
    hits.push(host);
    answer(response, answers(host, rest.join("/"), hits.filter(seen => seen === host).length));
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  for (const root of roots.splice(0)) removeTempDirSync(root);
});

/** The real fetch over a real socket; only the address is swapped (https://host/path -> local server /host/path). */
const localFetch = async (url, init) => {
  const { hostname, pathname } = new URL(url);
  const response = await fetch(`${origin}/${hostname}${pathname}`, init);
  return new Response(response.body, { status: response.status, headers: response.headers });
};
const list = kinds => (_host, _path, n) => kinds[Math.min(n, kinds.length) - 1];
const quiet = () => ({ fetchImpl: localFetch, sleep: vi.fn(async () => {}), log: vi.fn() });

async function stage(options) {
  const out = temp(), cache = temp();
  const outcome = await stageMemoryModel({ manifest, target: "darwin-arm64", outDirectory: out, cacheRoot: cache, ...options }).catch(error => error);
  const cached = path.join(cache, manifest.revision, "onnx/model.onnx"), staged = path.join(out, "darwin-arm64", "onnx/model.onnx");
  return { outcome, cached: existsSync(cached), staged: existsSync(staged) ? readFileSync(staged) : undefined };
}

describe("release build input retries", () => {
  it.each([[504], [503], [500], [429], ["reset"], ["cut"]])("stages the model after one %s", async kind => {
    answers = list([kind, good]);
    const options = quiet(), { outcome, staged } = await stage(options);
    expect(outcome).toEqual({ target: "darwin-arm64", bundled: true, bytes: good.length });
    expect(staged).toEqual(good);
    expect(hits).toEqual(["huggingface.co", "huggingface.co"]);
    expect(options.sleep.mock.calls).toEqual([[WAITS[0]]]);
    expect(options.log.mock.calls.join()).toMatch(/model\.onnx.*huggingface\.co/);
  });

  it("retries a request that never answers", async () => {
    answers = list(["hang", good]);
    const outcome = await fetchBuildInput(modelUrl, { sha256: sha(good), bytes: good.length, timeoutMs: 300, ...quiet() }).catch(error => error);
    expect(outcome).toBeInstanceOf(Response);
    expect(Buffer.from(await outcome.arrayBuffer())).toEqual(good);
    expect(hits).toHaveLength(2);
  });

  it("stops after five tries with growing waits, and names the input, the host and the cause", async () => {
    answers = list([504]);
    const options = quiet(), { outcome, cached } = await stage(options);
    expect(outcome.message).toMatch(/Build input download failed: model\.onnx .*huggingface\.co: HTTP 504/);
    expect(hits).toHaveLength(5);
    expect(options.sleep.mock.calls.flat()).toEqual(WAITS);
    expect(cached).toBe(false);
  });

  it.each([400, 401, 403, 404, 410])("never retries HTTP %s", async status => {
    answers = list([status, good]);
    const options = quiet(), { outcome } = await stage(options);
    expect(outcome.message).toMatch(new RegExp(`model\\.onnx .*huggingface\\.co: HTTP ${status}`));
    expect(hits).toHaveLength(1);
    expect(options.sleep).not.toHaveBeenCalled();
  });

  it("checks the pinned hash on the retried bytes and never retries a mismatch", async () => {
    answers = list([504, wrong, good]);
    const { outcome, cached, staged } = await stage(quiet());
    expect(outcome.message).toMatch(/model\.onnx .*huggingface\.co: .*sha256/);
    expect(hits).toHaveLength(2);
    expect([cached, staged]).toEqual([false, undefined]);
  });

  it("asks a source that answered 404 or wrong bytes only once while the other source recovers", async () => {
    for (const dead of [404, wrong]) {
      hits.length = 0;
      answers = (host, _path, n) => host === "a.example" ? dead : n < 3 ? 504 : good;
      const pin = { sha256: sha(good), bytes: good.length, urls: ["https://a.example/model.onnx", "https://b.example/model.onnx"] };
      const outcome = await fetchBuildInput(pin.urls[0], { ...pin, pins: { D999: pin }, ...quiet() }).catch(error => error);
      expect(outcome).toBeInstanceOf(Response);
      expect(hits).toEqual(["a.example", "b.example", "b.example", "b.example"]);
    }
  });

  it("names the host behind a redirect, never its signed URL", async () => {
    const fetchImpl = async () => ({ ok: false, status: 504, redirected: true, url: "https://cdn.example/blob?signature=private" });
    const outcome = await fetchBuildInput(modelUrl, { sha256: sha(good), ...quiet(), fetchImpl }).catch(error => error);
    expect(outcome.message).toBe("Build input download failed: model.onnx (huggingface.co: HTTP 504 at cdn.example)");
  });

  it("retries the bundled Fuigo engine across both of its sources", async () => {
    answers = list([504]);
    const hosts = tarballUrls("linux-x64").map(url => new URL(url).hostname);
    const outcome = await registryBytes("linux-x64", { archiveDirectory: "", fetcher: localFetch, sleep: async () => {}, log: () => {} }).catch(error => error);
    expect(outcome.message).toMatch(/linux-x64-.*registry\.npmjs\.org: HTTP 504.*github\.com: HTTP 504/);
    expect(hits).toEqual(Array(5).fill(hosts).flat());
  });

  // The commands release.yml runs, as real processes. The preload swaps the address and shortens the waits, nothing else.
  const preload = () => `data:text/javascript,${encodeURIComponent(`
    const real = globalThis.fetch, timer = globalThis.setTimeout;
    globalThis.setTimeout = (run, ms, ...rest) => timer(run, ms >= 5000 ? 1 : ms, ...rest);
    globalThis.fetch = async (url, init) => {
      const { hostname, pathname } = new URL(url);
      const response = await real("${origin}/" + hostname + pathname, init);
      return new Response(response.body, { status: response.status, headers: response.headers });
    };`)}`;
  const command = args => new Promise(done => execFile(process.execPath, ["--import", preload(), ...args], { cwd: ROOT, windowsHide: true },
    (error, stdout, stderr) => done({ code: error?.code ?? 0, output: stdout + stderr })));

  it.each([
    ["memory model", root => ["scripts/stage-memory-model.mjs", "--target", "darwin-arm64", "--out", path.join(root, "out"), "--cache", path.join(root, "cache")], "config.json", ["huggingface.co", "hf-mirror.com"]],
    ["pinned input command", root => ["scripts/fetch-build-input.mjs", "D061", path.join(root, "gradle.zip")], "D061", undefined],
    ["Windows computer-use driver", root => ["scripts/prepare-cua-windows.mjs", "--out", path.join(root, "cua")], "cua-driver-rs-", ["github.com"]],
    ["ring build floor", root => ["scripts/release-guard.mjs", "rings-floor", path.join(root, "floor.json")], "rings/rings.json", ["raw.githubusercontent.com"]],
  ])("%s: the command tries each source five times, then names the input and host", async (_name, args, input, hosts) => {
    answers = list([504]);
    const { code, output } = await command(args(temp()));
    const asked = [...new Set(hits)];
    if (hosts) expect(asked).toEqual(hosts);
    for (const host of asked) expect(hits.filter(hit => hit === host), host).toHaveLength(5);
    expect(code).toBe(1);
    const last = output.trim().split("\n").at(-1);
    for (const part of [input, ...asked, "HTTP 504"]) expect(last).toContain(part);
  });

  it("Windows computer-use driver: a retried download still has to match the pinned size and hash", async () => {
    answers = list([504, wrong, good]);
    const root = temp(), { code, output } = await command(["scripts/prepare-cua-windows.mjs", "--out", path.join(root, "cua")]);
    expect(hits).toHaveLength(2);
    expect(output).toMatch(/github\.com: Build input verification failed/);
    expect(code).toBe(1);
    expect(existsSync(path.join(root, "cua"))).toBe(false);
  });
});
