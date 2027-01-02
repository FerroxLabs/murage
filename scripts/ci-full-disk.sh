#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
set -euo pipefail

sudo mkdir /strict
trap 'sudo rmdir /strict' EXIT
sudo mount -t tmpfs -o "size=700m,mode=0700,uid=$(id -u),gid=$(id -g),nosuid,nodev,exec" tmpfs /strict
trap 'sudo umount /strict && sudo rmdir /strict' EXIT
node node_modules/vitest/vitest.mjs run --no-file-parallelism --reporter=default --reporter=github-actions "$@"
