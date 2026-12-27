// q1024-toolgaps L1 (TOOLAUDIT-B :11641): docs/computer-use-integration.md listed a cua-driver "screenshot" tool. cua-driver
// serves no such name ("Unknown tool: screenshot", the RC13 root fact); a list copied from the doc re-seeds it into
// PENDING_GRANT_TOOLS. Every name the doc lists as the driver's tool surface must be one the driver serves.
// DRIVER_TOOLS: the names in the real cua-driver 0.84.1 tools/list.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const DRIVER_TOOLS = new Set(Object.keys(JSON.parse(readFileSync(join(import.meta.dirname, "testing", "cua-tools-0.84.1.json"), "utf8")).tools));

it("every tool the computer-use doc lists as cua-driver's surface is one cua-driver serves", () => {
  const doc = readFileSync(join(import.meta.dirname, "..", "docs", "computer-use-integration.md"), "utf8");
  // the list runs from the colon to the first full stop: "start_session, click, ..., zoom."
  const list = /Driver tool surface \(per `cua-driver list-tools`\):([^.]*)\./.exec(doc)?.[1];
  expect(list, "the doc's driver tool surface list").toBeTruthy();
  const listed = list!.split(",").map(name => name.trim());
  expect(listed.length).toBeGreaterThan(15);
  expect(listed.filter(name => !DRIVER_TOOLS.has(name))).toEqual([]);
});
