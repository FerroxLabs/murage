// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F6: which files count as made in this chat, what they are called, and when they say New or Changed.
import { describe, expect, it } from "vitest";
import type { Artifact } from "../../shared/artifacts";
import { chatFileMark, madeInChat, NEW_FOR_MS } from "./chat-files";

const DAY = NEW_FOR_MS, now = 1_800_000_000_000;
const copy = (relativePath: string, createdAt: number, more: Partial<Artifact> = {}): Artifact => ({ id: `${relativePath}${createdAt}`, name: relativePath.split("/").pop()!, filename: relativePath.split("/").pop()!, relativePath, createdAt, runId: "run", sourceState: "current", ...more }) as Artifact;

describe("files made in this chat", () => {
  it("one line per file, the latest first, with its first and last copy", () => {
    expect(madeInChat([copy("a.md", 30), copy("b.md", 20), copy("a.md", 10)])).toEqual([{ relativePath: "a.md", first: 10, last: 30 }, { relativePath: "b.md", first: 20, last: 20 }]);
  });
  it("a version the person saved, and a file that is gone, are not the bot's work here", () => {
    expect(madeInChat([copy("mine.md", 30, { runId: undefined }), copy("gone.md", 20, { sourceState: "missing" }), copy("off.md", 10, { sourceState: "unavailable" })])).toEqual([]);
  });
  it("a readable name is used only where the app has one and the file is still that copy", () => {
    expect(madeInChat([copy("d/reply-2026.html", 30, { name: "Late delivery reply" })])[0]!.name).toBe("Late delivery reply");
    expect(madeInChat([copy("d/reply-2026.html", 30, { name: "Late delivery reply", sourceState: "changed" })])[0]!.name).toBeUndefined();
    expect(madeInChat([copy("d/reply.html", 30, { name: "reply" })])[0]!.name).toBeUndefined();
  });
  it("New until it is opened, Changed when it changed after that, and nothing after a day", () => {
    const made = { relativePath: "a.md", first: now - 1000, last: now - 1000 };
    expect(chatFileMark(made, now - 1000, undefined, now)).toBe("new");
    expect(chatFileMark(made, now - 1000, now - 500, now)).toBeUndefined();
    expect(chatFileMark(made, now - 100, now - 500, now)).toBe("changed");
    expect(chatFileMark({ ...made, first: now - 3 * DAY }, now - 1000, undefined, now)).toBe("changed");
    expect(chatFileMark({ ...made, first: now - 3 * DAY, last: now - 2 * DAY }, now - 2 * DAY, undefined, now)).toBeUndefined();
  });
});
