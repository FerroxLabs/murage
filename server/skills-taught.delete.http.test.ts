// SU05 (SWEEP-1210 uideadend): a taught recording can be deleted on a booted server, a damaged one too.
// Before the fix DELETE /api/skills/taught/:id was 405, so a recording stayed active for at least one bot for ever.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown, proof = true) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...(proof ? headers : {}), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const folder = (id: string) => join(fixture.info.dataDir, "skills", id);

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, {});
  const proof = await api("GET", "/api/desktop-secret", undefined, false);
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  mkdirSync(folder("file-receipts"), { recursive: true });
  writeFileSync(join(folder("file-receipts"), "manifest.json"), JSON.stringify({ id: "file-receipts", name: "File receipts", version: "1.0.0", description: "Files receipts.", defaultEnabled: true, triggerTerms: ["receipts"], requiredCapabilities: [], audience: "owner" }));
  writeFileSync(join(folder("file-receipts"), "SKILL.md"), "---\nname: file-receipts\ndescription: Files receipts.\n---\nSteps.\n");
  mkdirSync(folder("other-skill"), { recursive: true });
  writeFileSync(join(folder("other-skill"), "manifest.json"), JSON.stringify({ id: "other-skill", name: "Other skill", version: "1.0.0", description: "Another.", defaultEnabled: true, triggerTerms: ["other"], requiredCapabilities: [], audience: "owner" }));
  mkdirSync(folder("broken-one"), { recursive: true });
  writeFileSync(join(folder("broken-one"), "manifest.json"), "{ not json");
  // a damaged folder whose name is not a skill id (copied by hand): still listed by its folder name, so it must be deletable
  mkdirSync(folder("Broken Copy"), { recursive: true });
  writeFileSync(join(folder("Broken Copy"), "manifest.json"), "{ not json");
  // a backslash is an ordinary name character on Linux and macOS (a path separator on Windows, where this folder cannot exist)
  if (process.platform !== "win32") { mkdirSync(folder("back\\slash"), { recursive: true }); writeFileSync(join(folder("back\\slash"), "manifest.json"), "{ not json"); }
}, 120_000);
afterAll(async () => { await fixture?.close(); });

describe("SU05 Taught by you: Delete", () => {
  // each case deletes its own folder, so each reaches its own check on a build without the fix
  it("DELETE removes a recording and only that one", async () => {
    expect((await api("GET", "/api/skills/taught")).body.skills.map((s: any) => s.id)).toEqual(["Broken Copy", ...(process.platform !== "win32" ? ["back\\slash"] : []), "broken-one", "file-receipts", "other-skill"]);
    const removed = await api("DELETE", "/api/skills/taught/file-receipts");
    expect(removed.status, "SU05 a taught skill can be deleted").toBe(200);
    expect(existsSync(folder("file-receipts"))).toBe(false);
    expect(existsSync(folder("other-skill")), "SU05 Delete removes only that recording").toBe(true);
  }, 60_000);
  it("a damaged recording (unreadable manifest) can be deleted", async () => {
    const damaged = await api("DELETE", "/api/skills/taught/broken-one");
    expect(damaged.status, "SU05 a damaged taught skill can be deleted").toBe(200);
    expect(existsSync(folder("broken-one"))).toBe(false);
  }, 60_000);
  it("a damaged folder whose name is not a skill id can be deleted", async () => {
    const badName = await api("DELETE", `/api/skills/taught/${encodeURIComponent("Broken Copy")}`);
    expect(badName.status, "SU05 a damaged folder whose name is not a skill id can be deleted").toBe(200);
    expect(existsSync(folder("Broken Copy"))).toBe(false);
  }, 60_000);
  it.skipIf(process.platform === "win32")("a damaged folder with a backslash in its name can be deleted", async () => {
    const slash = await api("DELETE", `/api/skills/taught/${encodeURIComponent("back\\slash")}`);
    expect(slash.status, "SU05 a damaged folder with a backslash in its name can be deleted").toBe(200);
    expect(existsSync(folder("back\\slash"))).toBe(false);
  }, 60_000);
  it("a path outside the skills folder or an id already gone is 404; the other recording is left as it was", async () => {
    expect((await api("DELETE", `/api/skills/taught/${encodeURIComponent("..")}`)).status).toBe(404);
    expect((await api("DELETE", "/api/skills/taught/file-receipts")).status).toBe(404);
    expect((await api("GET", "/api/skills/taught")).body.skills.map((s: any) => s.id)).toEqual(["other-skill"]);
  }, 60_000);
  it("without the desktop proof DELETE is 404 and nothing is removed", async () => {
    mkdirSync(folder("kept"), { recursive: true });
    writeFileSync(join(folder("kept"), "manifest.json"), "{}");
    expect((await api("DELETE", "/api/skills/taught/kept", undefined, false)).status).toBe(404);
    expect(existsSync(folder("kept"))).toBe(true);
  }, 30_000);
});
