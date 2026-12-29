// UI-SIDEBAR-PILLS-1222 4.4 (board 06, approved 15:39Z): where a room offers private excerpts, the composer paperclip opens a
// two-item menu: Add a file (the same file picker as before) and Add from a private chat (the room-share picker). Everywhere
// else the paperclip stays a direct file picker in one click. A real menu, like the team menu (SidebarSectionHeader.tsx):
// Enter, Space or ArrowDown opens it on the first item, arrows and Home/End move, Escape closes it and gives focus back.
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { MessageSquareLock, Paperclip, Plus } from "lucide-react";

import { t } from "@/lib/i18n";
import "./ui/look-more.css";
import { cn } from "@/lib/cn";

const ITEMS = [
  { key: "file", icon: Paperclip, label: "ux.face-g4.file", help: "ux.face-g4.from" },
  { key: "chat", icon: MessageSquareLock, label: "ux.face-g4.private", help: "ux.face-g4.pick" },
] as const;

export function ComposerAttachMenu({ disabled, onFile, onPrivateChat }: { disabled: boolean; onFile: () => void; onPrivateChat: () => void }) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const items = () => [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
  const shown = open && !disabled;

  useEffect(() => {
    if (!shown) return;
    items()[0]?.focus();
    const close = (event: MouseEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target) && !buttonRef.current?.contains(event.target)) setOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [shown]);

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLElement);
    const move = (index: number) => {
      event.preventDefault();
      list[(index + list.length) % list.length]?.focus();
    };
    if (event.key === "ArrowDown") move(at + 1);
    else if (event.key === "ArrowUp") move(at - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(list.length - 1);
    else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    } else if (event.key === "Tab") setOpen(false);
  };

  return (
    <div className="relative flex items-center">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
        disabled={disabled}
        aria-label={t("ux.face-g4.attach")}
        title={t("ux.face-g4.attach")}
        aria-haspopup="menu"
        aria-expanded={shown}
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-control hover:text-ink",
          shown && "bg-(--sel) text-ink",
        )}
      >
        <Plus size={17} aria-hidden />
      </button>
      {shown && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Attach"
          onKeyDown={onMenuKeyDown}
          className="lk-menu absolute bottom-[calc(100%+8px)] left-0 z-40 w-[300px] max-w-[calc(100vw-32px)]"
        >
          {ITEMS.map(({ key, icon: Icon, label, help }) => (
            <button
              key={key}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                setOpen(false);
                buttonRef.current?.focus();
                if (key === "file") onFile();
                else onPrivateChat();
              }}
              className="lk-menu-row" data-two=""
            >
              <Icon className="lk-ico" aria-hidden />
              <span className="lk-pick-main">
                <span className="lk-menu-label">{t(label)}</span>
                <span className="lk-pick-meta">{t(help)}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
