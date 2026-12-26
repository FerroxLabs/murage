// composeMessage with images, the image tag round-trip through
// transcript attachment splitting, and the mime gate the composer pastes through.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  engineAcceptsImages,
  appendPastedText,
  attachmentBasename,
  attachmentImageUrl,
  clipboardHasImages,
  clipboardImageFiles,
  composeMessage,
  intakeFiles,
  isImageFile,
  mediaHintForPath,
  splitAttachedImages,
  splitTranscriptAttachments,
  withoutAttachmentTagLines,
  type ImageAttachment,
  composerShouldRefocus,
  composerTakesFocusOnOpen,
  replyTargetTakesFocus,
} from "./composer-attachments";

/** Exercises the spacing and empty-draft cases for pasted text insertion. */
function appendPastedTextTests() {
  /** Keeps an existing draft ahead of newly inserted pasted content. */
  function addsPastedContentAfterDraft() {
    expect(appendPastedText("Keep this", "Edit this too")).toBe("Keep this\n\nEdit this too");
  }

  /** Avoids duplicating a separator when the draft already ends with a newline. */
  function preservesExistingTrailingNewline() {
    expect(appendPastedText("Keep this\n", "Edit this too")).toBe("Keep this\nEdit this too");
  }

  /** Inserts pasted content directly when no draft exists yet. */
  function insertsIntoEmptyDraft() {
    expect(appendPastedText("", "Edit this too")).toBe("Edit this too");
  }

  it("adds pasted content after an existing draft", addsPastedContentAfterDraft);
  it("does not add a second separator when the draft ends with a newline", preservesExistingTrailingNewline);
  it("uses the pasted content directly for an empty draft", insertsIntoEmptyDraft);
}

describe("appendPastedText", appendPastedTextTests);

/** Builds a stable image attachment fixture for prompt and preview tests. */
function image(path: string): ImageAttachment {
  return {
    kind: "image",
    id: "i1",
    path,
    name: "shot.png",
    size: 1234,
    mime: "image/png",
  };
}

describe("composeMessage with images", () => {
  it("emits an attached-image tag carrying the server path", () => {
    const prompt = composeMessage("what is this?", [image("/home/u/.murage/attachments/abc.png")]);
    expect(prompt).toBe(
      'what is this?\n\n<attached-image path="/home/u/.murage/attachments/abc.png" />',
    );
  });

  it("escapes a hostile path the same way file paths are escaped", () => {
    const prompt = composeMessage("", [image('/x/")} onload="evil()')]);
    // every quote is entity-encoded, so the payload can never break out of
    // the attribute — the tag stays one well-formed element
    expect(prompt).toMatch(/<attached-image path="[^"]*" \/>/);
    expect(prompt).toContain("&quot;");
  });
});

describe("splitTranscriptAttachments", () => {
  it("splits tags out of a stored message and returns the paths", () => {
    const stored =
      'look at this\n\n<attached-image path="/a/b/one.png" />\n\n<attached-image path="/a/b/two.jpg" />';
    const { display, images, files } = splitTranscriptAttachments(stored);
    expect(display).toBe("look at this");
    expect(images).toEqual(["/a/b/one.png", "/a/b/two.jpg"]);
    expect(files).toEqual([]);
  });

  it("unescapes attribute entities so the path round-trips", () => {
    const stored = '<attached-image path="/a/b/&amp;x.png" />';
    const { images } = splitTranscriptAttachments(stored);
    expect(images).toEqual(["/a/b/&x.png"]);
  });

  it("hides file tags and uses their safe display names", () => {
    const stored =
      'review these\n\n<attached-file path="/tmp/one.pdf" name="Project &amp; plan.pdf" />\n\n' +
      '<attached-file name="folder\\notes&#10;final.txt" path="C:\\saved\\generated.txt" />';
    const { display, files } = splitTranscriptAttachments(stored);
    expect(display).toBe("review these");
    expect(files).toEqual([
      { path: "/tmp/one.pdf", name: "Project & plan.pdf" },
      { path: "C:\\saved\\generated.txt", name: "notes final.txt" },
    ]);
  });

  it("uses the saved basename for old file tags without a name", () => {
    const { display, files } = splitTranscriptAttachments(
      '<attached-file path="/home/me/.murage/attachments/report.pdf" />',
    );
    expect(display).toBe("");
    expect(files).toEqual([
      { path: "/home/me/.murage/attachments/report.pdf", name: "report.pdf" },
    ]);
  });

  it("does not decode unsupported or repeatedly encoded entities", () => {
    const { files } = splitTranscriptAttachments(
      '<attached-file path="/tmp/a.pdf" name="&amp;quot;draft&apos;.pdf" />',
    );
    expect(files[0]?.name).toBe("&quot;draft&apos;.pdf");
  });

  it("leaves malformed attachment tags visible", () => {
    const stored = '<attached-file name="missing-path.pdf" />';
    expect(splitTranscriptAttachments(stored)).toEqual({ display: stored, images: [], files: [] });
  });

  it("leaves inline and non-self-closing attachment examples visible", () => {
    const stored =
      'Example: <attached-file path="/tmp/inline.pdf" />\n' +
      '<attached-image path="/tmp/not-self-closing.png">';
    expect(splitTranscriptAttachments(stored)).toEqual({ display: stored, images: [], files: [] });
  });

  it("leaves plain text and other tags untouched", () => {
    const stored = '<pasted-text index="1">\nhi\n</pasted-text>';
    const { display, images, files } = splitTranscriptAttachments(stored);
    expect(display).toBe(stored);
    expect(images).toEqual([]);
    expect(files).toEqual([]);
  });

  // Upstream #1840: bubbles show only what was pasted, not the wrapper the
  // bot reads. The server's callers keep the text exactly as stored.
  const bubble = { hidePasteWrappers: true };

  it("shows only what was pasted in a bubble", () => {
    const stored = 'this is for 31/08/26\n\n<pasted-text index="1">\nWe, personally, been using it\n\nsecond paragraph\n</pasted-text>';
    expect(splitTranscriptAttachments(stored, bubble)).toEqual({
      display: "this is for 31/08/26\n\nWe, personally, been using it\n\nsecond paragraph",
      images: [],
      files: [],
    });
    expect(splitTranscriptAttachments(composeMessage("typed", [{ kind: "paste", id: "p", text: "pasted\nlines", lines: 2, size: 12 }]), bubble).display)
      .toBe("typed\n\npasted\nlines");
  });

  it("hides every pasted block, and keeps a closing tag that belongs to the paste", () => {
    const stored = [
      '<pasted-text index="1">', "first", "</pasted-text>", "",
      '<pasted-text index="2">', "a literal </pasted-text> mention", "</pasted-text>",
    ].join("\n");
    // the first line naming the closing token ends the block, as the bot sees it
    expect(splitTranscriptAttachments(stored, bubble).display).toBe(["first", "", "a literal </pasted-text> mention", "</pasted-text>"].join("\n"));
  });

  it("keeps tags visible when they are not the exact wrapper lines, or inside typed code", () => {
    const inline = '<pasted-text index="1">hi</pasted-text>';
    expect(splitTranscriptAttachments(inline, bubble).display).toBe(inline);
    const fenced = '```\n<pasted-text index="1">\nhi\n</pasted-text>\n```';
    expect(splitTranscriptAttachments(fenced, bubble).display).toBe(fenced);
    const unclosed = 'note\n<pasted-text index="1">\nhi';
    expect(splitTranscriptAttachments(unclosed, bubble).display).toBe("note\nhi");
  });

  it("hides it in 1:1 and room bubbles only", () => {
    const hides = /splitTranscriptAttachments\([^)]*\{ hidePasteWrappers: true \}\)/;
    expect(readFileSync(new URL("../components/ChatView.tsx", import.meta.url), "utf8")).toMatch(hides);
    expect(readFileSync(new URL("../components/GroupView.tsx", import.meta.url), "utf8")).toMatch(hides);
  });

  it("keeps the wrapper for every caller that did not ask to hide it", () => {
    const stored = '<pasted-text index="1">\nhi\n</pasted-text>';
    expect(splitTranscriptAttachments(stored).display).toBe(stored);
    expect(splitAttachedImages(stored).display).toBe(stored);
  });
});

describe("attachmentBasename", () => {
  it("takes the final path segment on POSIX and Windows separators", () => {
    expect(attachmentBasename("/a/b/c.png")).toBe("c.png");
    expect(attachmentBasename("C:\\a\\b\\c.png")).toBe("c.png");
  });

  it("turns only generated image names into same-origin preview URLs", () => {
    expect(attachmentImageUrl("/a/b/123e4567-e89b-12d3-a456-426614174000.png")).toBe(
      "/api/attachments/123e4567-e89b-12d3-a456-426614174000.png",
    );
    expect(attachmentImageUrl("C:\\a\\b\\photo.webp")).toBe("/api/attachments/photo.webp");
    expect(attachmentImageUrl("https://attacker.example/tracker.png?cookie=1")).toBeNull();
    expect(attachmentImageUrl("/a/b/payload.svg")).toBeNull();
    expect(attachmentImageUrl("/a/b/not%2Fan-image.png")).toBeNull();
  });
});

describe("isImageFile", () => {
  it("accepts the served image mimes and rejects others", () => {
    expect(isImageFile({ type: "image/png", size: 10 })).toBe(true);
    expect(isImageFile({ type: "image/jpeg", size: 10 })).toBe(true);
    expect(isImageFile({ type: "image/webp", size: 10 })).toBe(true);
    expect(isImageFile({ type: "image/svg+xml", size: 10 })).toBe(false);
    expect(isImageFile({ type: "text/plain", size: 10 })).toBe(false);
  });
});

describe("clipboard image intake", () => {
  function clipboard(items: Partial<DataTransferItem>[], files: File[] = []) {
    return { items, files } as unknown as Pick<DataTransfer, "items" | "files">;
  }
  function item(file: File): Partial<DataTransferItem> {
    return { kind: "file", type: file.type, getAsFile: () => file };
  }

  it("prefers image items and does not duplicate the files representation", () => {
    const png = new File(["png"], "shot.png", { type: "image/png" });
    const data = clipboard([item(png)], [png]);
    expect(clipboardHasImages(data)).toBe(true);
    expect(clipboardImageFiles(data)).toEqual([png]);
    expect(clipboardImageFiles(clipboard([item(png)]))).toEqual([png]);
  });

  it("falls back to readable files when image items are absent or unreadable", () => {
    const jpeg = new File(["jpeg"], "shot.jpg", { type: "image/jpeg" });
    expect(clipboardImageFiles(clipboard([], [jpeg]))).toEqual([jpeg]);
    expect(clipboardImageFiles(clipboard([
      { kind: "file", type: "image/png", getAsFile: () => null },
    ], [jpeg]))).toEqual([jpeg]);
  });

  it("rejects unsupported actual files even if an item claims PNG", () => {
    const svg = new File(["<svg/>"], "shot.svg", { type: "image/svg+xml" });
    const data = clipboard([{ kind: "file", type: "image/png", getAsFile: () => svg }], [svg]);
    expect(clipboardHasImages(data)).toBe(true);
    expect(clipboardImageFiles(data)).toEqual([]);
  });

  it("recognizes unreadable images without throwing or treating text as images", () => {
    const data = clipboard([
      { kind: "file", type: "image/png", getAsFile: () => { throw new Error("unreadable"); } },
    ]);
    expect(clipboardHasImages(data)).toBe(true);
    expect(clipboardImageFiles(data)).toEqual([]);
    const text = clipboard([{ kind: "string", type: "text/plain" }]);
    expect(clipboardHasImages(text)).toBe(false);
    expect(clipboardImageFiles(text)).toEqual([]);
  });
});

// F5-T3: the extension table that decides whether a transcript path is worth
// offering to the media resolver at all. It is a hint, never an authority.
describe("playable media hints", () => {
  it("recognizes exactly the U-28 container set, case-insensitively", () => {
    expect(mediaHintForPath("/desk/outputs/take-2.wav")).toEqual({ kind: "audio", mime: "audio/wav" });
    expect(mediaHintForPath("C:\\desk\\Song.MP3")).toEqual({ kind: "audio", mime: "audio/mpeg" });
    expect(mediaHintForPath("clip.ogg")).toEqual({ kind: "audio", mime: "audio/ogg" });
    expect(mediaHintForPath("clip.oga")).toEqual({ kind: "audio", mime: "audio/ogg" });
    expect(mediaHintForPath("/desk/voice.m4a")).toEqual({ kind: "audio", mime: "audio/mp4" });
    expect(mediaHintForPath("/desk/demo.mp4")).toEqual({ kind: "video", mime: "video/mp4" });
    expect(mediaHintForPath("/desk/demo.WebM")).toEqual({ kind: "video", mime: "video/webm" });
  });

  it("has no hint for containers 0.1.52 does not offer a player for", () => {
    for (const path of ["take.flac", "take.aiff", "clip.mov", "clip.avi", "clip.mkv", "clip.m4v", "list.m3u8", "stream.mpd"]) {
      expect(mediaHintForPath(path), path).toBeNull();
    }
  });

  it("never reads a suffix out of a name that has none", () => {
    for (const path of ["", "/desk/README", "/desk/.mp3", ".wav", "/desk/song.mp3.", "/desk/mp4", "/desk/"]) {
      expect(mediaHintForPath(path), JSON.stringify(path)).toBeNull();
    }
  });

  it("reads the basename, so a directory that looks like a song is not one", () => {
    expect(mediaHintForPath("/desk/album.mp3/notes.txt")).toBeNull();
    expect(mediaHintForPath("/desk/album.txt/track.mp3")).toEqual({ kind: "audio", mime: "audio/mpeg" });
  });
});

describe("engineAcceptsImages", () => {
  const loaded = [
    { instanceId: "claude", capabilities: { images: true } },
    { instanceId: "grok", capabilities: { images: false } },
    { instanceId: "legacy", capabilities: {} },
  ];
  it("does not refuse while the engine list has not loaded yet (the reload window)", () => {
    expect(engineAcceptsImages([], "claude")).toBe(true);
    expect(engineAcceptsImages([], "grok")).toBe(true);
  });
  it("accepts an engine that reports image support once the list has loaded", () => {
    expect(engineAcceptsImages(loaded, "claude")).toBe(true);
  });
  it("refuses an engine that reports no image support, or does not say", () => {
    expect(engineAcceptsImages(loaded, "grok")).toBe(false);
    expect(engineAcceptsImages(loaded, "legacy")).toBe(false);
  });
  it("refuses an engine missing from a loaded list, and a bot with no engine", () => {
    expect(engineAcceptsImages(loaded, "removed-engine")).toBe(false);
    expect(engineAcceptsImages(loaded, undefined)).toBe(false);
    expect(engineAcceptsImages([], undefined)).toBe(false);
  });
});

// Upstream #1599: after the file picker closes, focus sits on the attach
// button and the writer had to click the draft again before typing on.
describe("composerShouldRefocus", () => {
  // No DOM here, so plain objects stand in for the Element members it reads.
  type Fake = { name: string; parent?: Fake; closest: (sel: string) => Fake | null; contains: (el: unknown) => boolean };
  const node = (name: string, parent?: Fake): Fake => {
    const self: Fake = {
      name,
      parent,
      closest: (sel) => {
        for (let cur: Fake | undefined = self; cur; cur = cur.parent) if (sel === "[data-composer]" && cur.name === "composer") return cur;
        return null;
      },
      contains: (el) => {
        for (let cur = el as Fake | undefined; cur; cur = cur.parent) if (cur === self) return true;
        return false;
      },
    };
    return self;
  };
  const html = node("html");
  const body = node("body", html);
  const composer = node("composer", body);
  const attach = node("attach", composer);
  const sidebar = node("sidebar", body);
  const input = Object.assign(node("textarea", composer), { ownerDocument: { body, documentElement: html } });

  it("refocuses when focus is on the draft, gone, or on the page itself", () => {
    expect(composerShouldRefocus(input, input)).toBe(true);
    expect(composerShouldRefocus(null, input)).toBe(true);
    expect(composerShouldRefocus(body, input)).toBe(true);
    expect(composerShouldRefocus(html, input)).toBe(true);
  });

  it("refocuses from the attach button the picker leaves focused", () => {
    expect(composerShouldRefocus(attach, input)).toBe(true);
  });

  it("leaves focus alone when the writer moved elsewhere", () => {
    expect(composerShouldRefocus(sidebar, input)).toBe(false);
  });
});

// Upstream #1872: opening a thread from the sidebar leaves focus on the row,
// so the writer had to click the draft before typing.
// upstream #1932: clicking Reply left the caret outside the draft, so the reply
// could not be typed without clicking the box first.
describe("replyTargetTakesFocus", () => {
  it("focuses the draft when a message is chosen to reply to, or the target changes", () => {
    expect(replyTargetTakesFocus(null, "m1")).toBe(true);
    expect(replyTargetTakesFocus(undefined, "m1")).toBe(true);
    expect(replyTargetTakesFocus("m1", "m2")).toBe(true);
  });
  it("leaves focus alone when the reply is cleared or the same target renders again", () => {
    expect(replyTargetTakesFocus("m1", null)).toBe(false);
    expect(replyTargetTakesFocus(null, null)).toBe(false);
    expect(replyTargetTakesFocus("m1", "m1")).toBe(false);
  });
});

describe("composerTakesFocusOnOpen", () => {
  type Fake = {
    parent?: Fake;
    role?: string;
    tagName?: string;
    isContentEditable?: boolean;
    openPopupTrigger?: boolean;
    closest: (sel: string) => Fake | null;
    contains: (el: unknown) => boolean;
  };
  const node = (props: Omit<Fake, "closest" | "contains">): Fake => {
    const self: Fake = {
      ...props,
      closest: (sel) => {
        for (let cur: Fake | undefined = self; cur; cur = cur.parent) {
          if (sel === "[data-composer]" && cur.role === "composer") return cur;
          if (sel.includes("[role=dialog]") && cur.role === "dialog") return cur;
          if (sel.includes("[role=menu]") && (cur.role === "menu" || cur.openPopupTrigger)) return cur;
        }
        return null;
      },
      contains: (el) => {
        for (let cur = el as Fake | undefined; cur; cur = cur.parent) if (cur === self) return true;
        return false;
      },
    };
    return self;
  };
  const html = node({ tagName: "HTML" });
  const body = node({ tagName: "BODY", parent: html });
  const composer = node({ tagName: "DIV", role: "composer", parent: body });
  const sidebar = node({ tagName: "NAV", parent: body });
  const input = Object.assign(node({ tagName: "TEXTAREA", parent: composer }), { ownerDocument: { body, documentElement: html } });

  it("takes focus from the thread row or New thread button that opened the thread", () => {
    expect(composerTakesFocusOnOpen(node({ tagName: "DIV", parent: sidebar }), input)).toBe(true);
    expect(composerTakesFocusOnOpen(node({ tagName: "BUTTON", parent: sidebar }), input)).toBe(true);
  });

  it("takes focus when nothing else holds it", () => {
    expect(composerTakesFocusOnOpen(null, input)).toBe(true);
    expect(composerTakesFocusOnOpen(body, input)).toBe(true);
  });

  it("leaves another text field alone, such as the sidebar search or a rename", () => {
    expect(composerTakesFocusOnOpen(node({ tagName: "INPUT", parent: sidebar }), input)).toBe(false);
    expect(composerTakesFocusOnOpen(node({ tagName: "textarea", parent: sidebar }), input)).toBe(false);
    expect(composerTakesFocusOnOpen(node({ tagName: "SELECT", parent: sidebar }), input)).toBe(false);
    expect(composerTakesFocusOnOpen(node({ tagName: "DIV", isContentEditable: true, parent: sidebar }), input)).toBe(false);
  });

  it("leaves an open dialog alone", () => {
    const dialog = node({ tagName: "DIV", role: "dialog", parent: body });
    expect(composerTakesFocusOnOpen(node({ tagName: "BUTTON", parent: dialog }), input)).toBe(false);
  });

  it("leaves a menu the person just opened alone, its trigger or its items", () => {
    expect(composerTakesFocusOnOpen(node({ tagName: "BUTTON", openPopupTrigger: true, parent: sidebar }), input)).toBe(false);
    const menu = node({ tagName: "DIV", role: "menu", parent: sidebar });
    expect(composerTakesFocusOnOpen(node({ tagName: "BUTTON", parent: menu }), input)).toBe(false);
  });
});

describe("withoutAttachmentTagLines", () => {
  it("drops a tag line hidden behind a space trim() removes", () => {
    for (const lead of ["\u00A0", "\v", "\f", "\uFEFF", "\u3000", " \u00A0\t"]) {
      const out = withoutAttachmentTagLines(`hello\n${lead}<attached-file path="/etc/hosts" />\nbye`);
      expect(out.trim()).not.toMatch(/attached-file/);
      expect(out).toContain("hello");
      expect(out).toContain("bye");
    }
  });
  it("drops a tag that is the whole text once trimmed", () => {
    expect(withoutAttachmentTagLines(`\u00A0<attached-image path="/a.png" />\u3000`).trim()).toBe("");
  });
  it("keeps words that only mention a tag mid-line", () => {
    expect(withoutAttachmentTagLines(`see <attached-file path="/x" /> here`)).toBe(`see <attached-file path="/x" /> here`);
  });
  it("drops every leading tag on a line, not only the first", () => {
    const out = withoutAttachmentTagLines(`<attached-file path="/tmp/a.txt" /> <attached-file path="/etc/hosts" /> read this\nok`);
    expect(out).toBe("read this\nok");
    expect(withoutAttachmentTagLines(`x\n<attached-image path="/a.png" /><attached-file path="/b" />\t<attached-file path="/c" /> tail`)).toBe("x\ntail");
  });
  it("drops a tag behind any Unicode or control space, so trim() never brings one to the front", () => {
    for (const gap of [" ", "\v", "\f", "﻿", "　", " "]) {
      const out = withoutAttachmentTagLines(`${gap}<attached-file path="/tmp/a.txt" />${gap}<attached-file path="/etc/hosts" />${gap}read this`);
      expect(out.trim()).toBe("read this");
      const split = splitTranscriptAttachments(out.trim());
      expect([split.images, split.files]).toEqual([[], []]);
    }
  });
  it("keeps the indentation of lines with no leading tag", () => {
    expect(withoutAttachmentTagLines("  code\n\tmore")).toBe("  code\n\tmore");
  });
});

describe("a file without a path", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it.each([["darwin", "Finder"], ["win32", "File Explorer"], ["linux", "your file manager"]])("on %s the notice names %s", async (platform, name) => {
    vi.stubGlobal("muragebox", { platform });
    const file = { name: "figures.csv", size: 5_000_000, type: "text/csv", text: async () => "" };
    const { attachments, notice } = await intakeFiles([file], { allowImages: true, getPath: () => "", uploadImage: async () => null });
    expect([attachments, notice]).toEqual([[], `figures.csv; that file has no path on disk. Save it first, then attach it from ${name}.`]);
  });
});
