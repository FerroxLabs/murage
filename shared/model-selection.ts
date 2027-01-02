// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

type ModelRow = { id: string; selectionId?: string };

/** A catalog name can also name a legacy gateway. Match either spelling for membership only. */
export function matchesModel(row: ModelRow, model: string): boolean {
  return row.id === model || row.selectionId === model;
}

/** New picks use the engine's route. Never rewrite an existing selection. */
export function defaultSelectionId(models: { default?: string; options?: readonly ModelRow[] }): string {
  const name = models.default || models.options?.[0]?.id || "";
  return models.options?.find(row => row.id === name)?.selectionId ?? name;
}
