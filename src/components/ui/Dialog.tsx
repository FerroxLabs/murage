// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Dialog: one question or one list on top of the page. Draw it only while it is open. Title, one line, the body, and the
// buttons at the right: a quiet Cancel, then the one action. Without buttons it draws a Close. Escape is Cancel.
import { useEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useNativeDialogLayer } from "@/lib/native-dialog-layer";
import { returnFocus } from "@/lib/return-focus";
import type { LoadedLayerProps } from "@/components/LazyOverlay";
import { BOX_DIALOG, BoxBody, BoxFoot, BoxHead } from "./BoxShell";
import { IconButton } from "./Button";
import "./look.css";
import "./look-more.css";

export interface DialogProps {
  title: string;
  text?: ReactNode;
  /** Two Buttons at most: Cancel (quiet), then the action. */
  actions?: ReactNode;
  /** 720 instead of 440: a table, or a list with long lines. */
  wide?: boolean;
  size?: 440 | 560 | 640 | 720;
  /** Cancel, Close and Escape. */
  onClose: () => void;
  /** From LazyOverlay, when the dialog's code loads on demand. */
  layerLifecycle?: LoadedLayerProps;
  /** The body: Rows, RadioRows, Checkboxes, a table. Only this part scrolls. */
  children?: ReactNode;
}

export function Dialog({ title, text, actions, wide, size, onClose, layerLifecycle, children }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null), id = useId();
  const layer = useNativeDialogLayer(ref, { name: "look-dialog", returnFocusTo: layerLifecycle?.opener, lease: layerLifecycle?.lease, returnTo: (target) => returnFocus(target as Element | null) });
  const leave = () => layer.dismiss(onClose);
  useEffect(() => {
    layer.show();
    // The browser starts on the first control. In a list of choices that is the first one, not the chosen one.
    ref.current?.querySelector<HTMLElement>("[data-dialog-focus], input[type=radio]:checked")?.focus();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once, when it opens
  // `cancel` of a file field inside bubbles up to here; only the dialog's own closes it.
  return (
    <dialog ref={ref} aria-modal="true" aria-labelledby={id} aria-describedby={text ? `${id}-text` : undefined} className={cn(BOX_DIALOG, "lk-dialog")} data-size={size ?? (wide ? 720 : 440)}
      onCancel={(event) => { if (event.target === event.currentTarget) { event.preventDefault(); leave(); } }}
      onClose={(event) => { if (event.target === event.currentTarget) leave(); }}>
      <BoxHead className="lk-dialog-head">
        <div className="lk-dialog-words">
          <h2 id={id} dir="auto" className="lk-dialog-title">{title}</h2>
          {text && <p id={`${id}-text`} dir="auto" className="lk-dialog-text">{text}</p>}
        </div>
        {(!actions || size) && <IconButton icon={X} name={t("projects.dialog.close")} onClick={leave} />}
      </BoxHead>
      <BoxBody className="lk-dialog-body">{children}</BoxBody>
      {actions && <BoxFoot className="lk-dialog-foot">{actions}</BoxFoot>}
    </dialog>
  );
}
