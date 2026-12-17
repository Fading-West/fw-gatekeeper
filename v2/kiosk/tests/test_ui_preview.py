"""Camera preview over real loopback HTTP: Chromium-style multipart parsing, concurrent and reconnecting
clients, and the /frame.jpg snapshot the page polls. No camera, model, or Convex required."""
import re
import socket
import threading
import time
import unittest
from types import SimpleNamespace
from unittest import mock

import cv2
import numpy as np

from fwg_kiosk import ui


def colliding_frames(n=3):
    """Real camera-sized frames whose 320x240 preview JPEG contains b"--f" (the old one-letter boundary)."""
    rng, found = np.random.default_rng(1), []
    while len(found) < n:
        img = np.clip(rng.normal(128, 40, (480, 640, 3)), 0, 255).astype(np.uint8)
        if b"--f" in cv2.imencode(".jpg", cv2.resize(img, (320, 240)))[1].tobytes():  # what the server sends
            found.append(SimpleNamespace(bgr=img))
    return found


def solid(i):
    return SimpleNamespace(bgr=np.full((480, 640, 3), (i * 37 % 256, i * 91 % 256, i * 53 % 256), np.uint8))


class Kiosk:
    """`latest` returns the next frame on every read, like a live camera."""

    def __init__(self, frames):
        self.frames, self.i, self.stopping = frames, 0, threading.Event()

    @property
    def latest(self):
        self.i += 1
        return self.frames[self.i % len(self.frames)] if self.frames else None


class PreviewTests(unittest.TestCase):
    def start(self, frames):
        self.kiosk = Kiosk(frames)
        self.server = ui.serve(self.kiosk, host="127.0.0.1", port=0)
        self.port = self.server.server_address[1]
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.kiosk.stopping.set)

    def get(self, path, until, timeout=10.0):
        """Raw HTTP/1.1 GET; reads until `until(body)` is true or the response ends."""
        s = socket.create_connection(("127.0.0.1", self.port), timeout=timeout)
        try:
            s.sendall(f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n\r\n".encode())
            data, deadline = b"", time.monotonic() + timeout
            while b"\r\n\r\n" not in data or not until(data.split(b"\r\n\r\n", 1)[1]):
                if time.monotonic() > deadline:
                    break
                chunk = s.recv(65536)
                if not chunk:
                    break
                data += chunk
            head, _, body = data.partition(b"\r\n\r\n")
            return head.decode("latin-1"), body
        finally:
            s.close()

    def chromium_parts(self, head, body):
        """Split like Chromium's MultipartImageResourceParser: at every "--boundary", wherever it occurs."""
        boundary = re.search(r"boundary=([^;\r\n]+)", head).group(1).strip('"').encode()
        marker = b"--" + boundary
        parts = []
        for raw in body.split(marker)[1:-1]:  # the last one may still be arriving
            m = re.search(rb"\n\r?\n", raw)
            self.assertIsNotNone(m, "part without headers")
            parts.append(raw[m.end():].removesuffix(b"\n").removesuffix(b"\r"))
        return parts

    def test_every_stream_part_decodes_even_when_jpeg_bytes_contain_old_boundary(self):
        self.start(colliding_frames())
        head, body = self.get("/stream.mjpg", lambda b: b.count(b"\xff\xd9") >= 6)
        parts = self.chromium_parts(head, body)
        self.assertGreaterEqual(len(parts), 4)
        for p in parts:  # a part that fails to decode makes Chromium abort the whole <img> stream
            img = cv2.imdecode(np.frombuffer(p, np.uint8), cv2.IMREAD_COLOR)
            self.assertIsNotNone(img, "Chromium would stop the preview on this part")
            self.assertEqual(img.shape, (240, 320, 3))
        self.assertGreaterEqual(len(ui.BOUNDARY), 24)

    def test_stream_parts_carry_content_length(self):
        self.start([solid(i) for i in range(4)])
        head, body = self.get("/stream.mjpg", lambda b: b.count(b"\xff\xd9") >= 3)
        for m in re.finditer(rb"Content-Length: (\d+)\r\n\r\n", body):
            start = m.end()
            if start + int(m.group(1)) <= len(body):
                payload = body[start:start + int(m.group(1))]
                self.assertTrue(payload.startswith(b"\xff\xd8") and payload.endswith(b"\xff\xd9"))
        self.assertGreaterEqual(len(re.findall(rb"Content-Length: \d+", body)), 2)

    def test_frame_containing_the_boundary_is_never_sent(self):
        self.start([solid(1), solid(2)])
        real = ui._jpeg
        poisoned = {"n": 0}

        def jpeg(frame):
            b = real(frame)
            poisoned["n"] += 1
            if poisoned["n"] % 2:  # a valid JPEG with a comment segment that spells the boundary
                com = b"\r\n--" + ui.BOUNDARY.encode() + b"\r\n\r\n"
                b = b[:2] + b"\xff\xfe" + (len(com) + 2).to_bytes(2, "big") + com + b[2:]
            return b
        with mock.patch.object(ui, "_jpeg", jpeg):
            head, body = self.get("/stream.mjpg", lambda b: b.count(b"\xff\xd9") >= 3)
        parts = self.chromium_parts(head, body)
        self.assertGreaterEqual(len(parts), 2)
        for p in parts:
            self.assertIsNotNone(cv2.imdecode(np.frombuffer(p, np.uint8), cv2.IMREAD_COLOR))

    def test_two_concurrent_clients_and_a_reconnect_all_receive_new_frames(self):
        self.start([solid(i) for i in range(50)])
        results = {}

        def client(name):
            head, body = self.get("/stream.mjpg", lambda b: b.count(b"\xff\xd9") >= 8)
            results[name] = self.chromium_parts(head, body)
        threads = [threading.Thread(target=client, args=(n,)) for n in ("a", "b")]
        for t in threads:
            t.start()
        for t in threads:
            t.join(15)
        client("reconnect")
        for name in ("a", "b", "reconnect"):
            with self.subTest(client=name):
                self.assertGreaterEqual(len(set(results[name])), 5, "client stopped receiving new frames")

    def test_frame_jpg_returns_the_current_frame_each_time(self):
        self.start([solid(i) for i in range(3)])
        seen = set()
        for _ in range(3):
            head, body = self.get("/frame.jpg", lambda b: b.endswith(b"\xff\xd9"))
            self.assertIn("200", head.split("\r\n")[0])
            self.assertRegex(head, r"Content-Type: image/jpeg")
            self.assertRegex(head, r"(?i)cache-control: no-store")
            self.assertEqual(int(re.search(r"Content-Length: (\d+)", head).group(1)), len(body))
            self.assertEqual(cv2.imdecode(np.frombuffer(body, np.uint8), cv2.IMREAD_COLOR).shape, (240, 320, 3))
            seen.add(body)
        self.assertEqual(len(seen), 3)

    def test_frame_jpg_without_camera_frame_is_503(self):
        self.start([])
        head, _ = self.get("/frame.jpg", lambda b: b.endswith(b"}"))
        self.assertIn("503", head.split("\r\n")[0])

    def test_page_polls_snapshots_instead_of_a_multipart_img(self):
        page = ui.PAGE
        self.assertNotIn("stream.mjpg", page)
        self.assertIn("fetch('/frame.jpg'", page)
        self.assertIn("ac.abort()", page)  # a hung request cannot stall the preview
        self.assertRegex(page, r"finally\{[^}]*setTimeout\(preview,")  # always schedules the next frame
        script = page.split("<script>")[1]
        self.assertNotIn("$('prev').src", script.split("async function preview")[0])
        self.assertNotRegex(page, r"#prev\{[^}]*display:none")


if __name__ == "__main__":
    unittest.main()
