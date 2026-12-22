// Electron 44 client certificates on main-process `net` requests, on the real Electron runtime (1.0.24 fallback bump; owner
// q1024-bumpelectron44). Electron 44 presents the first matching platform client certificate to a `net` request unless the
// app handles "select-client-certificate"; the fixture holds one in a scratch NSS store and asks a local server what it got.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const which = (tool) => spawnSync("which", [tool], { encoding: "utf8" }).stdout.trim();
const missing = process.platform !== "linux" ? "the NSS client store is Linux only" : ["openssl", "certutil", "pk12util"].find((tool) => !which(tool));
const temp = [];
after(() => { for (const dir of temp.splice(0)) if (dir.startsWith(tmpdir())) rmSync(dir, { recursive: true, force: true }); });

function scratchPki() {
  const dir = mkdtempSync(path.join(tmpdir(), "electron44-client-cert-")); temp.push(dir);
  const run = (tool, args) => execFileSync(tool, args, { cwd: dir, stdio: "pipe", timeout: 60_000 });
  const issue = (name, subject, extra = []) => {
    run("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", subject]);
    run("openssl", ["x509", "-req", "-in", `${name}.csr`, "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.crt`, "-days", "2", ...extra]);
  };
  run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=fixture-ca"]);
  writeFileSync(path.join(dir, "san.ext"), "subjectAltName=IP:127.0.0.1\n");
  issue("server", "/CN=127.0.0.1", ["-extfile", "san.ext"]);
  issue("client", "/CN=fixture-client");
  run("openssl", ["pkcs12", "-export", "-inkey", "client.key", "-in", "client.crt", "-out", "client.p12", "-passout", "pass:"]);
  mkdirSync(path.join(dir, "home/.pki/nssdb"), { recursive: true });
  run("certutil", ["-N", "-d", "sql:home/.pki/nssdb", "--empty-password"]);
  run("pk12util", ["-i", "client.p12", "-d", "sql:home/.pki/nssdb", "-W", ""]);
  return dir;
}

test("the app's own net requests never hand over a platform client certificate", { skip: missing && `needs ${missing}`, timeout: 180_000 }, () => {
  const dir = scratchPki();
  const fixture = fileURLToPath(new URL("./fixtures/electron44-client-cert.cjs", import.meta.url));
  const run = spawnSync(require("electron"), ["--ozone-platform=headless", "--no-sandbox", "--disable-gpu", fixture],
    { encoding: "utf8", timeout: 90_000, env: { ...process.env, HOME: path.join(dir, "home"), FIXTURE_TLS_DIR: dir, ELECTRON_ENABLE_LOGGING: "" } });
  const found = {};
  for (const [, name, json] of (run.stdout ?? "").matchAll(/^RESULT (\S+) (.*)$/gm)) found[name] = JSON.parse(json);
  assert.equal(found.done, true, `fixture did not finish:\n${run.stdout}\n${run.stderr}`);
  assert.deepEqual(found["net-fetch"], { subject: null });
});

test("main.mjs registers the refusal for its side effect, among its first imports", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const imports = [...main.matchAll(/^import\s+(?:[^;]*?\s+from\s+)?"([^"]+)";/gms)].map((match) => match[1]);
  assert.ok(imports.slice(0, 5).includes("./net-client-certificate.mjs"), `first imports: ${imports.slice(0, 5).join(", ")}`);
});

// The same refusal through the app's own start: fixtures/electron45-app-start-client-cert.cjs is preloaded with
// `electron -r` and Electron loads the repo root as the app (package.json "main" = main.mjs, as `electron .` and the
// packaged app do; scratch HOME with the NSS store, MURAGE_DEV_DATA_DIR, a blank start page). The preload adds no
// certificate handling, so without main.mjs's own registration the platform certificate goes out. Needs a display
// (DISPLAY, else xvfb-run) for main.mjs's window.
const noDisplay = !process.env.DISPLAY && spawnSync("sh", ["-c", "command -v xvfb-run"]).status !== 0;
test("a net request after the app has started from package.json main hands over no client certificate",
  { skip: (missing && `needs ${missing}`) || (noDisplay && "no display and no xvfb-run"), timeout: 240_000 }, () => {
    const dir = scratchPki();
    mkdirSync(path.join(dir, "dev"));
    const env = { ...process.env, HOME: path.join(dir, "home"), XDG_CONFIG_HOME: path.join(dir, "home/.config"), MURAGE_DEV_DATA_DIR: path.join(dir, "dev"),
      MURAGE_LINUX_GPU: "off", ELECTRON_START_URL: "data:text/html,<p>fixture</p>", FIXTURE_TLS_DIR: dir, ELECTRON_ENABLE_LOGGING: "" };
    const root = fileURLToPath(new URL("..", import.meta.url));
    const argv = [require("electron"), "--no-sandbox", "--disable-gpu", "-r", fileURLToPath(new URL("./fixtures/electron45-app-start-client-cert.cjs", import.meta.url)), root];
    const options = { encoding: "utf8", timeout: 150_000, env };
    const run = process.env.DISPLAY ? spawnSync(argv[0], argv.slice(1), options) : spawnSync("xvfb-run", ["-a", ...argv], options);
    const found = {};
    for (const [, name, json] of (run.stdout ?? "").matchAll(/^RESULT (\S+) (.*)$/gm)) found[name] = JSON.parse(json);
    // Startup itself (Electron 45 has no Menu.clear: main.mjs's menu rewrite threw, so startup failed before any window).
    assert.deepEqual(found.app, { path: path.resolve(root), quitRoles: 0, quitItems: 1, server: true, errorBoxes: 0 },
      `the app did not start (exit ${run.status}):\n${run.stdout}\n${String(run.stderr ?? "").slice(-3000)}`);
    assert.deepEqual(found["app-net-fetch"], { subject: null });
    assert.equal(found.done, true, `fixture did not finish (exit ${run.status}):\n${run.stdout}\n${String(run.stderr ?? "").slice(-3000)}`);
  });
