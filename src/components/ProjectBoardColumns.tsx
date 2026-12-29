// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { t } from "@/lib/project-words-pack";
import { boardColumns, cardsInColumn, columnsBody, editColumns, isCustomColumn, stateName, type ColumnEdit } from "@/lib/project-board";
import type { ProjectBoardRead, ProjectColumn } from "@/lib/project-client";
import { useProjectBoard } from "@/lib/use-project-board";
import { projectClient, refreshProject } from "@/lib/use-project";
import { BOARD_BUTTON, BOARD_INPUT, ProjectBoardDialog } from "./ProjectBoardDialog";

export default function ProjectBoardColumns({ groupId }: { groupId: string }) {
  const { board, load, refusal, notice, announce } = useProjectBoard(groupId, false, true);
  const [editing, setEditing] = useState(false);
  return <>
    {refusal ? <p role="alert">{refusal}</p> : notice && <p role="status">{notice}</p>}
    {!board ? !refusal && <p role="status">{t("projects.board.loading")}</p> :
      <section aria-label={t("projects.board.columnsRegion")} className="lk-card my-2 p-3">
        {boardColumns(board).map(column => <div key={column.id} className="lk-row">
          <span className="min-w-0 flex-1 break-words">{column.title}</span>
          <span className="lk-badge">{cardsInColumn(board, column.id).length}</span>
        </div>)}
        {board.lifecycle === "open" && <button type="button" className={BOARD_BUTTON} onClick={() => setEditing(true)}>{t("projects.board.editColumns")}</button>}
        {editing && <ColumnsEditor groupId={groupId} board={board} reload={load} onClose={() => setEditing(false)}
          onSaved={() => { setEditing(false); announce(t("projects.columns.saved")); void load(); }} />}
      </section>}
  </>;
}

function ColumnsEditor({ groupId, board, reload, onClose, onSaved }: {
  groupId: string; board: ProjectBoardRead; reload: () => Promise<boolean>; onClose: () => void; onSaved: () => void;
}) {
  // A live refresh must never advance the revision under an unsaved edit.
  const [base] = useState(board);
  const [columns, setColumns] = useState(() => boardColumns(base).filter(column => isCustomColumn(column.id)));
  const [title, setTitle] = useState("");
  const [state, setState] = useState("todo");
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<ProjectColumn>();
  const edit = (action: ColumnEdit) => {
    const next = editColumns(columns, action, base);
    if (!next.ok) return setError(next.reason);
    setColumns(next.columns);
    if (!stale) setError("");
    if (action.type === "add") setTitle("");
  };
  const save = async () => {
    const plan = columnsBody(base, columns);
    if (!plan.ok) return setError(plan.reason);
    setBusy(true);
    const result = await projectClient.columns(groupId, plan.body);
    if (!result.ok && result.body?.error === "changed") {
      setStale(true);
      await reload();
    }
    setBusy(false);
    if (!result.ok) return setError(result.body?.error === "changed" ? t("projects.columns.changed") : result.reason);
    void refreshProject(groupId);
    onSaved();
  };
  const count = deleting ? base.cards.filter(card => card.columnId === deleting.id).length : 0;
  return <ProjectBoardDialog native={false} title={t("projects.columns.title")} onClose={() => { if (!busy) onClose(); }}
    actions={<>
      {error && <p role="alert" className="min-w-0 flex-1">{error}</p>}
      <button type="button" className={BOARD_BUTTON} disabled={busy} data-kind="quiet" onClick={onClose}>{t("projects.settings.cancel")}</button>
      <button type="button" className={BOARD_BUTTON} data-kind="primary" disabled={busy || stale || !!title.trim() || !!deleting} onClick={save}>{t("projects.columns.save")}</button>
    </>}>
    <p className="text-sm text-ink-secondary">{t("projects.columns.hint")}</p>
    {columns.map((col, index) => <fieldset disabled={busy} key={col.id} className="my-3 min-w-0 space-y-2">
      <label className="block">{t("projects.columns.columnTitle")} · {stateName(col.state)}
        <input className={BOARD_INPUT} maxLength={40} value={col.title} onChange={event => setColumns(columns.map(c => c.id === col.id ? { ...c, title: event.target.value } : c))} />
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={BOARD_BUTTON} disabled={!index} onClick={() => edit({ type: "reorder", id: col.id, index: index - 1 })}>{t("projects.columns.moveLeft")}</button>
        <button type="button" className={BOARD_BUTTON} disabled={index === columns.length - 1} onClick={() => edit({ type: "reorder", id: col.id, index: index + 1 })}>{t("projects.columns.moveRight")}</button>
        <button type="button" className={BOARD_BUTTON} data-kind="danger" onClick={() => setDeleting(col)}>{t("projects.columns.delete", { title: col.title })}</button>
      </div>
      {deleting?.id === col.id && <div role="group" className="space-y-2">
        <p>{t(count === 1 ? "projects.columns.cardMoves" : "projects.columns.cardsMove", { count })}</p>
        <button type="button" className={BOARD_BUTTON} onClick={() => setDeleting(undefined)}>{t("projects.settings.cancel")}</button>
        <button type="button" className={BOARD_BUTTON} data-kind="danger" onClick={() => { edit({ type: "delete", id: col.id }); setDeleting(undefined); }}>{t("projects.columns.deleteTitle")}</button>
      </div>}
    </fieldset>)}
    <form className="space-y-2" onSubmit={event => { event.preventDefault(); edit({ type: "add", id: crypto.randomUUID(), title, state }); }}>
      <label className="block">{t("projects.columns.newTitle")}<input className={BOARD_INPUT} disabled={busy || columns.length >= 12} required maxLength={40} value={title} onChange={event => setTitle(event.target.value)} /></label>
      <label className="block">{t("projects.columns.state")}<select className={BOARD_INPUT} disabled={busy} value={state} onChange={event => setState(event.target.value)}>
        {["todo", "doing", "waiting", "review", "done"].map(value => <option value={value} key={value}>{stateName(value)}</option>)}
      </select></label>
      <button type="submit" className={BOARD_BUTTON} disabled={busy || columns.length >= 12 || !title.trim()}>{t("projects.columns.add")}</button>
    </form>
  </ProjectBoardDialog>;
}
