import "@/lib/face-g5-words";
import { useNativeDialogLayer } from "@/lib/native-dialog-layer";
import type { LoadedLayerProps } from "@/components/LazyOverlay";
import { useLayoutEffect, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { filterShortcuts, shortcutKeys, shortcutPlatformIsMac } from "@/lib/keyboard-shortcuts";
import { returnFocus } from "@/lib/return-focus";
import { t } from "@/lib/i18n";
import { Button } from "./ui/Button";
import { Field } from "./ui/Field";
import "./ui/look-more.css";
import { BOX_DIALOG, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";

export function KeyboardShortcutsDialog({ layerLifecycle, open, onClose: requestedClose, returnFocusRef }: {
  open: boolean; onClose: () => void; returnFocusRef?: { current: HTMLElement | null };
} & { layerLifecycle?: LoadedLayerProps }) {
  const dialog = useRef<HTMLDialogElement>(null), input = useRef<HTMLInputElement>(null);
  const native = useNativeDialogLayer(dialog, { name: "keyboard-shortcuts", returnFocusTo: layerLifecycle?.opener ?? returnFocusRef?.current, lease: layerLifecycle?.lease, returnTo: target => returnFocus(target as Element | null) });
  const onClose = () => native.dismiss(requestedClose);
  const firstControl = useRef<HTMLButtonElement>(null), lastControl = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const mac = shortcutPlatformIsMac();
  useLayoutEffect(() => {
    if (!open || !dialog.current) return;
    setQuery(""); native.show(); input.current?.focus();
  }, [open, returnFocusRef]);
  if (!open) return null;
  const groups = filterShortcuts(query, mac);
  return <dialog ref={dialog} aria-labelledby="keyboard-shortcuts-title" className={`${BOX_DIALOG} lk-dialog`} data-size={560}
    onCancel={event => { event.preventDefault(); onClose(); }} onKeyDown={event => {
      event.stopPropagation();
      if (event.key !== "Tab") return;
      if (event.shiftKey && document.activeElement === firstControl.current) {
        event.preventDefault(); lastControl.current?.focus();
      } else if (!event.shiftKey && document.activeElement === lastControl.current) {
        event.preventDefault(); firstControl.current?.focus();
      }
    }}
    onMouseDown={event => { const rect = event.currentTarget.getBoundingClientRect(); if (event.target === event.currentTarget && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) onClose(); }}>
      <BoxHead className="lk-dialog-head">
        <h2 id="keyboard-shortcuts-title" className="lk-dialog-title">{t("settings.about.shortcutsTitle")}</h2>
        <button ref={firstControl} type="button" aria-label={t("ux.face-g5.shortcut.close")} onClick={onClose} className="lk-btn" data-kind="quiet" data-icon-only=""><X size={16} /></button>
      </BoxHead>
      <div className="shrink-0 px-5 pb-3">
        <Field type="search" icon={Search} ref={input} label={t("ux.face-g5.shortcut.search")} placeholder={t("ux.face-g5.shortcut.placeholder")}
          value={query} onChange={event => setQuery(event.target.value)} />
      </div>
      <BoxBody className="lk-dialog-body">
        {groups.length === 0 && <p role="status" className="lk-meta py-5">{t("ux.face-g5.shortcut.none", { query })}</p>}
        {groups.map(group => (
          <section key={group.title} aria-label={group.title}>
            <h3 className="lk-sub">{group.title}</h3>
            <dl className="divide-y divide-[var(--lk-line-soft)] rounded-[10px] border border-[var(--lk-line-soft)] px-3">
              {group.items.map(item => (
                <div key={item.id} className="flex min-h-14 items-center justify-between gap-3 py-2">
                  <dt className="min-w-0 text-[14px] font-medium">{item.description}<span className="lk-meta block">{item.context}</span></dt>
                  <dd className="flex max-w-[45%] flex-wrap justify-end gap-1">
                    {shortcutKeys(item, mac).map((key, index) => <kbd key={index} aria-label={key === "⌘" ? "Command" : key} className="rounded-[5px] bg-[var(--tile-h)] px-1.5 py-0.5 font-sans text-[11px] font-medium">{key}</kbd>)}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </BoxBody>
      <BoxFoot className="lk-dialog-foot">
        <p className="lk-meta flex-1">{t("ux.face-g5.shortcut.note")}</p>
        <Button ref={lastControl} onClick={onClose}>{t("projects.sheet.action.done")}</Button>
      </BoxFoot>
  </dialog>;
}
