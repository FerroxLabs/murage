import type { NotifySurfaces } from "../shared/notify-surfaces.mjs";

export function createNotifySurfaces(options: { profileDir: string; platform: string }): {
  get(): NotifySurfaces;
  set(key: string, value: unknown): NotifySurfaces;
  readonly trusted: boolean;
};
