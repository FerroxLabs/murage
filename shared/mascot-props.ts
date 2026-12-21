/**
 * The props a bot's mascot can wear (H63, Sean 11-05 "Avatar props: yes": props per bot, so bots in a
 * team are easy to tell apart).
 *
 * A prop is one extra layer drawn by the single mascot component (src/components/EmberAvatar.tsx) inside
 * the face anchor, so it sits on the face of every body at the body's own face scale and every surface
 * that shows a mascot shows it. Props apply to mascots only: an uploaded photo has none.
 *
 * The artwork is plain primitives in face space (the 228.541-unit box, face centre [120, 122.5], the same
 * space the eyes are drawn in), so the server can validate the id without importing React and a test can
 * check every prop stays inside the avatar box on every body.
 */

import { z } from "zod";

/** Every selectable prop id, in the order the picker shows them ("None" comes first and is not an id). */
export const MASCOT_PROP_IDS = ["glasses", "headset", "cap", "bowtie", "pencil", "crown"] as const;

export type MascotPropId = (typeof MASCOT_PROP_IDS)[number];

export const MASCOT_PROP_ERROR = `mascotProp must be ${MASCOT_PROP_IDS.slice(0, -1).join(", ")}, or ${MASCOT_PROP_IDS.at(-1)}`;

export const mascotPropSchema = z.enum(MASCOT_PROP_IDS, { error: MASCOT_PROP_ERROR });

/** Picker and accessible-label names. */
export const MASCOT_PROP_NAMES: Record<MascotPropId, string> = {
  glasses: "Glasses",
  headset: "Headset",
  cap: "Cap",
  bowtie: "Bow tie",
  pencil: "Pencil",
  crown: "Crown",
};

/** Below this many pixels the prop is not drawn: it would be a smudge. */
export const MASCOT_PROP_MIN_PX = 24;

type Point = [number, number];
export type MascotPropShape =
  | { kind: "circle"; cx: number; cy: number; r: number; fill?: string; stroke?: string; strokeWidth?: number }
  | { kind: "rect"; x: number; y: number; width: number; height: number; rx?: number; fill?: string; stroke?: string; strokeWidth?: number }
  | { kind: "polygon"; points: Point[]; fill?: string; stroke?: string; strokeWidth?: number }
  | { kind: "polyline"; points: Point[]; stroke: string; strokeWidth: number };

const INK = "#22252b";

/** The artwork, in face space. Eyes rest at about x 80-158, y 106-148; the mouth sits under them. */
export const MASCOT_PROP_ART: Record<MascotPropId, MascotPropShape[]> = {
  glasses: [
    { kind: "circle", cx: 95, cy: 127, r: 24, fill: "rgba(255,255,255,0.12)", stroke: INK, strokeWidth: 7 },
    { kind: "circle", cx: 145, cy: 127, r: 24, fill: "rgba(255,255,255,0.12)", stroke: INK, strokeWidth: 7 },
    { kind: "polyline", points: [[119, 123], [121, 123]], stroke: INK, strokeWidth: 7 },
  ],
  headset: [
    { kind: "polyline", points: [[62, 122], [66, 86], [82, 60], [104, 48], [120, 46], [136, 48], [158, 60], [174, 86], [178, 122]], stroke: INK, strokeWidth: 8 },
    { kind: "rect", x: 52, y: 108, width: 18, height: 36, rx: 7, fill: INK },
    { kind: "rect", x: 170, y: 108, width: 18, height: 36, rx: 7, fill: INK },
    { kind: "polyline", points: [[62, 144], [70, 166], [96, 176]], stroke: INK, strokeWidth: 5 },
    { kind: "circle", cx: 100, cy: 176, r: 6, fill: INK },
  ],
  cap: [
    { kind: "polygon", points: [[74, 82], [78, 62], [92, 48], [120, 42], [148, 48], [162, 62], [166, 82]], fill: "#2563eb", stroke: INK, strokeWidth: 3 },
    { kind: "rect", x: 66, y: 78, width: 128, height: 10, rx: 5, fill: "#1d4ed8", stroke: INK, strokeWidth: 3 },
    { kind: "circle", cx: 120, cy: 42, r: 5, fill: "#1d4ed8" },
  ],
  bowtie: [
    { kind: "polygon", points: [[120, 196], [96, 183], [96, 209]], fill: "#b91c1c", stroke: INK, strokeWidth: 3 },
    { kind: "polygon", points: [[120, 196], [144, 183], [144, 209]], fill: "#b91c1c", stroke: INK, strokeWidth: 3 },
    { kind: "circle", cx: 120, cy: 196, r: 6, fill: "#7f1d1d", stroke: INK, strokeWidth: 2 },
  ],
  pencil: [
    { kind: "polygon", points: [[168, 70], [179, 65], [203, 125], [192, 130]], fill: "#f5b700", stroke: INK, strokeWidth: 3 },
    { kind: "polygon", points: [[192, 130], [203, 125], [201, 141]], fill: "#f4d3a1", stroke: INK, strokeWidth: 3 },
    { kind: "polygon", points: [[168, 70], [179, 65], [176, 59], [166, 63]], fill: "#e88aa0", stroke: INK, strokeWidth: 3 },
  ],
  crown: [
    { kind: "polygon", points: [[82, 66], [82, 38], [101, 54], [120, 30], [139, 54], [158, 38], [158, 66]], fill: "#f5c518", stroke: "#a16207", strokeWidth: 4 },
    { kind: "circle", cx: 120, cy: 56, r: 5, fill: "#dc2626" },
  ],
};

/** Runtime-safe read of an untrusted persisted or streamed prop id: unknown, missing or corrupt means no prop. */
export function botMascotProp(value: unknown): MascotPropId | null {
  return mascotPropSchema.safeParse(value).data ?? null;
}
