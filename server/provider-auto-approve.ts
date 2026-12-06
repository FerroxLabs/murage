// Copyright 2026 Milind Soni and OpenMausBot contributors
// SPDX-License-Identifier: Apache-2.0
// Adapted from OpenMausBot 25f03c1, server/auto-approve.ts.
// The turn policy supplies the effective level and grants that survived its checks.
import { isQuestionTool } from "../shared/grant-tool-names.ts";
import type { AutoVerdict } from "./auto-approve.ts";

export function providerAutoVerdict(
  mode: "ask" | "auto" | "full",
  tool: string,
  context?: {
    commandAllowed?: AutoVerdict;
    toolAllowed?: AutoVerdict | null;
    ownFilesRead?: boolean;
  },
): AutoVerdict {
  if (isQuestionTool(tool)) return { approve: null, source: "question-tool" };
  if (mode === "full") return { approve: `auto-approved ${tool} (full access)`, source: "full-access" };
  if (context?.commandAllowed) return context.commandAllowed;
  if (context?.toolAllowed) return context.toolAllowed;
  if (context?.ownFilesRead) return { approve: `auto-approved ${tool} (its own files)`, source: "own-files" };
  if (mode === "auto") return { approve: `auto-approved ${tool}`, source: "auto-mode" };
  return { approve: null, source: "no-grant" };
}
