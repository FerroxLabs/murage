// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// While Japanese, Chinese or Korean is being composed, Enter picks the candidate and Escape drops it: neither key is for
// the form. Every text field that acts on one of them asks the one shared rule (src/lib/composer-enter.ts). This reads
// every component and names the field that forgot. ImeGuard.dom.test.ts presses the keys for real.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const src = fileURLToPath(new URL("..", import.meta.url));
const GUARD = /\b(?:imeComposing|enterSaves|escapeCancels|enterSends)\(/;
/** The bot list is being redrawn on its own branch: New channel (name, first message), New project and a section's name
 *  are still open there. The number may fall, never rise. */
const OPEN: Record<string, number> = { "components/Sidebar.tsx Enter": 4, "components/Sidebar.tsx Escape": 2 };

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? entry.name === "e2e" || entry.name === "testing" ? [] : files(`${dir}/${entry.name}`)
    : entry.name.endsWith(".tsx") && !entry.name.includes(".test.") ? [`${dir}/${entry.name}`] : []);
}

/** The lines in `text` where an <input> or <textarea> acts on `key` without asking the rule first. */
export function unguarded(text: string, key: "Enter" | "Escape"): number[] {
  const file = ts.createSourceFile("field.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const named = new Map<string, ts.Node>();
  const found = new Set<number>();
  const check = (handler: ts.Node) => {
    // `if (imeComposing(event...)) return;` at the top covers everything under it.
    const body = ts.isArrowFunction(handler) || ts.isFunctionDeclaration(handler) ? handler.body : undefined;
    const early = body && ts.isBlock(body)
      ? body.statements.find(line => ts.isIfStatement(line) && GUARD.test(line.expression.getText()) && /^\{?\s*return\b/.test(line.thenStatement.getText()))
      : undefined;
    const walk = (node: ts.Node) => {
      if (ts.isBinaryExpression(node) && /^[!=]==?$/.test(node.operatorToken.getText())
        && /\.key$/.test(node.left.getText()) && ts.isStringLiteral(node.right) && node.right.text === key
        && !(early && early.pos < node.pos)) {
        let whole: ts.Node = node;
        while (ts.isBinaryExpression(whole.parent) || ts.isParenthesizedExpression(whole.parent)) whole = whole.parent;
        if (!GUARD.test(whole.getText())) found.add(file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
      }
      ts.forEachChild(node, walk);
    };
    walk(handler);
  };
  const names = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) named.set(node.name.text, node.initializer);
    if (ts.isFunctionDeclaration(node) && node.name) named.set(node.name.text, node);
    ts.forEachChild(node, names);
  };
  names(file);
  const fields = (node: ts.Node) => {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && /^(?:input|textarea)$/.test(node.tagName.getText())) {
      for (const attribute of node.attributes.properties) {
        if (!ts.isJsxAttribute(attribute) || attribute.name.getText() !== "onKeyDown") continue;
        const value = attribute.initializer && ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression : undefined;
        if (!value) continue;
        const handler = ts.isIdentifier(value) ? named.get(value.text) : value;
        if (handler) check(handler);
      }
    }
    ts.forEachChild(node, fields);
  };
  fields(file);
  return [...found];
}

describe("a key that belongs to the input method", () => {
  it("the reader finds a field that forgot, and only that one", () => {
    const field = (handler: string) => `const f = <input onKeyDown={(e) => { ${handler} }} />;`;
    expect(unguarded(field('if (e.key === "Enter") save();'), "Enter")).toEqual([1]);
    expect(unguarded(field('if (e.key === "Enter" && !e.nativeEvent.isComposing) save();'), "Enter"), "WebKit's late confirm has isComposing false").toEqual([1]);
    expect(unguarded(field('if (e.key === "Enter" && ready && !imeComposing(e.nativeEvent)) save();'), "Enter")).toEqual([]);
    expect(unguarded(field('if (imeComposing(e.nativeEvent)) return; if (e.key === "Enter") save();'), "Enter")).toEqual([]);
    expect(unguarded(field('if (e.key === "Enter") save(); if (imeComposing(e.nativeEvent)) return;'), "Enter")).toEqual([1]);
    expect(unguarded('const onKey = (e) => { if (e.key === "Enter") save(); }; const f = <textarea onKeyDown={onKey} />;', "Enter")).toEqual([1]);
    expect(unguarded('const f = <div onKeyDown={(e) => { if (e.key === "Enter") open(); }} />;', "Enter")).toEqual([]);
  });

  it.each(["Enter", "Escape"] as const)("no text field acts on a composing %s", key => {
    const missing: string[] = [];
    for (const path of files(src.replace(/[\\/]$/, ""))) {
      const name = path.slice(src.length).replaceAll("\\", "/");
      const lines = unguarded(readFileSync(path, "utf8"), key);
      if (lines.length > (OPEN[`${name} ${key}`] ?? 0)) missing.push(`${name}:${lines.join(",")}`);
    }
    expect(missing).toEqual([]);
  });
});
