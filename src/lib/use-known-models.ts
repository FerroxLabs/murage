// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H109 / MC63: a view that draws a model label asks for the app's model list on mount and draws again when it arrives. Until then
// every label off Murage's own route names reads "Custom model" (shared/catalog-model-label.ts), never the stored value.
import { useEffect, useSyncExternalStore } from "react";

import { knownModelsRevision, loadKnownModels, subscribeKnownModels } from "../../shared/catalog-model-label.ts";

export function useKnownModels(): number {
  useEffect(() => { void loadKnownModels(); }, []);
  return useSyncExternalStore(subscribeKnownModels, knownModelsRevision, knownModelsRevision);
}
