/** Writes stay ordered per thread. An isolated increase can take effect after a send.
 * A reduction must itself succeed, even when a later unrelated write succeeds. */
export class ThreadSettingsWrites {
  private readonly pending = new Map<string, { work: Promise<void>; wait?: Promise<void> }>();
  private readonly levels = new Map<string, { work: Promise<void>; hold: boolean; failedRoutine?: string }>();

  levelPending(threadId: string): Promise<void> | undefined {
    const level = this.levels.get(threadId);
    return level?.hold ? level.work : undefined;
  }

  /** Only a read started after a failed save can clear it for a fresh press. */
  routineRead() {
    const failed = [...this.levels].filter(([, level]) => level.failedRoutine);
    return (routines: { id: string; threadId?: string }[]) => {
      for (const [id, level] of failed) {
        if (this.levels.get(id) === level && routines.some(r => r.id === level.failedRoutine && r.threadId === id)) {
          this.levels.delete(id);
        }
      }
    };
  }

  write(threadId: string, save: () => Promise<void>, reconcile: () => Promise<void>, level?: "lower" | "raise", routineId?: string): Promise<void> {
    const previous = this.pending.get(threadId);
    let recovered = false;
    const work = (previous?.work ?? Promise.resolve()).catch(() => {}).then(save).catch(async error => {
      await reconcile();
      recovered = true;
      throw error;
    });
    this.pending.set(threadId, { work, wait: level ? previous?.wait : work });
    // Two picks can both look like increases against the same stale display.
    if (level) this.levels.set(threadId, { work, hold: level === "lower" || this.levels.has(threadId) });
    const finish = (ok: boolean) => {
      const current = this.pending.get(threadId);
      if (current?.work === work && (ok || level || recovered)) this.pending.delete(threadId);
      const held = this.levels.get(threadId);
      if (held?.work === work) {
        if (ok || recovered || !held.hold) this.levels.delete(threadId);
        else held.failedRoutine = routineId;
      }
    };
    void work.then(() => finish(true), () => finish(false));
    return work;
  }

  async ready(threadId: string, pressedLevel?: Promise<void>): Promise<void> {
    if (pressedLevel) await pressedLevel;
    for (;;) {
      const current = this.levelPending(threadId) ?? this.pending.get(threadId)?.wait;
      if (!current) return;
      await current;
      if (this.pending.get(threadId)?.wait === current && !this.levelPending(threadId)) return;
    }
  }
}
