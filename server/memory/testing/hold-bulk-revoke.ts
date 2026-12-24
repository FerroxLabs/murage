export const openFixtureBulk = "SELECT revoke_id FROM memory_revoke_jobs WHERE state='seeding' AND json_extract(root,'$.cause')='m22-bulk-fixture'";

/** Hold the release writer in the same seeding state that an interrupted U2 upgrade can leave on disk. */
export function holdBulkRevoke(gate: string): string {
  return `{
    const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith('/server/memory/revoke-commit.ts')) return loaded;
      const anchor = 'function commitRevokeIn(tx: DatabaseSync, root: RevokeRoot, options: RevokeOptions): number {';
      const source = String(loaded.source);
      if (source.split(anchor).length !== 2) throw Error('M22 bulk fixture anchor changed');
      const add = \` if (options.into === undefined && root.kind === 'memory' && root.cause === 'forget') {
        const held = () => process.getBuiltinModule('node:fs').existsSync(\${JSON.stringify(${JSON.stringify(gate)})});
        if (held()) {
          const into = openBulkRevoke(tx, 'm22-bulk-fixture', false);
          options = { ...options, into };
          const release = setInterval(() => {
            if (held()) return;
            clearInterval(release);
            tx.exec('BEGIN IMMEDIATE');
            try { activateBulkRevoke(tx, into); tx.exec('COMMIT'); }
            catch (error) { tx.exec('ROLLBACK'); throw error; }
          }, 20);
          release.unref();
        }
      }\`;
      return { ...loaded, source: source.replace(anchor, anchor + add) };
    } });
  }`;
}
