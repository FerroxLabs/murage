export const FILE_DISPLAYS = ["card", "summary", "full"] as const;
export type FileDisplay = typeof FILE_DISPLAYS[number];
export type BotFileDisplay = FileDisplay | "follow";

type FileDisplayPreference = { fileDisplay?: FileDisplay };

export function fileDisplayOf(value: unknown): FileDisplay | undefined {
  return FILE_DISPLAYS.find(level => level === value);
}

export function fileDisplayFor(bot: FileDisplayPreference | undefined, config: FileDisplayPreference | undefined): FileDisplay {
  return bot?.fileDisplay ?? config?.fileDisplay ?? "summary";
}

export const SUMMARY_LINE_LIMIT = 5;
export const SUMMARY_POINT_LIMIT = 120;

export function summaryLines(content: string): { lines: string[]; more: boolean } {
  const lines: string[] = [];
  let more = false;
  for (const [line] of content.matchAll(/[^\n\r\u2028\u2029]+/gu)) {
    if (!line.trim()) continue;
    if (lines.length === SUMMARY_LINE_LIMIT) { more = true; break; }
    let clipped = "";
    let count = 0;
    for (const point of line) {
      if (count === SUMMARY_POINT_LIMIT) { more = true; break; }
      clipped += point;
      count++;
    }
    lines.push(clipped.replace(/\p{Cc}/gu, " "));
  }
  return { lines, more };
}
