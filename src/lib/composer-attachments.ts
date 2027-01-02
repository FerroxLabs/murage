// What is attached to the next message: text too long for the input or a
// file dropped onto the window. Chips fold back into a normal prompt on
// send, so every driver receives the same message shape.
import { audioTranscriptionMime, isAudioCandidate } from "./audio-intake.ts";
import { batchRefusalLine, isDiskSpaceMessage } from "../../shared/attachment-storage.ts";
import { IMAGE_UPLOAD_MAX_BYTES, TURN_IMAGE_MIMES } from "../../shared/media-assets.ts";
import { binaryFileType, XMIND_MIME } from "../../shared/attachment-types.ts";
export type PasteAttachment = {
  kind: "paste";
  name?: string;
  id: string;
  text: string;
  size: number;
  lines: number;
};

export type FileAttachment = {
  kind: "file";
  id: string;
  path: string;
  name: string;
  uploaded?: true;
  size: number;
};

export type ImageAttachment = {
  kind: "image";
  id: string;
  path: string;
  name: string;
  uploaded?: true;
  size: number;
  mime: string;
};

export type Attachment = PasteAttachment | FileAttachment | ImageAttachment;

export function isAttachment(value: unknown): value is Attachment {
  if (!value || typeof value !== "object") return false;
  const attachment = value as Record<string, unknown>;
  if (attachment.uploaded !== undefined && attachment.uploaded !== true) return false;
  if (typeof attachment.id !== "string" || !validSize(attachment.size)) return false;
  if (attachment.kind === "paste") {
    return (
      typeof attachment.text === "string" &&
      (attachment.name === undefined || typeof attachment.name === "string") &&
      typeof attachment.lines === "number" &&
      Number.isInteger(attachment.lines) &&
      attachment.lines >= 1
    );
  }
  if (attachment.kind === "file") {
    return (
      typeof attachment.path === "string" &&
      attachment.path.length > 0 &&
      typeof attachment.name === "string"
    );
  }
  if (attachment.kind === "image") {
    return (
      typeof attachment.path === "string" &&
      attachment.path.length > 0 &&
      typeof attachment.name === "string" &&
      typeof attachment.mime === "string" &&
      attachment.mime.startsWith("image/")
    );
  }
  return false;
}

function validSize(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Past this, a paste stops reading as typing and becomes an attachment.
 * Long-but-narrow (a stack trace, a log) counts by line, not just chars. */
export const PASTE_CHARS = 900;
export const PASTE_LINES = 12;

export function isLongPaste(text: string): boolean {
  return text.length >= PASTE_CHARS || countLines(text) >= PASTE_LINES;
}

export function countLines(text: string): number {
  return text.split("\n").length;
}

function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `a${Math.random().toString(36).slice(2)}`;
}

export function fileAttachment(name: string, path: string, size: number): FileAttachment {
  return { kind: "file", id: newId(), path, name, size };
}

/** The most any chat upload of a picture may be (shared IMAGE_UPLOAD_MAX_BYTES),
 * checked before the file is read so an oversized paste is refused before the
 * upload starts. The server may answer with a lower limit for the
 * conversation's engine, and its sentence names that number. */
export const IMAGE_MAX_BYTES = IMAGE_UPLOAD_MAX_BYTES;

/** The sentence for a picture over `limit`: its own size and the real limit. */
export function imageTooLargeLine(name: string, size: number, limit: number): string {
  return `${name || "That image"} is ${formatSize(size)}. Images can be up to ${formatSize(limit)}.`;
}

/** A picture a turn can show the bot (PNG, JPEG, WebP). A GIF is attached as
 * a file instead: no turn inlines it, and as a picture it reached the bot as
 * nothing at all, or, on Fuigo, failed the whole send with "Reattach". */
export function isTurnImageFile(file: { type: string }): boolean {
  return (TURN_IMAGE_MIMES as readonly string[]).includes(file.type.split(";")[0]!.trim().toLowerCase());
}

export function isImageFile(file: { type: string; size: number }): boolean {
  return (
    file.type.startsWith("image/") &&
    ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.type.split(";")[0]!.trim().toLowerCase())
  );
}

/** Read one clipboard representation, not both: Chromium may expose the
 * same image in items and files, or only in items for a native macOS paste. */
type ClipboardData = {
  items: ArrayLike<{ kind: string; type: string; getAsFile(): File | null }>;
  files: ArrayLike<File>;
};

export function clipboardImageFiles(data: ClipboardData): File[] {
  const images = Array.from(data.items).flatMap((item) => {
    if (item.kind !== "file" || !item.type.startsWith("image/")) return [];
    try {
      const file = item.getAsFile();
      return file && isImageFile(file) ? [file] : [];
    } catch {
      return [];
    }
  });
  return images.length ? images : Array.from(data.files).filter(isImageFile);
}

/** Include unsupported/unreadable images so the composer can explain a
 * refusal instead of silently treating the paste as empty text. */
export function clipboardHasImages(data: ClipboardData): boolean {
  return Array.from(data.items).some((item) => item.kind === "file" && item.type.startsWith("image/")) ||
    Array.from(data.files).some((file) => file.type.startsWith("image/"));
}

/** Persist a pasted image server-side and return the attachment chip data.
 * The server writes ~/.murage/attachments/<uuid>.<ext> and answers
 * with the path; the prompt references that path so every CLI can open it. */
export async function imageAttachmentFromFile(file: File, threadId?: string, surfaceHeaders: Record<string, string> = {}): Promise<ImageAttachment | null> {
  if (!isImageFile(file)) return null;
  if (file.size > IMAGE_MAX_BYTES) throw Object.assign(new Error(imageTooLargeLine(file.name, file.size, IMAGE_MAX_BYTES)), { status: 413 });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const headers: Record<string, string> = { ...surfaceHeaders, "content-type": file.type };
  const response = await fetch(`/api/attachments${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ""}`, {
    method: "POST",
    headers,
    body: bytes,
    redirect: "error",
  });
  if (!response.ok) {
    const detail = (await response.json().catch(() => ({ error: response.statusText }))) as { error?: string };
    throw Object.assign(new Error(detail.error ?? "upload failed"), { status: response.status });
  }
  const saved = (await response.json()) as { path: string; mime: string; bytes: number };
  return { kind: "image", id: newId(), path: saved.path, uploaded: true, name: file.name ? await displayName(file.name) : "pasted image", size: saved.bytes, mime: saved.mime };
}

export function pasteAttachment(text: string): PasteAttachment {
  const id = newId();
  // measured once, here: a chip re-renders on every keystroke in the
  // composer, and encoding half a megabyte each time would be felt
  return { kind: "paste", id, text, size: byteLength(text), lines: countLines(text) };
}

/** Move a pasted attachment into the editable composer draft without
 * running the text back through the paste threshold. */
export function appendPastedText(text: string, pasted: string): string {
  if (!text) return pasted;
  return `${text}${text.endsWith("\n") ? "" : "\n\n"}${pasted}`;
}

export const INLINE_DROP_LIMIT = 512 * 1024;

export type DroppedFile = Pick<File, "name" | "size" | "type" | "text"> & { arrayBuffer?: () => Promise<ArrayBuffer> };
export type FileUploadError = "readFailed" | "tooLarge" | "invalidMindMap" | "busy" | "attachFailed";
export type FileUploadErrorLine = (code: FileUploadError, limit: number) => string;
const fileUploadErrorLine: FileUploadErrorLine = (code, limit) => ({
  readFailed: "That file could not be read. Choose it again.",
  tooLarge: `That file is too large. Files of this type can be up to ${formatSize(limit)}.`,
  invalidMindMap: "That mind map could not be read. Use a smaller XMind file or export it as Markdown.",
  busy: "Murage is still reading other mind maps. Try this one again in a moment.",
  attachFailed: "That file could not be attached. Try again.",
})[code];

/** Archives arrive unchanged. XMind uploads return the server's bounded
 * Markdown conversion, including its new name, path and byte count. */
export async function binaryAttachmentFromFile(file: DroppedFile, line: FileUploadErrorLine, surfaceHeaders: Record<string, string>): Promise<FileAttachment> {
  const type = binaryFileType(file.name);
  if (!type || !file.arrayBuffer) throw new Error(line("readFailed", 0));
  const limit = type.mime === XMIND_MIME ? 8 * 1024 * 1024 : 25 * 1024 * 1024;
  if (file.size > limit) throw new Error(line("tooLarge", limit));
  let body: ArrayBuffer;
  try { body = await file.arrayBuffer(); }
  catch { throw new Error(line("readFailed", limit)); }
  let response: Response;
  try {
    response = await fetch(`/api/files?name=${encodeURIComponent(file.name)}`, {
      method: "POST", headers: { ...surfaceHeaders, "content-type": type.mime }, body, redirect: "error",
    });
  } catch { throw new Error(line("attachFailed", limit)); }
  if (!response.ok) {
    const detail = await response.json().catch(() => ({})) as { error?: string };
    // Only fixed disk sentences or our own localized copy reach the notice.
    // Never echo an arbitrary response or the untrusted local filename.
    const code = response.status === 413 ? "tooLarge" : response.status === 503 ? "busy" : response.status === 400 && type.mime === XMIND_MIME ? "invalidMindMap" : "attachFailed";
    throw new Error(isDiskSpaceMessage(detail.error) ? detail.error : line(code, limit));
  }
  let saved: { path: string; name: string; bytes: number };
  try {
    saved = await response.json() as typeof saved;
    if (typeof saved.path !== "string" || typeof saved.name !== "string" || !Number.isSafeInteger(saved.bytes) || saved.bytes < 0) throw new Error();
  } catch { throw new Error(line("attachFailed", limit)); }
  return { ...fileAttachment(saved.name, saved.path, saved.bytes), uploaded: true };
}

// Uploaded archives already have a masked name from the server. Images and inline files have only the browser name.
async function displayName(name: string): Promise<string> {
  const { redactSecretsInText } = await import("../../shared/redact.ts");
  return transcriptFileName(redactSecretsInText(name));
}

/** Turn a browser drop into composer attachments. Electron-backed files
 * keep their disk path; small pathless text drops keep their contents.
 * Promise.all preserves the user's drop order even when text reads finish
 * in a different order. */
export async function attachmentsFromDroppedFiles<T extends DroppedFile>(
  files: readonly T[],
  getPath: (file: T) => string,
): Promise<{ attachments: Attachment[]; rejectedNames: string[] }> {
  const results = await Promise.all(
    files.map(async (file) => {
      let path = "";
      try {
        path = getPath(file);
      } catch {
        // A browser or older desktop shell has no disk path to expose.
      }
      if (path) return { attachment: fileAttachment(file.name, path, file.size) };
      if (isInlineText(file) && file.size <= INLINE_DROP_LIMIT) {
        try {
          return { attachment: { ...pasteAttachment(await file.text()), name: await displayName(file.name) } };
        } catch {
          // Treat an unreadable browser drag like any other pathless file.
        }
      }
      return { rejectedName: file.name };
    }),
  );

  return {
    attachments: results.flatMap((result) =>
      "attachment" in result && result.attachment ? [result.attachment] : [],
    ),
    rejectedNames: results.flatMap((result) =>
      "rejectedName" in result && result.rejectedName ? [result.rejectedName] : [],
    ),
  };
}

function isInlineText(file: DroppedFile): boolean {
  return file.type.startsWith("text/") || file.type === "application/json";
}

/** What the paste actually weighs — String#length counts UTF-16 units, so
 * it reads a third under on accented text and half under on CJK. */
export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** "12 lines, 3.4 KB" — what the chip says under the preview. */
export function pasteSummary(a: { lines: number; size: number }): string {
  return `${a.lines} lines, ${formatSize(a.size)}`;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** How many attached images are past what one turn carries
 * (TURN_IMAGE_LIMITS.maxCount): the composer says so before sending, and
 * the send still goes ahead with the first ones. Counted like the server
 * counts them, one per distinct path. */
export function imagesOverTurnLimit(attachments: readonly Attachment[], limit: number): number {
  const paths = new Set(attachments.flatMap((attachment) => (attachment.kind === "image" ? [attachment.path] : [])));
  return Math.max(0, paths.size - limit);
}

/** The prompt the bot receives: what was typed, then one block per
 * attachment. Tagged blocks rather than fences — pasted code and markdown
 * carry fences of their own, and nesting them loses the boundary. A local file
 * needs only its path: every driver here is an agent that can open it. */
export function composeMessage(text: string, attachments: Attachment[]): string {
  const parts = [text.trim()];
  attachments.forEach((a, i) => {
    const name = (a.kind === "paste" || a.uploaded) && a.name ? ` name="${escapeAttribute(a.name)}"` : "";
    if (a.kind === "paste") {
      parts.push(`<pasted-text index="${i + 1}"${name}>\n${a.text}\n</pasted-text>`);
    } else {
      parts.push(`<attached-${a.kind} path="${escapeAttribute(a.path)}"${name} />`);
    }
  });
  return parts.filter(Boolean).join("\n\n");
}

/** File paths are untrusted prompt content. Keep them inside the quoted
 * attribute even when a filename contains XML characters or line breaks. */
export function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\t", "&#9;")
    .replaceAll("\r", "&#13;")
    .replaceAll("\n", "&#10;");
}

export type TranscriptFileAttachment = {
  path: string;
  name: string;
};

export type TranscriptAttachments = {
  display: string;
  images: string[];
  imageNames?: string[];
  pastedFiles?: string[];
  files: TranscriptFileAttachment[];
};

/** Decode only entities emitted by escapeAttribute. A second encoded pass
 * stays encoded, rather than turning attacker-controlled text into markup. */
function decodeAttachmentAttribute(value: string): string {
  return value.replace(/&(quot|lt|gt|amp);|&#(9|10|13);/g, (entity, named: string | undefined, numeric: string | undefined) => {
    if (numeric === "9") return "\t";
    if (numeric === "10") return "\n";
    if (numeric === "13") return "\r";
    if (named === "quot") return '"';
    if (named === "lt") return "<";
    if (named === "gt") return ">";
    if (named === "amp") return "&";
    return entity;
  });
}

/** Keep transcript-provided names compact and visually honest. File chips
 * are deliberately not links, but control and bidi characters can still
 * make an untrusted name misleading. */
function transcriptFileName(path: string, suppliedName?: string): string {
  const decoded = suppliedName ? decodeAttachmentAttribute(suppliedName) : attachmentBasename(path);
  const clean = (value: string) => Array.from(value, (character) => {
    const code = character.codePointAt(0) ?? 0;
    const control = code <= 31 || (code >= 127 && code <= 159);
    const bidiControl = (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
    return control || bidiControl ? " " : character;
  }).join("").replace(/\s+/g, " ").trim();
  const safe = clean(attachmentBasename(decoded));
  const fallback = clean(attachmentBasename(path));
  return Array.from(safe || fallback || "Attached file").slice(0, 180).join("");
}

/** The exact wrapper lines composeMessage writes around a pasted block. The
 * bot needs them to tell pasted from typed text; a person reading their own
 * message does not. Anything else on the line keeps the tag visible. */
const PASTED_TEXT_OPEN = /^ {0,3}<pasted-text(?:[\t ]+index="\d+")?(?:[\t ]+name="([^"\r\n]+)")?[\t ]*>[\t ]*$/i;
const PASTED_TEXT_CLOSE = /^[\t ]*<\/pasted-text>[\t ]*$/i;
const CODE_FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** Drop the `<pasted-text>` wrapper lines and keep what was pasted (upstream
 * #1840). A block ends at the first line naming the closing tag, as the bot
 * reads it; that line is dropped only when it is exactly the closing tag. A
 * wrapper inside typed fenced code stays, since it was typed. */
function hidePastedTextWrappers(text: string, names: string[]): string {
  const kept: string[] = [];
  let fence: string | null = null;
  let inPaste = false;
  for (const line of text.split("\n")) {
    const bare = line.replace(/\r$/, "");
    if (inPaste) {
      if (bare.toLowerCase().includes("</pasted-text>")) {
        inPaste = false;
        if (PASTED_TEXT_CLOSE.test(bare)) continue;
      }
      kept.push(line);
      continue;
    }
    const marker = CODE_FENCE.exec(bare)?.[1];
    if (fence) {
      // A closing fence is the same character, at least as long, and nothing after it.
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && /^[\t ]*$/.test(bare.trimStart().slice(marker.length))) fence = null;
    } else if (marker) {
      fence = marker;
    } else {
      const open = PASTED_TEXT_OPEN.exec(bare);
      if (!open) { kept.push(line); continue; }
      if (open[1]) {
        const name = transcriptFileName("", open[1]);
        names.push(name);
        kept.push(name);
      }
      inPaste = true;
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

/** One `<attached-image|file>` tag on a line of its own: the only form a
 * transcript, a turn's image collection or a left-out removal treats as one. */
const ATTACHMENT_TAG = /^[\t ]*<attached-(image|file)\b((?:[\t ]+[A-Za-z_:][\w:.-]*="[^"\r\n]*")*)[\t ]*\/>[\t ]*(?:\r?\n)?/gm;

/** The text with every line that is an attachment tag taken out, by the same rule that reads one back. For words another party wrote
 * (a phone share's note or text, an ask): only the server's own tags may name a file. */
export function withoutAttachmentTagLines(text: string): string {
  // Callers trim the result, so any whitespace (no-break and other Unicode spaces, \v, \f,
  // U+FEFF) can end up in front of a tag. On each line take off every tag that only
  // whitespace precedes, then the whitespace after it; a line left blank goes. Lines
  // with no leading tag keep their indentation.
  const kept: string[] = [];
  for (const line of text.split(/\r\n|\n|\r|\u2028|\u2029/)) {
    let rest = line;
    while (LEADING_ATTACHMENT_TAG.test(rest)) rest = rest.replace(LEADING_ATTACHMENT_TAG, "").replace(/^\s+/, "");
    if (rest === line || rest !== "") kept.push(rest);
  }
  return kept.join("\n");
}

const LEADING_ATTACHMENT_TAG = /^\s*<attached-(?:image|file)\b(?:[\t ]+[A-Za-z_:][\w:.-]*="[^"\r\n]*")*[\t ]*\/>/;

/** The decoded path of one tag's attributes, or undefined when it has none. */
function attachmentTagPath(rawAttributes: string): string | undefined {
  for (const attribute of rawAttributes.matchAll(/\s+([A-Za-z_:][\w:.-]*)="([^"]*)"/g)) {
    if (attribute[1] === "path") return decodeAttachmentAttribute(attribute[2]!) || undefined;
  }
  return undefined;
}

/** Only real transcript attachments name a file that Forget must keep intact. */
export function attachmentTagSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const tag of text.matchAll(ATTACHMENT_TAG)) {
    if (attachmentTagPath(tag[2]!)) spans.push([tag.index! + tag[0].indexOf("<"), tag.index! + tag[0].lastIndexOf(">") + 1]);
  }
  return spans;
}

/** The text with every `<attached-image>` tag naming one of `paths` taken out,
 * parsed exactly as splitTranscriptAttachments parses it: an image a turn
 * left out is not named to the bot at all (0.1.61). */
export function withoutImageTags(text: string, paths: Iterable<string>): string {
  const drop = new Set(paths);
  if (!drop.size) return text;
  return text.replace(ATTACHMENT_TAG, (match, kind: "image" | "file", rawAttributes: string) => {
    if (kind !== "image") return match;
    const path = attachmentTagPath(rawAttributes);
    return path !== undefined && drop.has(path) ? "" : match;
  });
}

/** Split a stored user message into its display text and attachments for
 * transcript rendering. Prompt-only tags never show in the bubble; a bubble
 * also asks to hide the pasted-text wrapper. Server callers leave it. */
export function splitTranscriptAttachments(
  text: string,
  options: { hidePasteWrappers?: boolean } = {},
): TranscriptAttachments {
  const images: string[] = [], imageNames: string[] = [], pastedFiles: string[] = [];
  const files: TranscriptFileAttachment[] = [];
  const display = text.replace(
    ATTACHMENT_TAG,
    (match, kind: "image" | "file", rawAttributes: string) => {
      const attributes = new Map<string, string>();
      for (const attribute of rawAttributes.matchAll(/\s+([A-Za-z_:][\w:.-]*)="([^"]*)"/g)) {
        if (!attributes.has(attribute[1]!)) attributes.set(attribute[1]!, attribute[2]!);
      }
      const rawPath = attributes.get("path");
      if (rawPath === undefined) return match;
      const path = decodeAttachmentAttribute(rawPath);
      if (!path) return match;
      const name = transcriptFileName(path, attributes.get("name"));
      if (kind === "image") { images.push(path); imageNames.push(name); }
      else files.push({ path, name });
      return "";
    },
  );
  const shown = options.hidePasteWrappers ? hidePastedTextWrappers(display, pastedFiles) : display;
  return { display: shown.trim(), images, files, ...(images.length && options.hidePasteWrappers ? { imageNames } : {}), ...(pastedFiles.length ? { pastedFiles } : {}) };
}

/** Kept for callers outside the desktop bundle that used the old helper. */
export function splitAttachedImages(text: string): { display: string; images: string[] } {
  const { display, images } = splitTranscriptAttachments(text);
  return { display, images };
}

/** The bare filename a saved attachment path ends in — what the serving
 * route expects. Works for POSIX and Windows separators. */
export function attachmentBasename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

/** The renderer never loads a transcript-provided URL directly. Only names
 * the attachment server itself can have generated become same-origin image
 * URLs; malformed and executable-image paths render nothing, while a string
 * that looks remote can at most resolve to a local generated filename. */
export function attachmentImageUrl(path: string): string | null {
  const name = attachmentBasename(path);
  if (!/^[A-Za-z0-9-]+\.(png|jpg|gif|webp)$/.test(name)) return null;
  return `/api/attachments/${encodeURIComponent(name)}`;
}

/** U-28's initial player container set. This table is a *hint* and nothing
 * more: it decides only whether a path is worth asking the media resolver
 * about (F5-T1). The server names the real type from the file's bytes and
 * the browser decides whether it can actually decode them, so a renamed
 * executable or a container whose codec this platform lacks still ends up as
 * a truthful "cannot be played here" rather than a player. */
const MEDIA_EXTENSION_HINTS: Readonly<Record<string, MediaHint>> = {
  wav: { kind: "audio", mime: "audio/wav" },
  mp3: { kind: "audio", mime: "audio/mpeg" },
  ogg: { kind: "audio", mime: "audio/ogg" },
  oga: { kind: "audio", mime: "audio/ogg" },
  m4a: { kind: "audio", mime: "audio/mp4" },
  mp4: { kind: "video", mime: "video/mp4" },
  webm: { kind: "video", mime: "video/webm" },
};

export interface MediaHint {
  kind: "audio" | "video";
  /** The container's usual mime. Never sent anywhere as a claim about bytes. */
  mime: string;
}

/** The playable-media hint for a transcript path or file link, or null when
 * the name is not one of the containers 0.1.52 offers a player for. A leading
 * dot is a hidden file, not an extension. */
export function mediaHintForPath(path: string): MediaHint | null {
  const name = attachmentBasename(path);
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return null;
  return MEDIA_EXTENSION_HINTS[name.slice(dot + 1).toLowerCase()] ?? null;
}

/** What this computer calls the program that shows its files. */
export function fileManagerName(): string {
  const platform = (globalThis as { muragebox?: { platform?: string } }).muragebox?.platform ?? globalThis.navigator?.platform ?? "";
  return platform === "darwin" || /^mac/i.test(platform) ? "Finder" : /^win/i.test(platform) ? "File Explorer" : "your file manager";
}

/** One intake path for files arriving by drop OR by the composer's attach
 * button, so a picked file and a dropped one can never behave differently.
 * The image uploader is injected: the caller owns the network, this owns
 * the ordering and the sentence the user reads when something is refused. */
export async function intakeFiles<T extends DroppedFile & { type: string }>(
  _files: readonly T[],
  _opts: {
    allowImages: boolean;
    getPath: (file: T) => string;
    uploadImage: (file: T) => Promise<Attachment | null>;
    queueAudio?: (file: T) => void;
    fileError?: FileUploadErrorLine;
    uploadFile?: (file: T, line: FileUploadErrorLine) => Promise<FileAttachment>;
  },
): Promise<{ attachments: Attachment[]; notice: string | null }> {
  const files = [..._files];
  const { allowImages, getPath, uploadImage } = _opts;
  const attachments: Attachment[] = [];
  const rejectedNames: string[] = [];
  const refusedImageNames: string[] = [];
  const imageErrors: string[] = [];
  const uploadFailures: { name: string; message: string }[] = [];
  const binaryErrors: string[] = [];
  // Finish each selected file in sequence so the chips retain the order in
  // which the user chose or dropped them.
  for (const file of files) {
    const binary = binaryFileType(file.name);
    let path = "";
    if (binary) { try { path = getPath(file); } catch { /* Browser files have no local path. */ } }
    // A desktop archive already has a usable path. Mind maps always use the
    // converter so every engine receives the same readable outline.
    if (binary && (binary.mime === XMIND_MIME || !path)) {
      const line = _opts.fileError ?? fileUploadErrorLine;
      // The caller owns the network and its proof (composer-file-upload.ts).
      // No uploader means no upload: a bare request is refused by the harness.
      try {
        if (!_opts.uploadFile) throw new Error(line("attachFailed", 0));
        attachments.push(await _opts.uploadFile(file, line));
      }
      catch (error) { binaryErrors.push(error instanceof Error ? error.message : line("attachFailed", 0)); }
      continue;
    }
    if (isAudioCandidate(file)) {
      try {
        audioTranscriptionMime(file);
        if (!_opts.queueAudio) throw new Error("Choose this audio in the composer to review transcription before uploading.");
        _opts.queueAudio(file);
      } catch (error) { imageErrors.push(`${file.name}: ${error instanceof Error ? error.message : "Could not queue audio"}`); }
      continue;
    }
    if (isImageFile(file) && isTurnImageFile(file)) {
      // Refused out loud. Falling through to the path attachment turned a
      // dropped picture into an <attached-file path> the responder cannot
      // look at, with nothing on screen to say the image had been dropped —
      // while the SAME refusal on paste says so plainly. One behaviour.
      if (!allowImages) {
        refusedImageNames.push(file.name);
        continue;
      }
      try {
        const attachment = await uploadImage(file);
        if (attachment) attachments.push(attachment);
      } catch (err) {
        uploadFailures.push({ name: file.name, message: err instanceof Error ? err.message : "upload failed" });
      }
      continue;
    }
    const result = await attachmentsFromDroppedFiles([file], getPath);
    attachments.push(...result.attachments);
    rejectedNames.push(...result.rejectedNames);
  }
  const pathless = rejectedNames.length
    ? `${rejectedNames.join(", ")}; that file has no path on disk. Save it first, then attach it from ${fileManagerName()}.`
    : null;
  const refused = refusedImageNames.length
    ? `${refusedImageNames.join(", ")} was not attached: the selected responder cannot receive images. Choose an image-capable responder.`
    : null;
  // Uploads refused for one reason (a full disk refuses every one of them)
  // share one line instead of repeating the reason per file.
  const failed = [imageErrors.length ? imageErrors.join("; ") : null, batchRefusalLine(uploadFailures)].filter(Boolean).join(" ") || null;
  return {
    attachments,
    notice: [refused, pathless, failed, ...new Set(binaryErrors)].filter(Boolean).join(" ") || null,
  };
}

/** Whether a bot on `instanceId` may be sent image attachments.
 *
 *  The engine list arrives on its own request after the chat is already
 *  usable, and with several engines installed that request takes seconds.
 *  An empty list therefore means "not asked yet", exactly as App.tsx reads it
 *  for the no-engines screen — never "this engine cannot take images". Before
 *  this rule the composer refused every image sent in that window with "The
 *  selected responder does not support image attachments", even to Claude,
 *  and a "Use as reference" chip (an image the moment it is added) hit it on
 *  every quick use after a reload. Once the list has loaded, an engine that
 *  is missing from it or does not report image support is refused as before. */
export function engineAcceptsImages(
  instances: ReadonlyArray<{ instanceId: string; capabilities?: { images?: boolean } }>,
  instanceId: string | undefined,
): boolean {
  if (!instanceId) return false;
  if (instances.length === 0) return true;
  return instances.find((instance) => instance.instanceId === instanceId)?.capabilities?.images === true;
}

/**
 * Whether the composer may pull keyboard focus back into its draft after the
 * file picker closes (upstream #1599, c0318927). The dialog leaves focus on
 * the attach button, so the writer had to click the draft again before
 * typing on. The draft was their place when focus is still there, has
 * fallen to the page, or sits on a control inside the composer such as that
 * button. Focus the writer moved elsewhere, into a dialog or the sidebar, is
 * left alone.
 */
export function composerShouldRefocus(active: FocusNode | null, input: ComposerInputNode): boolean {
  if (!active || active === input) return true;
  const root = input.ownerDocument;
  if (active === root.body || active === root.documentElement) return true;
  return Boolean(input.closest("[data-composer]")?.contains(active));
}

/**
 * Whether a freshly opened thread's composer should take keyboard focus
 * (upstream #1872). Opening a thread from the sidebar leaves focus on the row
 * or the New thread button, so the composer takes it from any plain control.
 * It never takes it from another text field (the sidebar search, a rename) or
 * from an open dialog, menu or list, where the person is typing or deciding
 * something else.
 */
export function composerTakesFocusOnOpen(active: OpenFocusNode | null, input: ComposerInputNode): boolean {
  if (composerShouldRefocus(active, input)) return true;
  if (!active) return true;
  const tag = active.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || active.isContentEditable) return false;
  // A menu or list the person just opened (the You menu on their name, a
  // picker) keeps focus too: a thread that finishes loading a moment later
  // must not pull the caret away and fold the menu shut under the pointer.
  if (active.closest?.("[role=menu], [role=listbox], [aria-haspopup][aria-expanded=true]")) return false;
  // A chat that opens at a question for the owner put the focus on its card.
  return !active.closest?.("[role=dialog], [role=alertdialog], [aria-modal=true], [data-question-state=open]");
}

/**
 * Whether a change of reply target should put the caret in the composer.
 * Choosing a message to reply to means the next thing is typing the reply, so
 * a newly chosen target takes focus (upstream #1932). Clearing the reply, or
 * the same target arriving again as the draft re-renders, does not.
 */
export function replyTargetTakesFocus(previousId: string | null | undefined, nextId: string | null | undefined): boolean {
  return Boolean(nextId) && nextId !== previousId;
}

// This file is also compiled for the server, which has no DOM types; the rule
// only needs these members of the real elements.
type FocusNode = object;
interface OpenFocusNode {
  tagName?: string;
  isContentEditable?: boolean;
  closest?(selector: string): object | null;
}
interface ComposerInputNode {
  ownerDocument: { body: FocusNode | null; documentElement: FocusNode | null };
  closest(selector: string): { contains(node: FocusNode | null): boolean } | null;
}

/** Whether an attachment notice is about the disk itself. The notice then
 * offers "Manage storage", which opens Settings on the Storage page. */
export function noticeOffersStorage(notice: string | null | undefined): boolean {
  return isDiskSpaceMessage(notice);
}
