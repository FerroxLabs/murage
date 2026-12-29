export const CLAUDE_BLOCKS = {
  claudeFolder: "Claude Code only allows this step in its working folders.",
  claudePermission: "Claude Code needs permission for this step.",
  startFolder: "Murage could not check the command’s starting folder.",
};

/** The one line a chip shows. The rest belongs in Technical details. */
export function toolFailureSummary(detail: string, max = 160): string {
  const firstLine = detail.split("\n").map((line) => line.trim()).find(Boolean) ?? detail.trim();
  return firstLine.length > max ? `${firstLine.slice(0, max - 1).trimEnd()}…` : firstLine;
}
