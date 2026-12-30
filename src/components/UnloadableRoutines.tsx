// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Routines this version of Murage could not read (a schedule or a file watch
// it does not understand). They are kept as they were stored and never run.
// Shown here so the person can see them and delete one, instead of finding
// out from a log.
import { useCallback, useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { Row, Rows, Lead } from "./ui/Row";
import { CircleAlert } from "lucide-react";
import { Button } from "./ui/Button";
import { api } from "@/state/store";
import { unloadableFromResponse, unloadableRoutineNote, type UnloadableRoutine } from "@/lib/unloadable-routines";

export function useUnloadableRoutines() {
  const [items, setItems] = useState<UnloadableRoutine[]>([]);
  const load = useCallback(async () => {
    const now = Date.now();
    try { setItems(unloadableFromResponse(await api(`/api/routines?from=${now}&to=${now}`))); } catch { /* keep what is shown */ }
  }, []);
  useEffect(() => { void load(); }, [load]);
  return { items, load };
}

export function UnloadableRoutines({ canEdit, items, load }: ReturnType<typeof useUnloadableRoutines> & { canEdit: boolean }) {
  const [problem, setProblem] = useState("");
  if (!items.length) return null;
  const remove = async (item: UnloadableRoutine) => {
    if (!window.confirm(`Delete "${item.name || "this routine"}"? This cannot be undone.`)) return;
    try {
      await api(`/api/routines/${item.id}`, { method: "DELETE" });
      setProblem("");
      await load();
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "The routine could not be deleted. Try again.");
    }
  };
  return (
    <section data-testid="unloadable-routines">
      <Rows>{items.map(item => <Row key={item.id} title={item.name || "A routine"}
        lead={<Lead icon={CircleAlert} tone="warn" />} meta={unloadableRoutineNote(item.reason)}
        actions={canEdit && <Button kind="quiet" icon={Trash2} onClick={() => void remove(item)} aria-label={`Delete ${item.name || "routine"}`}>Delete</Button>} />)}</Rows>
      {problem && <p role="status" className="text-danger">{problem}</p>}
    </section>
  );
}
