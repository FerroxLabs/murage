# Baileys advisory release evidence

Checked 2026-12-26 against the repository's published security advisories and the npm registry. Newest first:

| Advisory | Severity | Affected | Fixed in |
|---|---|---|---|
| GHSA-x2pr-g2wh-m7pq (retry receipts for group and status messages answered without checking the requester) | medium | <= 7.3.0 | 7.3.1 |
| GHSA-pp2h-42hr-fw78 (media key and sync secrets in the library's log) | medium | <= 7.3.0 | 7.3.1 |
| GHSA-9xf3-r85r-v86j (no size limit on downloaded history) | medium | <= 7.3.0 | 7.3.1 |
| GHSA-mxpf-29q3-gxf6 (no size limit on inline history) | medium | <= 7.3.0 | 7.3.1 |
| GHSA-7jgx-6q7c-cxq7 (crafted video read by ffmpeg) | low | <= 7.3.0 | 7.3.1 |
| GHSA-jh5r-fcvq-7393 (history authorization compares only the user part) | low | <= 7.3.0 | 7.3.1 |
| GHSA-gr39-hf76-ppfv (LID-to-PN mapping poisoning from a call offer) | critical | >= 7.1.1, < 7.2.2 | 7.2.2 |
| GHSA-xq6x-f65q-gm4j (Noise certificate chain not checked) | high | <= 7.0.1 | 7.0.2 |
| GHSA-mchp-4q3r-rw7m (retry receipts re-send received messages) | high | <= 7.0.1 | 7.0.2 |
| GHSA-mpch-h3qj-2v56 (process crash from media or malformed stanzas) | high | <= 7.0.1 | 7.0.2 |
| GHSA-j837-5w38-8ccf (media host chosen by the sender, MAC not checked) | medium | <= 7.0.1 | 7.0.2 |
| GHSA-cwvh-p3gm-x27q (request forgery through link previews) | medium | <= 7.0.1 | 7.0.2 |
| GHSA-6v5f-rv4q-qmqr (sender key ids outside the auth folder on Windows) | low | <= 7.0.1 | 7.0.2 |
| GHSA-qvv5-jq5g-4cgg (message upsert and history sync spoofing) | critical | < 7.0.0-rc12, < 6.7.22 | 7.0.0-rc12, 6.7.22 |

Pinned here: 7.3.0. It is outside the ranges of every high and critical advisory above, and inside the six medium and low ones fixed in 7.3.1, published 2026-12-25; 7.0.0-rc14, which it replaces, is inside those six as well. Moving to 7.3.1 is open before release. Its registry integrity equals the lockfile integrity in `advisory.json`, which records the newest critical advisory.

`check:whatsapp-inventory` refuses release qualification unless this record matches the staged Baileys version and lockfile integrity. Re-check before each release that changes the Baileys pin.
