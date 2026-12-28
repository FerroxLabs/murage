// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How an opened text file is shown: a spreadsheet as a table, code and other text with line numbers. Text only, nothing in it runs.
import { useMemo, useState, type CSSProperties } from "react";
import { t } from "@/lib/i18n";
import type { TextTable } from "@/lib/table-text";
import { FlButton } from "./parts";

/** Rows drawn at a time. */
export const TABLE_ROWS = 500;
/** Up to here a long line wraps beside its number. A longer file keeps its lines whole and scrolls sideways, so it opens at once. */
export const WRAPPED_LINES = 5_000;

export function TableView({ table }: { table: TextTable }) {
  const [shown, setShown] = useState(TABLE_ROWS);
  const { head, rows, numeric } = table;
  return (
    <>
      <table data-testid="workspace-table-preview" className="fl-table">
        <thead><tr>{head.map((cell, column) => <th key={column} scope="col" data-number={numeric[column] || undefined}>{cell}</th>)}</tr></thead>
        <tbody>{rows.slice(0, shown).map((cells, row) => <tr key={row}>{cells.map((cell, column) => <td key={column} data-number={numeric[column] || undefined}>{cell}</td>)}</tr>)}</tbody>
      </table>
      {rows.length > shown && (
        <p className="fl-rest"><span role="status">{t("workspacePane.tableRows", { shown: shown.toLocaleString(), all: rows.length.toLocaleString() })}</span><FlButton small onClick={() => setShown(value => value + TABLE_ROWS)}>{t("artifactCard.showMore")}</FlButton></p>
      )}
    </>
  );
}

export function LinesView({ content }: { content: string }) {
  const lines = useMemo(() => {
    const parts = content.split("\n");
    if (parts.length > 1 && parts.at(-1) === "") parts.pop(); // the end of the last line is not a line of its own
    return parts;
  }, [content]);
  const ended = content.endsWith("\n") && content !== "\n", width = { "--fl-digits": `${String(lines.length).length}ch` } as CSSProperties;
  if (lines.length > WRAPPED_LINES) return (
    <div className="fl-lines" data-whole="true" style={width}>
      <pre aria-hidden="true" className="fl-numbers">{lines.map((_, index) => index + 1).join("\n")}</pre>
      <pre data-testid="workspace-text-preview" className="fl-code">{content}</pre>
    </div>
  );
  return (
    // The numbers are drawn by the style sheet, so copying the text never takes them along.
    <pre data-testid="workspace-text-preview" className="fl-code fl-lines" style={width}>{lines.map((line, index) => <span key={index}>{`${line}${index < lines.length - 1 || ended ? "\n" : ""}`}</span>)}</pre>
  );
}
