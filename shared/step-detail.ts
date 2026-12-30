// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What one step was asked and what came back (1.0.28, spec/STEPS.md "The row detail"), as the server keeps it and the app draws it.
// The kinds and the fields below are the whole list: server/step-detail-fields.ts fills them and nothing else.
export type StepDetailKind = "read" | "list" | "search" | "webSearch" | "webPage" | "write" | "edit" | "command" | "app";
export type StepDetailLabel = "file" | "folder" | "words" | "page" | "text" | "before" | "after" | "change" | "command" | "app";
/** A text, or its beginning and end with the number of lines between them that were not kept. */
export interface StepText { text: string; left?: number; tail?: string }
export interface StepDetail {
  kind: StepDetailKind;
  purpose?: string;
  /** the tool's own name, shown in Raw only */
  tool?: string;
  /** Only a command received as one string can be copied. Joined arguments are for display. */
  request: Array<{ label: StepDetailLabel; value: StepText; commandString?: true }>;
  result?: StepText;
  /** the result was over the size that is checked, so none of it was kept */
  tooLong?: true;
}

/** Only this projection of a checked detail can appear before the row opens. */
export interface StepLabel {
  action: "purpose" | "cleared" | "program" | "script" | "pipeline" | "read" | "write" | "edit" | "list" | "find"
    | "search" | "searchFile" | "searchFiles" | "install" | "start" | "test" | "build" | "changes" | "history"
    | "download" | "request" | "copy" | "move" | "delete" | "deleteFiles" | "mkdir" | "count";
  text?: string;
  folder?: string;
  n?: number;
  lines?: number;
  hint?: string;
  reviewMessageId?: string;
}
