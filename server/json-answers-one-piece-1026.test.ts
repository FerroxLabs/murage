// H75b design round 3: the phone's 55 s limit on two startup reads is safe only because the server never sends a JSON answer in parts.
// Every JSON answer is one writeHead plus one res.end; a res.write may only serve something else (audio, event streams, NDJSON).
// This pin fails if a res.write( in server/ is reached from a JSON content type.
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const SERVER = fileURLToPath(new URL(".", import.meta.url));
const WINDOW = 60;
// Writers that sit near a JSON content type but are not an api() read answer. A new file here needs the same review as a new listed read.
const NOT_AN_API_READ: Record<string, string> = {
  "thread-export.ts": "a downloaded export file chosen by the person, not a startup read",
  "model-gateway.ts": "the model gateway's passthrough listener, which the app's api() never calls",
  "tts/call-reply-route.ts": "newline-delimited events on their own stream; the JSON above it only answers errors",
  "tts/reply-route.ts": "audio bytes; the JSON above it only answers errors",
  "voice/voice-host-route.ts": "an event stream; the JSON above it only answers errors",
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "testing" ? [] : sources(path);
    return entry.name.endsWith(".ts") && !/\.(test|replay)\.ts$/.test(entry.name) ? [path] : [];
  });
}

it("no res.write( in server/ serves a JSON content type", () => {
  const writes: string[] = [];
  const offenders: string[] = [];
  for (const file of sources(SERVER)) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      if (!/\b(?:res|response)\.write\(/.test(line)) return;
      const where = `${file.slice(SERVER.length).replaceAll(sep, "/")}:${index + 1}`;
      writes.push(where);
      const before = lines.slice(Math.max(0, index - WINDOW), index + 1).join("\n");
      if (/["'`]application\/json\b/i.test(before) && !(where.split(":")[0]! in NOT_AN_API_READ)) offenders.push(where);
    });
  }
  // the scan really looked at the server's writers (the audio stream is one of them)
  expect(writes.some((where) => where.startsWith("index.ts:"))).toBe(true);
  expect(offenders).toEqual([]);
});
