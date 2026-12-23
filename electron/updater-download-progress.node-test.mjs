// Windows update download progress (q1025-winupdate2 (b), MAIN-RULING 2026-12-02T08:47:04Z: the pop-up read 0% on both
// gate runs, "percentsFromUpdater":0). Entry point: the update coordinator's check() / download(), the functions behind
// the update:check / update:download IPC (electron/updater.mjs registerUpdaterIpc), driving the REAL vendored
// NsisUpdater (electron/vendor/electron-updater.cjs) pointed by the REAL ring feed / fallback feed at a GitHub release
// folder. Only the transport is local: the updater's own request factory is pointed at an in-process origin that serves
// github.com (feed, blockmaps, Range requests on the setup file). As on a Windows install, the updater cache already holds
// installer.exe (the NSIS installer copies itself there, app-builder-lib installer.nsh:93), so the download is
// differential. A solid 7z payload changes everything after the first changed byte: one long DOWNLOAD range.
// Upstream's GitHub provider turns multi-range requests off (vendor :12543 "because GitHub uses S3"); a generic
// provider turns them on (vendor :13193), and the multi-range path pipes a single-range batch with no progress at all
// (vendor :13602-13625). The rows fail on the base at the percent assertion, by behaviour.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import http from "node:http";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
import { createUpdaterCoordinator } from "./updater-coordinator.mjs";
import { createGithubFallbackFeed, resolveLatestReleaseFeed } from "./updater-fallback.mjs";
import { createRingFeed } from "./updater-rings.mjs";
import { verifyDetachedSignature } from "./update-signature.mjs";

const RUNNING = "1.0.23";
const NEXT = "1.0.24";
const BLOCK = 64 * 1024;
const BLOCKS = 48;
const RELEASES = "/FerroxLabs/murage-releases/releases";

// OpenPGP Ed25519 detached signatures, as updater-rings.node-test.mjs builds them (the ring feed verifies real bytes).
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const packet = (tag, body) => Buffer.concat([Buffer.from([0xc0 | tag, 255]), u32(body.length), body]);
const mpi = (value) => {
  let b = Buffer.from(value);
  while (b.length && b[0] === 0) b = b.subarray(1);
  return Buffer.concat([u16(b.length ? (b.length - 1) * 8 + 32 - Math.clz32(b[0]) : 0), b]);
};
function armor(kind, bytes) {
  let crc = 0xb704ce;
  for (const byte of bytes) {
    crc ^= byte << 16;
    for (let i = 0; i < 8; i++) { crc <<= 1; if (crc & 0x1000000) crc ^= 0x1864cfb; }
  }
  const check = Buffer.from([(crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255]).toString("base64");
  return `-----BEGIN PGP ${kind}-----\n\n${bytes.toString("base64").match(/.{1,64}/g).join("\n")}\n=${check}\n-----END PGP ${kind}-----\n`;
}
function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const body = Buffer.concat([Buffer.from([4]), u32(1700000000), Buffer.from([22, 9]), Buffer.from("2b06010401da470f01", "hex"), mpi(Buffer.concat([Buffer.from([0x40]), raw]))]);
  const fingerprint = createHash("sha1").update(Buffer.concat([Buffer.from([0x99]), u16(body.length), body])).digest();
  return { privateKey, fingerprint, publicKey: armor("PUBLIC KEY BLOCK", packet(6, body)) };
}
function signed(data, key) {
  const subpackets = Buffer.concat([Buffer.from([22, 33, 4]), key.fingerprint, Buffer.from([5, 2]), u32(1700000001)]);
  const prefix = Buffer.concat([Buffer.from([4, 0, 22, 8]), u16(subpackets.length), subpackets]);
  const digest = createHash("sha256").update(data).update(prefix).update(Buffer.concat([Buffer.from([4, 255]), u32(prefix.length)])).digest();
  const sig = sign(null, digest, key.privateKey);
  return armor("SIGNATURE", packet(2, Buffer.concat([prefix, u16(0), digest.subarray(0, 2), mpi(sig.subarray(0, 32)), mpi(sig.subarray(32))])));
}
const publisher = keypair();
const NOW = Date.parse("2026-11-28T12:00:00Z");
const manifest = Buffer.from(JSON.stringify({
  schema: 1, seq: 5, issuedAt: "2026-11-28T10:00:00Z", expiresAt: "2026-12-01T10:00:00Z",
  rings: {
    internal: { version: NEXT, since: "2026-11-28T10:00:00Z" },
    beta: { version: NEXT, since: "2026-11-27T10:00:00Z", halted: false },
    all: { version: NEXT, since: "2026-11-26T10:00:00Z", halted: false },
  },
  kill: [],
}));
const fetchImpl = async (url) => {
  const text = String(url);
  if (text.startsWith("https://raw.githubusercontent.com/FerroxLabs/murage-releases/rings/rings/rings.json")) {
    return new Response(text.endsWith(".asc") ? signed(manifest, publisher) : manifest);
  }
  if (text === "https://github.com/FerroxLabs/murage-releases/releases/latest") return Response.json({ tag_name: `v${NEXT}` });
  if (text === "https://api.github.com/repos/FerroxLabs/murage-releases/releases/latest") {
    return Response.json({ tag_name: `v${NEXT}`, draft: false, prerelease: false, assets: [{ name: "latest.yml" }] });
  }
  throw new Error(`unexpected fetch ${text}`);
};

// Two setup files that share only their first block, and their blockmaps.
function blockmap(bytes) {
  const checksums = [];
  const sizes = [];
  for (let at = 0; at < bytes.length; at += BLOCK) {
    const block = bytes.subarray(at, at + BLOCK);
    checksums.push(createHash("sha256").update(block).digest("base64"));
    sizes.push(block.length);
  }
  return gzipSync(JSON.stringify({ version: "2", files: [{ name: "file", offset: 0, checksums, sizes }] }));
}
const oldSetup = randomBytes(BLOCK * BLOCKS);
const newSetup = Buffer.concat([oldSetup.subarray(0, BLOCK), randomBytes(BLOCK * (BLOCKS - 1))]);
const sha512 = createHash("sha512").update(newSetup).digest("base64");
const feedYml = `version: ${NEXT}\nfiles:\n  - url: Murage-${NEXT}-setup.exe\n    sha512: ${sha512}\n    size: ${newSetup.length}\npath: Murage-${NEXT}-setup.exe\nsha512: ${sha512}\nreleaseDate: '2026-11-26T10:00:00.000Z'\n`;

// github.com, served from loopback. Range bodies trickle out over about three seconds, as a real download does.
async function origin(t) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, "http://origin").pathname;
    seen.push({ path, range: req.headers.range ?? null });
    if (path === `${RELEASES}.atom`) {
      res.end(`<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:github.com,2008:Repository/1/v1.0.22</id><updated>2026-11-20T10:00:00Z</updated><link rel="alternate" type="text/html" href="${RELEASES}/tag/v1.0.22"/><title>v1.0.22</title><content>No content.</content></entry></feed>`);
    } else if (path === `${RELEASES}/latest`) {
      res.end("{}"); // no release marked latest: the GitHub provider finds no published version, so the coordinator takes the lookup
    } else if (path === `${RELEASES}/download/v${NEXT}/latest.yml`) {
      res.end(feedYml);
    } else if (path === `${RELEASES}/download/v${NEXT}/Murage-${NEXT}-setup.exe.blockmap`) {
      res.end(blockmap(newSetup));
    } else if (path === `${RELEASES}/download/v${RUNNING}/Murage-${RUNNING}-setup.exe.blockmap`) {
      res.end(blockmap(oldSetup));
    } else if (path === `${RELEASES}/download/v${NEXT}/Murage-${NEXT}-setup.exe`) {
      const ranges = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      // Multi-range or whole-file requests are not what this file is about: refuse, so they cannot pass silently.
      if (!ranges) { res.statusCode = 416; res.end(); return; }
      const [start, end] = [Number(ranges[1]), Number(ranges[2])];
      res.writeHead(206, { "content-range": `bytes ${start}-${end}/${newSetup.length}`, "content-length": end - start + 1, "accept-ranges": "bytes" });
      for (let at = start; at <= end; at += BLOCK) {
        res.write(newSetup.subarray(at, Math.min(at + BLOCK, end + 1)));
        await new Promise((resolve) => setTimeout(resolve, 70));
      }
      res.end();
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { port: server.address().port, seen };
}

// The bundle, and the production ElectronHttpExecutor class it builds for the packaged app (an updater built without an
// app adapter creates one; with the adapter below it gets none).
const { vendor, ElectronHttpExecutor } = (() => {
  const load = Module._load;
  Module._load = (request, ...rest) => (request === "electron" ? { app: { getVersion: () => RUNNING }, autoUpdater: new EventEmitter() } : load(request, ...rest));
  try {
    const bundle = createRequire(import.meta.url)("./vendor/electron-updater.cjs");
    return { vendor: bundle, ElectronHttpExecutor: new bundle.NsisUpdater().httpExecutor.constructor };
  } finally { Module._load = load; }
})();

async function setup(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "murage-dlprogress-")));
  t.after(() => safeWipeSync(dir));
  // The production app-update.yml shape (github provider) with its updater cache; no publisherName, so the vendored
  // Authenticode check (a Windows-only PowerShell call) is skipped, as it is for any unsigned dev build.
  writeFileSync(join(dir, "app-update.yml"), "provider: github\nowner: FerroxLabs\nrepo: murage-releases\nupdaterCacheDirName: murage-updater\n");
  mkdirSync(join(dir, "murage-updater"));
  writeFileSync(join(dir, "murage-updater", "installer.exe"), oldSetup);
  const app = {
    whenReady: async () => {}, version: RUNNING, name: "Murage", isPackaged: true, appUpdateConfigPath: join(dir, "app-update.yml"),
    userDataPath: dir, baseCachePath: dir, quit() {}, relaunch() {}, onQuit() {},
  };
  const updater = new vendor.NsisUpdater(null, app);
  // electron-updater's own seam: the Windows updater reads latest.yml, the feed Windows installs read, on any host.
  updater._testOnlyOptions = { platform: "win32", isUseDifferentialDownload: true };
  updater.autoDownload = false;
  const lines = [];
  updater.logger = { info: (l) => lines.push(String(l)), warn: (l) => lines.push(String(l)), error: (l) => lines.push(String(l)), debug() {} };
  updater.lines = lines;
  const net = await origin(t);
  // The updater's own request factory, aimed at loopback; everything above it (providers, planner, downloader) is real.
  updater.httpExecutor = new ElectronHttpExecutor(() => {});
  updater.httpExecutor.createRequest = (options, callback) => {
    assert.equal(options.hostname, "github.com");
    const { host: _host, protocol: _protocol, hostname: _hostname, port: _port, redirect: _redirect, ...rest } = options;
    return http.request({ ...rest, protocol: "http:", hostname: "127.0.0.1", port: net.port }, callback);
  };
  updater.feeds = [];
  const setFeedURL = updater.setFeedURL.bind(updater);
  updater.setFeedURL = (feed) => { updater.feeds.push(feed); return setFeedURL(feed); };
  const states = [];
  return { dir, updater, net, states, setState: (patch) => states.push(patch) };
}

// SITES.md: every place that points the updater at a GitHub release folder through a generic provider.
const SITES = [
  {
    site: "electron/updater-rings.mjs:150 (ring manifest names the version)",
    coordinator: (f) => createUpdaterCoordinator(f.updater, f.setState, {
      ringFeed: createRingFeed(f.updater, {
        currentVersion: RUNNING, publicKey: publisher.publicKey, verify: verifyDetachedSignature,
        cacheFile: join(f.dir, "rings-cache.json"), killFile: join(f.dir, "kill-switches.json"), floorSeq: 3,
        fetchImpl, now: () => NOW, readText: (file) => readFileSync(file, "utf8"),
      }),
    }),
  },
  {
    site: "electron/updater-fallback.mjs:37 (GitHub feed shows no release, latest-release lookup)",
    coordinator: (f) => createUpdaterCoordinator(f.updater, f.setState, {
      fallbackFeed: createGithubFallbackFeed(f.updater, { resolve: () => resolveLatestReleaseFeed({ fetchImpl }) }),
    }),
  },
];

for (const row of SITES) {
  test(`a differential Windows update download shows a moving percent: ${row.site}`, { timeout: 30_000 }, async (t) => {
    const f = await setup(t);
    const coordinator = row.coordinator(f);
    await coordinator.check(true);
    assert.equal(f.updater.feeds.at(-1)?.url, `https://github.com${RELEASES}/download/v${NEXT}`, JSON.stringify({ states: f.states, seen: f.net.seen, log: f.updater.lines }));
    assert.ok(f.states.some((s) => s.status === "available" && s.version === NEXT), JSON.stringify(f.states));
    await coordinator.download();
    assert.ok(f.states.some((s) => s.status === "downloaded" && s.version === NEXT), JSON.stringify(f.states.slice(-3)));
    // It was the differential download (Range requests on the setup file), not a full download that reports progress anyway.
    const setupRequests = f.net.seen.filter((r) => r.path.endsWith(`/Murage-${NEXT}-setup.exe`));
    assert.ok(setupRequests.length > 0 && setupRequests.every((r) => r.range), JSON.stringify(setupRequests));
    // The banner's percent moves: at least two rising values strictly between 0 and 100 while downloading.
    const percents = f.states.filter((s) => s.status === "downloading" && Number.isFinite(s.percent)).map((s) => s.percent);
    const moving = percents.filter((p) => p > 0 && p < 100);
    assert.ok(moving.length >= 2 && moving.every((p, i) => i === 0 || p > moving[i - 1]), `percents during the download: ${JSON.stringify(percents)}`);
  });
}
