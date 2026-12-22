// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A card answered after its routine run had ended (Murage stopped under it,
// or the run was cancelled). Nothing can deliver that answer any more, so the
// row says the run ended and offers Run again, which starts the routine now.
// An "Always allow for this routine" chosen on the card is already saved.
// SU12: the row says "Started" only once the server took the run. A refusal (an HTTP 4xx) gives Run again back with one line; a lost
// answer (no answer, reconnecting, or a 5xx) may have started the run, so the button stays off and the line says to check Routines.
import { useState } from "react";
import { RotateCcw } from "lucide-react";
import type { Action } from "@/state/store";

/** Run again as the chat wires it: one runRoutine dispatch whose promise settles with the server's answer. */
export function runRoutineAgain(dispatch: (action: Action) => void, routineId: string): Promise<void> {
  return new Promise<void>((resolve, reject) => dispatch({ type: "runRoutine", routineId, settled: { resolve, reject } }));
}

export function RoutineRunAgainRow({ text, onRunAgain }: { text: string; onRunAgain: () => Promise<void> }) {
  const [started, setStarted] = useState(false), [pending, setPending] = useState(false), [failed, setFailed] = useState(false), [unsure, setUnsure] = useState(false);
  const press = () => {
    setPending(true); setFailed(false);
    onRunAgain().then(() => setStarted(true), (error: unknown) => {
      const { status, reconnecting } = (error ?? {}) as { status?: unknown; reconnecting?: unknown };
      if (typeof status === "number" && status >= 400 && status < 500 && reconnecting !== true) setFailed(true); else setUnsure(true);
    }).finally(() => setPending(false));
  };
  return (
    <div className="flex justify-start">
      <div role="status" data-testid="routine-run-again" className="flex max-w-[42rem] flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-hairline/50 bg-card px-3 py-2 text-[13px] text-ink-secondary">
        <span className="min-w-0 flex-1">{text}</span>
        <button
          type="button"
          disabled={started || pending || unsure}
          onClick={press}
          className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-hairline/70 bg-control px-3 py-1 text-[12px] font-medium text-ink hover:bg-raised disabled:opacity-50"
        >
          <RotateCcw size={13} aria-hidden="true" />{started ? "Started" : "Run again"}
        </button>
        {unsure && <span role="status" data-testid="routine-run-again-unsure" className="basis-full text-[12px]">Murage lost the answer, so the routine may have started. Check Routines before you run it again.</span>}
        {failed && <span role="alert" data-testid="routine-run-again-failed" className="basis-full text-[12px]">The routine did not start. Check it in Routines, then try again.</span>}
      </div>
    </div>
  );
}
