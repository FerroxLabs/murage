import { useCalendarLayer, type CalendarLayerProps } from "@/components/CalendarLayer";
import { LayerSurface } from "@/components/LayerSurface";
import { useRef, useState } from "react";
import { UsersRound, X } from "lucide-react";
import { BotAvatar } from "@/components/Avatar";
import { useDesktopSurface } from "@/lib/use-surface";
import { cn } from "@/lib/cn";
import { BOX_FRAME, BoxBody, BoxHead } from "../ui/BoxShell";
import type { Routine } from "@/lib/routines";
import { api, useStore, type Bot, type Group } from "@/state/store";
import { scheduleLabel } from "./CalendarShared";

export function PausedList({ lifecycle,
  routines,
  bots,
  groups,
  onClose,
  onEdit,
  onOpenRoom,
}: {
  routines: Routine[];
  bots: Bot[];
  groups: Group[];
  onClose: () => void;
  onEdit: (routine: Routine) => void;
  onOpenRoom: (id: string) => void;
} & CalendarLayerProps) {
  const { dispatch } = useStore();
  const canEdit = useDesktopSurface() === true;
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState("");
  const resume = async (routine: Routine) => {
    if (!canEdit || working) return;
    setWorking(routine.id);
    setError("");
    try {
      const response = await api(`/api/routines/${routine.id}`, { method: "PATCH", body: JSON.stringify({ enabled: true }) });
      dispatch({ type: "routinePatched", routine: response.routine });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(null);
    }
  };
  // SU07: a routine whose bot (or room) was deleted can never resume; its row says so and offers Delete in place of Resume (Edit can pick another bot).
  const remove = async (routine: Routine) => {
    if (!canEdit || working || !window.confirm(`Delete “${routine.name}”?`)) return;
    setWorking(routine.id);
    setError("");
    try {
      await api(`/api/routines/${routine.id}`, { method: "DELETE" });
      dispatch({ type: "routineDeleted", routineId: routine.id });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(null);
    }
  };
  const modalRef = useRef<HTMLDivElement>(null);
  const layer = useCalendarLayer(modalRef, "routine-paused-list", onClose, lifecycle);
  return <LayerSurface handle={layer}><div className="overlay-inset fixed inset-0 flex items-center justify-center bg-black/60 p-3" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={modalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Paused routines" className={cn(BOX_FRAME, "max-h-[calc(var(--vvh,100dvh)-1.5rem)] w-full max-w-[520px] rounded-2xl border border-hairline/60 bg-panel shadow-2xl")}>
        <BoxHead className="border-b border-hairline/40 px-5 py-4"><div><div className="text-[16px] font-semibold text-ink">Paused routines</div><div className="mt-0.5 text-[11.5px] text-ink-secondary">History is kept; no new tasks will run.</div></div><button onClick={onClose} aria-label="Close" className="rounded-full p-2 text-ink-secondary hover:bg-raised"><X size={17} /></button></BoxHead>
        <BoxBody className="space-y-1 p-3">
          {error && <p role="alert" className="px-3 py-2 text-[12px] text-danger">{error}</p>}
          {routines.map((routine) => {
            const bot = bots.find((candidate) => candidate.id === routine.botId);
            const room = routine.target === "room-goal"
              ? groups.find((candidate) => candidate.id === routine.groupId)
              : undefined;
            // A room goal whose room or coordinator bot was deleted is the same dead end ("The assigned room or coordinator no longer exists").
            const orphan = routine.target === "room-goal" ? !room || !bot : !bot;
            return (
              <div key={routine.id} className="flex items-center gap-3 rounded-xl px-3 py-2.5 hover:bg-raised/60">
                {room ? <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent/12 text-accent"><UsersRound size={17} /></span> : bot && <BotAvatar bot={bot} state="sleeping" size={36} animated={false} />}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] font-medium text-ink">{routine.name}</div>
                  <div className="mt-0.5 truncate text-[10.5px] text-ink-secondary">{orphan ? (routine.target === "room-goal" && !room ? "Its channel was deleted · " : "Its bot was deleted · ") : room ? `Team goal · ${room.name} · ` : ""}{scheduleLabel(routine.schedule)}</div>
                </div>
                {room && <button onClick={() => { onOpenRoom(room.id); onClose(); }} className="rounded-lg px-2 py-1.5 text-[11px] text-ink-secondary hover:bg-inset">Channel</button>}
                {canEdit && <>{orphan
                  ? <button disabled={working !== null} onClick={() => void remove(routine)} className="rounded-lg bg-danger/15 px-2.5 py-1.5 text-[11px] font-medium text-danger disabled:opacity-40">{working === routine.id ? "Deleting…" : "Delete"}</button>
                  : <button disabled={working !== null} onClick={() => void resume(routine)} className="rounded-lg bg-accent/15 px-2.5 py-1.5 text-[11px] font-medium text-accent disabled:opacity-40">{working === routine.id ? "Resuming…" : "Resume"}</button>}
                <button onClick={() => onEdit(routine)} className="rounded-lg px-2 py-1.5 text-[11px] text-ink-secondary hover:bg-inset">Edit</button></>}
              </div>
            );
          })}
        </BoxBody>
      </div>
    </div></LayerSurface>;
}
