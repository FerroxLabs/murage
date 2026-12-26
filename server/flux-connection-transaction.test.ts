import { afterEach, expect, it, vi } from "vitest";
import { FluxConnectionTransaction } from "./flux-connection-transaction.ts";
import { fluxCredentialStatus, type FluxCredentialState } from "../electron/flux-credential-policy.mjs";
afterEach(() => vi.useRealTimers());
function fixture() {
  let state: FluxCredentialState = { bank: "[]", workspaceKey: "sk-flux-FAKE_OLD" }, held = false;
  const transaction = new FluxConnectionTransaction({ read: () => state, assertIdle: () => { if (held) throw Error("busy"); }, fence: value => { held = value; }, apply: async next => { state = structuredClone(next); } });
  const input = () => ({ action: "replace", revision: fluxCredentialStatus(state).revision, key: "sk-flux-FAKE_NEXT" });
  return { transaction, input, state: () => state, held: () => held, connect: () => { state = { ...state, bank: JSON.stringify([{ id: "other", preset: "mistral", label: "Other", enabled: true, key: "FAKE_OTHER_ONLY", revision: "other" }]) }; }, alter: () => { state = { ...state, workspaceKey: "sk-flux-FAKE_OTHER" }; } };
}
it("reserves, commits and conditionally restores exactly the owned runtime", async () => {
  const f = fixture(), original = f.state(), { lease } = f.transaction.begin(f.input());
  expect(f.held()).toBe(true); await f.transaction.commit(lease, true); expect(f.state().workspaceKey).toContain("NEXT");
  await f.transaction.rollback(lease, true); expect(f.state()).toEqual(original); f.transaction.finish(lease); expect(f.held()).toBe(false);
});
it("uncommitted reservations expire safely and stale owners cannot commit", async () => {
  vi.useFakeTimers(); const f = fixture(), { lease } = f.transaction.begin(f.input());
  vi.advanceTimersByTime(30_001); expect(f.held()).toBe(false);
  await expect(f.transaction.commit(lease, true)).rejects.toThrow("expired");
});
it("committed reservation never expires and foreign runtime changes cannot be overwritten", async () => {
  vi.useFakeTimers(); const f = fixture(), { lease } = f.transaction.begin(f.input());
  await f.transaction.commit(lease, true); vi.advanceTimersByTime(60_000); expect(f.held()).toBe(true);
  f.alter(); await expect(f.transaction.rollback(lease, true)).rejects.toThrow("changed after save"); expect(f.held()).toBe(true);
  f.transaction.finish(lease);
});
it("wrong lease cannot release another credential transaction", () => {
  const f = fixture(), { lease } = f.transaction.begin(f.input());
  expect(() => f.transaction.finish("other")).toThrow("expired"); expect(f.held()).toBe(true); f.transaction.finish(lease);
});
it("says beforehand whether a new key would be kept, by the rules that save it, and holds nothing", () => {
  const f = fixture();
  const first = f.transaction.check("replace");
  expect(first).toEqual({ revision: f.input().revision, flux: expect.stringMatching(/^[a-f0-9]{64}$/) });
  // Another service was connected since: the key is still kept, at the revision of now, and Flux itself is as it was.
  f.connect(); const second = f.transaction.check("replace");
  expect(second.revision).toBe(f.input().revision); expect(second.revision).not.toBe(first.revision); expect(second.flux).toBe(first.flux);
  expect(f.held()).toBe(false);
  // Another Flux key was saved since, and the answer says so.
  f.alter(); expect(f.transaction.check("replace").flux).not.toBe(first.flux);
  // A key saved in the meantime is not overwritten by a sign-in that was to be the first.
  expect(() => f.transaction.check("connect")).toThrow("Flux is already saved.");
  const { lease } = f.transaction.begin(f.input());
  expect(() => f.transaction.check("replace")).toThrow("already being changed"); f.transaction.finish(lease);
});
it("says no beforehand while work is running", () => {
  const transaction = new FluxConnectionTransaction({ read: () => ({ bank: "[]", workspaceKey: "" }), assertIdle: () => { throw Error("work is running"); }, fence: () => {}, apply: async () => {} });
  expect(() => transaction.check("connect")).toThrow("work is running");
});
