#!/bin/bash
# q1026-idledoor wake witness, inside the keyring image (Dockerfile here): a session bus, an unlocked login keyring (real Secret
# Service), a fixture TLS cert for the home's name, then the driver under xvfb. Usage: run.sh <electron binary> <app dir> <origin>
set -euo pipefail
export HOME=/tmp/wake-home; T=/tmp/wake; mkdir -p "$HOME" "$T"
echo -n "fixture-login" | gnome-keyring-daemon --unlock --components=secrets >/dev/null
gnome-keyring-daemon --start --components=secrets >/dev/null
host=${3#https://}
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj "/CN=$host" -addext "subjectAltName=DNS:$host" -keyout "$T/home.key" -out "$T/home.crt" 2>/dev/null
cd "$2" && exec xvfb-run -a node scripts/cloud-idledoor-wake/wake.mjs "$1" "$2" "$3" "$T"
