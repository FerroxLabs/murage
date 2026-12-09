// Test fixture for release-guard-ringwaiver.node-test.mjs (owner: q1025-ringwaiver lane). Two roles:
// 1. Exports a throwaway ed25519 OpenPGP key and a detached signer (same packet layout as release-rings.node-test.mjs).
// 2. Loaded with `node --import` into a real `release-guard.mjs ring-op` child when RW_STATE is set: the pinned
//    public key reads as the throwaway key, and `gh` / `gpg` become a recorded GitHub (state in the RW_STATE JSON
//    file) and a signer. Nothing else in the guard is replaced: env parsing, the gates and the writers all run as shipped.
import childProcess from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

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

/** The OpenPGP view of one ed25519 private key (PEM): armored public key and v4 fingerprint. */
export function openpgpKey(privatePem) {
  const privateKey = createPrivateKey(privatePem);
  const raw = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  const body = Buffer.concat([Buffer.from([4]), u32(1700000000), Buffer.from([22, 9]), Buffer.from("2b06010401da470f01", "hex"), mpi(Buffer.concat([Buffer.from([0x40]), raw]))]);
  const fingerprint = createHash("sha1").update(Buffer.concat([Buffer.from([0x99]), u16(body.length), body])).digest();
  return { privateKey, fingerprint, publicKey: armor("PUBLIC KEY BLOCK", packet(6, body)) };
}
export function newPrivatePem() {
  return generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
}
export function signDetached(data, key) {
  const subpackets = Buffer.concat([Buffer.from([22, 33, 4]), key.fingerprint, Buffer.from([5, 2]), u32(1700000001)]);
  const prefix = Buffer.concat([Buffer.from([4, 0, 22, 8]), u16(subpackets.length), subpackets]);
  const digest = createHash("sha256").update(data).update(prefix).update(Buffer.concat([Buffer.from([4, 255]), u32(prefix.length)])).digest();
  const sig = sign(null, digest, key.privateKey);
  return armor("SIGNATURE", packet(2, Buffer.concat([prefix, u16(0), digest.subarray(0, 2), mpi(sig.subarray(0, 32)), mpi(sig.subarray(32))])));
}

if (process.env.RW_STATE) {
  const statePath = process.env.RW_STATE;
  const key = openpgpKey(process.env.RW_PRIVATE_PEM);
  const load = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
  const save = (state) => fs.writeFileSync(statePath, JSON.stringify(state));
  const ok = (body) => ({ status: 0, stdout: `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(body)}`, stderr: "" });
  const missing = { status: 1, stdout: "HTTP/2.0 404 Not Found\r\n\r\n{}", stderr: "" };
  const fields = (args) => args.filter((a) => /^[a-z_\][]+=/.test(a)).map((a) => [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]);
  const gh = (args) => {
    const state = load();
    const method = args[args.indexOf("--method") + 1], endpoint = args.find((a) => a.startsWith("repos/"));
    let m;
    if (method === "GET") {
      if (endpoint.endsWith("/releases/latest")) return ok(state.releases[state.latest]);
      if ((m = /\/releases\/tags\/v(.+)$/.exec(endpoint))) return state.releases[m[1]] ? ok(state.releases[m[1]]) : missing;
      if ((m = /\/contents\/(.+)\?ref=(commit\d+)$/.exec(endpoint))) return state.files[m[1]] ? ok({ encoding: "base64", content: state.files[m[1]] }) : missing;
      if (endpoint.endsWith("/git/ref/heads/rings")) return state.commits ? ok({ object: { sha: `commit${state.commits}` } }) : missing;
      if (/\/git\/commits\//.test(endpoint)) return ok({ tree: { sha: `tree${state.commits}` } });
      return { status: 1, stdout: "", stderr: `unrecorded GET ${endpoint}` };
    }
    const f = Object.fromEntries(fields(args)), all = fields(args);
    if (method === "PATCH" && (m = /\/releases\/(\d+)$/.exec(endpoint))) {
      const release = Object.values(state.releases).find((r) => r.id === Number(m[1]));
      if (f.prerelease) release.prerelease = f.prerelease === "true";
      if (f.make_latest === "true") state.latest = release.tag_name.slice(1);
      save(state);
      return { status: 0, stdout: "{}", stderr: "" };
    }
    if (method === "POST" && endpoint.endsWith("/git/blobs")) {
      const sha = `blob${Object.keys(state.pending).length}`;
      state.pending[sha] = f.content;
      save(state);
      return { status: 0, stdout: JSON.stringify({ sha }), stderr: "" };
    }
    if (method === "POST" && endpoint.endsWith("/git/trees")) {
      const paths = all.filter(([k]) => k === "tree[][path]").map(([, v]) => v), shas = all.filter(([k]) => k === "tree[][sha]").map(([, v]) => v);
      state.tree = Object.fromEntries(paths.map((p, i) => [p, state.pending[shas[i]]]));
      save(state);
      return { status: 0, stdout: JSON.stringify({ sha: "newtree" }), stderr: "" };
    }
    if (method === "POST" && endpoint.endsWith("/git/commits")) {
      state.newParent = f["parents[]"] ?? null;
      save(state);
      return { status: 0, stdout: JSON.stringify({ sha: "newcommit" }), stderr: "" };
    }
    if (method === "PATCH" && endpoint.endsWith("/git/refs/heads/rings")) {
      if (state.newParent !== `commit${state.commits}`) return { status: 1, stdout: "", stderr: "HTTP 422 Update is not a fast forward" };
      Object.assign(state.files, state.tree); state.commits += 1; state.pending = {};
      save(state);
      return { status: 0, stdout: JSON.stringify({ ref: "refs/heads/rings" }), stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `unrecorded ${method} ${endpoint}` };
  };
  const gpg = (args) => {
    if (args.includes("--detach-sign")) fs.writeFileSync(args[args.indexOf("--output") + 1], signDetached(fs.readFileSync(args.at(-1)), key));
    return { status: 0, stdout: "", stderr: "" };
  };
  const realSpawnSync = childProcess.spawnSync, realReadFileSync = fs.readFileSync;
  childProcess.spawnSync = (command, args, options) =>
    command === "gh" ? gh(args) : command === "gpg" || command === "gpgconf" ? gpg(args) : realSpawnSync(command, args, options);
  fs.readFileSync = (path, ...rest) =>
    String(path instanceof URL ? path.pathname : path).endsWith("/electron/release-key.asc") ? key.publicKey : realReadFileSync(path, ...rest);
  syncBuiltinESMExports();
}
