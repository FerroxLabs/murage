// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { isTableText, parseTable } from "./table-text";

describe("a spreadsheet's text as rows", () => {
  it("keeps every cell as it is written, quotes, line ends and signs inside a cell too", () => {
    const table = parseTable("a.csv", '\uFEFFItem,Note\r\n"Banner, blue","says ""hi""\nthere"\r\n007,\r\n')!;
    expect(table.head).toEqual(["Item", "Note"]);
    expect(table.rows).toEqual([["Banner, blue", 'says "hi"\nthere'], ["007", ""]]);
  });
  it("finds the sign that parts the cells; a .tsv is always parted by tabs", () => {
    expect(parseTable("a.csv", "a;b;c\n1,5;2;3")!.rows).toEqual([["1,5", "2", "3"]]);
    expect(parseTable("a.tsv", "a,b\tc\n1\t2")!.head).toEqual(["a,b", "c"]);
  });
  it("only a column of numbers alone lines up as numbers", () => {
    expect(parseTable("a.csv", "n,mixed,none,money\n48.00,1,,$5\n-3,x,,€1.920,00\n".replace("€1.920,00", '"€1.920,00"'))!.numeric).toEqual([true, false, false, true]);
  });
  it("short rows are filled, no row is dropped", () => {
    expect(parseTable("a.csv", "a,b,c\n1\n1,2,3,4")!.rows).toEqual([["1", "", "", ""], ["1", "2", "3", "4"]]);
  });
  it("what is not a table stays text: one column, an open quote, nothing at all", () => {
    expect(parseTable("a.csv", "just\nlines")).toBeNull();
    expect(parseTable("a.csv", 'a,b\n"open,1\n2,3')).toBeNull();
    expect(parseTable("a.csv", "")).toBeNull();
  });
  it("only .csv and .tsv", () => { expect(["a.csv", "B.TSV", "a.xlsx", "csv"].map(isTableText)).toEqual([true, true, false, false]); });
});
