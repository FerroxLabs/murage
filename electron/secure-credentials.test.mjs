// The rule this module exists to enforce: "I could not read the store" and
// "the store is empty" are DIFFERENT ANSWERS. Collapsing them is what made a
// keychain hiccup look like the user had never connected anything.
import { describe, expect, it, vi } from "vitest";

import * as credentialModule from "./secure-credentials.mjs";
import { readSecureCredentials, trackedCredentialUpdate, CREDENTIAL_CAUSE_WORDS } from "./secure-credentials.mjs";

const transient = () =>
  new Error("safeStorage.decryptStringAsync is temporarily unavailable. Please try again.");

/** deps with sane defaults; each test overrides the one thing it is about */
const deps = (over = {}) => ({
  exists: () => true,
  isAvailable: async () => true,
  readFile: () => Buffer.from("cipher"),
  decrypt: async () => JSON.stringify({ composioApiKey: "ak_live" }),
  sleep: async () => {},
  ...over,
});

describe("readSecureCredentials", () => {
  it("reports an empty store when no file was ever written", async () => {
    const result = await readSecureCredentials(deps({ exists: () => false }));
    expect(result).toEqual({ status: "empty", credentials: {} });
  });

  it("returns the stored credentials when the store opens", async () => {
    const result = await readSecureCredentials(deps());
    expect(result.status).toBe("ok");
    expect(result.credentials).toEqual({ composioApiKey: "ak_live" });
  });

  it("tries again when the OS says the store is temporarily unavailable", async () => {
    const decrypt = vi
      .fn()
      .mockRejectedValueOnce(transient())
      .mockRejectedValueOnce(transient())
      .mockResolvedValue(JSON.stringify({ composioApiKey: "ak_live" }));
    const result = await readSecureCredentials(deps({ decrypt }));
    expect(decrypt).toHaveBeenCalledTimes(3);
    expect(result.status).toBe("ok");
    expect(result.credentials).toEqual({ composioApiKey: "ak_live" });
  });

  it("waits between attempts instead of hammering the keychain", async () => {
    const slept = [];
    const decrypt = vi.fn().mockRejectedValueOnce(transient()).mockResolvedValue("{}");
    await readSecureCredentials(deps({ decrypt, sleep: async (ms) => slept.push(ms) }));
    expect(slept).toEqual([100]);
  });

  it("says UNAVAILABLE — never empty — when every attempt fails", async () => {
    const decrypt = vi.fn().mockRejectedValue(transient());
    const result = await readSecureCredentials(deps({ decrypt }));
    expect(result.status).toBe("unavailable");
    expect(result.credentials).toEqual({});
    expect(result.error).toMatch(/temporarily unavailable/);
    expect(decrypt.mock.calls.length).toBeGreaterThan(1);
  });

  it("says UNAVAILABLE when the OS store itself is switched off", async () => {
    const result = await readSecureCredentials(deps({ isAvailable: async () => false }));
    expect(result.status).toBe("unavailable");
  });

  it("says UNAVAILABLE for a file it cannot parse, rather than pretending it is empty", async () => {
    // retrying cannot fix corruption, but calling it "empty" would invite the
    // caller to register a fresh identity over the top of it
    const decrypt = vi.fn().mockResolvedValue("not json");
    const result = await readSecureCredentials(deps({ decrypt }));
    expect(result.status).toBe("unavailable");
    expect(decrypt).toHaveBeenCalledTimes(1);
  });
});

describe("trackedCredentialUpdate", () => {
  it("forwards the derivation, second phase and options, and stays visible to shutdown until it settles", async () => {
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const state = { update: vi.fn(() => held) };
    const writes = new Set();
    const derive = () => ({});
    const afterPersist = async () => {};
    const options = { skipUnchanged: true };

    const write = trackedCredentialUpdate(state, writes, derive, afterPersist, options);
    expect(state.update).toHaveBeenCalledWith(derive, afterPersist, options);
    expect(writes.size).toBe(1);

    release({ saved: true });
    await expect(write).resolves.toEqual({ saved: true });
    expect(writes.size).toBe(0);
  });

  it("releases a rejected write from tracking and rethrows it", async () => {
    const writes = new Set();
    const state = { update: vi.fn(async () => { throw new Error("keychain unavailable"); }) };
    await expect(trackedCredentialUpdate(state, writes, () => ({}))).rejects.toThrow("keychain unavailable");
    expect(state.update).toHaveBeenCalledWith(expect.any(Function), undefined, undefined);
    expect(writes.size).toBe(0);
  });
});

// #29: the Connected Apps banner names WHICH cause made the store unreadable.
describe("readSecureCredentials names the cause", () => {
  const cases = [
    ["locked", new Error("The user name or passphrase you entered is not correct; keychain is locked")],
    ["denied", new Error("Access denied: EACCES")],
    ["timeout", new Error("keychain request timed out")],
    ["missing", Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })],
    ["unknown", new Error("kaboom")],
  ];
  it.each(cases)("cause %s", async (cause, error) => {
    const result = await readSecureCredentials(deps({ decrypt: async () => { throw error; } }));
    expect(result.status).toBe("unavailable");
    expect(result.cause).toBe(cause);
    expect(CREDENTIAL_CAUSE_WORDS?.[cause]).toBeTruthy();
  });
  it("cause missing when the OS backend is not available", async () => {
    const result = await readSecureCredentials(deps({ isAvailable: async () => false }));
    expect(result.cause).toBe("missing");
  });
  it("cause corrupt when the decrypted text is not JSON", async () => {
    const result = await readSecureCredentials(deps({ decrypt: async () => "not json" }));
    expect(result.cause).toBe("corrupt");
  });
  it.each([
    ["locked", /keychain or keyring is locked/],
    ["denied", /denied access/],
    ["missing", /no keychain or keyring service/],
    ["timeout", /did not answer in time/],
  ])("the app log line says the %s cause in plain words and carries no raw OS text", async (cause, words) => {
    const raw = { locked: "keychain is locked", denied: "denied /home/x/secret", missing: "ENOENT /home/x/secret", timeout: "timed out /home/x/secret" }[cause];
    const result = await readSecureCredentials(deps({ decrypt: async () => { throw new Error(raw); } }));
    // namespace read: a build without the helper fails at the wording assertion, not at the call
    const lines = [];
    const reported = credentialModule.reportCredentialStoreFailure?.(result, (line) => lines.push(line));
    const logLine = lines.join("\n") || `credential store unreadable after retries (${result.error})`;
    expect(reported).toBe(cause);
    expect(logLine).toMatch(words);
    expect(logLine).not.toMatch(/secret|home/);
  });
  it("an unrecognised failure keeps a bounded, path-free OS detail in the log line only", async () => {
    const raw = `safeStorage decrypt failed: Error decrypting string at ${"/home/someone/.config/app/creds.bin"} ${"x".repeat(400)}`;
    const result = await readSecureCredentials(deps({ decrypt: async () => { throw new Error(raw); } }));
    expect(result.cause).toBe("unknown");
    const lines = [];
    credentialModule.reportCredentialStoreFailure?.(result, (line) => lines.push(line));
    const logLine = lines.join("\n");
    expect(logLine).toMatch(/cause unknown/);
    expect(logLine).toMatch(/\[os: safeStorage decrypt failed: Error decrypting string at <path> x+\]/);
    expect(logLine).not.toMatch(/someone|creds\.bin|\/home/);
    expect(logLine.length).toBeLessThan(420);
  });
  it("a locked message that also says try again is locked, not timeout", async () => {
    const result = await readSecureCredentials(deps({ decrypt: async () => { throw new Error("keychain is locked, try again after unlocking"); } }));
    expect(result.cause).toBe("locked");
  });
});
