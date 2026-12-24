# Copyright 2026 Ferrox Labs
# SPDX-License-Identifier: AGPL-3.0-or-later
import hashlib
import http.server
import io
import pathlib
import socket
import struct
import tempfile
import threading
import unittest
import urllib.request
from unittest.mock import patch
import fetch_build_input as download

GOOD = b"reviewed bytes"


class Response(io.BytesIO):
    def geturl(self):
        return "https://fixture.example/input"


class PinnedInputs(unittest.TestCase):
    def test_corruption_fallback_and_failed_atomic_write(self):
        good = b"reviewed bytes"
        pin = {"urls": ["https://primary.example/input", "https://mirror.example/input"],
               "sha256": hashlib.sha256(good).hexdigest(), "bytes": len(good)}
        with tempfile.TemporaryDirectory() as root, patch.object(download, "PINS", {"fixture": pin}):
            output = pathlib.Path(root) / "archive"
            calls = []

            def serve(request, **_):
                calls.append(request.full_url)
                return Response(good if len(calls) == 2 else b"poison")

            download.fetch_input(pin["urls"][0], output, pin["sha256"], serve)
            self.assertEqual(output.read_bytes(), good)
            self.assertEqual(calls, pin["urls"])
            with self.assertRaises(ValueError):
                download.fetch_input(pin["urls"][0], output, pin["sha256"], lambda *a, **kw: Response(b"poison"))
            self.assertEqual(output.read_bytes(), good)
            self.assertEqual(list(pathlib.Path(root).iterdir()), [output])
            with self.assertRaises(ValueError):
                download.fetch_input(pin["urls"][0], output, "0" * 64, serve)

    def fetch_from_server(self, answers):
        """fetch_input over a real socket: urlopen meets the scripted statuses, resets and cut bodies of a local server."""
        asked, waits = [], []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                answer = answers[min(len(asked), len(answers) - 1)]
                asked.append(self.path)
                if isinstance(answer, int):
                    return self.send_error(answer)
                if answer == "reset":
                    self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
                    return self.connection.close()
                self.send_response(200)
                self.send_header("Content-Length", str(len(GOOD)))
                self.end_headers()
                self.wfile.write(GOOD[:4] if answer == "cut" else answer)

            def log_message(self, *_):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()

        def opener(request, timeout):
            response = urllib.request.urlopen(f"http://127.0.0.1:{server.server_port}/input", timeout=timeout)
            response.geturl = lambda: request.full_url
            return response

        pin = {"urls": ["https://primary.example/archive.tar.gz"], "sha256": hashlib.sha256(GOOD).hexdigest(), "bytes": len(GOOD)}
        try:
            with tempfile.TemporaryDirectory() as root, patch.object(download, "PINS", {"D999": pin}), patch("time.sleep", waits.append):
                output = pathlib.Path(root) / "archive"
                try:
                    download.fetch_input(pin["urls"][0], output, pin["sha256"], opener)
                    result = output.read_bytes()
                except ValueError as error:
                    result = str(error)
                self.assertEqual([p.name for p in pathlib.Path(root).iterdir()], ["archive"] if result == GOOD else [])
            return result, len(asked), waits
        finally:
            server.shutdown()
            server.server_close()

    def test_transport_trouble_is_retried(self):
        for trouble in (504, 429, "reset", "cut"):
            with self.subTest(trouble):
                self.assertEqual(self.fetch_from_server([trouble, GOOD]), (GOOD, 2, [8]))

    def test_retries_are_bounded_and_name_the_input_and_host(self):
        self.assertEqual(self.fetch_from_server([504]),
                         ("Build input download failed: D999 archive.tar.gz (primary.example: HTTP 504)", 5, [8, 16, 32, 60]))

    def test_4xx_is_never_retried(self):
        self.assertEqual(self.fetch_from_server([404, GOOD]),
                         ("Build input download failed: D999 archive.tar.gz (primary.example: HTTP 404)", 1, []))

    def test_retried_bytes_are_verified_and_a_mismatch_is_never_retried(self):
        self.assertEqual(self.fetch_from_server([504, b"x" * len(GOOD), GOOD]),
                         ("Build input download failed: D999 archive.tar.gz (primary.example: Build input size or sha256 mismatch)", 2, [8]))


if __name__ == "__main__":
    unittest.main()
