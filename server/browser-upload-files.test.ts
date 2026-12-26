// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { linkSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readUploadFiles, UPLOAD_MAX_FILES, type UploadFolders } from "./browser-upload-files.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

let top: string, own: string, given: string, data: string, folders: UploadFolders;
const put = (path: string, text = "x") => { writeFileSync(path, text); return path; };
const line = (...paths: string[]) => { const read = readUploadFiles(paths, folders); return read.ok ? "attached" : read.line; };

beforeEach(() => {
  top = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-upload-files-")));
  data = join(top, "home", "data"); own = join(data, "workspaces", "bot-a"); given = join(top, "home", "Applications folder");
  for (const folder of [own, given, join(data, "workspaces", "bot-b"), join(own, "credentials"), join(own, "out")]) mkdirSync(folder, { recursive: true });
  folders = { own: [own], given: [given], murage: [data, join(data, "workspaces")], home: join(top, "home") };
});
afterEach(() => removeTempDirSync(top));

describe("which files a bot may attach to a page", () => {
  it("two PDFs from the bot's own folder: their names, their type and exactly their bytes", () => {
    const paths = [put(join(own, "out", "cv.pdf"), "%PDF-1"), put(join(own, "out", "cover letter.PDF"), "%PDF-22")];
    const read = readUploadFiles(paths, folders);
    expect(read).toMatchObject({ ok: true, files: [{ name: "cv.pdf", type: "application/pdf" }, { name: "cover letter.PDF", type: "application/pdf" }] });
    expect(read.ok && read.files.map(file => file.bytes.toString())).toEqual(["%PDF-1", "%PDF-22"]);
  });
  it("a file in a folder the owner gave the bot", () => { expect(line(put(join(given, "cv.pdf")))).toBe("attached"); });
  it("one bad file of two attaches none", () => { expect(line(put(join(own, "cv.pdf")), join(own, "gone.pdf"))).toContain("There is no file at"); });

  it("refuses a path that is not full, a missing file and a folder, each in its own words", () => {
    expect(line("cv.pdf")).toContain("not a full path");
    expect(line("~/cv.pdf")).toContain("not a full path");
    expect(line(join(own, "gone.pdf"))).toContain("There is no file at");
    expect(line(join(own, "out"))).toContain("is a folder");
  });
  it("refuses a file outside the bot's folders, also when `..` leads there", () => {
    const outside = put(join(top, "home", "private.pdf"));
    expect(line(outside)).toContain("outside your own folder");
    expect(line(`${given}/../private.pdf`)).toContain("outside your own folder");
  });
  it.skipIf(process.platform === "win32")("judges a link by where it leads", () => {
    const outside = put(join(top, "home", "private.pdf")), inside = put(join(own, "cv.pdf"));
    symlinkSync(outside, join(own, "looks-fine.pdf")); symlinkSync(inside, join(own, "same.pdf")); symlinkSync(join(top, "home"), join(own, "way-out"));
    expect(line(join(own, "looks-fine.pdf"))).toContain("a link that leads outside");
    expect(line(join(own, "way-out", "private.pdf"))).toContain("a link that leads outside");
    expect(line(join(own, "same.pdf"))).toBe("attached");
  });
  it("refuses a second name for a file kept elsewhere", () => {
    linkSync(put(join(top, "home", "private.pdf")), join(own, "hard.pdf"));
    expect(line(join(own, "hard.pdf"))).toContain("second name");
  });
  it("never Murage's own data, another bot's folder, or a key, also when the owner's given folder holds them", () => {
    folders = { ...folders, given: [given, join(top, "home", "data"), join(data, "workspaces")] };
    expect(line(put(join(data, "config.json")))).toContain("belongs to Murage itself");
    expect(line(put(join(data, "workspaces", "bot-b", "notes.pdf")))).toContain("belongs to Murage itself");
    expect(line(put(join(own, "credentials", "service.txt")))).toContain("key or sign-in file");
    expect(line(put(join(own, ".env")))).toContain("key or sign-in file");
    expect(line(put(join(given, "id_rsa")))).toContain("key or sign-in file");
    expect(line(put(join(given, "credentials.json")))).toContain("key or sign-in file");
  });
  it("the owner's whole home is not a folder given to a bot", () => {
    folders = { ...folders, given: [join(top, "home")] };
    expect(line(put(join(top, "home", "private.pdf")))).toContain("outside your own folder");
  });
  it("bounds how many files go at once", () => { expect(line(...Array.from({ length: UPLOAD_MAX_FILES + 1 }, () => join(own, "cv.pdf")))).toContain("At most"); });
});
