// up2-1225 #8864: at No limits a bot hands over a finished file where it stands; secret files and Murage's own stay where they are.
import { linkSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { initializeArtifacts, listArtifacts, readArtifact, registerArtifact } from "./artifacts.ts";
import { DATA_DIR } from "./config.ts";
import { fixture as decisionFixture } from "./decision/fixture.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const roots: string[] = [], databases: DatabaseSync[] = [];
const decisions: Array<{ dispose(): void }> = [];
afterEach(() => { vi.unstubAllEnvs(); for (const decision of decisions.splice(0)) decision.dispose(); for (const db of databases.splice(0)) db.close(); for (const root of roots.splice(0)) removeTempDirSync(root); });
/** The turn `g` of thread `t` runs at `level`, read by registerArtifact from the real permission record. */
function fixture(level: "full" | "unlimited" = "unlimited") {
  decisions.push(decisionFixture(level));
  const root = mkdtempSync(join(tmpdir(), "murage-outside-")); roots.push(root);
  const workspace = join(root, "workspace"), elsewhere = join(root, "elsewhere"), storage = join(root, "artifact-files");
  mkdirSync(workspace); mkdirSync(elsewhere);
  const db = new DatabaseSync(join(root, "messages.db")); databases.push(db); initializeArtifacts(db);
  const access = { owner: true as const, scopes: [{ botId: "b", botName: "Bot", threadId: "t", runId: "g", workspaceRoot: workspace }] };
  const hand = (path: string) => registerArtifact(db, storage, { botId: "b", threadId: "t", relativePath: path }, access);
  const file = (path: string, text = "ready") => { const full = join(elsewhere, path); mkdirSync(join(full, ".."), { recursive: true }); writeFileSync(full, text); return full; };
  return { root, workspace, elsewhere, storage, db, access, hand, file };
}

it("saves a file outside the workspace by its full path, without a copy in the workspace", () => {
  const f = fixture(), path = f.file("report.csv", "a,b\n1,2\n");
  const saved = f.hand(path);
  expect(saved).toMatchObject({ name: "report.csv", kind: "text", savedState: "available" });
  expect(listArtifacts(f.db, f.storage, {}, f.access).items.map((item) => item.id)).toEqual([saved.id]);
  writeFileSync(path, "changed later");
  expect(readArtifact(f.db, f.storage, saved.id, f.access).bytes.toString()).toBe("a,b\n1,2\n");
  expect(readFileSync(path, "utf8")).toBe("changed later");
});

it("takes the full path of a file inside the workspace as the file it is", () => {
  const f = fixture(); writeFileSync(join(f.workspace, "page.html"), "<h1>Hi</h1>");
  expect(f.hand(join(f.workspace, "page.html"))).toMatchObject({ relativePath: "page.html", sourceState: "current" });
});

it("refuses secret files, hidden folders, Murage's own data and links to them", () => {
  const f = fixture();
  for (const path of ["id_rsa", "server.pem", "credentials.json", ".ssh/config", ".env", "logins.json", "Login Data", "service-account.json", "putty.ppk", "AuthKey.p8", "release.keystore", "old.kdb", "backup.gpg"]) expect(() => f.hand(f.file(path)), path).toThrow(/secret or hidden/);
  symlinkSync(join(f.elsewhere, "server.pem"), join(f.elsewhere, "harmless.txt"));
  expect(() => f.hand(join(f.elsewhere, "harmless.txt"))).toThrow(/secret or hidden/);
  mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(join(DATA_DIR, "up2-outside.txt"), "own");
  expect(() => f.hand(join(DATA_DIR, "up2-outside.txt"))).toThrow(/Murage's own/);
  expect(() => f.hand(f.elsewhere)).toThrow(/ordinary files/);
  expect(() => f.hand(join(f.elsewhere, "none.txt"))).toThrow(/not found/);
  expect(listArtifacts(f.db, f.storage, {}, f.access).total).toBe(0);
});

it("refuses a file that also exists under another name, whatever that name is", () => {
  const f = fixture(), secret = f.file("server.pem", "key"), plain = f.file("report.csv");
  linkSync(secret, join(f.elsewhere, "harmless.txt")); linkSync(plain, join(f.elsewhere, "copy.csv"));
  for (const name of ["harmless.txt", "report.csv", "copy.csv"]) expect(() => f.hand(join(f.elsewhere, name)), name).toThrow(/second name/);
  expect(listArtifacts(f.db, f.storage, {}, f.access).total).toBe(0);
});

it("stays closed below No limits", () => {
  const f = fixture("full");
  expect(() => f.hand(f.file("report.csv"))).toThrow(/relative file path/);
});

it("stays closed on a Cloud home", () => {
  const f = fixture(); vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
  expect(() => f.hand(f.file("report.csv"))).toThrow(/relative file path/);
});
