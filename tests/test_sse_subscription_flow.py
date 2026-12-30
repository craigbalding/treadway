"""Tests for Treadway SSESubscriptionFlow and concurrent REST-write -> SSE capture."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import queue
import threading
import time

from treadway.sessions import HttpSession
from treadway.sse import (
    SSESubscriptionFlow,
    parse_sse_frames,
    run_sse_cross_transaction_flow,
)


class _BroadcastState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.subscribers: list[queue.Queue[bytes]] = []
        self.last_event_ids: list[str | None] = []

    def subscribe(self, last_event_id: str | None) -> queue.Queue[bytes]:
        q: queue.Queue[bytes] = queue.Queue()
        with self.lock:
            self.subscribers.append(q)
            self.last_event_ids.append(last_event_id)
        return q

    def unsubscribe(self, q: queue.Queue[bytes]) -> None:
        with self.lock:
            if q in self.subscribers:
                self.subscribers.remove(q)

    def publish(self, frame: bytes) -> None:
        with self.lock:
            targets = list(self.subscribers)
        for q in targets:
            q.put(frame)


def _make_server():
    state = _BroadcastState()

    class _Handler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, *_args):
            return

        def _send_chunk(self, payload: bytes) -> None:
            self.wfile.write(f'{len(payload):x}\r\n'.encode('ascii') + payload + b'\r\n')
            self.wfile.flush()

        def do_GET(self):
            if self.path == '/stream/denied':
                body = b'{"error":"forbidden"}'
                self.send_response(403)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.send_header('Connection', 'close')
                self.end_headers()
                self.wfile.write(body)
                return

            if self.path == '/stream/orders':
                last_id = self.headers.get('Last-Event-ID')
                q = state.subscribe(last_id)
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
                self.send_header('Cache-Control', 'no-cache')
                self.send_header('Transfer-Encoding', 'chunked')
                self.send_header('Connection', 'close')
                self.end_headers()
                try:
                    self._send_chunk(b':keepalive\n\nevent: connected\ndata: {"ok":true}\n\n')
                    if last_id:
                        replay = f'id: {last_id}-replayed\nevent: order_created\ndata: {{"replayed":true}}\n\n'.encode()
                        self._send_chunk(replay)
                    deadline = time.monotonic() + 4.0
                    while time.monotonic() < deadline:
                        try:
                            frame = q.get(timeout=0.05)
                        except queue.Empty:
                            continue
                        self._send_chunk(frame)
                    self.wfile.write(b'0\r\n\r\n')
                    self.wfile.flush()
                except OSError:
                    pass
                finally:
                    state.unsubscribe(q)
                return

            body = b'{"error":"not_found"}'
            self.send_response(404)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Connection', 'close')
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            length = int(self.headers.get('Content-Length') or '0')
            body = self.rfile.read(length) if length else b'{}'
            if self.path == '/orders':
                payload = json.loads(body.decode('utf-8'))
                frame = (
                    f'id: evt-42\n'
                    f'event: order_created\n'
                    f'data: {json.dumps({"order_id": payload.get("id", "pentest-1"), "owner": "alice"})}\n\n'
                ).encode('utf-8')
                state.publish(frame)
                resp_body = b'{"created":true}'
                self.send_response(201)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(resp_body)))
                self.send_header('Connection', 'close')
                self.end_headers()
                self.wfile.write(resp_body)
                return
            self.send_response(404)
            self.send_header('Content-Length', '0')
            self.send_header('Connection', 'close')
            self.end_headers()

    server = ThreadingHTTPServer(('127.0.0.1', 0), _Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, state


def test_parse_sse_frames_handles_multiline_comments_and_ids():
    raw = (
        b': comment line\n\n'
        b'event: connected\ndata: {"ok":true}\n\n'
        b'id: 101\nretry: 3000\nevent: order_update\ndata: line1\ndata: line2\n\n'
        b'data: implicit-message\n\n'
    )
    events = parse_sse_frames(raw)
    assert len(events) == 3
    assert events[0].event == 'connected'
    assert events[0].is_keepalive() is True
    assert events[1].event == 'order_update'
    assert events[1].event_id == '101'
    assert events[1].retry_ms == 3000
    assert events[1].data == 'line1\nline2'
    assert events[1].is_keepalive() is False
    assert events[2].event == 'message'
    assert events[2].data == 'implicit-message'


def test_sse_subscription_captures_concurrent_rest_write_and_stops_cleanly():
    server, state = _make_server()
    port = server.server_address[1]
    origin = f'http://127.0.0.1:{port}'
    try:
        observer = HttpSession(actor='bob', origin=origin)
        trigger = HttpSession(actor='alice', origin=origin)

        t0 = time.monotonic()
        res = run_sse_cross_transaction_flow(
            observer,
            trigger,
            sse_path='/stream/orders',
            trigger_path='/orders',
            trigger_method='POST',
            trigger_body={'id': 'pentest-ord-99'},
            settle_seconds=0.25,  # spans multiple poll slices to verify socket stays alive
            post_trigger_seconds=1.5,
            max_seconds=3.0,
        )
        elapsed = time.monotonic() - t0
        assert elapsed < 2.5, f'Expected prompt teardown, took {elapsed:.2f}s'
        assert res.flow_type == 'sse_cross_transaction'
        assert res.outcome == 'allowed'
        biz = res.details['business_events_after_trigger']
        assert len(biz) == 1
        assert biz[0]['event'] == 'order_created'
        assert biz[0]['event_id'] == 'evt-42'
        assert 'pentest-ord-99' in biz[0]['data']
        assert biz[0]['received_at_unix'] >= res.details['trigger_started_unix'] - 0.05
    finally:
        server.shutdown()
        server.server_close()


def test_sse_subscription_last_event_id_and_denied_stream():
    server, state = _make_server()
    port = server.server_address[1]
    origin = f'http://127.0.0.1:{port}'
    try:
        sess = HttpSession(actor='bob', origin=origin)
        with SSESubscriptionFlow(sess, '/stream/denied', max_seconds=2.0) as sub:
            assert sub.wait_connected(timeout=2.0) is True
        cap_denied = sub.capture()
        assert cap_denied.status == 403
        assert cap_denied.stop_reason == 'non_sse_status'
        assert cap_denied.events == ()

        with SSESubscriptionFlow(sess, '/stream/orders', last_event_id='evt-10', max_seconds=2.0, max_events=2) as sub2:
            assert sub2.wait_connected(timeout=2.0) is True
            assert sub2.wait_for_business_event(timeout=1.5) is True
        cap_replay = sub2.capture()
        assert cap_replay.status == 200
        assert state.last_event_ids[-1] == 'evt-10'
        biz = cap_replay.business_events()
        assert len(biz) == 1
        assert biz[0].event_id == 'evt-10-replayed'
        obs = cap_replay.to_observation()
        assert obs.status == 200
        assert b'evt-10-replayed' in obs.body
    finally:
        server.shutdown()
        server.server_close()


def test_sse_cross_transaction_no_leak_and_silent_timeout():
    server, _state = _make_server()
    port = server.server_address[1]
    origin = f'http://127.0.0.1:{port}'
    try:
        observer = HttpSession(actor='bob', origin=origin)
        trigger = HttpSession(actor='alice', origin=origin)

        # Trigger hits a non-broadcasting path (or observer never receives a business event)
        with SSESubscriptionFlow(observer, '/stream/orders', max_seconds=0.35) as sub:
            assert sub.wait_connected(timeout=2.0) is True
            assert sub.wait_for_business_event(timeout=0.25) is False
        cap = sub.capture()
        assert cap.status == 200
        assert cap.business_events() == ()
        assert len(cap.events) == 1  # only the 'connected' keepalive frame
        assert cap.stop_reason in {'stopped', 'max_seconds'}

        # Verify re-export from verification_flows works cleanly without circular import
        from treadway.verification_flows import (
            SSESubscriptionFlow as VFSSESubscriptionFlow,
            run_sse_cross_transaction_flow as vf_run_sse,
        )
        assert VFSSESubscriptionFlow is SSESubscriptionFlow
        assert vf_run_sse is run_sse_cross_transaction_flow

        # Denied stream returns outcome='denied'
        res_denied = run_sse_cross_transaction_flow(
            observer,
            trigger,
            sse_path='/stream/denied',
            trigger_path='/orders',
            trigger_method='POST',
            trigger_body={'id': 'pentest-ord-100'},
            settle_seconds=0.05,
            post_trigger_seconds=0.1,
            max_seconds=1.0,
        )
        assert res_denied.outcome == 'denied'
    finally:
        server.shutdown()
        server.server_close()
