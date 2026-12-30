import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.28: what a Codex command printed goes to its step's detail (step-detail.ts) and on no event: an event goes on to every open window,
// the replay and the event log.
import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { detailOfCall, withResult } from "../step-detail-fields.ts";
import { runStepDetails } from "../step-detail.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import type { StepDetail } from "../../shared/step-detail.ts";
import { CodexDriver } from "./codex.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-codex-app-server.ts");

it("a finished Codex command hands its command and its output to the step's detail, and no event has the output", async () => {
  chmodSync(FAKE_CLI, 0o755);
  process.env.FAKE_CODEX_OUTPUT = "two files";
  const dir = mkdtempSync(join(tmpdir(), "codex-step-output-"));
  const store = runStepDetails(dir);
  const instance = await CodexDriver.create({ instanceId: "codex-output", displayName: "Codex Test", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
  const recorder = recordEvents(instance.adapter);
  try {
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-output", text: "list the files" });
    await recorder.until((event) => event.type === "turn.completed");
    const tools = recorder.events.filter((event) => (event.type === "item.started" || event.type === "item.completed") && event.itemType === "tool" && event.itemId === "i1") as any[];
    expect(tools.map((event) => event.type)).toEqual(["item.started", "item.completed"]);
    expect(tools[1].result).toEqual({ exitCode: 0 });
    expect(JSON.stringify(recorder.events)).not.toContain("two files");
    let whole: StepDetail | undefined;
    store.start(tools[0], "row", detailOfCall);
    store.finish(tools[1], "row", (detail, result) => { whole = withResult(detail, result); return undefined; });
    expect(whole).toEqual({ kind: "command", tool: "shell", request: [{ label: "command", commandString: true, value: { text: tools[0].input.command } }, ...(tools[0].input.cwd ? [{ label: "folder", value: { text: tools[0].input.cwd } }] : [])], result: { text: "two files" } });
  } finally { delete process.env.FAKE_CODEX_OUTPUT; recorder.stop(); await instance.dispose(); await removeTempDir(dir); }
});
