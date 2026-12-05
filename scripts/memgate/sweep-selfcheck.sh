#!/bin/bash
# q1024-memgate: witness for the stale-run sweep (memgate.sh sweep_old, run through MG_SWEEP_ONLY=1). usage: [SC_ONLY=1|2|3] sweep-selfcheck.sh <script>
#  1 an old dir the rig did NOT mark (another rig's, same name pattern) survives;   2 an old marked dir whose container is gone is removed;
#  3 when `docker ps` itself FAILS (daemon down) a marked old dir survives (a failed call is not "no container").
# SC_ONLY runs one scenario alone, so a base run of scenario 3 is not stopped by scenario 1 failing first (Astra 901fcaa203).
# Fixture dirs and a fake docker live under a private mktemp dir; MG_SWEEP_MIN=-1 makes every dir old.
set -u
T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT
S=${SC_ONLY:-all}; want() { [ "$S" = all ] || [ "$S" = "$1" ]; }
mk() { mkdir -p $T/$1/aaaaaaaaaa-20261128T000000Z-111 $T/$1/bbbbbbbbbb-20261128T000000Z-222; : > $T/$1/bbbbbbbbbb-20261128T000000Z-222/.memgate-run; }
mkdir -p $T/bin; printf '#!/bin/sh\nexit 0\n' > $T/bin/docker-ok; printf '#!/bin/sh\nexit 1\n' > $T/bin/docker-down; chmod +x $T/bin/docker-ok $T/bin/docker-down
sweep() { PATH=$T/bin:$PATH MG_SWEEP_ONLY=1 MG_SWEEP_MIN=-1 bash "${1:?script}" $T/$2 > /dev/null 2>&1; }
if want 1; then
mk one; ln -sf docker-ok $T/bin/docker; sweep "${1:?script}" one
[ -d $T/one/aaaaaaaaaa-20261128T000000Z-111 ] || { echo "SWEEP-CHECK FAIL: an unmarked foreign run dir was removed (sweep-selfcheck.sh:$LINENO)"; exit 1; }
[ ! -d $T/one/bbbbbbbbbb-20261128T000000Z-222 ] || { echo "SWEEP-CHECK FAIL: a marked stale run dir was kept (sweep-selfcheck.sh:$LINENO)"; exit 1; }
fi
if want 3; then
mk two; ln -sf docker-down $T/bin/docker; sweep "${1:?script}" two
[ -d $T/two/bbbbbbbbbb-20261128T000000Z-222 ] || { echo "SWEEP-CHECK FAIL: a marked dir was removed while docker was failing (sweep-selfcheck.sh:$LINENO)"; exit 1; }
fi
echo "SWEEP-CHECK PASS"
