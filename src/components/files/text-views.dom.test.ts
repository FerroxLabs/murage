// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F10 (design memory-files-2, picture f-previews): a spreadsheet as a table, code and text with line numbers.
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { parseTable } from "@/lib/table-text";
import { LinesView, TABLE_ROWS, TableView, WRAPPED_LINES } from "./TextViews";

let clean: () => void;
beforeEach(() => { clean = installDOMHarness(); });
afterEach(() => clean());
const text = (view: ParentNode) => view.querySelector('[data-testid="workspace-text-preview"]')!;

describe("a spreadsheet", () => {
  it("names its columns and shows cell text as text, never as markup", async () => {
    const view = mount(createElement(TableView, { table: parseTable("a.csv", "Item,Price\n<img src=x onerror=alert(1)>,48.00")! })).container; await settle();
    expect([...view.querySelectorAll("th")].map(cell => [cell.textContent, cell.scope])).toEqual([["Item", "col"], ["Price", "col"]]);
    expect(view.querySelector("img")).toBeNull();
    expect(view.querySelector("td")!.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(view.querySelectorAll("td")[1]!.hasAttribute("data-number")).toBe(true);
  });
  it("a long one says how many rows are shown and shows the rest on request", async () => {
    const rows = Array.from({ length: TABLE_ROWS + 2 }, (_, index) => `r${index},x`).join("\n");
    const view = mount(createElement(TableView, { table: parseTable("a.csv", `a,b\n${rows}`)! })).container; await settle();
    expect(view.querySelectorAll("tbody tr")).toHaveLength(TABLE_ROWS);
    expect(view.querySelector('[role="status"]')!.textContent).toBe("500 of 502 rows shown");
    await act(async () => { view.querySelector("button")!.click(); }); await settle();
    expect(view.querySelectorAll("tbody tr")).toHaveLength(TABLE_ROWS + 2);
    expect(view.querySelector('[role="status"]')).toBeNull();
  });
});

describe("code and text", () => {
  it("one numbered line per line, and the text itself is exactly the file's, without the numbers", async () => {
    for (const content of ["one\n\nthree\n", "one\ntwo", "\n", ""]) {
      const view = mount(createElement(LinesView, { content })).container; await settle();
      expect(text(view).textContent!.replace(/\n$/, "")).toBe(content.replace(/\n$/, ""));
      expect(text(view).querySelectorAll("span")).toHaveLength(content === "one\n\nthree\n" ? 3 : content === "one\ntwo" ? 2 : 1);
    }
  });
  it("a very long file is one piece of text beside its numbers", async () => {
    const content = "x\n".repeat(WRAPPED_LINES + 1);
    const view = mount(createElement(LinesView, { content })).container; await settle();
    expect(text(view).textContent).toBe(content);
    expect(text(view).querySelector("span")).toBeNull();
    const numbers = view.querySelector(".fl-numbers")!;
    expect(numbers.textContent!.split("\n").at(-1)).toBe(String(WRAPPED_LINES + 1));
    expect(numbers.getAttribute("aria-hidden")).toBe("true");
  });
});
