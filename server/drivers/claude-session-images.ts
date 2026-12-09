// A resumed Claude session replays every image it ever held. Anthropic's own service takes that; a custom
// Anthropic-compatible endpoint refuses a request holding more than 20 images when any side is over 2000 px
// ("more than 20 images"), which a long chat reaches after two or three turns of ten. Before such a resume the
// session file's images are shrunk to the 2000 px edge (turn-images.ts already does this for each new image).
// The first rewrite keeps the file as it was beside it (`.pre-shrink`); Anthropic's own service is left alone.
import { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeProjectKey, SESSION_BACKUP_SUFFIX, SESSION_TEMP_SUFFIX } from "../engine-keys.ts";
import type { Shrink } from "../turn-images.ts";

export const SESSION_IMAGE_MAX_EDGE = 2000;
export { SESSION_BACKUP_SUFFIX };

/** A base URL that is not Anthropic's own service: only a custom endpoint enforces the 2000 px rule on a long request. */
export function isCustomAnthropicEndpoint(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try { return new URL(baseUrl).hostname !== "api.anthropic.com"; } catch { return false; }
}

/** Claude Code files a session under `<config dir>/projects/<folder with every non-alphanumeric character as "-">/<id>.jsonl`. */
export function claudeSessionFile(configDir: string, cwd: string, sessionId: string): string {
  return join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`);
}

/** Every place the session may be: the exact key, or, for a folder path over 200 characters (Claude cuts the key and adds a
 *  hash this cannot recompute), each project folder that starts with the cut key and holds the session id's file. */
export function claudeSessionFiles(configDir: string, cwd: string, sessionId: string): string[] {
  const key = claudeProjectKey(cwd);
  if ("exact" in key) return [claudeSessionFile(configDir, cwd, sessionId)];
  const projects = join(configDir, "projects");
  let names: string[];
  try { names = readdirSync(projects); } catch { return []; }
  return names.filter((name) => name.startsWith(key.prefix)).map((name) => join(projects, name, `${sessionId}.jsonl`));
}

type Block = { type?: string; source?: { type?: string; media_type?: string; data?: string }; content?: unknown };
const imageBlocks = (value: unknown, out: Block[] = []): Block[] => {
  if (Array.isArray(value)) for (const item of value) imageBlocks(item, out);
  else if (value && typeof value === "object") {
    const block = value as Block;
    if (block.type === "image" && block.source?.type === "base64" && typeof block.source.data === "string") out.push(block);
    else if (block.content !== undefined) imageBlocks(block.content, out);
  }
  return out;
};

/** Shrink every image of a session file that is over the edge limit (not only past 20 stored: the next turn adds its own
 *  images to the count the endpoint judges). Returns how many images were made smaller (0 when the file was left as it was). A file that cannot be read or parsed is left untouched. */
export async function shrinkSessionImages(file: string, shrink: Shrink): Promise<number> {
  if (!existsSync(file)) return 0;
  let lines: string[];
  let before: ReturnType<typeof statSync>;
  try { before = statSync(file); lines = readFileSync(file, "utf8").split("\n"); } catch { return 0; }
  const parsed = lines.map((line) => { try { return line.trim() ? JSON.parse(line) : null; } catch { return null; } });
  const touched = new Set<number>();
  let shrunk = 0;
  for (const [index, row] of parsed.entries()) {
    for (const block of imageBlocks(row?.message?.content)) {
      const out = await shrink(Buffer.from(block.source!.data!, "base64"), { maxBytes: Number.MAX_SAFE_INTEGER, maxEdge: SESSION_IMAGE_MAX_EDGE });
      if (!out || out === "fits") continue;
      block.source!.data = out.bytes.toString("base64");
      block.source!.media_type = "image/jpeg";
      touched.add(index);
      shrunk += 1;
    }
  }
  if (shrunk === 0) return 0;
  const backup = `${file}${SESSION_BACKUP_SUFFIX}`;
  if (!existsSync(backup)) { copyFileSync(file, backup); chmodSync(backup, before.mode & 0o777); }
  const next = lines.map((line, index) => touched.has(index) ? JSON.stringify(parsed[index]) : line).join("\n");
  const temporary = `${file}${SESSION_TEMP_SUFFIX}`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, next, { mode: before.mode & 0o777 });
  // The conversion awaited: a session the engine wrote to meanwhile is newer than what was read, so it is left as it is.
  // Checked last, right before the swap, so the window left is the rename itself.
  const now = statSync(file);
  if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) { rmSync(temporary, { force: true }); return 0; }
  renameSync(temporary, file);
  return shrunk;
}
