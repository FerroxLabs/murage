// The chat header's "More" menu (U0-T1). Controls the header cannot fit at
// the current container width are relocated here rather than removed, so
// every feature stays one keyboard-reachable step away at any width.
//
// WAI-ARIA menu button: Enter/Space/ArrowDown open on the first item,
// ArrowUp opens on the last; arrows, Home and End move; Escape and Tab close
// and return focus to the trigger; an outside press closes it.
import { Fragment, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Check, Ellipsis, Plus } from "lucide-react";

import { cn } from "@/lib/cn";

export interface HeaderMenuItem {
  id: string;
  label: string;
  /** Secondary line, also the item's accessible description. */
  description?: string;
  /** A line above it: it starts a new group. */
  line?: boolean;
  icon?: ReactNode;
  /** Present for toggles: rendered as a menuitemcheckbox. */
  checked?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

/** Where and how the trigger and its list are drawn. `header` is the chat
 * header's small More button, opening below it. `phone-more` is the same menu
 * as the round "..." of the phone header. `composer-plus` is the round + of
 * the phone composer, opening ABOVE it because the composer sits at the foot
 * of the screen. Behaviour (keys, roles, focus return) is identical. */
export type HeaderMenuVariant = "header" | "phone-more" | "composer-plus";

const VARIANT_STYLES: Record<HeaderMenuVariant, { trigger: string; menu: string; icon: ReactNode }> = {
  header: {
    trigger: "size-8 rounded-[10px] text-ink-secondary hover:bg-(--tile) hover:text-ink",
    menu: "right-0 top-full mt-2",
    icon: <Ellipsis size={18} aria-hidden="true" />,
  },
  "phone-more": {
    trigger: "size-[36px] rounded-full border border-hairline bg-card text-ink",
    menu: "right-0 top-full mt-2",
    icon: <Ellipsis size={18} aria-hidden="true" />,
  },
  "composer-plus": {
    trigger: "size-11 rounded-full bg-raised text-ink hover:bg-raised-hover",
    menu: "bottom-full left-0 mb-2",
    icon: <Plus size={22} aria-hidden="true" />,
  },
};

export function ChatHeaderMenu({
  items,
  label,
  menuLabel,
  triggerRef,
  variant = "header",
}: {
  items: readonly HeaderMenuItem[];
  /** Accessible name of the trigger. */
  label: string;
  menuLabel: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  variant?: HeaderMenuVariant;
}) {
  const styles = VARIANT_STYLES[variant];
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const itemElements = () => [...(list.current?.querySelectorAll<HTMLButtonElement>("[data-header-menu-item]") ?? [])];
  const close = (restore: boolean) => {
    setOpen(false);
    if (restore) triggerRef.current?.focus();
  };
  const openAt = (index: number) => {
    setActive(index);
    setOpen(true);
  };

  // Focus follows the active item while open.
  useEffect(() => {
    if (!open) return;
    itemElements()[active]?.focus();
  }, [open, active]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  // A relocation while open can shorten the list under the cursor.
  useEffect(() => {
    if (active >= items.length) setActive(Math.max(0, items.length - 1));
  }, [items.length, active]);

  const move = (delta: number) => setActive((current) => (current + delta + items.length) % items.length);

  return (
    <div ref={root} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-chat-header-more={variant === "composer-plus" ? undefined : ""}
        data-composer-plus={variant === "composer-plus" ? "" : undefined}
        onClick={() => (open ? close(false) : openAt(0))}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            openAt(event.key === "ArrowDown" ? 0 : items.length - 1);
          }
        }}
        className={cn(
          "flex items-center justify-center focus-visible:outline-2 focus-visible:outline-focus",
          styles.trigger,
          open && variant === "header" && "bg-(--sel) text-ink [box-shadow:inset_0_0_0_1px_var(--sel-line)] hover:bg-(--sel)",
        )}
      >
        {styles.icon}
      </button>
      {open && (
        <div
          ref={list}
          id={menuId}
          role="menu"
          aria-label={menuLabel}
          aria-orientation="vertical"
          className={cn("animate-menu-in absolute z-40 max-h-[calc(100dvh-80px)] w-[min(300px,calc(100vw-16px))] overflow-y-auto overflow-x-hidden overscroll-contain rounded-2xl border border-(--lk-line) bg-card p-1.5 text-ink [box-shadow:var(--pop-shadow)] motion-reduce:animate-none", styles.menu)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") move(1);
            else if (event.key === "ArrowUp") move(-1);
            else if (event.key === "Home") setActive(0);
            else if (event.key === "End") setActive(items.length - 1);
            else if (event.key === "Escape" || event.key === "Tab") close(true);
            else return;
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          {items.map((item, index) => {
            const descriptionId = item.description ? `${menuId}-${item.id}-detail` : undefined;
            return (
              <Fragment key={item.id}>
              {item.line && <div role="separator" className="mx-2 my-1.5 h-px bg-(--lk-line)" />}
              <button
                type="button"
                data-header-menu-item={item.id}
                role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
                aria-checked={item.checked}
                aria-disabled={item.disabled || undefined}
                aria-describedby={descriptionId}
                tabIndex={index === active ? 0 : -1}
                onMouseEnter={() => setActive(index)}
                onClick={() => {
                  if (item.disabled) return;
                  // Back to the trigger first; an action that opens a dialog
                  // or the find bar then takes focus from there.
                  close(true);
                  item.onSelect();
                }}
                className={cn(
                  // The focus ring is drawn INSIDE the item: the menu clips its
                  // overflow, so an outset ring loses its top and bottom edges
                  // on the first and last rows.
                  "flex min-h-10 w-full items-center gap-3 rounded-[10px] px-2.5 py-2 text-left text-[13.5px] outline-none focus-visible:bg-(--tile) focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus hover:bg-(--tile)",
                  item.disabled && "cursor-default text-ink-secondary/70",
                )}
              >
                <span className="flex size-[18px] shrink-0 items-center justify-center text-ink" aria-hidden="true">
                  {item.icon}
                </span>
                <span className="min-w-0 flex-1">
                  <span dir="auto" className="block break-words font-medium">{item.label}</span>
                  {item.description && (
                    <span id={descriptionId} className="block break-words text-[12px] text-ink-secondary">
                      {item.description}
                    </span>
                  )}
                </span>
                {item.checked && <Check size={14} className="shrink-0 text-accent" aria-hidden="true" />}
              </button>
              </Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}
