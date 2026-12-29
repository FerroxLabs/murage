// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Whether a model can see a picture, when the connection's own catalog does
// not say. A provider catalog that declares image input (or not) always wins;
// this table fills only the gap, from the bundled models.dev snapshot
// (scripts/build-model-metadata.mjs writes it next to this file).
//
// 0.1.61 (backlog G11): a Flux catalog row for deepseek-v4-pro carried no
// image fact, so Murage sent the picture and the provider answered 400. Every
// listing of that model is text only, so the answer here is a plain "no".
// An id the listings disagree on, or one nobody lists, stays unknown.
import table from "./model-vision.json" with { type: "json" };

const VISION = new Set<string>(table.vision);
// table.textOnly counts silent listings. Only the exact G11 IDs have a confirmed refusal.
const TEXT_ONLY = new Set(["deepseek-v4-pro", "flux-pinned-deepseek-v4-pro", "deepseek-ai/deepseek-v4-pro", "deepseek-official/deepseek-v4-pro"]);

/** The table's key for an id as an engine or catalog spells it: lower case,
 * without a `provider::` qualifier, a vendor path or a Flux pinned route. */
export function modelVisionKey(id: string): string {
  const bare = id.toLowerCase().split("::").pop()!.split("/").pop()!;
  return bare.startsWith("flux-pinned-") ? bare.slice("flux-pinned-".length) : bare;
}

/** Only exact IDs can establish a text-only match. */
export function knownModelVision(id: string | null | undefined): boolean | undefined {
  if (!id) return undefined;
  if (TEXT_ONLY.has(id.toLowerCase())) return false;
  return VISION.has(modelVisionKey(id)) ? true : undefined;
}

/** Only an explicit catalog fact overrides the known model. */
export function turnModelVision(row: { capabilities: { vision?: boolean } } | undefined, modelId: string | null | undefined): boolean | undefined {
  return row?.capabilities.vision ?? knownModelVision(modelId);
}

/** Only edit the outgoing copy, never the chat, attachments or tool result on disk. */
export function omitPictures(item: Record<string, unknown>, format: "mcp" | "chat" | "responses"): number {
  const field = format === "responses" && item.type === "function_call_output" ? "output" : "content";
  const parts = item[field];
  if (!Array.isArray(parts)) return 0;
  const type = format === "mcp" ? "image" : format === "chat" ? "image_url" : "input_image";
  const kept = parts.filter(part => part?.type !== type);
  const count = parts.length - kept.length;
  if (count) item[field] = [...kept, { type: format === "responses" ? "input_text" : "text", text: "This model cannot see pictures." }];
  return count;
}
