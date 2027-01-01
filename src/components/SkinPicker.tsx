// Three options in one row: Light, Dark, Automatic.
//
// The miniatures this control used to draw are gone on purpose. Their job was
// to let you judge four *characters* that a name could not convey; with two
// palettes that differ only by brightness the name conveys everything, and
// clicking an option makes the whole application the preview. Automatic cannot
// be drawn at all — any thumbnail for it is either a lie (it shows one palette)
// or a puzzle (a split the user has to decode) — and a control with two honest
// thumbnails and one that shrugs is worse than three plain labels.
import { useState, useSyncExternalStore } from "react";
import { sw } from "@/lib/settings-words";
import { SetRow } from "./settings/SettingRows";
import { Segmented } from "./ui/Segmented";
import { Sun, Moon, Contrast } from "lucide-react";
import {
  applyPreference,
  readPreference,
  skinInUse,
  themeStatusLabel,
  watchSystemSkin,
  type ThemePreference,
} from "@/lib/skins";
import { cn } from "@/lib/cn";

const OPTIONS: readonly { id: ThemePreference; label: string; Icon: typeof Sun }[] = [
  { id: "light", label: "Light", Icon: Sun },
  { id: "dark", label: "Dark", Icon: Moon },
  // Last, because it reads as "one, the other, or let the machine decide".
  { id: "auto", label: "Automatic", Icon: Contrast },
];

export function SkinPicker({ row = false, words }: { row?: boolean; words?: Record<ThemePreference | "group", string> } = {}) {
  const [preference, setPreference] = useState<ThemePreference>(readPreference);
  // Only Automatic needs this, and it is the one fact the control cannot show:
  // which way Automatic currently resolves.
  const resolved = useSyncExternalStore(watchSystemSkin, skinInUse, skinInUse);

  const pick = (id: ThemePreference) => {
    applyPreference(id);
    setPreference(id);
  };
  if (row) return <SetRow title={sw("settings.home.look")} text={preference === "auto" ? themeStatusLabel("auto", resolved) : undefined}
    actions={<Segmented control="appearance-heading" label={sw("settings.home.look")} value={preference} onPick={pick} options={[
      { value: "light", label: sw("settings.home.look.light") },
      { value: "dark", label: sw("settings.home.look.dark") },
      { value: "auto", label: sw("settings.computer.auto") },
    ]} />} />;
  return (
    <div>
      {/* One border on the group rather than three on the segments, so the
          dividers are hairlines between cells and the outer edge is a single
          rounded rectangle — level and parallel by construction. */}
      <div
        role="radiogroup"
        aria-label={words?.group ?? "Appearance"}
        className="grid grid-cols-3 overflow-hidden rounded-lg border border-hairline"
      >
        {OPTIONS.map(({ id, label, Icon }, index) => {
          const selected = id === preference;
          return (
            <button
              key={id}
              type="button"
              data-setting-control={index === 0 ? "appearance-heading" : undefined}
              role="radio"
              aria-checked={selected}
              // Arrow keys move the selection and Tab enters/leaves the group as
              // one stop — which is the whole reason these are radios rather
              // than three aria-pressed buttons.
              tabIndex={selected ? 0 : -1}
              onKeyDown={(event) => {
                const step =
                  event.key === "ArrowRight" || event.key === "ArrowDown"
                    ? 1
                    : event.key === "ArrowLeft" || event.key === "ArrowUp"
                      ? -1
                      : 0;
                if (step === 0) return;
                event.preventDefault();
                const at = (index + step + OPTIONS.length) % OPTIONS.length;
                pick(OPTIONS[at].id);
                // Selection follows focus in a radiogroup, so move focus too.
                event.currentTarget.parentElement?.querySelectorAll("button")[at]?.focus();
              }}
              onClick={() => pick(id)}
              className={cn(
                "flex items-center justify-center gap-1.5 text-[13px] transition-colors",
                words ? "min-h-8 px-2" : "h-9 px-3",
                index > 0 && "border-l border-hairline",
                // The accent edge is an INSET ring, not a border: the group is
                // one clipped rectangle, so a real border on one cell would
                // shift its two neighbours by a pixel each.
                selected
                  ? words ? "bg-raised font-medium text-ink shadow-[inset_0_0_0_1px_var(--color-hairline)]"
                    : "bg-control font-medium text-ink shadow-[inset_0_0_0_1px_var(--color-accent-border)]"
                  : "text-ink-secondary hover:bg-control/50",
              )}
            >
              {!words && <Icon size={14} className="shrink-0" aria-hidden="true" />}
              {words?.[id] ?? label}
            </button>
          );
        })}
      </div>
      {/* Rendered only for Automatic — the space is not reserved when the
          preference is explicit; the card is simply shorter. */}
      {!words && preference === "auto" && (
        <p className="mt-2 text-[11px] text-ink-secondary">
          {themeStatusLabel("auto", resolved)}
        </p>
      )}
    </div>
  );
}
