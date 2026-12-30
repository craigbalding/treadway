"""Verify Treadway HttpSession performs bounded reads on text/event-stream (SSE) endpoints."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
import time

from treadway.sessions import HttpSession


class _SSEHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        return

    def do_GET(self):
        if self.path == "/sse-event":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            try:
                self.wfile.write(b"event: connected\ndata: {\"ok\":true}\n\n")
                self.wfile.flush()
                # Hold stream open indefinitely like a real SSE server
                time.sleep(5.0)
            except OSError:
                pass
        elif self.path == "/sse-silent":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            try:
                time.sleep(5.0)
            except OSError:
                pass
        else:
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error":"not found"}')


def test_sse_stream_returns_promptly_after_first_event_and_does_not_hang():
    server = ThreadingHTTPServer(("127.0.0.1", 0), _SSEHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        sess = HttpSession(actor="admin", origin=f"http://127.0.0.1:{port}", sse_read_seconds=0.4)

        t0 = time.monotonic()
        obs = sess.request("/sse-event", timeout_seconds=10.0)
        elapsed = time.monotonic() - t0
        assert obs.status == 200
        assert obs.complete is True
        assert b"event: connected" in obs.body
        assert elapsed < 2.0, f"SSE read hung instead of returning after first event ({elapsed:.2f}s)"

        t1 = time.monotonic()
        silent = sess.request("/sse-silent", timeout_seconds=10.0)
        elapsed_silent = time.monotonic() - t1
        assert silent.status == 200
        assert silent.complete is True
        assert elapsed_silent < 2.0, f"Silent SSE read ignored sse_read_seconds ({elapsed_silent:.2f}s)"
    finally:
        server.shutdown()
        server.server_close()
