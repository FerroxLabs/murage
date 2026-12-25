#!/usr/bin/env node
// Stand-in for the claude program in the guard journey: the repository's own fake CLI, its files beside this script's copy.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
Object.assign(process.env, { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_DUMP: join(here, "dump.json"), FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_PERM_INPUT_FILE: join(here, "input.json"), FAKE_CLAUDE_PERM_RUN_FILE: join(here, "how") });
await import("@FAKE@");
