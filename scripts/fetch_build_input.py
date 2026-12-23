# Copyright 2026 Ferrox Labs
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Fetch reviewed inputs using the same pins as the Node build scripts."""
import hashlib
import json
import os
import pathlib
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

PINS = json.loads(pathlib.Path(__file__).with_name("build-inputs.json").read_text())


# The same five rounds as fetch-build-input.mjs.
RETRY_WAITS = (8, 16, 32, 60)


def _reason(error):
    return f"HTTP {error.code}" if isinstance(error, urllib.error.HTTPError) else str(error) or type(error).__name__


def _final(error):
    """A 4xx (except 429), bad bytes or a refused URL fails the same way again."""
    if isinstance(error, urllib.error.HTTPError):
        return error.code != 429 and error.code < 500
    return isinstance(error, ValueError)


def fetch_input(url, destination, expected_sha=None, opener=urllib.request.urlopen):
    name, pin = next(((name, pin) for name, pin in PINS.items() if url in pin["urls"]), (None, None))
    if pin is None or (expected_sha is not None and expected_sha != pin["sha256"]):
        raise ValueError("Input has no matching reviewed sha256 pin")
    destination = pathlib.Path(destination)
    label = f"{name} {pathlib.PurePosixPath(urllib.parse.urlsplit(url).path).name}"
    left = [url] + [source for source in pin["urls"] if source != url]
    failures, tries = {}, len(RETRY_WAITS) + 1
    for attempt in range(1, tries + 1):
        for source in list(left):
            try:
                return _fetch_once(source, destination, pin, opener)
            except Exception as error:
                failures[source] = f"{urllib.parse.urlsplit(source).hostname}: {_reason(error)}"
                if _final(error):
                    left.remove(source)
                print(f"Build input {label}: try {attempt} of {tries} failed, {failures[source]}"
                      + (" (not retried)" if source not in left else ""), file=sys.stderr, flush=True)
        if not left or attempt == tries:
            break
        time.sleep(RETRY_WAITS[attempt - 1])
    raise ValueError(f"Build input download failed: {label} ({'; '.join(failures.values())})")


def _fetch_once(source, destination, pin, opener):
    if not source.startswith("https://"):
        raise ValueError("Build inputs require HTTPS")
    headers = {"Accept": "application/octet-stream"} if source.startswith("https://api.github.com/") else {}
    fd, temporary = tempfile.mkstemp(prefix=".build-input-", dir=destination.parent)
    try:
        with os.fdopen(fd, "wb") as output:
            with opener(urllib.request.Request(source, headers=headers), timeout=180) as response:
                if not response.geturl().startswith("https://"):
                    raise ValueError("Build input redirect requires HTTPS")
                digest, size = hashlib.sha256(), 0
                while True:
                    part = response.read(1024 * 1024)
                    if not part:
                        break
                    size += len(part)
                    if size > pin["bytes"]:
                        raise ValueError("Build input bytes limit exceeded")
                    digest.update(part)
                    output.write(part)
                # http.client ends a sized read() quietly when the connection drops: that is transport trouble, not bad bytes.
                expected = getattr(response, "length", None)
                if expected:
                    raise ConnectionError(f"connection closed with {expected} bytes missing")
        if size != pin["bytes"] or digest.hexdigest() != pin["sha256"]:
            raise ValueError("Build input size or sha256 mismatch")
        os.replace(temporary, destination)
        return destination
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
