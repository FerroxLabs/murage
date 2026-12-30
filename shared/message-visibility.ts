// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs

export interface FuigoOmissions {
  questionImagesLeftOut?: true;
  historyLeftOut?: true;
  unansweredMessageLeftOut?: true;
}

/** A host refusal names the destination, never the owner's path. */
export interface MissingFolder { code: "working_folder_missing"; botId: string; name: string; threadId: string }

/** What a step carries when its engine never ran it because the model's answer was cut off, with the file it named (its name, no folders). */
export interface NotRunStep { notRun?: true; notRunFile?: string }

/** Read from an ended ACP tool call; empty for every other step and for a marker value this version does not know. */
export function notRunStep(update: { status?: unknown; _meta?: unknown }, locations: unknown): NotRunStep {
  if (update.status !== "failed" || (update._meta as Record<string, unknown> | null | undefined)?.["fuigo/notRun"] !== "answer_cut") return {};
  const path: unknown = Array.isArray(locations) ? locations[0]?.path : undefined;
  const file = typeof path === "string" ? path.split(/[\\/]/).filter(Boolean).pop()?.slice(0, 200) : undefined;
  return { notRun: true, ...(file ? { notRunFile: file } : {}) };
}
/** The plain sentence for such a step. The renderer's locale catalog mirrors it (toolChip.notRun / notRunFile); this copy serves the task timeline. */
export function notRunSentence(file?: string): string {
  return file ? `This step was cut off and not carried out: ${file}. It changed nothing.` : "A step was cut off and not carried out. It changed nothing.";
}

/** Error activity is a visible system row even when ordinary tool activity is hidden. */
export function isErrorActivity(message: { kind?: string; tool?: { name: string; ok?: boolean } }): boolean {
  return message.kind === "activity" && !!message.tool && (message.tool.ok === false || message.tool.name.startsWith("error:"));
}
