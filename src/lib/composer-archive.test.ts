// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, expect, it, vi } from "vitest";
import { binaryAttachmentFromFile, intakeFiles, type DroppedFile, type FileUploadErrorLine } from "./composer-attachments.ts";
const uploadFile = (file: DroppedFile, line: FileUploadErrorLine) => binaryAttachmentFromFile(file, line, {});
afterEach(() => vi.unstubAllGlobals());

it.each(["bundle.zip", "bundle.tar.gz", "bundle.7z", "plan.xmind"])("uploads a pathless %s with a known type even when the browser reports no type", async name => {
  const request = vi.fn(async (_input: string, _init?: RequestInit) => new Response(JSON.stringify({ path: "/fixture/attachments/file.md", name: "plan.md", bytes: 12 }), { status: 201 }));
  vi.stubGlobal("fetch", request);
  const file = new File(["opaque"], name);
  const result = await intakeFiles([file], { allowImages: false, getPath: () => "", uploadImage: async () => null, uploadFile });
  expect(result.notice).toBeNull();
  expect(result.attachments).toMatchObject([{ kind: "file", path: "/fixture/attachments/file.md" }]);
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]?.[0]).toContain("/api/files?name=");
});

it("converts a desktop XMind file through the same upload before adding its chip", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ path: "/fixture/plan.md", name: "plan.md", bytes: 8 }), { status: 201 })));
  const result = await intakeFiles([new File(["map"], "plan.xmind")], { allowImages: false, getPath: () => "/fixture/plan.xmind", uploadImage: async () => null, uploadFile });
  expect(result.attachments).toMatchObject([{ path: "/fixture/plan.md", name: "plan.md" }]);
});

it("preserves an existing desktop archive path without reading or uploading it", async () => {
  const request = vi.fn(); vi.stubGlobal("fetch", request);
  const result = await intakeFiles([new File(["opaque"], "bundle.zip")], { allowImages: false, getPath: () => "/fixture/bundle.zip", uploadImage: async () => null, uploadFile });
  expect(result.attachments).toMatchObject([{ path: "/fixture/bundle.zip" }]);
  expect(request).not.toHaveBeenCalled();
});

it("uses the supplied translation and keeps a refusal's private words and filename out of the notice", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "private response words" }), { status: 400 })));
  const result = await intakeFiles([new File(["map"], "private-name.xmind")], {
    allowImages: false, getPath: () => "", uploadImage: async () => null, uploadFile,
    fileError: code => `translated ${code}`,
  });
  expect(result.attachments).toEqual([]);
  expect(result.notice).toBe("translated invalidMindMap");
  expect(result.notice).not.toContain("private");
});

it("refuses a binary when the caller gives no uploader, and sends nothing (R15G-UI3)", async () => {
  const request = vi.fn(); vi.stubGlobal("fetch", request);
  const result = await intakeFiles([new File(["map"], "plan.xmind")], { allowImages: false, getPath: () => "", uploadImage: async () => null, fileError: code => `translated ${code}` });
  expect(request).not.toHaveBeenCalled();
  expect(result.attachments).toEqual([]);
  expect(result.notice).toBe("translated attachFailed");
});

it.each(["plan & cost.zip", "plan & cost.txt"])("keeps the pathless file name in the sent chat for %s", async name => {
  const { composeMessage, splitTranscriptAttachments } = await import("./composer-attachments.ts");
  vi.stubGlobal("fetch", async () => Response.json({ path: "/fixture/attachments/stored.zip", name, bytes: 4 }));
  const file = new File(["data"], name, { type: name.endsWith(".zip") ? "application/zip" : "text/plain" });
  const result = await intakeFiles([file], { allowImages: false, getPath: () => "", uploadImage: async () => null, uploadFile });
  const shown = splitTranscriptAttachments(composeMessage("read", result.attachments), { hidePasteWrappers: true });
  expect([shown.files.map(item => item.name), shown.display]).toEqual(name.endsWith(".zip") ? [[name], "read"] : [[], "read\n\n" + name + "\ndata"]);
});

it("keeps a named picture on the same image path and out of reply excerpts", async () => {
  const { composeMessage, imageAttachmentFromFile, splitTranscriptAttachments } = await import("./composer-attachments.ts");
  const { replySnippet } = await import("./replies");
  const path = "/fixture/attachments/stored.png";
  vi.stubGlobal("fetch", async () => Response.json({ path, mime: "image/png", bytes: 4 }));
  const image = await imageAttachmentFromFile(new File(["data"], "graph & plan.png", { type: "image/png" }));
  const prompt = composeMessage("", [image!]);
  expect([prompt, splitTranscriptAttachments(prompt).images, replySnippet(prompt)]).toEqual([
    `<attached-image path="${path}" name="graph &amp; plan.png" />`, [path], "[image]",
  ]);
});
