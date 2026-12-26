// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

export function ResolvedNeedsRow({ id, line, status, height, today }: {
  id: string;
  line: string;
  status: string;
  height?: number;
  today?: boolean;
}) {
  return (
    <li data-needs-resolved={id} data-today-row={today ? id : undefined}
      style={height === undefined ? undefined : { minHeight: height, ...(today ? { maxHeight: height } : {}) }}
      className="overflow-hidden rounded-xl border border-hairline/30 bg-inset opacity-60">
      <div className="flex min-h-14 flex-wrap items-center gap-3 px-3 py-2">
        <p className="min-w-0 flex-1 basis-48 break-words text-[14px] leading-snug text-ink-secondary">{line}</p>
        <span className="text-[12px] text-ink-secondary">{status}</span>
      </div>
    </li>
  );
}
