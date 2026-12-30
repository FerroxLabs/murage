// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Files, "Upload files" and a drop on the panel, as approved (files-drop-1): the box under the search in its two heights, the rows of
// files on their way in, and the one question when a name is taken. The copying itself is src/lib/workspace-adds.ts.
import { DesktopImg } from "../DesktopImg";
import { useEffect, useRef, useState, type RefObject } from "react";
import { Check, Upload, X } from "lucide-react";
import { t } from "@/lib/i18n";
import { entryKindKey, formatFileSize } from "@/lib/files-view";
import { carriesFiles } from "@/lib/file-drop-zone";
import type { DroppedFile } from "@/lib/project-drop";
import { canRetry, numberedPath, type AddProblem, type AddRow, type Adds, type WorkspaceAdds } from "@/lib/workspace-adds";
import { fileName } from "@/lib/workspace-pane";
import type { LocaleKey } from "@/locales";
import { FileName, FlButton, kindIcon } from "./parts";

export const ADD_BOX_TALL = 176;
export const ADD_ROWS_SHOWN = 12;

export const filesWord = (one: LocaleKey, many: LocaleKey, count: number, words: Record<string, string | number> = {}) => t(count === 1 ? one : many, { count: count.toLocaleString(), ...words });

function Chooser({ folder, onFiles, small, wide, strong }: { folder: string; onFiles: (files: DroppedFile[]) => void; small?: boolean; wide?: boolean; strong?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const picked = useRef(onFiles);
  return (
    <>
      <input ref={input} type="file" multiple hidden data-testid="workspace-add-input" onChange={event => {
        const files = [...(event.target.files ?? [])].map(file => ({ path: file.name, file }));
        // The same file chosen twice in a row must be a new choice.
        event.target.value = "";
        if (files.length) picked.current(files);
      }} />
      <FlButton small={small} kind={strong ? "strong" : undefined} icon={wide ? Upload : undefined} className={wide ? "fl-wide" : undefined} aria-label={t("workspacePane.add.uploadTo", { folder })} onClick={() => { picked.current = onFiles; input.current?.click(); }}>
        {t(wide ? "workspacePane.add.phone" : "workspacePane.add.upload")}
      </FlButton>
    </>
  );
}

export interface AddBoxProps {
  form: "tall" | "low" | "big";
  over: boolean;
  adds: Adds;
  queue: WorkspaceAdds;
  bot: string;
  /** The open folder, in words. */
  folder: string;
  searching: boolean;
  onFiles: (files: DroppedFile[]) => void;
}
export function AddBox({ form, over, adds, queue, bot, folder, searching, onFiles }: AddBoxProps) {
  const lot = adds.rows, done = lot.filter(row => row.state === "added").length;
  const [title, text] = over ? [t("workspacePane.add.dropTo", { folder }), t("workspacePane.add.neverReplaced")]
    : adds.busy ? [filesWord("workspacePane.add.addingOne", "workspacePane.add.adding", lot.length, { folder }), t("workspacePane.add.soFar", { count: done.toLocaleString() })]
      : form === "big" ? [t("workspacePane.add.emptyTitle"), t("workspacePane.add.emptyText", { bot })]
        : [t("workspacePane.add.drag"), searching ? t("workspacePane.add.into", { folder }) : t("workspacePane.add.readNext", { bot })];
  return (
    <section className="fl-drop" data-form={form} data-over={over || undefined} data-testid="workspace-add" aria-label={t("workspacePane.add.region", { folder })}>
      <Upload aria-hidden="true" />
      <p><b role={adds.busy && !over ? "status" : undefined}>{title}</b><small title={text}>{text}</small></p>
      {!over && (adds.busy ? <FlButton small onClick={() => queue.cancelRest()}>{t("workspacePane.add.cancelRest")}</FlButton> : <Chooser folder={folder} small={form === "low"} onFiles={onFiles} />)}
    </section>
  );
}

/** A phone can't drag: one button at the foot, where the thumb is. */
export function AddFoot({ adds, queue, bot, folder, onFiles }: Pick<AddBoxProps, "adds" | "queue" | "bot" | "folder" | "onFiles">) {
  return (
    <div className="fl-phone-add" data-testid="workspace-add-phone">
      {adds.busy ? <FlButton className="fl-wide" onClick={() => queue.cancelRest()}>{t("workspacePane.add.cancelRest")}</FlButton> : <Chooser folder={folder} wide strong onFiles={onFiles} />}
      <p>{t("workspacePane.add.readNext", { bot })}</p>
    </div>
  );
}

const PROBLEM_WORDS: Record<AddProblem, LocaleKey> = {
  "too-large": "workspacePane.add.problem.tooLarge", "kept-name": "workspacePane.add.problem.keptName", "dot-name": "workspacePane.add.problem.dotName", "bad-name": "workspacePane.add.problem.badName",
  "no-folder": "workspacePane.add.problem.noFolder", "no-write": "workspacePane.add.problem.noWrite", "not-here": "workspacePane.add.problem.notHere", unfinished: "workspacePane.add.problem.unfinished", unheard: "workspacePane.add.problem.unheard",
};

/** One file on its way in, or one that was not added and why. */
export function AddingRow({ row, queue, bot }: { row: AddRow; queue: WorkspaceAdds; bot: string }) {
  const name = fileName(row.path), Kind = kindIcon(name), inside = row.path.split("/").slice(0, -1).join("/");
  const percent = row.file.size ? Math.floor((row.sent / row.file.size) * 100) : 0;
  const about = [inside, t(entryKindKey({ name, relativePath: name, kind: "file", state: "local" })), formatFileSize(row.file.size), row.state === "clash" ? t("workspacePane.add.clashOne", { name }) : row.state === "waiting" ? t("workspacePane.add.waiting") : row.state === "sending" ? `${percent}%` : ""].filter(Boolean).join(" · ");
  return (
    <li className="fl-row" data-adding={row.state} data-testid="workspace-adding">
      {row.thumb ? <DesktopImg className="fl-kind" src={row.thumb} alt="" draggable={false} /> : <span className="fl-kind"><Kind aria-hidden="true" /></span>}
      <span className="fl-words">
        <FileName name={name} title={row.path} />
        {row.state === "failed" ? <small role="alert" data-why>{row.reason ?? t(PROBLEM_WORDS[row.problem!], { bot })}</small> : <small>{about}</small>}
        {row.state === "sending" && <span className="fl-progress" role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}><i style={{ width: `${percent}%` }} /></span>}
      </span>
      {row.state === "added" && <span className="fl-ok"><Check aria-hidden="true" />{t("workspacePane.add.added")}</span>}
      {row.state === "failed" && canRetry(row.problem, row.keepBoth) && <FlButton small aria-label={t("workspacePane.add.tryAgainNamed", { name })} onClick={() => queue.retry(row.id)}>{t("workspacePane.add.tryAgain")}</FlButton>}
      {row.state !== "added" && row.state !== "clash" && <button type="button" className="fl-icon" aria-label={t(row.state === "failed" ? "workspacePane.add.takeOff" : "workspacePane.add.cancelNamed", { name })} title={t(row.state === "failed" ? "workspacePane.add.takeOff" : "workspacePane.add.cancelNamed", { name })} onClick={() => queue.remove(row.id)}><X aria-hidden="true" /></button>}
    </li>
  );
}

/** Some names are taken: one question for all of them, asked once the others are through. Nothing there is ever replaced. */
export function NameQuestion({ adds, queue }: { adds: Adds; queue: WorkspaceAdds }) {
  const box = useRef<HTMLDivElement>(null);
  const taken = adds.busy ? [] : adds.rows.filter(row => row.state === "clash");
  const key = taken.map(row => row.id).join();
  useEffect(() => { if (key) box.current?.querySelector<HTMLButtonElement>("[data-first]")?.focus(); }, [key]);
  if (!taken.length) return null;
  const others = adds.rows.filter(row => row.state === "added").length, name = fileName(taken[0]!.path);
  const names = new Intl.ListFormat(document.documentElement.lang || "en").format(taken.map(row => fileName(row.path)));
  return (
    <div className="fl-veil">
      <div ref={box} role="alertdialog" data-box-exempt="one question inside the files panel" data-testid="workspace-add-clash" aria-labelledby="workspace-add-clash-title" aria-describedby="workspace-add-clash-text" className="fl-dialog"
        onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); queue.dropClashes(taken); } }}>
        <b id="workspace-add-clash-title">{taken.length === 1 ? t("workspacePane.add.clashOne", { name }) : t("workspacePane.add.clashMany", { count: taken.length.toLocaleString(), all: (taken.length + others).toLocaleString() })}</b>
        <p id="workspace-add-clash-text">{taken.length === 1 ? t("workspacePane.add.clashOneText", { name: fileName(numberedPath(name, 2)) }) : t("workspacePane.add.clashManyText", { names })}</p>
        <div className="fl-acts">
          <FlButton kind="strong" onClick={() => queue.keepBoth(taken)}>{t("workspacePane.add.keepBoth")}</FlButton>
          <FlButton kind="quiet" data-first onClick={() => queue.dropClashes(taken)}>{t("workspacePane.add.cancel")}</FlButton>
        </div>
      </div>
    </div>
  );
}

/**
 * The whole panel takes a drop, not only the box. While files may be added they go to `onFiles`; at any other time a dropped file is
 * refused with the system's own "not allowed" pointer, and never falls through to the chat's attach or to the window.
 */
export function usePanelDrop(inside: RefObject<HTMLElement | null>, allowed: boolean, onFiles: (files: DroppedFile[], skipped?: string[], unreadable?: string) => void): boolean {
  const [over, setOver] = useState(false);
  const latest = useRef(onFiles);
  latest.current = onFiles;
  useEffect(() => {
    const panel = inside.current?.closest<HTMLElement>("aside");
    if (!panel) return;
    // dragenter and dragleave come once for every element crossed.
    let depth = 0;
    const leave = () => { depth = 0; setOver(false); };
    const onEnter = (event: DragEvent) => { if (carriesFiles(event.dataTransfer)) { depth++; if (allowed) setOver(true); } };
    const onLeave = (event: DragEvent) => { if (carriesFiles(event.dataTransfer) && --depth <= 0) leave(); };
    const onOver = (event: DragEvent) => {
      if (!carriesFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer!.dropEffect = allowed ? "copy" : "none";
    };
    const onDrop = (event: DragEvent) => {
      if (!carriesFiles(event.dataTransfer)) return;
      event.preventDefault();
      leave();
      if (!allowed) return;
      const accept = latest.current, transfer = event.dataTransfer!;
      const items = [...(transfer.items ?? [])].filter(item => item.kind === "file");
      const files: DroppedFile[] = [], skipped: string[] = [], unreadable: string[] = [];
      for (const item of items) {
        const entry = item.webkitGetAsEntry?.();
        if (entry?.isDirectory) { skipped.push(entry.name); continue; }
        const file = item.getAsFile();
        if (file) files.push({ path: file.name, file });
        else unreadable.push(entry?.name ?? t("workspacePane.files"));
      }
      if (!items.length) for (const file of transfer.files) files.push({ path: file.name, file });
      accept(files, skipped, unreadable.join(", "));
    };
    panel.addEventListener("dragenter", onEnter); panel.addEventListener("dragleave", onLeave);
    panel.addEventListener("dragover", onOver); panel.addEventListener("drop", onDrop);
    return () => {
      panel.removeEventListener("dragenter", onEnter); panel.removeEventListener("dragleave", onLeave);
      panel.removeEventListener("dragover", onOver); panel.removeEventListener("drop", onDrop);
      setOver(false);
    };
  }, [inside, allowed]);
  return over;
}
