/** The one line a chip shows. The rest belongs in Technical details. */
export function toolFailureSummary(detail: string, max = 160): string {
  const firstLine = detail.split("\n").map((line) => line.trim()).find(Boolean) ?? detail.trim();
  return firstLine.length > max ? `${firstLine.slice(0, max - 1).trimEnd()}…` : firstLine;
}
