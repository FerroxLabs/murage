import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Artifact } from "../../shared/artifacts";
import type { FileRevision, WorkspaceEntry } from "../../shared/workspace-files";
import {
  NO_SAVED_FILTERS, activeSavedFilters, canSaveEntry, endingColumns, entryKindKey, entryNotice, formatFileSize, splitFileName, rootStateNotice, saveWorkspaceVersion, workspaceCrumbs, workspaceNativeAction, workspaceUrl,
} from "./files-view";

const scope = { botId: "bot-1", threadId: "thread-1" };
const file: WorkspaceEntry = { name: "report.html", relativePath: "reports/report.html", kind: "file", state: "local", bytes: 42, modifiedAt: 1, revision: "r1.abcdefghij" as FileRevision };
const artifact = { id: "a1", name: "report.html" } as Artifact;
const refused = (status: number, message: string) => Object.assign(new Error(message), { status });

// MEMFILESSMALL-1028 F1: the two pure parts of a file row.
describe("F1 kind words and name shortening", () => {
  const of = (name: string, over: Partial<WorkspaceEntry> = {}) => entryKindKey({ name, relativePath: name, kind: "file", state: "local", ...over });
  it("names each kind, and calls an unknown ending a file", () => {
    expect(of("drafts", { kind: "directory" })).toBe("filesWorkspace.folder");
    expect([of("a.md"), of("a.DOCX"), of("a.pdf"), of("a.html"), of("a.png"), of("a.csv"), of("a.pptx"), of("a.mp3"), of("a.mp4"), of("a.zip"), of("a.txt"), of("a.ts"), of("a.bin"), of("LICENSE"), of("server.key")]).toEqual(
      ["document", "document", "pdf", "webPage", "picture", "spreadsheet", "presentation", "sound", "video", "archive", "text", "code", "file", "file", "file"].map(kind => `workspacePane.kind.${kind}`));
  });
  it("keeps the start and the ending of a long name and leaves a short one alone", () => {
    expect(splitFileName("report.html")).toEqual(["report.html", ""]);
    const [start, end] = splitFileName("harbor and pine late delivery reply.html");
    expect([start + end, end]).toEqual(["harbor and pine late delivery reply.html", "reply.html"]);
    const bare = splitFileName("a-name-without-any-ending-at-all");
    expect([bare.join(""), bare[1]]).toEqual(["a-name-without-any-ending-at-all", "g-at-all"]);
  });
  it("cuts a non-Latin name between characters, never inside one", () => {
    const name = `${"रिपोर्ट".repeat(12)}.txt`;
    const [start, end] = splitFileName(name);
    expect(start + end).toBe(name);
    expect(end.endsWith(".txt")).toBe(true);
    const graphemes = [...new Intl.Segmenter().segment(name)].map(part => part.segment);
    expect(graphemes.join("").indexOf(end)).toBeGreaterThan(0);
    expect([...new Intl.Segmenter().segment(start)].length + [...new Intl.Segmenter().segment(end)].length).toBe(graphemes.length);
  });
});

// Seen in a browser at the 440 px panel: a row that reserved one "0" width per character cut the ending off a long Japanese name.
it("F1: room for the ending counts a wide character twice", () => {
  expect(endingColumns("reply.html")).toBe(10);
  expect(endingColumns("下書き文書.html")).toBe(15);
});

describe("workspace addressing", () => {
  it("names the scope only and leaves undefined extras out", () => {
    expect(workspaceUrl("/api/workspace-files/list", scope, { directory: "reports/weekly & more", cursor: undefined }))
      .toBe("/api/workspace-files/list?botId=bot-1&threadId=thread-1&directory=reports%2Fweekly+%26+more");
  });

  it("builds breadcrumbs from the root to the current folder", () => {
    expect(workspaceCrumbs("", "Research bot")).toEqual([{ label: "Research bot", path: "" }]);
    expect(workspaceCrumbs("reports/2026/q3", "Research bot")).toEqual([
      { label: "Research bot", path: "" }, { label: "reports", path: "reports" }, { label: "2026", path: "reports/2026" }, { label: "q3", path: "reports/2026/q3" },
    ]);
  });

  it("formats sizes compactly", () => {
    expect(formatFileSize(0)).toBe("0 B");
    expect(formatFileSize(1023)).toBe("1023 B");
    expect(formatFileSize(1536)).toBe("1.5 KB");
    expect(formatFileSize(25 * 1024 * 1024)).toBe("25 MB");
  });
});

describe("what each entry allows", () => {
  it("offers view and save only for a regular file with a server revision", () => {
    expect(canSaveEntry(file)).toBe(true);
    expect(canSaveEntry({ ...file, revision: undefined, state: "unsupported" })).toBe(false);
    expect(canSaveEntry({ ...file, kind: "link", state: "unsupported", revision: undefined })).toBe(false);
    expect(canSaveEntry({ name: "reports", relativePath: "reports", kind: "directory", state: "local" })).toBe(false);
  });

  it("explains links, missing, hard-linked and special entries", () => {
    expect(entryNotice(file)).toBeUndefined();
    expect(entryNotice({ ...file, kind: "link", state: "unsupported", revision: undefined })).toBe("filesWorkspace.entry.link");
    expect(entryNotice({ ...file, state: "missing", revision: undefined })).toBe("filesWorkspace.entry.missing");
    expect(entryNotice({ ...file, state: "unsupported", revision: undefined })).toBe("filesWorkspace.entry.unsupportedFile");
    expect(entryNotice({ ...file, kind: "other", state: "unsupported", revision: undefined })).toBe("filesWorkspace.entry.unsupported");
  });

  it("states legacy, remote and unavailable roots instead of listing them", () => {
    expect(rootStateNotice("ready")).toBeUndefined();
    expect(rootStateNotice("no-dedicated-workspace")).toBe("filesWorkspace.state.legacy");
    expect(rootStateNotice("remote")).toBe("filesWorkspace.state.remote");
    expect(rootStateNotice("unavailable")).toBe("filesWorkspace.state.unavailable");
  });
});

describe("native open/reveal (F4-T5)", () => {
  it("is absent without the desktop bridge, so a browser shows no native buttons", () => {
    vi.stubGlobal("window", undefined);
    try { expect(workspaceNativeAction()).toBeUndefined(); } finally { vi.unstubAllGlobals(); }
    vi.stubGlobal("window", { muragebox: { revealWorkspace: async () => {} } });
    try { expect(workspaceNativeAction()).toBeUndefined(); } finally { vi.unstubAllGlobals(); }
  });

  it("hands the bridge the conversation and the relative path only, never a path on disk", async () => {
    const workspaceFileAction = vi.fn(async () => {});
    vi.stubGlobal("window", { muragebox: { workspaceFileAction } });
    try {
      const act = workspaceNativeAction();
      expect(act).toBeTypeOf("function");
      await act!({ ...scope, extra: "ignored" } as never, file, "open");
      await act!(scope, file, "reveal");
      expect(workspaceFileAction.mock.calls).toEqual([
        [{ botId: "bot-1", threadId: "thread-1" }, "reports/report.html", "open"],
        [{ botId: "bot-1", threadId: "thread-1" }, "reports/report.html", "reveal"],
      ]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("refuses links, missing and special entries before the bridge is asked", async () => {
    const workspaceFileAction = vi.fn(async () => {});
    vi.stubGlobal("window", { muragebox: { workspaceFileAction } });
    try {
      const act = workspaceNativeAction()!;
      for (const entry of [
        { ...file, kind: "link" as const, state: "unsupported" as const, revision: undefined },
        { ...file, state: "missing" as const, revision: undefined },
        { name: "reports", relativePath: "reports", kind: "directory" as const, state: "local" as const },
      ]) await expect(act(scope, entry, "open")).rejects.toThrow("This entry is not a file Murage can open.");
      expect(workspaceFileAction).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("surfaces the main process refusal as is", async () => {
    vi.stubGlobal("window", { muragebox: { workspaceFileAction: async () => { throw new Error("Murage does not open this kind of file directly. Reveal it and open it yourself."); } } });
    try {
      await expect(workspaceNativeAction()!(scope, file, "open")).rejects.toThrow("Murage does not open this kind of file directly. Reveal it and open it yourself.");
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("saving a version", () => {
  it("saves the exact listed revision through save-version", async () => {
    const call = vi.fn(async () => ({ artifact }));
    await expect(saveWorkspaceVersion(call, { ...scope }, file)).resolves.toEqual({ artifact, pinnedRevision: true });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith("/api/workspace-files/save-version", { method: "POST", body: JSON.stringify({ scope, relativePath: "reports/report.html", revision: file.revision }) });
  });

  it("falls back to exact-path registration only when save-version is not in this build", async () => {
    const call = vi.fn(async (path: string) => { if (path.startsWith("/api/workspace-files/")) throw refused(501, "not implemented"); return { artifact }; });
    await expect(saveWorkspaceVersion(call, scope, file)).resolves.toEqual({ artifact, pinnedRevision: false });
    expect(call).toHaveBeenLastCalledWith("/api/artifacts/register", { method: "POST", body: JSON.stringify({ botId: "bot-1", threadId: "thread-1", relativePath: "reports/report.html" }) });
  });

  it("never retries a changed file another way", async () => {
    const call = vi.fn(async () => { throw refused(409, "The file changed since it was listed."); });
    await expect(saveWorkspaceVersion(call, scope, file)).rejects.toThrow("The file changed since it was listed.");
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("refuses an entry that cannot be saved without calling the server", async () => {
    const call = vi.fn(async () => ({ artifact }));
    await expect(saveWorkspaceVersion(call, scope, { ...file, kind: "link", state: "unsupported", revision: undefined })).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });
});

describe("active saved-version filters", () => {
  const bots = [{ id: "bot-1", name: "Research bot", tasks: [{ threadId: "thread-1", title: "Weekly report" }] }];
  it("is empty when nothing narrows the list", () => {
    expect(activeSavedFilters(NO_SAVED_FILTERS, bots)).toEqual([]);
  });
  it("names every filter in plain words", () => {
    expect(activeSavedFilters({ botId: "bot-1", threadId: "thread-1", kind: "html", since: "2026-09-01", until: "2026-09-11", query: "q3" }, bots)).toEqual([
      "Bot Research bot", "Task Weekly report", "Type HTML reports", "From 2026-09-01", "Until 2026-09-11", "Name contains “q3”",
    ]);
  });
});

// MEMFILESSMALL-1028 F4 (design memory-files-2 section 8): the file states in plain words, each saying only what the code makes true.
describe("F4 file state words", () => {
  const en = JSON.parse(readFileSync(join(process.cwd(), "src/locales/en.json"), "utf8")) as Record<string, string>;
  const keys = [
    "filesWorkspace.state.legacy", "filesWorkspace.state.remote", "filesWorkspace.state.unavailable", "workspacePane.searchEmpty",
    "workspacePane.folderEmpty", "workspacePane.rootEmpty", "workspacePane.searchPartial", "workspacePane.searchSkipped",
    "workspacePane.folderTruncated", "workspacePane.showMore", "workspacePane.binary", "workspacePane.missingOnDisk",
  ];
  it("keeps one sentence for each condition and never says newest or mentions dropping a file", () => {
    const words = keys.map(key => en[key] ?? "");
    expect(words.every(Boolean)).toBe(true);
    expect(new Set(words).size).toBe(keys.length);
    for (const sentence of words) expect(sentence).not.toMatch(/\bnewest\b|\bdrop/i);
  });
  it("points at Saved versions by name, because the workspace panel has its button above the notice, not below", () => {
    for (const state of ["no-dedicated-workspace", "remote", "unavailable"] as const) {
      const sentence = en[rootStateNotice(state)!]!;
      expect(sentence).toContain(en["filesWorkspace.savedTitle"]!);
      expect(sentence).not.toMatch(/\b(below|above)\b/i);
    }
  });
  it("says a file appears by itself, and no longer sends anyone to Refresh: the open folder is read again while it shows (add-files.dom.test.ts)", () => {
    expect(en["workspacePane.rootEmpty"]).toMatch(/as soon as/i);
    expect(en["workspacePane.rootEmpty"]).not.toContain(en["workspacePane.refresh"]!);
  });
  it("offers Save a copy only for a Markdown file, which is the only kind that has it", () => {
    expect(en["workspacePane.missingOnDisk"]).toMatch(/For a Markdown file, Save a copy/);
  });
  it("does not blame the search limit when a folder could simply not be read", () => {
    expect(en["workspacePane.searchSkipped"]).not.toMatch(/limit/i);
  });
  it("does not send a cut-short folder to a search that reads the same cut-short list, or promise a new task its own folder", () => {
    expect(en["workspacePane.folderTruncated"]).not.toMatch(/search by name/i);
    expect(en["filesWorkspace.state.legacy"]).not.toMatch(/its own folder\.$/);
  });
});

// A row on the narrowest panel (320 px) holds about a dozen wide letters, so a name under 24 letters can still lose its ending.
it("F1: a short name of wide letters is still cut in the middle, keeping its ending", () => {
  for (const name of ["十二月の遅延配送への返信下書き.html", "WWWWWWWW MMMMMMMM.docx"]) {
    const [start, end] = splitFileName(name);
    expect(start + end).toBe(name);
    expect(end.endsWith(name.slice(name.lastIndexOf("."))), name).toBe(true);
  }
  expect(endingColumns("WWMM.pdf")).toBeGreaterThan("WWMM.pdf".length);
});
