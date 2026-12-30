// q1026-deps: the build tools (electron-builder, node-gyp) load no copy of tar, cross-spawn or minimatch, and the app
// ships no dompurify or ws, that sits in a high/critical advisory range. pnpm-workspace.yaml overrides pin them; this test resolves each dependency
// the way Node does for every installed package that requires it, so a new consumer or a dropped override is caught.
import { createHash } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import { existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PNPM = path.join(ROOT, "node_modules", ".pnpm");

// [first affected, first fixed) per dependency, from the GitHub advisories (osv) on 2026-12-07.
const ADVISORIES = {
  tar: [["0.0.0", "8.0.2", "GHSA node-tar symlink escape / PAX framing / extraction DoS (every 7.x)"]],
  "cross-spawn": [["7.0.0", "7.1.1", "GHSA cross-spawn Windows command and argument injection"]],
  minimatch: [["7.4.0", "11.0.8", "GHSA minimatch quadratic compile (<=11.0.6) and escape() (<=11.0.7)"]],
  dompurify: [["0.0.0", "3.5.0", "GHSA-hrxw-jjj6-2g2j DOMPurify SAFE_FOR_TEMPLATES bypass"]],
  ws: [["8.0.0", "8.23.4", "GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525, GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr ws remote DoS"]],
  // GitHub advisories (pnpm audit) on 2026-12-25.
  domutils: [["1.0.0", "4.1.0", "GHSA-42h4-gpjh-8xhf and five more: deep or wide documents"]],
  parse5: [["7.0.0", "8.1.1", "GHSA-wp8c-jm64-5g84 parse5 surrogate pairing DoS"]],
  vite: [["7.0.0", "7.3.8", "GHSA-p4f5-76q4-ffq7 vite dev server remote code execution"], ["8.3.0", "8.3.7", "GHSA-p4f5-76q4-ffq7 vite dev server remote code execution"]],
  "es-toolkit": [["1.26.0", "1.53.1", "GHSA-mc5p-3gj7-h877 es-toolkit template code injection"]],
  "http-cache-semantics": [["0.0.0", "4.3.0", "GHSA-f27v-pv5m-c5g6 http-cache-semantics Vary wildcard"]],
  semver: [["0.0.0", "5.7.3", "GHSA-rfgr-cjwv-66j6 semver range ReDoS"], ["6.0.0", "6.3.2", "GHSA-rfgr-cjwv-66j6 semver range ReDoS"], ["7.0.0", "7.8.6", "GHSA-rfgr-cjwv-66j6 semver range ReDoS"]],
};
// SITES.md: the consumers the 1.0.25 deps sweep named. Each must still be found, or the scan proves nothing.
const KNOWN = [
  ["app-builder-lib", "tar"], ["node-gyp", "tar"],
  ["builder-util", "cross-spawn"], ["@malept/cross-spawn-promise", "cross-spawn"],
  ["app-builder-lib", "minimatch"], ["@electron/universal", "minimatch"],
  ["mermaid", "dompurify"], ["miniflare", "ws"],
  ["htmlparser2", "domutils"], ["jsdom", "parse5"], ["vitest", "vite"], ["mermaid", "es-toolkit"], ["cacheable-request", "http-cache-semantics"],
  ["tiny-async-pool", "semver"], ["@babel/core", "semver"], ["app-builder-lib", "semver"],
];
// The renderer files that import dompurify (MAIN-RULING :18179 (1)); Vite resolves the import from each file's directory.
// The server files that import ws (MAIN-RULING :18229 (5)); the server bundle resolves it the same way.
const SHIPPED = [["src/lib/trusted-html.ts", "dompurify"], ["src/components/ChatMath.tsx", "dompurify"], ["src/mermaid-frame/frame.ts", "dompurify"],
  ["server/bot-calls-routes.ts", "ws"], ["server/browser-document-guard.ts", "ws"], ["server/browser-extension-engine.ts", "ws"],
  ["server/browser-extension-engine-read.ts", "parse5"], ["server/browser-output-redaction.ts", "parse5"], ["server/tts/speech-source-grammar.ts", "parse5"]];

const nums = (v) => v.split("-")[0].split(".").map(Number);
const cmp = (a, b) => { const x = nums(a), y = nums(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
const affected = (dep, version) => ADVISORIES[dep].filter(([lo, fixed]) => cmp(version, lo) >= 0 && cmp(version, fixed) < 0);

// "app-builder-lib@26.18.0_dmg-builder@..." -> "app-builder-lib"; "@electron+universal@2.0.3" -> "@electron/universal"
const consumerName = (dir) => { const at = dir.indexOf("@", 1); return dir.slice(0, at).replace("+", "/"); };

// Node resolves `require(dep)` from the consumer's real path; the dep's package.json is the nearest one named dep.
function resolvedVersion(consumerPkgJson, dep) {
  let p = path.dirname(createRequire(consumerPkgJson).resolve(dep));
  for (;;) {
    const pj = path.join(p, "package.json");
    if (existsSync(pj)) { const j = JSON.parse(readFileSync(pj, "utf8")); if (j.name === dep) return { version: j.version, dir: p }; }
    const up = path.dirname(p); if (up === p) throw new Error(`no package.json for ${dep} above ${consumerPkgJson}`); p = up;
  }
}

function scan() {
  const rows = [];
  for (const dir of readdirSync(PNPM)) {
    const nm = path.join(PNPM, dir, "node_modules");
    const name = consumerName(dir);
    const pj = path.join(nm, name, "package.json");
    if (!existsSync(pj)) continue;
    for (const dep of Object.keys(ADVISORIES)) {
      if (name === dep || !existsSync(path.join(nm, dep))) continue;
      rows.push({ consumer: name, dep, pj, ...resolvedVersion(pj, dep) });
    }
  }
  return rows;
}

describe("build-time advisory pins (q1026-deps)", () => {
  const rows = scan();

  it.each(KNOWN)("the scan still reaches %s -> %s", (consumer, dep) => {
    expect(rows.some((r) => r.consumer === consumer && r.dep === dep), `${consumer} no longer installed with ${dep}`).toBe(true);
  });

  it.each(Object.keys(ADVISORIES))("no installed consumer resolves an advisory %s", (dep) => {
    const bad = rows.filter((r) => r.dep === dep).flatMap((r) => affected(dep, r.version).map(([, fixed, why]) => `${r.consumer} -> ${dep}@${r.version} (< ${fixed}: ${why})`));
    expect(bad).toEqual([]);
  });

  // Every pnpm lockfile in the repository (SITES.md). scripts/dbus-next/package-lock.json is NOT-APPLICABLE there:
  // its tar sits under the optional usocket add-on, which the bundle keeps external and npm ci --ignore-scripts never runs.
  const BUILD = ["tar", "cross-spawn", "minimatch"];
  const LOCKS = [["pnpm-lock.yaml", [...BUILD, "dompurify", "ws", "domutils", "parse5", "vite", "es-toolkit", "http-cache-semantics", "semver"]], ["apps/mobile/pnpm-lock.yaml", [...BUILD, "vite", "semver"]], ["cloudflare/push-relay/pnpm-lock.yaml", ["ws", "semver"]], ["tools/typecheck7/pnpm-lock.yaml", []]];
  // The npm lockfiles carry none of these (cloud-portal, remote-relay) or are NOT-APPLICABLE (dbus-next, above); SITES.md has their rows.
  const NPM_LOCKS = ["cloud-portal/package-lock.json", "cloudflare/remote-relay/package-lock.json", "scripts/dbus-next/package-lock.json"];
  it("every lockfile in the repository has a row here", () => {
    const found = globSync("**/{pnpm-lock.yaml,package-lock.json,yarn.lock,npm-shrinkwrap.json}", { cwd: ROOT, exclude: (p) => /(^|[\\/])(node_modules|\.git)$/.test(p) });
    expect(found.map((f) => f.replaceAll("\\", "/")).sort()).toEqual([...LOCKS.map(([file]) => file), ...NPM_LOCKS].sort());
  });
  // The relay is deployed from the Cloud side, which owns the move of its vite 8 (test tool only) and the bundler under it.
  const CLOUD_OWNED = { "cloudflare/push-relay/pnpm-lock.yaml": ["vite"] };
  it.each(LOCKS.flatMap(([file, has]) => Object.keys(ADVISORIES).filter((dep) => !CLOUD_OWNED[file]?.includes(dep)).map((dep) => [file, dep, has.includes(dep)])))("%s carries no advisory %s", (file, dep, present) => {
    const lock = readFileSync(path.join(ROOT, file), "utf8");
    const versions = [...lock.matchAll(new RegExp(`^  '?${dep}@(\\d+\\.\\d+\\.\\d+)'?:$`, "gm"))].map((m) => m[1]);
    if (present) expect(versions.length, `${dep} not in ${file}`).toBeGreaterThan(0);
    expect(versions.filter((v) => affected(dep, v).length > 0)).toEqual([]);
  });

  it.each(SHIPPED)("%s imports a %s outside the advisory range", (file, dep) => {
    const { version } = resolvedVersion(path.join(ROOT, file), dep);
    expect(affected(dep, version)).toEqual([]);
  });

  // The packaged main process ships no node_modules: it requires the esbuild bundle electron/vendor/ws.cjs (electron/main.mjs:285).
  it("electron/vendor/ws.cjs bundles a ws outside the advisory range", () => {
    const version = readFileSync(path.join(ROOT, "electron", "vendor", "ws.cjs"), "utf8").match(/^\/\* ws (\d+\.\d+\.\d+) \(MIT/)?.[1];
    expect([version, affected("ws", version ?? "0.0.0")]).toEqual([expect.stringMatching(/^\d/), []]);
  });

  // The packaged updater is a bundle too (scripts/bundle-updater.mjs); esbuild names each bundled package's folder.
  it("electron/vendor/electron-updater.cjs bundles a semver outside the advisory range", () => {
    const bundle = readFileSync(path.join(ROOT, "electron", "vendor", "electron-updater.cjs"), "utf8");
    const versions = [...new Set([...bundle.matchAll(/\.pnpm\/semver@(\d+\.\d+\.\d+)\//g)].map((m) => m[1]))];
    expect(versions.length).toBeGreaterThan(0);
    expect(versions.filter((v) => affected("semver", v).length > 0)).toEqual([]);
  });

  // The docs search renders its results through rehype-raw > hast-util-raw, which drives parse5's tokenizer directly: the
  // pair must match, or the text after a raw tag is lost.
  it.each([
    ["text after a raw entity", [{ type: "raw", value: "<b>x</b> &amp; y" }, { type: "text", value: "T" }], "x & yT"],
    ["text after a raw end tag", [{ type: "raw", value: "<b>" }, { type: "text", value: "bold" }, { type: "raw", value: "</b> tail" }], "bold tail"],
  ])("hast-util-raw keeps %s", async (_name, children, text) => {
    const from = path.join(PNPM, readdirSync(PNPM).find((dir) => dir.startsWith("rehype-raw@")), "node_modules", "hast-util-raw", "index.js");
    const { raw } = await import(pathToFileURL(from).href);
    const words = (node) => node.value ?? node.children.map(words).join("");
    expect(words(raw({ type: "root", children }))).toBe(text);
  });

  // GHSA-37g9-w4hg-h9qr: a peer that floods pings and never reads the pongs grows the auto-pong queue without bound
  // before 8.23.0; 8.23.0 terminates the socket once 60 automatic pongs are pending (maxPendingAutoPongs). Each
  // shipped copy is driven over a real loopback socket in the role it ships in: the packaged main process's
  // electron/vendor/ws.cjs as a client (electron/cloud-home-engine-login.mjs), the server's ws as a server
  // (bot-calls-routes.ts, browser-extension-engine.ts) and a client (browser-document-guard.ts).
  const FLOOD = 200;
  const WS_COPIES = {
    "electron/vendor/ws.cjs": () => createRequire(import.meta.url)("../electron/vendor/ws.cjs"),
    "server ws": () => createRequire(path.join(ROOT, "server", "bot-calls-routes.ts"))("ws"),
  };
  // Miniflare (wrangler's local runtime) carries its own ws copy, the one the ws@>=8 <8.23.4 override moves; each
  // installed miniflare resolves ws from its own directory, as it does when wrangler runs it.
  const MINIFLARES = globSync("node_modules/.pnpm/miniflare@*/node_modules/miniflare/package.json", { cwd: ROOT }).sort();
  for (const pkg of MINIFLARES) WS_COPIES[`miniflare ws (${pkg.split("/")[2]})`] = () => createRequire(path.join(ROOT, pkg))("ws");
  const settle = (socket) => Promise.race([once(socket, "close").then(() => true), new Promise((r) => setTimeout(r, 3000, false))]);
  async function floodServer(ws) {
    const server = new ws.WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const peer = net.connect(server.address().port, "127.0.0.1");
    await once(peer, "connect");
    peer.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
    let reply = Buffer.alloc(0);
    peer.on("data", (d) => { reply = Buffer.concat([reply, d]); });
    while (!reply.includes("\r\n\r\n")) await once(peer, "data");
    expect(reply.toString("latin1")).toMatch(/^HTTP\/1\.1 101/);
    peer.write(Buffer.concat(Array.from({ length: FLOOD }, () => Buffer.from([0x89, 0x80, 0, 0, 0, 0])))); // masked empty pings
    const terminated = await settle(peer);
    peer.destroy(); for (const client of server.clients) client.terminate(); server.close();
    return terminated;
  }
  async function floodClient(ws) {
    const server = net.createServer((peer) => {
      let request = Buffer.alloc(0);
      peer.on("data", (d) => {
        if (request === null) return;
        request = Buffer.concat([request, d]);
        if (!request.includes("\r\n\r\n")) return;
        const key = request.toString("latin1").match(/^sec-websocket-key: *(\S+)/im)[1]; request = null;
        const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        peer.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        peer.write(Buffer.concat(Array.from({ length: FLOOD }, () => Buffer.from([0x89, 0x00])))); // empty pings
      });
      peer.on("error", () => {});
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const client = new ws.WebSocket(`ws://127.0.0.1:${server.address().port}`);
    client.on("error", () => {});
    const terminated = await settle(client);
    client.terminate(); server.close();
    return terminated;
  }
  it("the installed miniflare copies are found", () => expect(MINIFLARES.length).toBeGreaterThan(0));
  // cloudflare/push-relay is installed on its own; its lockfile must name the same ws 8.23.4 bytes the rows below drive.
  it("cloudflare/push-relay locks the same ws bytes as the root", () => {
    const integrity = (file) => readFileSync(path.join(ROOT, file), "utf8").match(/^  ws@8\.23\.4:\n    resolution: \{integrity: (\S+)\}/m)?.[1];
    expect(integrity("cloudflare/push-relay/pnpm-lock.yaml")).toBe(integrity("pnpm-lock.yaml") ?? "root ws@8.23.4 missing");
  });
  it.each([["electron/vendor/ws.cjs", "client"], ["server ws", "server"], ["server ws", "client"],
    ...MINIFLARES.flatMap((pkg) => ["server", "client"].map((role) => [`miniflare ws (${pkg.split("/")[2]})`, role]))])("%s as a %s terminates a peer that floods pings", async (copy, role) => {
    const ws = WS_COPIES[copy]();
    const terminated = await (role === "server" ? floodServer(ws) : floodClient(ws));
    expect(terminated, `${copy} ${role} kept answering ${FLOOD} unread pings`).toBe(true);
  }, 20_000);

  // tar 8 has no stream form of extract(): node-gyp (12.x and 13.x, all on tar ^7) pipes downloaded headers into
  // tar.extract() without a file and would fail. node-gyp runs only for a package with a root binding.gyp
  // (@electron/rebuild lib/rebuild.js nativeModulePaths, via electron-builder npmRebuild); there is none. A new native
  // dependency fails here first, so the node-gyp/tar 8 choice is made on purpose and not found in a release build.
  it("no installed package makes electron-builder run node-gyp", () => {
    const native = readdirSync(PNPM).filter((dir) => existsSync(path.join(PNPM, dir, "node_modules", consumerName(dir), "binding.gyp")));
    expect(native).toEqual([]);
  });

  // app-builder-lib's own call shapes (out/targets/archive.js create, out/util/electronGet.js extract) round-trip
  // through the tar it resolves.
  it.each([["app-builder-lib"]])("%s's tar creates and extracts with its own options", async (consumer) => {
    const row = rows.find((r) => r.consumer === consumer && r.dep === "tar");
    expect(row, `${consumer} -> tar not installed`).toBeTruthy();
    const tar = createRequire(row.pj)("tar");
    const work = mkdtempSync(path.join(tmpdir(), "advpin-"));
    try {
      const src = path.join(work, "app"); mkdirSync(path.join(src, "sub"), { recursive: true });
      writeFileSync(path.join(src, "sub", "a.txt"), "payload");
      const file = path.join(work, "out.tar");
      await tar.create({ file, portable: true, cwd: src, prefix: "pkg-1.0.0" }, ["."]);
      const out = path.join(work, "x"); mkdirSync(out);
      const warnings = [];
      await tar.extract({ file, strip: 1, filter: () => true, onwarn: (...a) => warnings.push(a), cwd: out });
      expect(readFileSync(path.join(out, "sub", "a.txt"), "utf8")).toBe("payload");
      expect(warnings).toEqual([]);
    } finally { rmSync(work, { recursive: true, force: true }); }
  });
});
