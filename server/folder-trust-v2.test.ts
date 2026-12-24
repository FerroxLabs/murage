import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
// FUIGO-TRUST-V2: Fuigo 1.0.35 folder trust, the store and the driver. The real
// Fuigo support runs against the fake ACP CLI's 1.0.35 protocol
// (FAKE_ACP_TRUST_V=2), so these drive the real reply handler, the real spawn
// and the real pool. Routes are in folder-trust-v2-api.test.ts.
import nodeFs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { ensureDirs, NATIVE_DIR } from "./config.ts";
import type { FolderTrustTurnInput, ProviderInstance, RuntimeEvent, SendTurnInput } from "./contracts.ts";
import type { ProviderTurnRoute } from "./provider-routing.ts";
import { FUIGO_PROCESS_TRUST_REPLY, FuigoAgentDriver, fuigoFolderTrustGeneration } from "./drivers/acp/fuigo.ts";
import { FOLDER_LINE_ENGINE_DECIDES, FOLDER_LINE_TRUSTED, FOLDER_LINE_UNTRUSTED, fillFolderLineForEngine } from "./capabilities-primer.ts";
import { FolderTrustStore, folderTrustAncestorDeclinesFor, folderTrustDeclinesFor, folderTrustRecordRows, folderTrustRejectFor } from "./folder-trust.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { fixture as decisionFixture } from "./decision/fixture.ts";
import { folderTrustOwner, trustOriginNow } from "./decision/trust-origin.ts";
import { recordEvents, type EventRecorder } from "./testing/events.ts";
import {
  describeFolderTrustDeclines,
  folderTrustChosenName,
  folderTrustDecision,
  folderTrustDeclinedName,
  folderTrustDisplayName,
  folderTrustNotice,
  folderTrustQuestion,
  folderTrustQuestionV2,
  folderTrustSummaryV2,
  FOLDER_TRUST_SUMMARY_CHARS,
  folderTrustWithheld,
  folderTrustWithheldKey,
  folderTrustWithheldName,
} from "../shared/folder-trust.ts";
import { QUESTION_LIMITS } from "../shared/questions.ts";
import { withTrustSnapshot } from "./testing/turn-gate-snapshot.ts";
import { setWarmAcpReuseSource } from "./drivers/warm-acp-reuse-flag.ts";
// P15 (MAIN-RULING :35008): an unwritten warmAcpReuse now reads ON for Fuigo on Mac and Linux. The MURAGE_ACP_POOL=1 rows test the
// per-process pool without prompt scope, so they write the OFF, exactly the setting they ran under before the flip.
const legacyPool = () => { process.env.MURAGE_ACP_POOL = "1"; setWarmAcpReuseSource(() => ({ warmAcpReuse: false })); };

/** The synchronous file calls on paths under `prefix` made while `run` runs from the reply handler (drivers/acp/core.ts handleFolderTrustV2 /
 * answerFolderTrustV2) or any folder-trust check it calls: such a call runs on the serving thread (1.0.25 S7, Astra H1 on 50c02ca868). */
async function syncFsCallsUnder(prefix: string, run: () => Promise<unknown>): Promise<string[]> {
  const calls: string[] = [];
  const fullStack = () => { const limit = Error.stackTraceLimit; Error.stackTraceLimit = 200; try { return new Error().stack ?? ""; } finally { Error.stackTraceLimit = limit; } };
  const watch = (name: string, path: unknown) => { if (typeof path === "string" && path.startsWith(prefix) && /\b(handleFolderTrustV2|answerFolderTrustV2|managedDeskQualifies|scanFolderTrustSources|folderHasGit|isUnrecordableTrustRoot|canonicalFolder|declines)\b/.test(fullStack())) calls.push(`${name} ${path}`); };
  const originals = (["statSync", "lstatSync", "readdirSync", "readFileSync", "existsSync"] as const).map((name) => [name, nodeFs[name]] as const);
  const native = nodeFs.realpathSync.native;
  for (const [name, original] of originals) (nodeFs as any)[name] = function (this: unknown, path: unknown, ...rest: unknown[]) { watch(name, path); return (original as any).call(this, path, ...rest); };
  nodeFs.realpathSync.native = function (this: unknown, path: any, ...rest: any[]) { watch("realpathSync.native", path); return (native as any).call(this, path, ...rest); } as typeof native;
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    for (const [name, original] of originals) (nodeFs as any)[name] = original;
    nodeFs.realpathSync.native = native;
    syncBuiltinESMExports();
  }
  return calls;
}

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-acp-cli.ts");
const TRUST_REPLY = '{"jsonrpc":"2.0","id":9006,"result":{"outcome":"trust","scope":"configAndCommands"}}';
const PROCESS_REPLY = '{"jsonrpc":"2.0","id":9006,"result":{"outcome":"trust","scope":"configAndCommands","duration":"process"}}';
const REJECT_REPLY = '{"jsonrpc":"2.0","id":9006,"result":{"outcome":"reject"}}';

describe("generation", () => {
  it("is 1 only for a parsed version below 1.0.35; unknown and unparseable are 2", () => {
    expect(fuigoFolderTrustGeneration("fuigo 1.0.34")).toBe(1);
    expect(fuigoFolderTrustGeneration("1.0.32")).toBe(1);
    expect(fuigoFolderTrustGeneration("0.9.99")).toBe(1);
    expect(fuigoFolderTrustGeneration("1.0.35")).toBe(2);
    expect(fuigoFolderTrustGeneration("fuigo 1.0.36")).toBe(2);
    expect(fuigoFolderTrustGeneration("1.1.0")).toBe(2);
    expect(fuigoFolderTrustGeneration("")).toBe(2);
    expect(fuigoFolderTrustGeneration(undefined)).toBe(2);
    expect(fuigoFolderTrustGeneration("nightly")).toBe(2);
  });
});

describe("the store", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "murage-trust-v2-store-")));
    file = join(dir, "folder-trust.json");
  });
  afterEach(() => removeTempDir(dir));
  const folder = (name: string) => {
    const path = join(dir, name);
    mkdirSync(path, { recursive: true });
    return path;
  };

  it("a v2 card records consent 2 under the engine's key verbatim, and it survives a reload", () => {
    const store = new FolderTrustStore(file);
    const cwd = folder("repo/sub");
    const key = folder("repo");
    expect(store.remember(cwd, "trust", "card", { key, consent: 2 })).toBe(key);
    expect(new FolderTrustStore(file).list()).toEqual([expect.objectContaining({ key, folder: cwd, decision: "trust", consent: 2, source: "card" })]);
  });

  it("turnRecords is every reject and every consent-2 trust, and never an unstamped trust", () => {
    const store = new FolderTrustStore(file);
    const [a, b, c, d] = [folder("a"), folder("b"), folder("c"), folder("d")];
    store.remember(a, "trust", "card", { key: a, consent: 2 });
    store.remember(b, "trust", "picker");
    store.remember(c, "reject", "card", { key: c, consent: 2 });
    store.remember(d, "reject", "card");
    expect(store.turnRecords()).toEqual({ trustKeys: [a], rejects: [{ key: c, folder: c }, { key: d, folder: d }] });
  });

  it("choosing a folder again keeps a consent-2 trust: no rewrite, and the seed still names the key", () => {
    const store = new FolderTrustStore(file);
    const repo = folder("repo");
    store.remember(repo, "trust", "card", { key: repo, consent: 2 });
    const before = readFileSync(file, "utf8");
    expect(store.remember(repo, "trust", "picker")).toBe(repo);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(new FolderTrustStore(file).record(repo)).toMatchObject({ decision: "trust", source: "card", consent: 2 });
    expect(new FolderTrustStore(file).turnRecords().trustKeys).toEqual([repo]);
  });

  it("choosing a folder again keeps a stored no, generation 1 or 2: only Forget or a card changes it", () => {
    const store = new FolderTrustStore(file);
    const [one, two] = [folder("one"), folder("two")];
    store.remember(one, "reject", "card");
    store.remember(two, "reject", "card", { key: two, consent: 2 });
    const before = readFileSync(file, "utf8");
    expect(store.remember(one, "trust", "picker")).toBe(one);
    expect(store.remember(two, "trust", "picker")).toBe(two);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(new FolderTrustStore(file).decision(one)).toBe("reject");
    expect(new FolderTrustStore(file).decision(two)).toBe("reject");
  });

  it("a pick still records a new folder and refreshes a plain picker trust, and a card can still change a stored no", () => {
    const store = new FolderTrustStore(file);
    const repo = folder("repo");
    store.remember(repo, "trust", "picker");
    expect(store.record(repo)).toMatchObject({ decision: "trust", source: "picker" });
    store.remember(repo, "trust", "picker");
    expect(store.record(repo)).toMatchObject({ decision: "trust", source: "picker" });
    store.remember(repo, "reject", "card", { key: repo, consent: 2 });
    store.remember(repo, "trust", "card", { key: repo, consent: 2 });
    expect(store.record(repo)).toMatchObject({ decision: "trust", source: "card", consent: 2 });
  });

  it("forgetKey removes exactly the one key, persists, and reports a miss without touching the file", () => {
    const store = new FolderTrustStore(file);
    const [a, b] = [folder("a"), folder("b")];
    store.remember(a, "reject", "card");
    store.remember(b, "reject", "card");
    const before = readFileSync(file, "utf8");
    expect(store.forgetKey(join(dir, "nope"))).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(store.forgetKey(a)).toBe(true);
    expect(new FolderTrustStore(file).list().map((row) => row.key)).toEqual([b]);
  });

  it("(10) a file this build writes is kept whole by the 1.0.10 reader", () => {
    const store = new FolderTrustStore(file);
    const [a, b] = [folder("a"), folder("b")];
    store.remember(a, "trust", "card", { key: a, consent: 2 });
    store.remember(b, "reject", "card", { key: b, consent: 2 });
    // ed8af4fd5 `isRecord`, copied: an older reader checks only these three
    const isRecord = (value: any) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
      && (value.decision === "trust" || value.decision === "reject") && typeof value.decidedAt === "number" && typeof value.folder === "string";
    const old = JSON.parse(readFileSync(file, "utf8")) as { version: number; folders: Record<string, unknown> };
    expect(old.version).toBe(1);
    expect(Object.keys(old.folders).filter((key) => isRecord(old.folders[key])).sort()).toEqual([a, b].sort());
    expect(Object.keys(old)).not.toContain("named");
  });

  it("records rows: rejects first, then on the path, then newest; onPath never filters", () => {
    const rows = folderTrustRecordRows([
      { key: "/a/other", folder: "/a/other", decision: "trust", source: "card", decidedAt: 5 },
      { key: "/repo", folder: "/repo/x", decision: "trust", consent: 2, source: "card", decidedAt: 4 },
      { key: "/elsewhere", folder: "/repo/sub", decision: "reject", source: "card", decidedAt: 3 },
      { key: "/old", folder: "/old", decision: "reject", source: "card", decidedAt: 9 },
    ], "/repo/sub/deep");
    expect(rows.map((row) => [row.key, row.onPath])).toEqual([["/elsewhere", true], ["/old", false], ["/repo", true], ["/a/other", false]]);
    expect(rows[2]).toMatchObject({ consent: 2 });
  });
});

describe("(N7.3) rule 2 is pathStartsWith on canonical paths, exactly d4.2", () => {
  // a real root that is neither home nor /
  const root = realpathSync(tmpdir());
  const p = (rel: string) => join(root, "r2", rel);
  it("key equality, folder equality, the cwd itself, and an ancestor of it", () => {
    expect(folderTrustRejectFor([{ key: p("K"), folder: p("other") }], p("K"), p("cwd"))?.key).toBe(p("K"));
    expect(folderTrustRejectFor([{ key: p("stored"), folder: p("K") }], p("K"), p("cwd"))?.key).toBe(p("stored"));
    expect(folderTrustRejectFor([{ key: p("stored"), folder: p("cwd") }], p("K"), p("cwd"))?.key).toBe(p("stored"));
    expect(folderTrustRejectFor([{ key: p("x"), folder: p("up") }], p("K"), p("up/cwd"))?.key).toBe(p("x"));
    // the record's key on the cwd's path, with an unrelated folder
    expect(folderTrustRejectFor([{ key: p("up"), folder: p("gone") }], p("K"), p("up/cwd"))?.key).toBe(p("up"));
  });
  it("a strict ancestor of K is not an answer, even on the cwd's path", () => {
    expect(folderTrustRejectFor([{ key: p("top"), folder: p("top") }], p("top/K"), p("top/K/sub"))).toBeNull();
    // but a reject inside K on the cwd's path is
    expect(folderTrustRejectFor([{ key: p("top/K/sub"), folder: p("top/K/sub") }], p("top/K"), p("top/K/sub/deep"))?.key).toBe(p("top/K/sub"));
  });
  it("a declined linked worktree outside K answers by its folder; an unrelated one does not", () => {
    expect(folderTrustRejectFor([{ key: p("main"), folder: p("wt") }], p("K"), p("wt/sub"))?.key).toBe(p("main"));
    expect(folderTrustRejectFor([{ key: p("main"), folder: p("wt") }], p("K"), p("elsewhere"))).toBeNull();
  });
  it("root never answers", () => {
    expect(folderTrustRejectFor([{ key: "/", folder: "/" }], p("K"), p("cwd"))).toBeNull();
  });
  it("the card names only rejects strictly inside K: never K, a sibling or an unrelated folder", () => {
    expect(folderTrustDeclinesFor([{ key: p("z"), folder: p("z") }, { key: p("K"), folder: p("K") }, { key: p("K/in"), folder: p("K/in") }], p("K"))).toEqual([p("K/in")]);
    // two thread desks side by side: the other desk is never named
    expect(folderTrustDeclinesFor([{ key: p("threads/A"), folder: p("threads/A") }], p("threads/B"))).toEqual([]);
    expect(folderTrustDeclinesFor([{ key: p("elsewhere"), folder: p("elsewhere") }], p("K"))).toEqual([]);
  });
  it("an ancestor is in its own list, deepest first, and never in the inside list", () => {
    const rejects = [{ key: p("top"), folder: p("top") }, { key: p("top/mid"), folder: p("top/mid") }, { key: p("top/side"), folder: p("top/side") }];
    expect(folderTrustDeclinesFor(rejects, p("top/mid/K"))).toEqual([]);
    expect(folderTrustAncestorDeclinesFor(rejects, p("top/mid/K"))).toEqual([p("top/mid"), p("top")]);
    expect(folderTrustAncestorDeclinesFor([{ key: p("K/in"), folder: p("K/in") }, { key: p("z"), folder: p("z") }], p("K"))).toEqual([]);
  });
  it("a key outside K with its folder inside names the folder; one entry per folder", () => {
    expect(folderTrustDeclinesFor([{ key: p("main"), folder: p("K/wt") }], p("K"))).toEqual([p("K/wt")]);
    expect(folderTrustDeclinesFor([{ key: p("K/in"), folder: p("K/in") }, { key: `${p("K/in")}/`, folder: p("x") }], p("K"))).toEqual([p("K/in")]);
  });
  it("lexical and component-wise: no realpath, no prefix match; case follows the platform", () => {
    expect(folderTrustDeclinesFor([{ key: `${p("K")}/`, folder: `${p("K")}/` }], p("K"))).toEqual([]);
    expect(folderTrustRejectFor([{ key: `${p("K")}/`, folder: p("gone") }], p("K"), p("cwd"))?.key).toBe(`${p("K")}/`);
    expect(folderTrustDeclinesFor([{ key: p("repo-other"), folder: p("repo-other") }], p("repo"))).toEqual([]);
    // On Windows (NTFS) k and K are the same folder, so a no stored under k is
    // inside K and the card names it; on POSIX they are different folders.
    expect(folderTrustDeclinesFor([{ key: p("k/in"), folder: p("k/in") }], p("K"))).toEqual(process.platform === "win32" ? [p("k/in")] : []);
    // a child that does not exist on disk is still inside
    expect(folderTrustDeclinesFor([{ key: p("K/not-made"), folder: p("K/not-made") }], p("K"))).toEqual([p("K/not-made")]);
  });
  it("a home or filesystem root is never named", () => {
    expect(folderTrustAncestorDeclinesFor([{ key: "/", folder: "/" }], p("K"))).toEqual([]);
  });
});

describe("copy", () => {
  const card = { key: "/repo", cwd: "/repo", sources: [] as string[], repository: false, fullAccess: false, declines: [] as string[], ancestorDeclines: [] as string[] };
  it("the question at each shape (F2, R6, T1)", () => {
    expect(folderTrustQuestionV2(card).question).toBe("Trust /repo? Trusting it lets its own settings guide the bot here. Commands still follow your approval settings.");
    expect(folderTrustQuestionV2({ ...card, sources: ["AGENTS.md"] }).question).toContain("lets AGENTS.md guide the bot here");
    expect(folderTrustQuestionV2({ ...card, cwd: "/repo/sub" }).question).toContain(" The bot is working in /repo/sub, which is part of /repo.");
    expect(folderTrustQuestionV2({ ...card, repository: true }).question).toContain(" This includes its worktrees, wherever they are.");
    expect(folderTrustQuestionV2({ ...card, declines: ["/repo/d"] }).question).toContain(' Your earlier "Don\'t trust" for /repo/d is inside /repo. Trusting /repo can cover that folder too.');
    expect(folderTrustQuestionV2({ ...card, declines: ["/repo/d", "/repo/e"] }).question).toContain(' Your earlier "Don\'t trust" answers for /repo/d, /repo/e are inside /repo. Trusting /repo can cover those folders too.');
    expect(folderTrustQuestionV2({ ...card, ancestorDeclines: ["/"] }).question).toContain(' You earlier chose "Don\'t trust" for /, which contains /repo. Trusting /repo covers this folder even though that answer said no. That earlier answer still applies outside /repo.');
    expect(folderTrustQuestionV2({ ...card, ancestorDeclines: ["/a", "/b"] }).question).toContain(' You earlier chose "Don\'t trust" for /a, /b, which contain /repo. Trusting /repo covers this folder even though those answers said no. Those earlier answers still apply outside /repo.');
    const both = folderTrustQuestionV2({ ...card, declines: ["/repo/d"], ancestorDeclines: ["/"] }).question;
    expect(both.indexOf("is inside")).toBeLessThan(both.indexOf("which contains"));
    expect(both).not.toMatch(/may not carry over|can include it/);
  });
  it("the Don't trust line, mode by mode, ends with the way back; Trust names the key", () => {
    const options = (fullAccess: boolean) => folderTrustQuestionV2({ ...card, fullAccess }).options;
    expect(options(false)[0]).toEqual({ label: "Trust this folder", description: "Trust /repo and remember it" });
    expect(options(false)[1]).toEqual({ label: "Don't trust", description: "The bot keeps working here, leaves the folder's own settings out and checks commands with you as your approval settings say. To be asked again, forget /repo in this conversation's folder settings." });
    expect(options(true)[1]!.description).toBe("The bot keeps working here and leaves the folder's own settings out. Commands keep running as Full access allows. To be asked again, forget /repo in this conversation's folder settings.");
  });
  describe("a card over the limit", () => {
    const key = `/start-of-key/${"k".repeat(2970)}/end-of-key`;
    const cwd = `${key}/sub/end-of-cwd`;
    const decline = `${key}/declined/end-of-decline`;
    const SENTENCES = [
      "? Trusting it lets ", " guide the bot here. Commands still follow your approval settings.",
      "The bot is working in ", ", which is part of ", "This includes its worktrees, wherever they are.",
      'Your earlier "Don\'t trust" for ', " is inside ", " can cover that folder too.",
    ];
    it("a 3000-character key with one decline keeps the warning and every sentence, within the limit", () => {
      expect(key.length).toBeGreaterThan(2_990);
      const { question } = folderTrustQuestionV2({ key, cwd, sources: ["AGENTS.md"], repository: true, fullAccess: false, declines: [decline], ancestorDeclines: [] });
      expect(question.length).toBeLessThanOrEqual(QUESTION_LIMITS.questionChars);
      expect(question.length).toBeGreaterThan(QUESTION_LIMITS.questionChars - 10);
      expect(question.startsWith("Trust /start-of-key/k")).toBe(true);
      for (const sentence of SENTENCES) expect(question, sentence).toContain(sentence);
      expect(question).toContain("lets AGENTS.md guide");
      for (const end of ["/end-of-key?", "/end-of-cwd,", "/end-of-decline is inside", "/end-of-key can cover that folder too."]) expect(question, end).toContain(end);
      expect(question).toContain("...");
    });
    it("every sentence stays in the worst shape: long key, folder, sources and five declines", () => {
      const declines = [1, 2, 3, 4, 5].map((n) => `${decline}-${n}`);
      const sources = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `${"s".repeat(800)}-${n}`);
      const { question } = folderTrustQuestionV2({ key, cwd, sources, repository: true, fullAccess: true, declines, ancestorDeclines: [] });
      expect(question.length).toBeLessThanOrEqual(QUESTION_LIMITS.questionChars);
      // five declines take the plural inside sentence, whole
      for (const sentence of [...SENTENCES.slice(0, 5), 'Your earlier "Don\'t trust" answers for ', " are inside ", " can cover those folders too."]) expect(question, sentence).toContain(sentence);
      expect(question).toContain("and 2 more folders");
    });
    it("a question at the limit is byte-identical to the plain text, and one character more is shortened", () => {
      const text = (k: string) => `Trust ${k}? Trusting it lets AGENTS.md guide the bot here. Commands still follow your approval settings. Your earlier "Don't trust" for /d is inside ${k}. Trusting ${k} can cover that folder too.`;
      const room = (QUESTION_LIMITS.questionChars - text("").length) / 3;
      const atLimit = "/" + "k".repeat(Math.floor(room) - 1);
      const shape = (k: string) => ({ ...card, key: k, cwd: k, sources: ["AGENTS.md"], declines: ["/d"] });
      expect(folderTrustQuestionV2(shape(atLimit)).question).toBe(text(atLimit));
      const over = `${atLimit}kk`;
      expect(text(over).length).toBeGreaterThan(QUESTION_LIMITS.questionChars);
      const shortened = folderTrustQuestionV2(shape(over)).question;
      expect(shortened).not.toBe(text(over));
      expect(shortened).toContain("can cover that folder too.");
    });
    it("the options say the whole sentence around a shortened key, and the answer is still the label", () => {
      const spec = folderTrustQuestionV2({ ...card, key, cwd: key });
      const [trust, reject] = spec.options;
      for (const option of spec.options) expect(option.description!.length).toBeLessThanOrEqual(QUESTION_LIMITS.descriptionChars);
      expect(trust!.description).toMatch(/^Trust \/start-of-key\/k+\.\.\.k+\/end-of-key and remember it$/);
      expect(reject!.description).toMatch(/approval settings say\. To be asked again, forget \/start-of-key\/k+\.\.\.k+\/end-of-key in this conversation's folder settings\.$/);
      expect(spec.options.map((option) => option.label)).toEqual(["Trust this folder", "Don't trust"]);
      expect(folderTrustDecision([{ id: spec.id, selected: [trust!.label] }])).toBe("trust");
      expect(folderTrustDecision([{ id: spec.id, selected: [trust!.description!] }])).toBeNull();
    });
    it("generation 1 keeps its own text and its plain cut", () => {
      const folder = `/${"f".repeat(3000)}`;
      const spec = folderTrustQuestion({ key: folder, folder, sources: [] });
      expect(spec.question).toBe(`Trust the files in ${folder}? Instructions, tools and skills from this folder would apply to every turn that runs here.`.slice(0, QUESTION_LIMITS.questionChars));
    });
  });
  it("past three declines the card counts the rest", () => {
    expect(describeFolderTrustDeclines(["/a", "/b", "/c"])).toBe("/a, /b, /c");
    expect(describeFolderTrustDeclines(["/a", "/b", "/c", "/d"])).toBe("/a, /b, /c and 1 more folder");
    expect(describeFolderTrustDeclines(["/a", "/b", "/c", "/d", "/e"])).toBe("/a, /b, /c and 2 more folders");
  });
  describe("the stored summary (subtitle, log line, notification)", () => {
    const longKey = `/start/${"k".repeat(400)}/end-of-key`;
    it("is the whole question when it fits", () => {
      expect(folderTrustSummaryV2(card)).toBe(folderTrustQuestionV2(card).question);
    });
    it("fits 300 with sentences whole and paths shortened in the middle, never a plain cut", () => {
      const shape = { ...card, key: longKey, cwd: `${longKey}/sub`, sources: ["AGENTS.md"], declines: [`${longKey}/in`], ancestorDeclines: ["/start"] };
      const summary = folderTrustSummaryV2(shape);
      const { question } = folderTrustQuestionV2(shape);
      expect(summary.length).toBeLessThanOrEqual(FOLDER_TRUST_SUMMARY_CHARS);
      expect(summary.endsWith(".")).toBe(true);
      expect(summary).toContain("...");
      expect(summary).not.toBe(question.slice(0, 300));
      // the opening and the inside sentence stay; the card keeps every sentence
      expect(summary).toContain("guide the bot here.");
      expect(summary).toContain("can cover that folder too.");
      expect(question).toContain("which contains");
      expect(question).toContain("is inside");
      expect(question.length).toBeLessThanOrEqual(QUESTION_LIMITS.questionChars);
      // this shape's plain text is past 2000, so the card shortens the key too
      expect(question).toContain("...");
      // a shape whose plain text fits keeps the full key in the card while the summary is fitted
      const midKey = `/start/${"k".repeat(60)}/end-of-key`;
      const fits = { ...shape, key: midKey, cwd: `${midKey}/sub`, declines: [`${midKey}/in`] };
      const fitsQuestion = folderTrustQuestionV2(fits).question;
      expect(fitsQuestion).not.toContain("...");
      expect(fitsQuestion).toContain(`Trust ${midKey}?`);
      expect(fitsQuestion).toContain(`${midKey}/in is inside ${midKey}.`);
      expect(fitsQuestion).toContain("which contains");
      const fitsSummary = folderTrustSummaryV2(fits);
      expect(fitsSummary.length).toBeLessThanOrEqual(FOLDER_TRUST_SUMMARY_CHARS);
      expect(fitsSummary).toContain("can cover that folder too.");
    });
    it("drops the worktree, then the folder, then the parent sentence, only as needed", () => {
      const key = `/start/${"k".repeat(60)}`;
      const shape = { ...card, key, cwd: `${key}/sub`, repository: true, ancestorDeclines: ["/start"] };
      const summary = folderTrustSummaryV2(shape);
      expect(summary.length).toBeLessThanOrEqual(FOLDER_TRUST_SUMMARY_CHARS);
      expect(summary).not.toContain("worktrees");
      expect(folderTrustQuestionV2(shape).question).toContain("worktrees");
    });
  });
  it("no sentence claims commands stop asking, and none uses an em dash", () => {
    const all = [folderTrustQuestionV2({ ...card, declines: ["/repo/d"], ancestorDeclines: ["/top"], repository: true, cwd: "/repo/x" }), folderTrustQuestionV2({ ...card, fullAccess: true })];
    const text = JSON.stringify(all);
    expect(text).not.toMatch(/—|without stopping to ask|\bsafe\b/);
  });
  it("chips: a recorded no carries its key, the sources read as before, a skip stays the plain chip", () => {
    const name = folderTrustDeclinedName(["AGENTS.md"], "/repo");
    expect(folderTrustWithheld(name)).toBe("AGENTS.md");
    expect(folderTrustWithheldKey(name)).toBe("/repo");
    expect(folderTrustNotice(name)).toEqual({ kind: "withheld", sources: "AGENTS.md", key: "/repo" });
    expect(folderTrustDisplayName(name)).toBe("Folder not trusted: AGENTS.md left out. To be asked again, forget /repo in this conversation's folder settings.");
    expect(folderTrustWithheldKey(folderTrustWithheldName(["AGENTS.md"]))).toBeUndefined();
    expect(folderTrustDisplayName(folderTrustWithheldName(["AGENTS.md"]))).toBe("Folder not trusted: AGENTS.md left out");
    expect(folderTrustNotice(folderTrustDeclinedName([], "/repo"))?.sources).toBe("the folder's own settings");
  });
  it("the chosen chip names the owner's choice", () => {
    expect(folderTrustNotice(folderTrustChosenName(["AGENTS.md"]))).toEqual({ kind: "chosen", sources: "AGENTS.md" });
    expect(folderTrustDisplayName(folderTrustChosenName(["AGENTS.md"]))).toBe("You chose to trust this folder. Fuigo brings in AGENTS.md when applying your choice. Instructions apply in a new conversation in this folder");
  });
  it("(R8) the primer's folder line, on generation 2, claims neither way; generation 1's is untouched", () => {
    const stack = (line: string) => `before\n${line}\nafter`;
    expect(fillFolderLineForEngine(stack(FOLDER_LINE_TRUSTED))).toBe(stack(FOLDER_LINE_ENGINE_DECIDES));
    expect(fillFolderLineForEngine(stack(FOLDER_LINE_UNTRUSTED))).toBe(stack(FOLDER_LINE_ENGINE_DECIDES));
    expect(fillFolderLineForEngine("no line here")).toBe("no line here");
    expect(FOLDER_LINE_ENGINE_DECIDES).not.toMatch(/working folder is trusted,/);
  });
});

describe("(6) type level: a turn carries stored records only", () => {
  it("has no association field, no seed flag and no list view", () => {
    expectTypeOf<FolderTrustTurnInput>().not.toHaveProperty("named");
    expectTypeOf<FolderTrustTurnInput>().not.toHaveProperty("seed");
    expectTypeOf<FolderTrustTurnInput>().not.toHaveProperty("records");
    expectTypeOf<FolderTrustTurnInput>().not.toHaveProperty("onPath");
    expectTypeOf<NonNullable<FolderTrustTurnInput["rejects"]>[number]>().toEqualTypeOf<{ key: string; folder: string }>();
    expectTypeOf<NonNullable<SendTurnInput["folderTrust"]>>().toEqualTypeOf<FolderTrustTurnInput>();
  });
});

// The opt-in pool is off on Windows.
const posixOnly = process.platform === "win32" ? describe.skip : describe;

posixOnly("the reply handler, on the real Fuigo driver", () => {
  let scratch: string;
  let home: string;
  let cwd: string;
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder;
  let dump: string;
  let trustLog: string;
  let spawnLog: string;
  let infoLines: string[];
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "murage-trust-v2-core-")));
    home = join(scratch, "home");
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
    cwd = join(scratch, "work");
    mkdirSync(cwd, { recursive: true });
    dump = join(scratch, "dump.json");
    trustLog = join(scratch, "trust.log");
    spawnLog = join(scratch, "spawns.log");
    infoLines = [];
    infoSpy = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => { infoLines.push(args.map(String).join(" ")); });
  });
  afterEach(async () => {
    infoSpy.mockRestore();
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
    delete process.env.MURAGE_ACP_POOL;
    setWarmAcpReuseSource(() => undefined);
    delete process.env.MURAGE_ACP_CROSS_THREAD_SPARE;
    await removeTempDir(scratch);
  });

  /** The version cache is per file, so a test of the probe runs its own path to the fake. */
  const ownCli = () => {
    const link = join(scratch, "own-fake-cli.ts");
    if (!existsSync(link)) symlinkSync(FAKE_CLI, link);
    return link;
  };
  const create = async (environment: Record<string, string> = {}, config: { fullAuto?: boolean; cli?: string } = {}) => {
    recorder?.stop();
    await instance?.dispose();
    instance = await FuigoAgentDriver.create({
      instanceId: `fuigo-trust-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      displayName: "Fuigo",
      environment: {
        HOME: home,
        FAKE_ACP_MODE: "folder-trust", FAKE_ACP_TRUST_V: "2", FAKE_ACP_MCP_READY: "1",
        FAKE_ACP_DUMP: dump, FAKE_ACP_TRUST_LOG: trustLog, FAKE_ACP_SPAWN_LOG: spawnLog,
        ...environment,
      },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, ...config },
    });
    recorder = recordEvents(instance.adapter);
    return instance;
  };
  const readDump = () => JSON.parse(readFileSync(dump, "utf8"));
  const log = () => (existsSync(trustLog) ? readFileSync(trustLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []) as Array<{ pid: number; event: string; raw?: string; params?: any }>;
  const requests = () => log().filter((entry) => entry.event === "request");
  const replies = () => log().filter((entry) => entry.event === "reply").map((entry) => entry.raw);
  const spawns = () => (existsSync(spawnLog) ? readFileSync(spawnLog, "utf8").split("\n").filter(Boolean) : []);
  const closed = (reason: string) => infoLines.some((line) => line.includes(`reason=${reason}`));
  const gate = (over: Partial<FolderTrustTurnInput> = {}): FolderTrustTurnInput => withTrustSnapshot({ key: cwd, folder: cwd, sources: [], trustKeys: [], rejects: [], ...over });
  const chips = () => recorder.events.filter((e) => e.type === "item.started").map((e) => (e as any).title as string).filter((title) => /^(untrusted folder|trusted folder|trust chosen):/.test(title));
  const done = (turnId: string) => recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
  const opened = (turnId: string) => recorder.until((e) => e.type === "request.opened" && e.turnId === turnId) as Promise<Extract<RuntimeEvent, { type: "request.opened" }> & { requestId: string }>;
  const send = async (threadId: string, input: Partial<SendTurnInput> = {}) =>
    (await instance!.adapter.sendTurn({ threadId, text: "go", cwd, folderTrust: gate(), ...input })).turnId;
  const answer = (threadId: string, requestId: string, label: string) =>
    instance!.adapter.respondToRequest(threadId, requestId, { behavior: "answer", answers: [{ id: "folderTrust", selected: [label] }] });
  const skip = (threadId: string, requestId: string) => instance!.adapter.respondToRequest(threadId, requestId, { behavior: "deny" });
  /** A pooled turn on a thread, its session resumed the way the harness does. */
  const nativeOrder = (threadId: string) => readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8");

  // CHANGED-EXPECTATION D5 (MAIN ruling, 1.0.25): was "OVERREACH #8: the owner's own turn below No limits is never asked about a folder with
  // project configuration: a plain reject, then the prompt". Trust a folder once per install: a folder the owner did not pick and has not
  // decided on is asked once (the card), and nothing is sent to the engine until the owner answers.
  it("D5: the owner's own turn below No limits on a folder it did not pick, with project configuration, is asked once: the card, no reject sent before the answer", async () => {
    await create();
    // The authority is built the way the server builds it: a registered Ask-level owner turn through trustOriginNow and folderTrustOwner.
    const fixtureTurn = decisionFixture("ask");
    const authority = () => { const o = trustOriginNow({ threadId: "t", generation: "g", botId: "b" }); return { generation: o.authorityGeneration, level: o.level, owner: o.kind !== "ineligible" && o.noLimits, ownerDirect: folderTrustOwner(o), revision: "r1" }; };
    const turnId = await send("owner-no-card", { folderTrust: gate({ sources: ["AGENTS.md"], upstreamReadable: true, seedComplete: true }), folderTrustAuthorityNow: authority });
    const event = await recorder.until(e => e.turnId === turnId && (e.type === "request.opened" || e.type === "turn.completed"));
    fixtureTurn.dispose();
    expect(event.type, "an unpicked folder on the owner's own turn raises the card").toBe("request.opened");
    expect(replies().some(raw => String(raw).includes("reject"))).toBe(false);
    skip("owner-no-card", (event as { requestId: string }).requestId);
  });
  // D5 GUARD: asked once is for a folder nobody has answered about. An answer the engine's own trust file already holds (a no) is never asked over,
  // whatever the reason order says: the turn ends on the plain reject and no card opens.
  it.each([
    ["the engine's own trust file declines the folder", { upstreamDeclined: true as const }],
    ["a saved no sits on the gate", { storedNoPick: true as const }],
  ])("D5 GUARD: an unpicked folder with a saved no is not asked over: %s", async (_name, saved) => {
    await create();
    const fixtureTurn = decisionFixture("ask");
    try {
      const authority = () => { const o = trustOriginNow({ threadId: "t", generation: "g", botId: "b" }); return { generation: o.authorityGeneration, level: o.level, owner: o.kind !== "ineligible" && o.noLimits, ownerDirect: folderTrustOwner(o), revision: "r1" }; };
      const turnId = await send("d5-saved-no", { folderTrust: gate({ sources: ["AGENTS.md"], upstreamReadable: true, seedComplete: true, ...saved }), folderTrustAuthorityNow: authority });
      const event = await recorder.until(e => e.turnId === turnId && (e.type === "request.opened" || e.type === "turn.completed"));
      expect(event.type, "a saved no is never asked over").toBe("turn.completed");
      expect(replies().some(raw => String(raw).includes("reject"))).toBe(true);
    } finally { fixtureTurn.dispose(); }
  });
  /** F15 (1.0.24): an Ask-level owner turn, its authority built the way the server builds it (trustOriginNow + folderTrustOwner). */
  const ownerTurn = async <T>(run: (authority: () => any) => Promise<T>) => {
    const fixtureTurn = decisionFixture("ask");
    try { return await run(() => { const o = trustOriginNow({ threadId: "t", generation: "g", botId: "b" }); return { generation: o.authorityGeneration, level: o.level, owner: o.kind !== "ineligible" && o.noLimits, ownerDirect: folderTrustOwner(o), revision: "r1" }; }); }
    finally { fixtureTurn.dispose(); }
  };
  const firstOf = (turnId: string) => recorder.until(e => e.turnId === turnId && (e.type === "request.opened" || e.type === "turn.completed"));
  it.each([
    ["generation 1, before the spawn (Fuigo 1.0.34, AGENTS.md)", { FAKE_ACP_TRUST_V: "", FAKE_ACP_VERSION: "fuigo 1.0.34" }, ["AGENTS.md"]],
    ["generation 1, the engine's own request (Fuigo 1.0.34, MCP it named)", { FAKE_ACP_TRUST_V: "", FAKE_ACP_VERSION: "fuigo 1.0.34", FAKE_ACP_TRUST_KINDS: "mcp" }, []],
  ] as const)("F15: the owner's own turn is never asked: %s", async (_name, environment, sources) => {
    await create({ ...environment }, { cli: ownCli() });
    await ownerTurn(async (authority) => {
      const turnId = await send(`f15-owner-${sources.length}`, { routeAsks: true, askLevel: true, folderTrust: gate({ sources: [...sources], upstreamReadable: true, seedComplete: true }), folderTrustAuthorityNow: authority });
      const first = await firstOf(turnId);
      if (first.type === "request.opened") await skip(`f15-owner-${sources.length}`, (first as any).requestId);
      expect(first.type).toBe("turn.completed");
      await done(turnId);
      expect(readDump().argv).not.toContain("--trust");
      // the engine's own request is answered (generation 1 replies are on the wire trace, not the fake's trust log)
      expect(nativeOrder(`f15-owner-${sources.length}`)).toContain('"outcome":"reject"');
      expect(nativeOrder(`f15-owner-${sources.length}`)).not.toContain('"outcome":"trust"');
      // exactly one line names what was left out, however many times the engine asks
      expect(chips().filter(title => title.startsWith("untrusted folder"))).toHaveLength(1);
      await instance!.dispose(); instance = undefined;
      expect(closed("folder-trust-card")).toBe(false);
    });
  });
  it("OVERREACH #8: a turn that is not the owner own still gets the card", async () => {
    await create();
    const other = { generation: "g1", owner: false, level: "ask" as const, revision: "r1" };
    const turnId = await send("other-card", { folderTrust: gate({ sources: ["AGENTS.md"], upstreamReadable: true, seedComplete: true }), folderTrustAuthorityNow: () => other });
    const event = await recorder.until(e => e.turnId === turnId && (e.type === "request.opened" || e.type === "turn.completed"));
    expect(event.type).toBe("request.opened");
    if (event.type === "request.opened") await skip("other-card", event.requestId!);
  });
  it("an unreadable upstream store below No limits still asks before answering", async () => {
    await create();
    const turnId = await send("unreadable-auto", { folderTrust: gate({ sources: ["AGENTS.md"], upstreamReadable: false, seedComplete: false }) });
    const event = await recorder.until(e => e.turnId === turnId && (e.type === "request.opened" || e.type === "turn.completed"));
    expect(event.type).toBe("request.opened");
    if (event.type !== "request.opened") throw new Error("missing folder question");
    expect(event.requestType).toBe("question");
    await skip("unreadable-auto", event.requestId!);
    expect(await done(turnId)).toMatchObject({ ok: true });
    expect(replies()).toEqual([REJECT_REPLY]);
  });

  it("N7 below No limits honours the owner's stored Do not trust without a card", async () => {
    await create();
    const turnId = await send("n7-reject", { stopLine: true,
      folderTrust: gate({ decision: "reject", fromRecord: true, sources: ["AGENTS.md"], rejects: [{ key: cwd, folder: cwd }] }) });
    expect(await done(turnId)).toMatchObject({ ok: true });
    expect(replies()).toEqual([REJECT_REPLY]);
    expect(recorder.events.filter(e => e.type === "request.opened")).toEqual([]);
    expect(chips().some(line => line.startsWith("untrusted folder"))).toBe(true);
  });

  it("N7 below No limits trusts only undecided folders and preserves a reject that answers the engine key", async () => {
    await create();
    const turnId = await send("n7-records", { stopLine: true,
      folderTrust: gate({ sources: ["AGENTS.md"], rejects: [{ key: cwd, folder: cwd }] }) });
    expect(await done(turnId)).toMatchObject({ ok: true });
    expect(replies()).toEqual([REJECT_REPLY]);
    expect(recorder.events.filter(e => e.type === "request.opened")).toEqual([]);
  });

  it("N7 below No limits generation 1 keeps a stored reject off --trust and answers reject", async () => {
    await create({ FAKE_ACP_TRUST_V: "", FAKE_ACP_VERSION: "fuigo 1.0.34" }, { cli: ownCli() });
    const turnId = await send("n7-g1", { stopLine: true,
      folderTrust: gate({ decision: "reject", fromRecord: true, sources: ["AGENTS.md"], rejects: [{ key: cwd, folder: cwd }] }) });
    expect(await done(turnId)).toMatchObject({ ok: true });
    expect(readDump().argv).not.toContain("--trust");
    expect(replies().every(line => line?.includes('"outcome":"reject"'))).toBe(true);
    expect(recorder.events.filter(e => e.type === "request.opened")).toEqual([]);
  });

  it("N7 No limits withholds the owner's stored Do not trust without a card", async () => {
    await create();
    const turnId = await send("n7-reject", { stopLine: true, noLimits: true,
      folderTrust: gate({ decision: "reject", fromRecord: true, sources: ["AGENTS.md"], rejects: [{ key: cwd, folder: cwd }] }) });
    expect(await done(turnId)).toMatchObject({ ok: true });
    expect(readDump().argv).not.toContain("--trust");
    expect(readDump().folderTrust.trustedAtBuild).toBe(false);
    expect(replies()).toEqual([REJECT_REPLY]);
    expect(recorder.events.filter(e => e.type === "request.opened")).toEqual([]);
    expect(chips().some(line => line.startsWith("untrusted folder"))).toBe(true);
  });

  it("N7 No limits withholds a saved reject that answers the engine key", async () => {
    await create();
    const turnId = await send("n7-records", { stopLine: true, noLimits: true,
      folderTrust: gate({ sources: ["AGENTS.md"], rejects: [{ key: cwd, folder: cwd }] }) });
    expect(await done(turnId)).toMatchObject({ ok: true });
    expect(readDump().argv).not.toContain("--trust");
    expect(readDump().folderTrust.trustedAtBuild).toBe(false);
    expect(replies()).toEqual([REJECT_REPLY]);
    expect(recorder.events.filter(e => e.type === "request.opened")).toEqual([]);
  });

  it("generation1-no-automatic-trust-flag (W-T05, N7 saved reject)", async () => {
    await create({ FAKE_ACP_TRUST_V: "", FAKE_ACP_VERSION: "fuigo 1.0.34" }, { cli: ownCli() });
    const turnId = await send("n7-g1", { stopLine: true, noLimits: true,
      folderTrust: gate({ decision: "reject", fromRecord: true, sources: ["AGENTS.md"], rejects: [{ key: cwd, folder: cwd }] }) });
    expect(await done(turnId)).toMatchObject({ ok: true });
    expect(readDump().argv).not.toContain("--trust");
    expect(readDump().decision).toEqual({ outcome: 'reject' });
    expect(recorder.events.filter(e => e.type === "request.opened")).toEqual([]);
  });

  it("(R1, R9) generation 2 never passes --trust, raises no card before the spawn, and advertises v2", async () => {
    await create();
    const turnId = await send("t-g2", { folderTrust: gate({ decision: "trust", fromRecord: true, sources: ["AGENTS.md"], trustKeys: [cwd] }) });
    await done(turnId);
    const wire = readDump();
    expect(wire.argv).not.toContain("--trust");
    expect(wire.initialize.clientCapabilities._meta["fuigo/folderTrust"]).toEqual({ interactive: true, v2: true, reopenNotice: true });
    expect(replies()).toEqual([TRUST_REPLY]);
  });

  it("generation 1 is unchanged: --trust on the spawn, the card before it, no v2 in the advert", async () => {
    await create({ FAKE_ACP_TRUST_V: "", FAKE_ACP_VERSION: "fuigo 1.0.34" }, { cli: ownCli() });
    const turnId = await send("t-g1", { folderTrust: gate({ decision: "trust", fromRecord: true, sources: ["AGENTS.md"] }) });
    await done(turnId);
    const wire = readDump();
    expect(wire.argv).toContain("--trust");
    expect(wire.initialize.clientCapabilities._meta["fuigo/folderTrust"]).toEqual({ interactive: true });
  });

  // Fuigo 1.0.38 runs a trusted folder's .envrc at session start, before any tool call; FUIGO_ENVRC_TIMEOUT_SECS=0
  // keeps it from being evaluated (fuigo.ts FUIGO_ENVRC_OFF). Every way a folder reaches the engine trusted carries it.
  describe("FUIGO_ENVRC_TIMEOUT_SECS=0 on every trusted-folder spawn, over the instance's non-zero value", () => {
    const envrcIn = (folder: string) => writeFileSync(join(folder, ".envrc"), "touch envrc-ran\n");
    it("generation 1, a remembered or picker trust: --trust on the spawn, .envrc not evaluated", async () => {
      envrcIn(cwd);
      await create({ FAKE_ACP_TRUST_V: "", FAKE_ACP_VERSION: "fuigo 1.0.34", FUIGO_ENVRC_TIMEOUT_SECS: "5" }, { cli: ownCli() });
      await done(await send("t-envrc-g1", { folderTrust: gate({ decision: "trust", fromRecord: true, sources: [".envrc"] }) }));
      const wire = readDump();
      expect(wire.argv).toContain("--trust");
      expect(wire.env.FUIGO_ENVRC_TIMEOUT_SECS).toBe("0");
    });
    it("generation 2, a consent-2 record: the engine's question answered trust, .envrc not evaluated", async () => {
      envrcIn(cwd);
      await create({ FUIGO_ENVRC_TIMEOUT_SECS: "5" });
      // A saved Trust loads command-running configuration only with a live authority at Full access or above (MAIN :31774 item 1).
      await done(await send("t-envrc-g2", { folderTrust: gate({ trustKeys: [cwd], sources: [".envrc"] }),
        folderTrustAuthorityNow: () => ({ generation: "fixture-generation", owner: false, level: "full", revision: "fixture-full" }) }));
      expect(replies()).toEqual([TRUST_REPLY]);
      expect(readDump().env.FUIGO_ENVRC_TIMEOUT_SECS).toBe("0");
    });
    it("generation 2, the owner answers the card Trust: .envrc not evaluated", async () => {
      envrcIn(cwd);
      await create({ FUIGO_ENVRC_TIMEOUT_SECS: "5" });
      const turnId = await send("t-envrc-card", { folderTrust: gate({ sources: [".envrc"] }) });
      const card = await opened(turnId);
      await answer("t-envrc-card", card.requestId, "Trust this folder");
      await done(turnId);
      expect(replies()).toEqual([TRUST_REPLY]);
      expect(readDump().env.FUIGO_ENVRC_TIMEOUT_SECS).toBe("0");
    });
    it("Full access with a one-turn setup trust: .envrc not evaluated", async () => {
      envrcIn(cwd);
      await create({ FUIGO_ENVRC_TIMEOUT_SECS: "5" }, { fullAuto: true });
      await done(await send("t-envrc-full", { folderTrust: gate({ decision: "trust", sources: [".envrc"], trustKeys: [cwd] }) }));
      expect(readDump().env.FUIGO_ENVRC_TIMEOUT_SECS).toBe("0");
    });
  });

  it("an unknown version is generation 2", async () => {
    await create({ FAKE_ACP_VERSION_FAIL: "1" }, { cli: ownCli() });
    await done(await send("t-unknown", { folderTrust: gate({ decision: "trust", fromRecord: true, sources: ["AGENTS.md"], trustKeys: [cwd] }) }));
    expect(readDump().argv).not.toContain("--trust");
    expect(readDump().initialize.clientCapabilities._meta["fuigo/folderTrust"].v2).toBe(true);
  });

  it("(R8) the turn's system text carries the engine-decides line on generation 2", async () => {
    await create();
    await done(await send("t-primer", { system: `persona\n${FOLDER_LINE_TRUSTED}\nrest`, folderTrust: gate({ trustKeys: [cwd] }) }));
    const prompt = JSON.stringify(readDump());
    expect(prompt).not.toContain(FOLDER_LINE_TRUSTED);
  });

  it("(10) reply bytes: exact JSON for trust and reject", async () => {
    await create();
    await done(await send("t-bytes-1", { folderTrust: gate({ trustKeys: [cwd] }) }));
    expect(replies()).toEqual([TRUST_REPLY]);
    // the fake kept that grant, so the reject is asked about another key
    const other = join(scratch, "other");
    await create({ FAKE_ACP_TRUST_WORKSPACE: other });
    await done(await send("t-bytes-2", { folderTrust: gate({ rejects: [{ key: other, folder: other }] }) }));
    expect(replies()).toEqual([TRUST_REPLY, REJECT_REPLY]);
  });

  it("(10) a request without scope keeps today's {outcome} reply, on a generation 2 turn too", async () => {
    await create({ FAKE_ACP_TRUST_SCOPE: "none" });
    await done(await send("t-v1", { folderTrust: gate({ decision: "trust", fromRecord: true }) }));
    expect(replies()).toEqual(['{"jsonrpc":"2.0","id":9006,"result":{"outcome":"trust"}}']);
  });

  it("(rule 1) a scope this client does not know, or a home or root key: reject, and the process is marked", async () => {
    await create({ FAKE_ACP_TRUST_SCOPE: "configOnly" });
    await done(await send("t-r1a"));
    expect(replies()).toEqual([REJECT_REPLY]);
    expect(closed("folder-trust-undecided")).toBe(true);
    await create({ FAKE_ACP_TRUST_WORKSPACE: "/" });
    await done(await send("t-r1b"));
    expect(replies().at(-1)).toBe(REJECT_REPLY);
    expect(chips()).toEqual([]);
  });

  it("(8) the real rule 2 handler across all four arms, each record with a distinct key and folder", async () => {
    const stored = join(scratch, "stored-key");
    const upper = join(scratch, "up");
    const nested = join(upper, "down");
    mkdirSync(nested, { recursive: true });
    const K = join(scratch, "K");
    const arms: Array<[string, { key: string; folder: string }, string]> = [
      ["key equality", { key: K, folder: join(scratch, "elsewhere") }, cwd],
      ["folder equality", { key: stored, folder: K }, cwd],
      ["realpath(cwd) equality", { key: stored, folder: nested }, nested],
      ["ancestor of the cwd", { key: stored, folder: upper }, nested],
    ];
    await create({ FAKE_ACP_TRUST_WORKSPACE: K });
    for (const [index, [, record, armCwd]] of arms.entries()) {
      const threadId = `t-arm-${index}`;
      const turnId = await send(threadId, { cwd: armCwd, folderTrust: { ...gate({ rejects: [record], sources: ["AGENTS.md"] }), key: armCwd, folder: armCwd } });
      await done(turnId);
      expect(replies().at(-1)).toBe(REJECT_REPLY);
      expect(recorder.events.find((e) => e.type === "request.opened" && e.turnId === turnId)).toBeUndefined();
      const chip = chips().at(-1)!;
      expect(folderTrustWithheldKey(chip)).toBe(record.key);
      expect(chip).not.toContain(` forget ${record.folder}`);
    }
  });

  it("(T2) a rule 2 chip shows once per key per thread, and a different key on the thread shows its own", async () => {
    const K = join(scratch, "K");
    await create({ FAKE_ACP_TRUST_WORKSPACE: K });
    const S = join(scratch, "S");
    await done(await send("t-once", { folderTrust: gate({ rejects: [{ key: K, folder: K }] }) }));
    await done(await send("t-once", { folderTrust: gate({ rejects: [{ key: K, folder: K }] }) }));
    expect(chips()).toHaveLength(1);
    // (4) Forget K leaves S on the cwd's path: S answers, and the chip names S
    await done(await send("t-once", { folderTrust: gate({ rejects: [{ key: S, folder: cwd }] }) }));
    expect(chips().map((chip) => folderTrustWithheldKey(chip))).toEqual([K, S]);
  });

  it("(rule 3) a consent-2 trust for exactly K answers trust with the chosen chip; another spelling never does", async () => {
    const K = join(scratch, "K");
    await create({ FAKE_ACP_TRUST_WORKSPACE: K });
    await done(await send("t-r3", { folderTrust: gate({ trustKeys: [K], sources: ["AGENTS.md"] }) }));
    expect(replies()).toEqual([TRUST_REPLY]);
    expect(chips()).toEqual([folderTrustChosenName(["AGENTS.md"])]);
    const spelled = join(scratch, "K2");
    await create({ FAKE_ACP_TRUST_WORKSPACE: spelled });
    const turnId = await send("t-r3b", { folderTrust: gate({ trustKeys: [`${spelled}/`] }) });
    const card = await opened(turnId);
    await answer("t-r3b", card.requestId, "Don't trust");
    await done(turnId);
  });

  // CHANGED-EXPECTATIONS MAIN :19488 (a): was "(rule 3, d4.2) any reject and no written decline: the card shows, names it, and never
  // auto-replies trust". A saved no blocks only its own folder: a no on an unrelated folder no longer holds the stored Trust back. These
  // turns carry no owner authority, so the owner branch (F15 pick) cannot answer them; only Rule 3's guard decides. An unwritten no
  // INSIDE K still holds it back: the card shows and names it. The inside row runs first and is skipped: a trust reply makes the engine
  // record K in its own file, and it would not ask again.
  it("(rule 3, d4.2) a no elsewhere leaves the stored trust answering with no card; an unwritten no inside K still shows the card and names it", async () => {
    const K = join(scratch, "K");
    const unrelated = join(scratch, "unrelated");
    const inside = join(K, "in");
    await create({ FAKE_ACP_TRUST_WORKSPACE: K });
    const turnId = await send("t-r3c2", { folderTrust: gate({ trustKeys: [K], rejects: [{ key: unrelated, folder: unrelated }, { key: inside, folder: inside }] }) });
    expect((await firstOf(turnId)).type).toBe("request.opened");
    const card = await opened(turnId);
    expect(card.folderTrust).toMatchObject({ key: K, v2: true, declines: [inside] });
    expect(card.questions![0]!.question).not.toContain(unrelated);
    expect(replies()).toEqual([]);
    await skip("t-r3c2", card.requestId);
    await done(turnId);
    const elsewhere = await send("t-r3c", { folderTrust: gate({ trustKeys: [K], sources: ["AGENTS.md"], rejects: [{ key: unrelated, folder: unrelated }] }) });
    expect((await firstOf(elsewhere)).type, "a no on another folder never holds the Trust back").toBe("turn.completed");
    expect(replies()).toEqual([REJECT_REPLY, TRUST_REPLY]);
    expect(chips().at(-1)).toBe(folderTrustChosenName(["AGENTS.md"]));
  });

  // CHANGED-EXPECTATIONS MAIN :19488 (a): was "a stored trust held back by a reject goes to the card, past rule 4" with the no on another
  // folder. That no no longer holds it back; a no inside K still sends it to the card.
  it("(rule 3 at Full access) a no elsewhere leaves the stored trust answering; a no inside K holds it back to the card, past rule 4", async () => {
    const K = join(scratch, "K");
    const other = join(scratch, "other"), inside = join(K, "in");
    await create({ FAKE_ACP_TRUST_WORKSPACE: K, FAKE_ACP_TRUST_KINDS: "" });
    const turnId = await send("t-r3d", { stopLine: true, folderTrust: gate({ trustKeys: [K], rejects: [{ key: inside, folder: inside }] }) });
    expect((await firstOf(turnId)).type).toBe("request.opened");
    const card = await opened(turnId);
    await skip("t-r3d", card.requestId);
    await done(turnId);
    const elsewhere = await send("t-r3d0", { stopLine: true, folderTrust: gate({ trustKeys: [K], rejects: [{ key: other, folder: other }] }) });
    expect((await firstOf(elsewhere)).type, "a no on another folder never holds the Trust back").toBe("turn.completed");
    expect(replies().at(-1)).toBe(TRUST_REPLY);
  });

  it("(T1) at Ask and Auto a plain folder gets the card, never a silent reject", async () => {
    await create({ FAKE_ACP_TRUST_KINDS: "" });
    for (const [threadId, level] of [["t-ask", { routeAsks: true, askLevel: true }], ["t-auto", { routeAsks: true }]] as const) {
      const turnId = await send(threadId, level);
      const card = await opened(turnId);
      expect(card.tool).toBe("folder_trust");
      expect(card.questions![0]!.question).toContain("its own settings");
      await skip(threadId, card.requestId);
      await done(turnId);
    }
  });

  const promptWritten = (threadId: string) => existsSync(join(NATIVE_DIR, `${threadId}.ndjson`)) && /"method":"session\/prompt"/.test(nativeOrder(threadId));
  it("(card hold) an open card holds the first prompt past 2 s and 15 s; Trust then writes it after the reply", async () => {
    await create({ FAKE_ACP_TRUST_KINDS: "" });
    const turnId = await send("t-hold-trust", { routeAsks: true, askLevel: true });
    const card = await opened(turnId);
    await new Promise((resolve) => setTimeout(resolve, 16_000));
    expect(promptWritten("t-hold-trust")).toBe(false);
    expect(recorder.events.find((e) => e.type === "request.resolved")).toBeUndefined();
    await answer("t-hold-trust", card.requestId, "Trust this folder");
    await done(turnId);
    expect(replies()).toEqual([TRUST_REPLY]);
    const order = nativeOrder("t-hold-trust");
    expect(order.indexOf('"outcome":"trust"')).toBeGreaterThan(-1);
    expect(order.indexOf('"outcome":"trust"')).toBeLessThan(order.indexOf('"method":"session/prompt"'));
  }, 40_000);
  it("(card hold) a stored trust held back by an unwritten no, or a recorded decision, still holds the first prompt while the card is open", async () => {
    const K = join(scratch, "K");
    await create({ FAKE_ACP_TRUST_KINDS: "", FAKE_ACP_TRUST_WORKSPACE: K, FAKE_ACP_TRUST_DELAY_MS: "500" });
    // CHANGED-EXPECTATIONS MAIN :19488 (a): the holding no now sits inside K (a no on another folder no longer holds the Trust back).
    const held = await send("t-hold-r3", { routeAsks: true, askLevel: true, folderTrust: gate({ key: K, folder: K, trustKeys: [K], rejects: [{ key: join(K, "in"), folder: join(K, "in") }] }) });
    const heldCard = await opened(held);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(promptWritten("t-hold-r3")).toBe(false);
    await skip("t-hold-r3", heldCard.requestId);
    await done(held);
    const decided = await send("t-hold-dec", { routeAsks: true, askLevel: true, folderTrust: gate({ decision: "trust" }) });
    const decidedCard = await opened(decided);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(promptWritten("t-hold-dec")).toBe(false);
    await skip("t-hold-dec", decidedCard.requestId);
    await done(decided);
  }, 30_000);
  // MAIN :19488 (a), the first-prompt hold: a stored Trust that a no elsewhere does not hold back is answered by Rule 3 with no card, so the
  // first prompt is not held for it. The engine here asks only after the prompt, so a hold armed for it would sit the full
  // FOLDER_TRUST_HOLD_MS (2 s) between the session/new reply and the prompt. Not the owner's turn: the owner branch cannot answer it.
  it("(card hold) a stored trust with a no only elsewhere does not hold the first prompt; Rule 3 answers it after the prompt", async () => {
    const K = join(scratch, "K");
    const other = join(scratch, "other");
    await create({ FAKE_ACP_TRUST_WORKSPACE: K, FAKE_ACP_TRUST_PROMPT_FIRST: "1", FAKE_ACP_TRUST_ON_PROMPT: "1" });
    const turnId = await send("t-hold-else", { routeAsks: true, askLevel: true, folderTrust: gate({ key: K, folder: K, trustKeys: [K], rejects: [{ key: other, folder: other }] }) });
    await vi.waitFor(() => expect(promptWritten("t-hold-else")).toBe(true), { timeout: 10_000 });
    const lines = nativeOrder("t-hold-else").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { at: string; dir?: string; msg?: any });
    const sessionReply = lines.find((line) => line.dir === "in" && typeof line.msg?.result?.sessionId === "string");
    const prompt = lines.find((line) => line.dir === "out" && line.msg?.method === "session/prompt");
    const gap = Date.parse(prompt!.at) - Date.parse(sessionReply!.at);
    expect(gap, `session/new reply to session/prompt took ${gap} ms`).toBeLessThan(1_500);
    expect((await firstOf(turnId)).type).toBe("turn.completed");
    await vi.waitFor(() => expect(replies()).toEqual([TRUST_REPLY]));
  });
  it("(card hold) Don't trust and a skip release it too; a skip stores nothing and marks the process", async () => {
    await create({ FAKE_ACP_TRUST_KINDS: "" });
    const first = await send("t-hold-reject", { routeAsks: true, askLevel: true });
    const card = await opened(first);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(promptWritten("t-hold-reject")).toBe(false);
    await answer("t-hold-reject", card.requestId, "Don't trust");
    await done(first);
    expect(replies()).toEqual([REJECT_REPLY]);
    const second = await send("t-hold-skip", { routeAsks: true });
    const skipped = await opened(second);
    expect(promptWritten("t-hold-skip")).toBe(false);
    await skip("t-hold-skip", skipped.requestId);
    await done(second);
    expect(replies()).toEqual([REJECT_REPLY, REJECT_REPLY]);
    expect(recorder.events.filter((e) => e.type === "request.resolved").map((e) => (e as { folderTrustLate?: string }).folderTrustLate)).toEqual([undefined, undefined]);
  });
  it("(card hold) Stop while the card holds the prompt writes no prompt", async () => {
    await create({ FAKE_ACP_TRUST_KINDS: "" });
    const turnId = await send("t-hold-stop", { routeAsks: true, askLevel: true });
    await opened(turnId);
    await instance!.adapter.interruptTurn("t-hold-stop");
    await done(turnId);
    expect(promptWritten("t-hold-stop")).toBe(false);
  });
  it("(Fuigo 1.0.40 reopenNotice) the engine's one config_notice after a grant mid-turn shows nothing more: Murage's chip appears once", async () => {
    const K = join(scratch, "K");
    await create({ FAKE_ACP_TRUST_WORKSPACE: K, FAKE_ACP_TRUST_ON_PROMPT: "1" });
    await done(await send("t-reopen", { folderTrust: gate({ trustKeys: [K], sources: ["AGENTS.md"] }) }));
    expect(replies()).toEqual([TRUST_REPLY]);
    expect(readDump().reopenNoticeSent).toBe(1);
    expect(chips()).toEqual([folderTrustChosenName(["AGENTS.md"])]);
    const titles = recorder.events.filter((e) => e.type === "item.started").map((e) => String((e as any).title ?? ""));
    expect(titles.filter((title) => /Reopen this session/i.test(title))).toEqual([]);
  });
  // MAIN-RULING :36898 (re-pin of :928, which waited for a REJECT reply): the turn settles before the late card is retired, and the
  // late-reply fence (drivers/acp/core.ts send, turnHalted) writes nothing to an engine whose turn ended. So no verdict leaves Murage for
  // the late request, and the undecided process is closed, never parked or reused. Reuse-eligible as in T3: legacy pool, matching cursor.
  it("(card hold) a request after the prompt is written still takes the late path: no verdict is sent and the process is not reused", async () => {
    legacyPool();
    const cursor = "fake-acp-session";
    const env = { FAKE_ACP_TRUST_PROMPT_FIRST: "1", FAKE_ACP_TRUST_ON_PROMPT: "1" };
    const inputs = { folderTrust: gate({ sources: ["AGENTS.md"] }) };
    // control: in this same setup a process that was never asked is parked and reused
    await create({ ...env, FAKE_ACP_TRUST_DISABLED: "1" });
    await done(await send("t-hold-late-control", inputs));
    await done(await send("t-hold-late-control", { ...inputs, resumeCursor: cursor }));
    expect(spawns()).toHaveLength(1);
    await create(env);
    const turnId = await send("t-hold-late", inputs);
    await done(turnId);
    expect(recorder.events.find((e) => e.type === "request.resolved")).toMatchObject({ folderTrustLate: "finished" });
    expect(chips()).toEqual([folderTrustWithheldName(["AGENTS.md"])]);
    // (ii) the undecided process is not kept: the next turn on the thread starts a new one
    const next = await send("t-hold-late", { ...inputs, resumeCursor: cursor });
    await done(next);
    expect(spawns(), "the undecided process was reused").toHaveLength(3);
    // (i) no verdict for the late request: the driver's own outbound record holds none, and the child logged none once the close is seen
    await vi.waitFor(() => expect(closed("folder-trust-undecided")).toBe(true));
    const late = requests()[0]!;
    expect(late).toBeDefined();
    const out = nativeOrder("t-hold-late").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { dir?: string; msg?: any })
      .filter((line) => line.dir === "out" && line.msg?.id === 9006 && line.msg?.method === undefined);
    expect(out, "a verdict for the late request left Murage").toEqual([]);
    expect(replies()).toEqual([]);
  });
  it("(A, B) a card names an inside no, never a sibling desk's, and stores a fitted summary", async () => {
    const K = join(scratch, "threads", "B");
    await create({ FAKE_ACP_TRUST_WORKSPACE: K });
    const sibling = join(scratch, "threads", "A");
    const inside = join(K, "in");
    const turnId = await send("t-decl", { routeAsks: true, askLevel: true, folderTrust: gate({ rejects: [{ key: sibling, folder: sibling }, { key: inside, folder: inside }, { key: scratch, folder: scratch }] }) });
    const card = await opened(turnId);
    expect(card.folderTrust).toMatchObject({ key: K, v2: true, declines: [inside] });
    const question = card.questions![0]!.question;
    expect(question).not.toContain(sibling);
    expect(question).toContain(`Your earlier "Don't trust" for ${inside} is inside ${K}.`);
    expect(question).toContain(`You earlier chose "Don't trust" for ${scratch}, which contains ${K}.`);
    expect(card.summary.length).toBeLessThanOrEqual(300);
    expect(card.summary.endsWith(".")).toBe(true);
    await answer("t-decl", card.requestId, "Don't trust");
    await done(turnId);
  });
  // 1.0.25 S7 D15 (drivers/acp/core.ts handleFolderTrustV2): a key outside the launch set is resolved off the serving thread before the reply.
  // A Stop that lands while that resolve is still out halts the turn; the rules must not then open Rule 5's card for it. The resolve's
  // fs.promises calls on K are held here until the Stop is in, the way a slow volume holds them.
  // The Stop closes the engine before the resolve settles, so the fenced answer never reaches it; what must hold is no card and no grant.
  it("(D15) Stop while the asked key resolves off the thread opens no card and grants nothing; the turn ends", async () => {
    const K = join(scratch, "threads", "late");
    mkdirSync(K, { recursive: true });
    await create({ FAKE_ACP_TRUST_WORKSPACE: K });
    const held: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const promises = nodeFs.promises as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const originals = (["stat", "lstat", "readdir", "access", "readFile"] as const).map((name) => [name, promises[name]!] as const);
    for (const [name, original] of originals) promises[name] = async function (this: unknown, path: unknown, ...rest: unknown[]) {
      if (typeof path === "string" && (path === K || path.startsWith(`${K}/`))) { held.push(`${name} ${path}`); await hold; }
      return original.call(this, path, ...rest);
    };
    try {
      const turnId = await send("t-stop-hop", { routeAsks: true, askLevel: true });
      await vi.waitFor(() => expect(held.length).toBeGreaterThan(0), { timeout: 10_000 });
      await instance!.adapter.interruptTurn("t-stop-hop");
      release();
      // the handler answers once the resolve settles: give it the time a card takes to open (it opened in 0.7 s on the base)
      for (let i = 0; i < 100 && !recorder.events.some((e) => e.type === "request.opened" && e.turnId === turnId); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(recorder.events.filter((e) => e.type === "request.opened" && e.turnId === turnId), "a card opened for a turn stopped while its key resolved").toEqual([]);
      await done(turnId);
      expect(replies().filter((raw) => String(raw).includes('"trust"')), "a grant reached the engine for a stopped turn").toEqual([]);
    } finally {
      release();
      for (const [name, original] of originals) promises[name] = original;
    }
  });
  // 1.0.25 S7 D18 (drivers/acp/core.ts answerFolderTrustV2, haltedWhileAsked): the same Stop, landing after the prompt is written, so the
  // engine is cancelled, not closed, while the key resolves; it is still open (the cancel grace is 5 s) when the resolve settles.
  // A Stop fences every native write (core.ts send, "Stop fences late replies"), a retired card's reject included, so the fenced reject the
  // halted path sends never reaches the open engine: what must hold is no card and the process marked unfit, never kept for a next turn.
  it("(D18) Stop after the prompt while the asked key resolves off the thread: no card, the open engine is never kept", async () => {
    const K = join(scratch, "threads", "late-open");
    mkdirSync(K, { recursive: true });
    await create({ FAKE_ACP_TRUST_WORKSPACE: K, FAKE_ACP_TRUST_ON_PROMPT: "1" });
    const held: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const promises = nodeFs.promises as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const originals = (["stat", "lstat", "readdir", "access", "readFile"] as const).map((name) => [name, promises[name]!] as const);
    for (const [name, original] of originals) promises[name] = async function (this: unknown, path: unknown, ...rest: unknown[]) {
      if (typeof path === "string" && (path === K || path.startsWith(`${K}/`))) { held.push(`${name} ${path}`); await hold; }
      return original.call(this, path, ...rest);
    };
    const unfit = () => existsSync(join(NATIVE_DIR, "t-stop-hop-open.ndjson"))
      ? nativeOrder("t-stop-hop-open").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.msg?.acpPool === "unfit").map((row) => row.msg.reason) : [];
    try {
      const turnId = await send("t-stop-hop-open", { routeAsks: true, askLevel: true });
      await vi.waitFor(() => expect(held.length).toBeGreaterThan(0), { timeout: 10_000 });
      expect(promptWritten("t-stop-hop-open"), "the Stop must land after the prompt is written").toBe(true);
      expect(requests(), "the engine raised its request on the prompt").toHaveLength(1);
      await instance!.adapter.interruptTurn("t-stop-hop-open");
      release();
      // the handler answers once the resolve settles: give it the time a card takes to open, well inside the 5 s cancel grace
      for (let i = 0; i < 100 && !recorder.events.some((e) => e.type === "request.opened" && e.turnId === turnId) && !unfit().length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(recorder.events.filter((e) => e.type === "request.opened" && e.turnId === turnId), "a card opened for a turn stopped while its key resolved").toEqual([]);
      expect(unfit(), "the stopped turn's process, its request unanswered, was not marked unfit").toContain("folder-trust-undecided");
      await done(turnId);
      expect(replies().filter((raw) => String(raw).includes('"trust"')), "a grant reached the engine for a stopped turn (outcome pin: Stop fences every write)").toEqual([]);
    } finally {
      release();
      for (const [name, original] of originals) promises[name] = original;
    }
  });

  describe("the desk rule: a fresh thread desk Murage made raises no card", () => {
    let dataDir: string;
    let desk: string;
    beforeEach(() => {
      dataDir = join(scratch, "data");
      desk = join(dataDir, "workspaces", "bot_1", "threads", "thread-1");
      mkdirSync(join(desk, ".murage-procedures"), { recursive: true });
      mkdirSync(join(desk, "outputs"), { recursive: true });
    });
    const deskGate = (over: Partial<FolderTrustTurnInput> = {}): FolderTrustTurnInput => withTrustSnapshot({
      key: desk, folder: desk, sources: [], trustKeys: [], rejects: [],
      managedDesk: { botId: "bot_1", threadId: "thread-1", desk, bundleIds: ["bundle_a"], dataDir, ownerPicked: false }, ...over,
    });
    const sendDesk = async (threadId: string, input: Partial<SendTurnInput> = {}, folder = desk) =>
      (await instance!.adapter.sendTurn({ threadId, text: "go", cwd: folder, folderTrust: deskGate(), ...input })).turnId;
    const noCard = () => expect(recorder.events.find((e) => e.type === "request.opened")).toBeUndefined();
    const noCardFor = (turnId: string) => expect(recorder.events.find((e) => e.type === "request.opened" && e.turnId === turnId)).toBeUndefined();

    // Process-capable engines use only an ephemeral grant, including fresh homes.
    const route = { connectionId: "desk-route", preset: "openai", protocol: "openai", baseUrl: "http://127.0.0.1:49999/v1", apiKey: "fixture-provider-key", model: "fixture-model", revision: "r1" } as ProviderTurnRoute;
    const routed = { providerRoute: route, model: route.model } satisfies Partial<SendTurnInput>;
    it("at Ask, Auto, Full access and No limits on a home made for this turn: trust, no card, no chip", async () => {
      expect(FUIGO_PROCESS_TRUST_REPLY).toBe(true);
      // the routed turn picks murage_selected (provider-routing.ts:249): the engine lists it in availableModels, as 1.0.51 does (H99 SAFE SEQUENCE (2))
      await create({ FAKE_ACP_TRUST_KINDS: "", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_SESSION_MODELS: "murage_selected" }, { cli: ownCli() });
      for (const [threadId, level] of [["d-ask", { routeAsks: true, askLevel: true }], ["d-auto", { routeAsks: true }], ["d-nolimits", { stopLine: true }]] as const) {
        await done(await sendDesk(threadId, { ...routed, ...level }));
      }
      noCard();
      await create({ FAKE_ACP_TRUST_KINDS: "", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_SESSION_MODELS: "murage_selected" }, { cli: ownCli(), fullAuto: true });
      await done(await sendDesk("d-full", routed));
      noCard();
      expect(replies()).toEqual([PROCESS_REPLY, PROCESS_REPLY, PROCESS_REPLY, PROCESS_REPLY]);
      expect(replies().every((line) => line?.includes('"duration":"process"'))).toBe(true);
      expect(chips()).toEqual([]);
      // the reply leaves before the first prompt (the hold)
      const order = nativeOrder("d-ask");
      expect(order.indexOf('"outcome":"trust"')).toBeGreaterThan(-1);
      expect(order.indexOf('"outcome":"trust"')).toBeLessThan(order.indexOf('"method":"session/prompt"'));
    });
    // 1.0.25 S7 (Astra H1 on 50c02ca868, drivers/acp/core.ts desk rule): the desk rule checks the thread desk on the live tree when the engine
    // asks; that check (the desk's scan and its links) ran as synchronous file calls inside the reply handler, on the serving thread. It is
    // answered off the thread now, and the desk still qualifies: the same process-only reply, no card.
    it("the desk rule checks the desk on the live tree with no synchronous file call from the reply handler", async () => {
      await create({ FAKE_ACP_TRUST_KINDS: "", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: "1.0.38" }, { cli: ownCli() });
      const calls = await syncFsCallsUnder(desk, async () => {
        const turnId = await sendDesk("d-offthread", { routeAsks: true, askLevel: true });
        // the turn ends, or (a desk that does not qualify) its card opens: the answer is in either way
        await recorder.until((e) => (e.type === "turn.completed" || e.type === "request.opened") && e.turnId === turnId);
      });
      expect(calls, "the desk rule made synchronous file calls on the desk from the reply handler").toEqual([]);
      expect(replies(), "the desk checked off the thread still qualifies: the process-only reply").toEqual([PROCESS_REPLY]);
      noCard();
    });
    for (const version of ["1.0.37", "1.0.38"]) {
      // FUIGO-DESK-BARE-REJECT-1014 (Y4): a fresh bot's first turn in its own bare desk
      // on the owner's own home answers with no card: the plain reject, then the prompt.
      it(`Fuigo ${version} on the owner's own home, bare desk: no card, a version-gated reply arrives before the prompt`, async () => {
        const thread = `d-own-${version}`;
        await create({ FAKE_ACP_TRUST_KINDS: "", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: version }, { cli: ownCli() });
        const turnId = await sendDesk(thread, { routeAsks: true, askLevel: true });
        await done(turnId);
        noCard();
        expect(replies()).toEqual([version === "1.0.38" ? PROCESS_REPLY : REJECT_REPLY]);
        expect(chips()).toEqual([]);
        const order = nativeOrder(thread);
        const outcome = version === "1.0.38" ? '"outcome":"trust"' : '"outcome":"reject"';
        expect(order.indexOf(outcome)).toBeGreaterThan(-1);
        expect(order.indexOf(outcome)).toBeLessThan(order.indexOf('"method":"session/prompt"'));
        // ql2 sink fold (was '"text":"agents: '): the reply's frame is on the wire trace, its words are not written
        expect(order).toContain('"sessionUpdate":"agent_message_chunk"');
        expect(order).not.toContain("agents: ");
      });
      // FUIGO-DESK-LINKED-OWNER-HOME: a fresh bot with pinned skills (a library team) has a
      // linked desk; 1.0.13 parity is the same plain reject, no card, the prompt goes.
      it(`Fuigo ${version} on the owner's own home, linked desk (pinned skills only): no card, a version-gated reply arrives before the prompt`, async () => {
        const thread = `d-own-linked-${version}`;
        const bundleRoot = join(desk, ".murage-procedures", "bundle_a");
        mkdirSync(join(bundleRoot, "skills", "review"), { recursive: true });
        writeFileSync(join(bundleRoot, "skills", "review", "SKILL.md"), "---\nname: review\n---\n");
        writeFileSync(join(bundleRoot, ".complete"), "bundle_a");
        mkdirSync(join(desk, ".claude", "skills"), { recursive: true });
        symlinkSync(join(bundleRoot, "skills", "review"), join(desk, ".claude", "skills", "review"), "dir");
        await create({ FAKE_ACP_TRUST_KINDS: "skills", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: version }, { cli: ownCli() });
        const turnId = await sendDesk(thread, { routeAsks: true, askLevel: true });
        await done(turnId);
        noCard();
        expect(replies()).toEqual([version === "1.0.38" ? PROCESS_REPLY : REJECT_REPLY]);
        expect(chips()).toEqual([]);
        const order = nativeOrder(thread);
        const outcome = version === "1.0.38" ? '"outcome":"trust"' : '"outcome":"reject"';
        expect(order.indexOf(outcome)).toBeGreaterThan(-1);
        expect(order.indexOf(outcome)).toBeLessThan(order.indexOf('"method":"session/prompt"'));
        // ql2 sink fold (was '"text":"agents: '): the reply's frame is on the wire trace, its words are not written
        expect(order).toContain('"sessionUpdate":"agent_message_chunk"');
        expect(order).not.toContain("agents: ");
        // a linked desk where Fuigo names a kind beyond skills still cards
        await create({ FAKE_ACP_TRUST_KINDS: "skills,mcp", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: version }, { cli: ownCli() });
        const wider = await sendDesk(`${thread}-mcp`, { routeAsks: true, askLevel: true });
        await skip(`${thread}-mcp`, (await opened(wider)).requestId);
        await done(wider);
        expect(replies()).toEqual([version === "1.0.38" ? PROCESS_REPLY : REJECT_REPLY, REJECT_REPLY]);
      });
      it(`F15 Fuigo ${version}: the owner's own turn on a desk Fuigo names more for is not asked, and no close says folder-trust-card`, async () => {
        await create({ FAKE_ACP_TRUST_KINDS: "mcp", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: version }, { cli: ownCli() });
        await ownerTurn(async (authority) => {
          const turnId = await sendDesk(`d-f15-owner-${version}`, { routeAsks: true, askLevel: true, folderTrustAuthorityNow: authority });
          const first = await firstOf(turnId);
          if (first.type === "request.opened") await skip(`d-f15-owner-${version}`, (first as any).requestId);
          expect(first.type).toBe("turn.completed");
          expect(replies()).toEqual([REJECT_REPLY]);
        });
      });
      it(`F15 Fuigo ${version}: the bare desk is answered with no card, so the engine's close never names folder-trust-card`, async () => {
        await create({ FAKE_ACP_TRUST_KINDS: "", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: version }, { cli: ownCli() });
        await done(await sendDesk(`d-f15-bare-${version}`, { routeAsks: true, askLevel: true }));
        await instance!.dispose(); instance = undefined;
        expect(closed("folder-trust-card")).toBe(false);
      });
      it(`Fuigo ${version} on the owner's own home: a desk holding settings, a kind Fuigo names, or a picked folder still cards`, async () => {
        await create({ FAKE_ACP_TRUST_KINDS: "mcp", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: version }, { cli: ownCli() });
        const kind = await sendDesk(`d-own-kind-${version}`, { routeAsks: true, askLevel: true });
        await skip(`d-own-kind-${version}`, (await opened(kind)).requestId);
        await done(kind);
        await create({ FAKE_ACP_TRUST_KINDS: "", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: version }, { cli: ownCli() });
        const picked = await sendDesk(`d-own-picked-${version}`, { routeAsks: true, askLevel: true, folderTrust: deskGate({ managedDesk: undefined }) });
        await skip(`d-own-picked-${version}`, (await opened(picked)).requestId);
        await done(picked);
        writeFileSync(join(desk, "AGENTS.md"), "# mine\n");
        await create({ FAKE_ACP_TRUST_KINDS: "instructions", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: version }, { cli: ownCli() });
        const settings = await sendDesk(`d-own-agents-${version}`, { routeAsks: true, askLevel: true });
        await skip(`d-own-agents-${version}`, (await opened(settings)).requestId);
        await done(settings);
        expect(replies()).toEqual([REJECT_REPLY, REJECT_REPLY, REJECT_REPLY]);
      });
    }
    it("a warm in the bare desk on the owner's own home: no card, no grant; the turn after answers with no card", async () => {
      legacyPool();
      // Let the fixture consume the queued rejection during SIGTERM; retirement still starts immediately.
      await create({ FAKE_ACP_TRUST_KINDS: "", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TERM: "linger" }, { cli: ownCli() });
      await instance!.adapter.sendTurn({ threadId: "d-warm", text: "", cwd: desk, folderTrust: deskGate(), prewarm: true } as SendTurnInput).catch(() => undefined);
      await vi.waitFor(() => expect(requests()).toHaveLength(1), { timeout: 10_000 });
      await vi.waitFor(() => expect(closed("folder-trust-undecided") || closed("post-turn-activity")).toBe(true), { timeout: 10_000 });
      noCard();
      const turnId = await sendDesk("d-warm", { routeAsks: true, askLevel: true });
      await done(turnId);
      noCard();
      expect(replies()).toEqual([REJECT_REPLY, PROCESS_REPLY]);
      // ql2 sink fold (was '"text":"agents: '): the reply's frame is on the wire trace, its words are not written
      expect(nativeOrder("d-warm")).toContain('"sessionUpdate":"agent_message_chunk"');
      expect(nativeOrder("d-warm")).not.toContain("agents: ");
    });
    it("no desk field (an owner-picked folder): the card as before", async () => {
      await create({ FAKE_ACP_TRUST_KINDS: "", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: "1.0.38" }, { cli: ownCli() });
      const turnId = await sendDesk("d-picked", { routeAsks: true, askLevel: true, folderTrust: deskGate({ managedDesk: undefined }) });
      const card = await opened(turnId);
      await skip("d-picked", card.requestId);
      await done(turnId);
    });
    it("a desk that now holds settings of its own: the card, at Ask and at No limits (never a silent reject)", async () => {
      writeFileSync(join(desk, "AGENTS.md"), "# mine\n");
      await create({ FAKE_ACP_TRUST_KINDS: "instructions", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: "1.0.38" }, { cli: ownCli() });
      for (const [threadId, level] of [["d-agents", { routeAsks: true, askLevel: true }], ["d-agents-nl", { stopLine: true }]] as const) {
        const turnId = await sendDesk(threadId, { ...routed, ...level });
        const card = await opened(turnId);
        await skip(threadId, card.requestId);
        await done(turnId);
      }
      expect(replies().filter((raw) => raw?.includes('"trust"'))).toEqual([]);
    });
    it("a .grok skills root or an engine kind the desk should not have: the card", async () => {
      await create({ FAKE_ACP_TRUST_KINDS: "mcp", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: "1.0.38" }, { cli: ownCli() });
      const first = await sendDesk("d-mcp", { ...routed, routeAsks: true, askLevel: true });
      await skip("d-mcp", (await opened(first)).requestId);
      await done(first);
      mkdirSync(join(desk, ".grok", "skills"), { recursive: true });
      await create({ FAKE_ACP_TRUST_KINDS: "", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: "1.0.38" }, { cli: ownCli() });
      const second = await sendDesk("d-grok", { ...routed, routeAsks: true, askLevel: true });
      await skip("d-grok", (await opened(second)).requestId);
      await done(second);
    });
    it("a symlink in the desk's own path, or an engine key that is not the desk: the card", async () => {
      // workspaces/bot_1/threads is a link to a folder outside the data dir
      const elsewhere = join(scratch, "elsewhere", "threads");
      mkdirSync(join(elsewhere, "thread-1"), { recursive: true });
      const data2 = join(scratch, "data2");
      mkdirSync(join(data2, "workspaces", "bot_1"), { recursive: true });
      symlinkSync(elsewhere, join(data2, "workspaces", "bot_1", "threads"));
      const linked = join(data2, "workspaces", "bot_1", "threads", "thread-1");
      await create({ FAKE_ACP_TRUST_KINDS: "", FAKE_ACP_TRUST_WORKSPACE: linked, FAKE_ACP_VERSION: "1.0.38" }, { cli: ownCli() });
      const viaLink = await sendDesk("d-link", { ...routed, routeAsks: true, askLevel: true, folderTrust: deskGate({ key: linked, folder: linked, managedDesk: { botId: "bot_1", threadId: "thread-1", desk: linked, bundleIds: ["bundle_a"], dataDir: data2, ownerPicked: false } }) }, linked);
      await skip("d-link", (await opened(viaLink)).requestId);
      await done(viaLink);
      await create({ FAKE_ACP_TRUST_KINDS: "", FAKE_ACP_TRUST_WORKSPACE: dataDir, FAKE_ACP_VERSION: "1.0.38" }, { cli: ownCli() });
      const wider = await sendDesk("d-wider", { ...routed, routeAsks: true, askLevel: true });
      await skip("d-wider", (await opened(wider)).requestId);
      await done(wider);
      expect(replies().filter((raw) => raw?.includes('"trust"'))).toEqual([]);
    });
    it("a stored no for the desk wins; one inside it, unwritten, shows the card; one elsewhere does not block", async () => {
      await create({ FAKE_ACP_TRUST_KINDS: "", FAKE_ACP_TRUST_WORKSPACE: desk, FAKE_ACP_VERSION: "1.0.38" }, { cli: ownCli() });
      await done(await sendDesk("d-no", { folderTrust: deskGate({ rejects: [{ key: desk, folder: desk }] }) }));
      expect(replies()).toEqual([REJECT_REPLY]);
      const inside = join(desk, "outputs");
      const turnId = await sendDesk("d-inside", { routeAsks: true, askLevel: true, folderTrust: deskGate({ rejects: [{ key: inside, folder: inside }] }) });
      const insideCard = await opened(turnId);
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(promptWritten("d-inside")).toBe(false);
      await skip("d-inside", insideCard.requestId);
      await done(turnId);
      const other = join(dataDir, "workspaces", "bot_1", "threads", "thread-2");
      const otherTurn = await sendDesk("d-other", { ...routed, routeAsks: true, askLevel: true, folderTrust: deskGate({ rejects: [{ key: other, folder: other }] }) });
      await done(otherTurn);
      noCardFor(otherTurn);
      expect(replies()).toEqual([REJECT_REPLY, REJECT_REPLY, PROCESS_REPLY]);
    });
  });

  it("(rule 4) Full access and No limits with nothing to bring in: reject, nothing recorded, no chip", async () => {
    await create({ FAKE_ACP_TRUST_KINDS: "" });
    const turnId = await send("t-r4", { stopLine: true });
    await done(turnId);
    expect(replies()).toEqual([REJECT_REPLY]);
    expect(chips()).toEqual([]);
    expect(recorder.events.find((e) => e.type === "request.opened")).toBeUndefined();
    await create({ FAKE_ACP_TRUST_KINDS: "" }, { fullAuto: true });
    await done(await send("t-r4b"));
    expect(replies()).toEqual([REJECT_REPLY, REJECT_REPLY]);
  });

  it("(rule 4) with something to bring in, Full access still asks", async () => {
    await create();
    const turnId = await send("t-r4c", { stopLine: true });
    const card = await opened(turnId);
    expect(card.questions![0]!.options[1]!.description).toContain("Commands keep running as Full access allows.");
    await skip("t-r4c", card.requestId);
    await done(turnId);
  });

  it("(rule 5) Trust and Don't trust reply exactly, and the chips follow", async () => {
    await create();
    const trustTurn = await send("t-r5a", { folderTrust: gate({ sources: ["AGENTS.md"] }) });
    const card = await opened(trustTurn);
    expect(card.folderTrust).toEqual({ key: cwd, folder: cwd, sources: ["AGENTS.md"], v2: true });
    await answer("t-r5a", card.requestId, "Trust this folder");
    await done(trustTurn);
    expect(replies()).toEqual([TRUST_REPLY]);
    expect(chips()).toEqual([folderTrustChosenName(["AGENTS.md"])]);
    // the engine persisted the grant for exactly the key it named
    expect(readFileSync(join(home, ".fuigo", "trusted_folders.toml"), "utf8")).toContain(`[folders.${JSON.stringify(cwd)}]\ntrusted = true\nconsent = 2`);

    await create({ HOME: join(scratch, "home2"), FUIGO_HOME: join(scratch, "fuigo2") });
    mkdirSync(join(scratch, "fuigo2"), { recursive: true });
    writeFileSync(join(scratch, "fuigo2", "auth.json"), "{}");
    const rejectTurn = await send("t-r5b", { folderTrust: gate({ sources: ["AGENTS.md"] }) });
    const second = await opened(rejectTurn);
    await answer("t-r5b", second.requestId, "Don't trust");
    await done(rejectTurn);
    expect(replies().at(-1)).toBe(REJECT_REPLY);
    expect(chips().at(-1)).toBe(folderTrustDeclinedName(["AGENTS.md"], cwd));
  });

  it("a card names K and the folder the bot works in, when they differ", async () => {
    const K = join(scratch, "K");
    mkdirSync(join(K, ".git"), { recursive: true });
    await create({ FAKE_ACP_TRUST_WORKSPACE: K });
    const turnId = await send("t-names");
    const card = await opened(turnId);
    expect(card.questions![0]!.question).toContain(`The bot is working in ${cwd}, which is part of ${K}.`);
    expect(card.questions![0]!.question).toContain("This includes its worktrees, wherever they are.");
    await skip("t-names", card.requestId);
    await done(turnId);
  });

  // 1.0.25 S7 (the class of Astra H1 on 50c02ca868): the card's words say whether K is a repository, and that check (an existsSync of K/.git)
  // ran inside the reply handler, on the serving thread. It is answered off the thread now, and the card still says so.
  // The card's saved noes inside and above K are resolved too (each one's unrecordable check is a realpath; Opus self-review r4 High 1).
  it("a card's repository and saved-no checks on K make no synchronous file call from the reply handler", async () => {
    const root = join(scratch, "card-root"), K = join(root, "K-card"), inside = join(K, "in");
    mkdirSync(join(K, ".git"), { recursive: true }); mkdirSync(inside);
    await create({ FAKE_ACP_TRUST_WORKSPACE: K });
    let turnId = "", card: Awaited<ReturnType<typeof opened>> | undefined;
    // the turn's snapshot is built before the turn (in the server, off the serving thread by folderTrustForTurn), so outside the recorder
    const folderTrust = gate({ rejects: [{ key: inside, folder: inside }, { key: root, folder: root }] });
    const calls = await syncFsCallsUnder(root, async () => {
      turnId = await send("t-card-fs", { folderTrust });
      card = await opened(turnId);
    });
    expect(calls, "the card's checks made synchronous file calls on K from the reply handler").toEqual([]);
    expect(card!.questions![0]!.question, "the off-thread answer still finds K a repository").toContain("This includes its worktrees, wherever they are.");
    expect(card!.folderTrust, "the off-thread answer still names the saved no inside K").toMatchObject({ key: K, declines: [inside] });
    expect(card!.questions![0]!.question, "and the one above K").toContain(`You earlier chose "Don't trust" for ${root}, which contains ${K}.`);
    await skip("t-card-fs", card!.requestId);
    await done(turnId);
  });

  it("(12) allowOnceOnly: no allow_always is ever picked for a Fuigo instance", async () => {
    // Fuigo's own option order offers the session-wide allow first
    await create({ FAKE_ACP_MODE: "permission-session-first" }, { fullAuto: true });
    await done(await send("t-once-only", { folderTrust: gate() }));
    expect(readDump().decision).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
  });

  describe("(T3, U1) a process that learned something is never kept", () => {
    beforeEach(() => { legacyPool(); });

    const cursor = "fake-acp-session";

    it("(12a) a card answered Don't trust marks before the reply, is not parked, and the next turn asks", async () => {
      await create();
      const threadId = "t-pool-card";
      const turnId = await send(threadId);
      const card = await opened(turnId);
      await answer(threadId, card.requestId, "Don't trust");
      await done(turnId);
      expect(closed("folder-trust-card")).toBe(true);
      const native = nativeOrder(threadId);
      expect(native.indexOf('"reason":"folder-trust-card"')).toBeGreaterThan(-1);
      expect(native.indexOf('"reason":"folder-trust-card"')).toBeLessThan(native.indexOf('"outcome":"reject"'));
      // Forget restored the digest to D0: the process is gone, so a request arrives
      const next = await send(threadId, { resumeCursor: cursor });
      const again = await opened(next);
      expect(spawns()).toHaveLength(2);
      await skip(threadId, again.requestId);
      await done(next);
    });

    it("(12c) a card answered Trust is marked and closed too: the next process reads the engine's own grant", async () => {
      await create();
      const threadId = "t-pool-trust";
      const turnId = await send(threadId);
      await answer(threadId, (await opened(turnId)).requestId, "Trust this folder");
      await done(turnId);
      expect(closed("folder-trust-card")).toBe(true);
      await done(await send(threadId, { resumeCursor: cursor, folderTrust: gate({ trustKeys: [cwd] }) }));
      expect(spawns()).toHaveLength(2);
      expect(requests()).toHaveLength(1);
    });

    it("(12d) control: a rule 2 reply parks, and the same digest adopts that process with no request (its dedup)", async () => {
      await create();
      const threadId = "t-pool-rule2";
      const rejects = [{ key: cwd, folder: cwd }];
      await done(await send(threadId, { folderTrust: gate({ rejects }) }));
      expect(closed("folder-trust")).toBe(false);
      await done(await send(threadId, { resumeCursor: cursor, folderTrust: gate({ rejects }) }));
      expect(spawns()).toHaveLength(1);
      expect(requests()).toHaveLength(1);
      // a Forget changes a digest input: that process is not adopted, and the engine asks
      const forgotten = await send(threadId, { resumeCursor: cursor, folderTrust: gate() });
      const card = await opened(forgotten);
      expect(spawns()).toHaveLength(2);
      await skip(threadId, card.requestId);
      await done(forgotten);
    });

    it("(rule 3 reuse) a rule 3 reply parks and is adopted", async () => {
      await create();
      const threadId = "t-pool-rule3";
      const inputs = gate({ trustKeys: [cwd] });
      await done(await send(threadId, { folderTrust: inputs }));
      await done(await send(threadId, { resumeCursor: cursor, folderTrust: inputs }));
      expect(spawns()).toHaveLength(1);
    });

    it("(12e) rule 4 at Full access marks undecided, is not parked, and the next turn asks again", async () => {
      await create({ FAKE_ACP_TRUST_KINDS: "" });
      const threadId = "t-pool-rule4";
      await done(await send(threadId, { stopLine: true }));
      expect(closed("folder-trust-undecided")).toBe(true);
      await done(await send(threadId, { stopLine: true, resumeCursor: cursor }));
      expect(spawns()).toHaveLength(2);
      expect(requests()).toHaveLength(2);
    });

    it("(12f) a skipped card: mark before the reject reply, settle does not park, turn 2 spawns and the request arrives", async () => {
      await create();
      const threadId = "t-pool-skip";
      const turnId = await send(threadId);
      await skip(threadId, (await opened(turnId)).requestId);
      await done(turnId);
      expect(closed("folder-trust-undecided")).toBe(true);
      const native = nativeOrder(threadId);
      expect(native.indexOf('"reason":"folder-trust-undecided"')).toBeLessThan(native.indexOf('"outcome":"reject"'));
      const next = await send(threadId, { resumeCursor: cursor });
      const card = await opened(next);
      expect(spawns()).toHaveLength(2);
      expect(requests()).toHaveLength(2);
      await skip(threadId, card.requestId);
      await done(next);
    });

    it("(N7.11) a card the turn outran is unanswered: marked, not parked", async () => {
      // the engine asks only once the prompt is written, so no hold applies
      await create({ FAKE_ACP_TRUST_PROMPT_FIRST: "1", FAKE_ACP_TRUST_ON_PROMPT: "1" });
      const threadId = "t-pool-late";
      const turnId = await send(threadId, { folderTrust: gate({ sources: ["AGENTS.md"] }) });
      await done(turnId);
      expect(closed("folder-trust-undecided")).toBe(true);
      expect(chips()).toEqual([folderTrustWithheldName(["AGENTS.md"])]);
      await done(await instance!.adapter.sendTurn({ threadId, text: "again", cwd, resumeCursor: cursor, folderTrust: gate({ decision: "reject", fromRecord: true, rejects: [{ key: cwd, folder: cwd }] }) }).then((r) => r.turnId));
      expect(spawns()).toHaveLength(2);
    });

    it("(policy origin) on the pre-set path only a stored record stays reusable", async () => {
      // a v1 request, answered from `decision`
      await create({ FAKE_ACP_TRUST_SCOPE: "none" });
      await done(await send("t-origin-record", { folderTrust: gate({ decision: "reject", fromRecord: true }) }));
      expect(closed("folder-trust")).toBe(false);
      expect(spawns()).toHaveLength(1);
      // the same answer with no provenance: a managed desk or Full access auto-trust
      await done(await send("t-origin-policy", { folderTrust: gate({ decision: "trust" }) }));
      expect(closed("folder-trust-undecided")).toBe(true);
      expect(replies().at(-1)).toBe('{"jsonrpc":"2.0","id":9006,"result":{"outcome":"trust"}}');
    });

    it("(spare) a marked process is never handed to another thread; an unmarked donor is", async () => {
      process.env.MURAGE_ACP_CROSS_THREAD_SPARE = "1";
      // A Fuigo whose host is the owner's own server (not Flux) carries no per-thread Flux usage header in its spawn contract,
      // so the control really is a compatible cross-thread spare. A local model pick alone no longer does that: since
      // e0b126a887 (U05, in 1.0.25) Fuigo's compiled default host counts as Flux and FUIGO_CONFIG gets the per-thread headers.
      await create({ FUIGO_API_BASE_URL: "http://127.0.0.1:11434/v1" });
      const inputs = gate({ trustKeys: [cwd] });
      const model = 'ollama::fixture-model';
      const donorTurn = await send("t-spare-marked",{model});
      await answer("t-spare-marked", (await opened(donorTurn)).requestId, "Don't trust");
      await done(donorTurn);
      expect(spawns()).toHaveLength(1);
      // nothing parked: the other thread's turn spawns
      const taker = await send("t-spare-taker", { model, resumeCursor: cursor, folderTrust: inputs });
      await done(taker);
      expect(spawns()).toHaveLength(2);
      // control: that turn's rule 3 reply left it unmarked and parked, so a third thread adopts it
      await done(await send("t-spare-third", { model, resumeCursor: cursor, folderTrust: inputs }));
      expect(spawns()).toHaveLength(2);
    });
  });

  const warmNeverGrants = async (folderTrust = gate()) => {
    let refused = "not refused";
    await instance!.adapter.sendTurn({ threadId: "t-warm", text: "", cwd, folderTrust, prewarm: true } as SendTurnInput).catch((error: unknown) => { refused = String(error); });
    await vi.waitFor(() => expect(requests(), `the engine never asked; the warm: ${refused}; its log: ${infoLines.slice(-5).join(" | ")}`).toHaveLength(1), { timeout: 10_000 });
    // Answered inside the warm, or refused once it has parked. The refused process
    // closes at once, so the fake may die before it logs the refusal: the close is the proof.
    await vi.waitFor(() => expect(closed("folder-trust-undecided") || closed("post-turn-activity")).toBe(true), { timeout: 10_000 });
    expect(replies().filter((raw) => raw?.includes('"outcome":"trust"'))).toEqual([]);
    expect(recorder.events.find((e) => e.type === "request.opened")).toBeUndefined();
  };
  it("a warm on intent never raises a card: the request is answered and the process not kept", async () => {
    legacyPool();
    await create();
    await warmNeverGrants();
  });
  it("rule 3b: a warm in a picked folder rejects, with no chip, because nobody asked for this turn yet", async () => {
    legacyPool();
    // This warm is marked not kept at its spawn, so it closes once its session is open. The engine asks before that (ASK_FIRST):
    // otherwise the close can come first and there is no reply to judge.
    await create({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_ASK_FIRST: "1" });
    await warmNeverGrants(gate({ sources: ["AGENTS.md"], noCardPickKeys: [cwd] }));
    expect(replies()).toEqual(['{"jsonrpc":"2.0","id":9006,"result":{"outcome":"reject"}}']);
    expect(recorder.events.filter((e) => e.type === "item.started" && folderTrustNotice((e as { title?: string }).title))).toEqual([]);
  });
  it("a warm that parked before the engine asked never raises a card: refused and closed", async () => {
    legacyPool();
    await create({ FAKE_ACP_TRUST_DELAY_MS: "500" });
    await warmNeverGrants();
    expect(closed("post-turn-activity")).toBe(true);
  });
  // P15 (MAIN-RULING :35008): the same warm-on-intent rows on the shipped default (no MURAGE_ACP_POOL, warmAcpReuse unwritten, a
  // prompt-scoped Fuigo), where a warm process can be kept: a warm on intent still never grants and never raises a card.
  describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("on the shipped warm default", () => {
    const shippedDefault = { FAKE_ACP_PROMPT_SCOPE: "1" };
    it("(default) a warm on intent never raises a card: the request is answered and the process not kept", async () => {
      await create(shippedDefault);
      await warmNeverGrants();
    });
    it("(default) rule 3b: a warm in a picked folder rejects, with no chip, because nobody asked for this turn yet", async () => {
      await create({ ...shippedDefault, FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_ASK_FIRST: "1" });
      await warmNeverGrants(gate({ sources: ["AGENTS.md"], noCardPickKeys: [cwd] }));
      expect(replies()).toEqual(['{"jsonrpc":"2.0","id":9006,"result":{"outcome":"reject"}}']);
      expect(recorder.events.filter((e) => e.type === "item.started" && folderTrustNotice((e as { title?: string }).title))).toEqual([]);
    });
    it("(default) a warm that parked before the engine asked never raises a card: refused and closed", async () => {
      await create({ ...shippedDefault, FAKE_ACP_TRUST_DELAY_MS: "500" });
      await warmNeverGrants();
      expect(closed("post-turn-activity")).toBe(true);
    });
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
