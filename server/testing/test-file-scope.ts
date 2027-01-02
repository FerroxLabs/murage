/** vitest files run under server/testing/setup.ts: HOME is a mkdtemp under os.tmpdir(), MURAGE_DATA_DIR is deleted before any
 *  import, and installSafeWipeGuard() makes every recursive fs delete refuse the account's real ~/.murage, any home, the
 *  checkout and live leases. */
export const VITEST_INCLUDE: RegExp[] = [/^server\/.*\.test\.ts$/, /^electron\/.*\.test\.mjs$/, /^src\/.*\.test\.ts$/, /^shared\/.*\.test\.ts$/, /^companion\/.*\.test\.ts$/, /^scripts\/.*\.test\.mjs$/, /^tools\/.*\.test\.ts$/];
