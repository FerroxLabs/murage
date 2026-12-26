#!/bin/bash
# container.sh <tree with node_modules and release/linux-unpacked> <new out dir> <container name> [journeys.mjs arguments]: Linux, no network.
# JOURNEY_IMAGE holds the desktop libraries, Xvfb and git; JOURNEY_NODE a folder with a node binary; JOURNEY_OLD an unpacked previous version (optional).
set -eu
T=$(cd "${1:?}" && pwd); mkdir -p "${2:?}"; O=$(cd "$2" && pwd); N=${3:?}; shift 3; chmod 777 "$O"
V=(-v "$T:/g:ro" -v "$O:/ev" -v "${JOURNEY_NODE:?}:/nodebin:ro" -v "$(cd "$(dirname "$0")" && pwd):/g-journeys:ro" -v "$(cd "$(dirname "$0")/../../server" && pwd)/engine-signin-recipe.ts:/g-recipe.ts:ro"); A=(); [ -z "${JOURNEY_OLD:-}" ] || { V+=(-v "$JOURNEY_OLD:/old:ro"); A=(--old /old/murage); }
[ -z "${JOURNEY_MORE:-}" ] || read -r -a MORE <<< "$JOURNEY_MORE"
exec docker run --init --rm --name "$N" --label owner=journeys --user "${JOURNEY_USER:-2001:2001}" --cpus 8 --memory 16g --shm-size 1g --network none "${MORE[@]:-"--log-driver=json-file"}" -e HOME=/tmp/home "${V[@]}" -w /ev "${JOURNEY_IMAGE:?}" bash -c '
export PATH=/nodebin:$PATH; mkdir -p /tmp/home /tmp/j/scripts/journeys /tmp/j/server; ln -s /g/node_modules /tmp/node_modules; cp /g-journeys/*.mjs /tmp/j/scripts/journeys/; cp /g-recipe.ts /tmp/j/server/engine-signin-recipe.ts; (Xvfb :9 -screen 0 1440x900x24 >/dev/null 2>&1 &); sleep 1
export DISPLAY=:9; exec node /tmp/j/scripts/journeys/journeys.mjs --app /g/release/linux-unpacked/murage --out /ev/run "$@"' _ "${A[@]}" "$@"
