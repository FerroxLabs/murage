import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeTempDir } from "../testing/cleanup.ts";
import type { Shrink } from "../turn-images.ts";
import { SESSION_BACKUP_SUFFIX, shrinkSessionImages } from "./claude-session-images.ts";

// q1025 U2 / U-F7: shrinkSessionImages is the one function that rewrites a Claude session file; the driver witness in
// claude.test.ts covers the resize and the mode, this covers a session the engine writes to while the images are converted.
describe("shrinkSessionImages", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "murage-session-images-")); });
  afterEach(async () => { await removeTempDir(dir); });
  const row = (n: number) => JSON.stringify({ type: "user", message: { content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from(`image-${n}`).toString("base64") } }] } });
  const session = () => { const file = join(dir, "session.jsonl"); mkdirSync(dir, { recursive: true }); writeFileSync(file, Array.from({ length: 21 }, (_, n) => row(n)).join("\n") + "\n"); return file; };
  const smaller: Shrink = async () => ({ bytes: Buffer.from("small") });

  it("rewrites a session nobody touched meanwhile, keeping the original beside it", async () => {
    const file = session(), original = readFileSync(file, "utf8");
    expect(await shrinkSessionImages(file, smaller)).toBe(21);
    expect(readFileSync(`${file}${SESSION_BACKUP_SUFFIX}`, "utf8")).toBe(original);
    expect(readFileSync(file, "utf8")).toContain(Buffer.from("small").toString("base64"));
  });

  it("shrinks a session of three images too: the turn about to be sent adds its own to the count the endpoint judges", async () => {
    const file = join(dir, "short.jsonl");
    writeFileSync(file, Array.from({ length: 3 }, (_, n) => row(n)).join("\n") + "\n");
    expect(await shrinkSessionImages(file, smaller)).toBe(3);
  });

  it("leaves a session the engine appended to while the images were converted exactly as the engine left it", async () => {
    const file = session();
    const appendsDuringConversion: Shrink = async () => { appendFileSync(file, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "newer turn" }] } })}\n`); return { bytes: Buffer.from("small") }; };
    expect(await shrinkSessionImages(file, appendsDuringConversion)).toBe(0);
    const after = readFileSync(file, "utf8");
    expect(after).toContain("newer turn");
    expect(after).not.toContain(Buffer.from("small").toString("base64"));
    expect(existsSync(`${file}.shrinking`)).toBe(false);
  });
});
