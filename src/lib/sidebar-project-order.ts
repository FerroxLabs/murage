// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The hand-made order of the projects under one heading (1.0.29). The computer keeps one list of project ids
// (server/sidebar-order.ts). A heading nobody arranged stands as it always did. In an arranged one a project without a
// place of its own, a new one or one that just came from another heading, stands first.
import { mergeSectionOrder } from "../../shared/sidebar-order";

type Row = { id: string; channelProject?: unknown };

/** The rows of a heading with its projects in their order. A channel between them keeps its place. */
export function arrangeProjects<T extends Row>(rows: T[], order: readonly string[] | undefined): T[] {
  const projects = rows.filter((row) => row.channelProject);
  const place = new Map(order?.map((id, index) => [id, index]));
  if (!projects.some((row) => place.has(row.id))) return rows;
  const next = [...projects].sort((a, b) => (place.get(a.id) ?? -1) - (place.get(b.id) ?? -1));
  return rows.map((row) => row.channelProject ? next.shift()! : row);
}

/** The heading's project ids with `id` before `before`, or last when `before` is null. */
export function placeProject(ids: readonly string[], id: string, before: string | null): string[] {
  const rest = ids.filter((other) => other !== id);
  rest.splice(before === null ? rest.length : rest.indexOf(before), 0, id);
  return rest;
}

/** The whole list to keep once a heading reads `ids`: every other heading's projects keep theirs. */
export const keepProjectOrder = (order: readonly string[], ids: readonly string[]): string[] => mergeSectionOrder([...order], [...ids]);
