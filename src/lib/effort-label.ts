// One spelling for an engine's effort levels.
//
// The picker printed the raw wire values ("xhigh", "medium") while Bot
// settings printed "X-High" and "Medium" for the same three choices, so the
// two screens looked like two different settings.
export function effortLabel(level: string | undefined | null): string {
  const value = String(level ?? "").trim();
  if (!value) return "Default";
  if (value.toLowerCase() === "xhigh") return "X-High";
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export interface EffortChoice { value: string; label: string }
/** The engine's own setting, its levels, and a saved level it no longer lists (that stays shown, never cleared by a refresh). */
export const withSaved = (standard: string, levels: EffortChoice[], saved: string | undefined, name: (id: string) => string): EffortChoice[] => [
  { value: "", label: standard }, ...levels, ...(saved !== undefined && !levels.some((level) => level.value === saved) ? [{ value: saved, label: name(saved) }] : [])];
/** The same choices in the same words everywhere. Low, Normal, High reads as a scale: the engine's own setting ("Normal") stands
 *  right after Low. */
export function effortChoices(normal: string, levels: readonly string[], saved?: string): EffortChoice[] {
  const choices = withSaved(normal, levels.map((id) => ({ value: id, label: effortLabel(id) })), saved, effortLabel);
  const low = choices.findIndex((choice) => choice.value === "low");
  if (low > 0) choices.splice(low, 0, choices.shift()!);
  return choices;
}
