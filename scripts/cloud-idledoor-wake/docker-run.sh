#!/bin/bash
# q1026-idledoor wake witness launcher. Usage: docker-run.sh <unpacked Electron 45.5.0 linux-x64 dir> <checkout with node_modules>
# Build the image once (network only for this), with the fleet labels:
#   docker build --label owner=mc63 --label purpose=q1026-idle-wake --label expires_at=<YYYY-MM-DD> -t q1026-idledoor-keyring:r5 scripts/cloud-idledoor-wake
# The run is --network none, as uid/gid 2001:2001, with the same fleet labels (EXPIRES overrides expires_at).
# Exit 0 = GREEN; 1 = RED or SETUP-FAIL (the WITNESS line says which, with the failing wake.mjs line).
set -u
EL=${1:?electron dir}; APP=${2:?checkout}
HOST=h-0123456789abcdef0123456789abcdef.murage.ai
EXPIRES=${EXPIRES:-$(date -u -d '+14 days' +%F)}
IMAGE=q1026-idledoor-keyring:r5; LABELS=(--label owner=mc63 --label purpose=q1026-idle-wake --label "expires_at=$EXPIRES")
# dbus-daemon refuses a uid with no passwd entry: the image's passwd/group plus one "wake" user for 2001, mounted read-only.
ETC=$(mktemp -d); trap 'rm -rf -- "${ETC:?}"' EXIT
docker run --rm --network none --user 2001:2001 "${LABELS[@]}" "$IMAGE" cat /etc/passwd > "$ETC/passwd" || exit 1
docker run --rm --network none --user 2001:2001 "${LABELS[@]}" "$IMAGE" cat /etc/group > "$ETC/group" || exit 1
echo "wake:x:2001:2001::/tmp/wake-home:/bin/bash" >> "$ETC/passwd"; echo "wake:x:2001:" >> "$ETC/group"; chmod 644 "$ETC/passwd" "$ETC/group"; chmod 755 "$ETC"
docker run --init --rm --network none --add-host "$HOST:127.0.0.1" --sysctl net.ipv4.ip_unprivileged_port_start=0 \
  --user 2001:2001 "${LABELS[@]}" -v "$ETC/passwd:/etc/passwd:ro" -v "$ETC/group:/etc/group:ro" \
  -e HOME=/tmp/wake-home --shm-size 1g -v "$EL:/el:ro" -v "$APP:/app:ro" "$IMAGE" \
  dbus-run-session -- bash /app/scripts/cloud-idledoor-wake/run.sh /el/electron /app "https://$HOST"
