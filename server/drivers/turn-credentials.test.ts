// control migration: real bound proxy ingress; existing assertions retained.
import type { ChildProcess } from "node:child_process";
import { boundProxyState, spawnBoundProxy } from "../testing/bound-proxy-fixture.ts";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { turnSecret, turnSecretWired } from "../turn-credential.ts";
import { bindCredentialPath, connectorMountRefsOf, createTurnCredentialStore, splitTurnSecrets } from "./turn-credentials.ts";

describe("turn credential reader", () => {
  it("reads the named server's section per call and never falls back to env once a file is wired", () => {
    const store = createTurnCredentialStore();
    try {
      const env = { MURAGE_CRED_FILE: store.path, MURAGE_CRED_SERVER: "agents", MURAGE_COMMS_TOKEN: "stale-env" };
      expect(turnSecret("MURAGE_COMMS_TOKEN", env)).toBe("");
      store.write({ agents: { MURAGE_COMMS_TOKEN: "t1" }, other: { MURAGE_COMMS_TOKEN: "x" } });
      expect(turnSecret("MURAGE_COMMS_TOKEN", env)).toBe("t1");
      store.write({ agents: { MURAGE_COMMS_TOKEN: "t2" } });
      expect(turnSecret("MURAGE_COMMS_TOKEN", env)).toBe("t2");
      store.clear();
      expect(turnSecret("MURAGE_COMMS_TOKEN", env)).toBe("");
      expect(turnSecretWired("MURAGE_COMMS_TOKEN", env)).toBe(true);
    } finally { store.dispose(); }
    expect(turnSecret("MURAGE_COMMS_TOKEN", { MURAGE_COMMS_TOKEN: "env-only" })).toBe("env-only");
  });

  it("splits secrets out of every server's env and leaves a stable, secret-free spawn contract", () => {
    const { stableServers, secrets } = splitTurnSecrets({
      agents: { command: "node", args: ["a"], env: { MURAGE_BOT_ID: "b", MURAGE_COMMS_TOKEN: "t" } },
      notes: { command: "npx", args: [], env: { NOTES_TOKEN: "keep" } },
    });
    expect(secrets).toEqual({ agents: { MURAGE_COMMS_TOKEN: "t" } });
    expect(JSON.stringify(stableServers)).not.toContain('"t"');
    expect((stableServers.notes as { env: unknown }).env).toEqual({ NOTES_TOKEN: "keep" });
    const again = splitTurnSecrets({ agents: { command: "node", args: ["a"], env: { MURAGE_BOT_ID: "b", MURAGE_COMMS_TOKEN: "other-turn" } } });
    expect(JSON.stringify(again.stableServers.agents)).toBe(JSON.stringify(stableServers.agents));
    expect((bindCredentialPath(stableServers, "/x/y.json").agents as { env: Record<string, string> }).env.MURAGE_CRED_FILE).toBe("/x/y.json");
  });

  it("creates a 0600 file in a 0700 directory, empties it, and unlinks it on dispose", () => {
    const store = createTurnCredentialStore();
    // Windows has no POSIX mode bits; there the guarantee is the per-user temp directory's inherited ACL.
    const posix = process.platform !== "win32";
    if (posix) {
      expect(statSync(store.path).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(store.path)).mode & 0o777).toBe(0o700);
    }
    store.write({ a: { MURAGE_MCP_TOKEN: "t" } });
    if (posix) expect(statSync(store.path).mode & 0o777).toBe(0o600);
    store.clear();
    expect(readFileSync(store.path, "utf8")).toBe("{}");
    store.dispose();
    expect(existsSync(store.path)).toBe(false);
    expect(existsSync(dirname(store.path))).toBe(false);
    store.write({ a: { MURAGE_MCP_TOKEN: "late" } });
    expect(existsSync(store.path)).toBe(false);
  });
});

describe("memory proxy reads its token from the credential file on every call", () => {
  let stub: Server;
  let child: ChildProcess;
  const store = createTurnCredentialStore();
  const auths: Array<string | undefined> = [];
  const pending = new Map<number, (value: any) => void>();
  let nextId = 1;
  const call = (name: string, args: unknown) => new Promise<any>((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
  });

  beforeAll(async () => {
    stub = createServer((req, res) => {
      req.resume();
      req.on("end", () => { auths.push(req.headers.authorization); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ hits: [] })); });
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    const address = stub.address() as { port: number };
    child = await spawnBoundProxy("memory", process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./memory-proxy.ts", import.meta.url))], {
      env: { ...process.env, MURAGE_HARNESS_URL: `http://127.0.0.1:${address.port}`, MURAGE_CRED_FILE: store.path, MURAGE_CRED_SERVER: "murage-memory", MURAGE_MEMORY_TOKEN: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffered = "";
    child.stdout!.on("data", (chunk) => {
      buffered += chunk.toString();
      let end: number;
      while ((end = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, end); buffered = buffered.slice(end + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        pending.get(message.id)?.(message); pending.delete(message.id);
      }
    });
  });
  afterAll(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.stdin!.end();
      await exited;
    }
    await new Promise((resolve) => stub.close(resolve));
    store.dispose();
  });

  it("sends turn N's token, then N+1's, and nothing once the file is emptied", async () => {
    store.write({ "murage-memory": { MURAGE_MEMORY_TOKEN: "turn-1" } });
    await call("memory_search", { query: "a" });
    store.write({ "murage-memory": { MURAGE_MEMORY_TOKEN: "turn-2" } });
    await call("memory_search", { query: "b" });
    expect(auths).toEqual(["Bearer turn-1", "Bearer turn-2"]);
    store.clear();
    // MAIN-RULING memory (simplify), memremove-b R6 (memory-proxy.ts: "a call whose turn credential cannot be read sends nothing and is a
    // plain tool error; it never seals the mount"): this tail asserted the seal design line 399 asked for. The emptied file still means
    // nothing is sent (never turn 2's token again); the bot reads a plain tool error and the mount stays open, so the owner's turn runs on.
    // Same ruling, own witness: q1024-linuxmem-transport.test.ts "a read with no turn credential is a plain tool error, sends nothing, and the mount stays open".
    const reply = await call("memory_search", { query: "c" });
    expect(auths).toEqual(["Bearer turn-1", "Bearer turn-2"]);
    expect(reply.result).toEqual({ content: [{ type: "text", text: "MEMORY_UNAVAILABLE" }], isError: true });
    expect(boundProxyState(child)).toEqual({ sealed: false, refusals: 0 });
    // the file is read again on the next call: a new turn's token is the one sent
    store.write({ "murage-memory": { MURAGE_MEMORY_TOKEN: "turn-3" } });
    await call("memory_search", { query: "d" });
    expect(auths).toEqual(["Bearer turn-1", "Bearer turn-2", "Bearer turn-3"]);
    writeFileSync(store.path, "{}");
  });
});

it("a missing constructor section never supplies a turn value", () => {
  const store = createTurnCredentialStore();
  try {
    const env = { MURAGE_CRED_FILE: store.path, MURAGE_CRED_SERVER: "constructor" };
    store.write({ constructor: { name: "fixture" } });
    expect(turnSecret("name", env)).toBe("fixture");
    store.clear();
    expect(turnSecret("name", env)).toBe("");
  } finally { store.dispose(); }
});

it("a connector cache directory cannot come from an inherited mount", () => {
  const inherited = Object.create({ notes: { env: { MURAGE_CONNECTOR_TOOLS_CACHE_DIR: "other" } } });
  const refs = connectorMountRefsOf(inherited, { notes: { MURAGE_CONNECTOR_IDENTITY: "fixture", MURAGE_CONNECTOR_REVISION: "1" } }, "thread");
  expect(refs[0]!.cache.dir).toBeUndefined();
});
