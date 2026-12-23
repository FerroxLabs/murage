# SPDX-License-Identifier: AGPL-3.0-or-later
# Build the packaged payload on Linux for this image's architecture first.
# No installer, dependency download, credentials, or checkout enters a layer.
# Node 24.24.0: the December 2026 Node security release (CVE-2026-143941/2/3/8) on the 24.x line.
FROM node:24.24.0-bookworm@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624
WORKDIR /opt/murage
COPY dist-server/ dist-server/
COPY dist/ dist/
COPY scripts/container-image-health.mjs scripts/container-image-health.mjs
COPY LICENSE NOTICE ./
RUN node --input-type=module -e 'import fs from "node:fs"; import {createRequire} from "node:module"; const manifest=JSON.parse(fs.readFileSync("dist-server/memory-runtime-manifest.json")); if(manifest.platform!==process.platform || manifest.arch!==process.arch) throw Error("Build the runtime for this image architecture."); fs.accessSync("dist-server/index.js"); fs.accessSync("dist/index.html"); const addon=createRequire(import.meta.url)("./dist-server/resources/engine-exclusion.node"); if(typeof addon.ioMeterTotal!=="function") throw Error("Build the native runtime first.");' \
 && mkdir /data && chown node:node /data \
 && find / -xdev -type f -perm /6000 -exec chmod ug-s {} +
# The server needs no setuid/setgid program (su, passwd, mount, ssh-keysign, unix_chkpwd...): none is left, so glibc
# CVE-2026-136270 (OUTPUT_CHARSET via an AT_SECURE program) has nothing to run, whatever libc6 the base carries.
ENV NODE_ENV=production MURAGE_DATA_DIR=/data/murage MURAGE_STATIC_DIR=/opt/murage/dist MURAGE_RESOURCES_PATH=/opt/murage/dist-server/resources
USER node
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD ["node", "scripts/container-image-health.mjs"]
CMD ["node", "dist-server/index.js"]
