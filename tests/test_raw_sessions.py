"""Ordinary byte-oriented edits use the same session and dispatch once."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
import json

import pytest

from treadway.sessions import HttpFailure, HttpSession


def test_raw_body_duplicate_headers_and_cookies_reach_the_application_unchanged():
    calls = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            self.send_response(200)
            self.send_header('Set-Cookie', 'user=example; Path=/')
            self.send_header('Content-Length', '0')
            self.end_headers()

        def do_POST(self):
            body = self.rfile.read(int(self.headers['Content-Length']))
            calls.append((body, self.headers.get_all('X-Choice'), self.headers.get('Cookie')))
            result = json.dumps({'bytes': len(body)}).encode()
            self.send_response(200)
            self.send_header('Content-Length', str(len(result)))
            self.end_headers()
            self.wfile.write(result)

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        session = HttpSession(actor='example', origin=f'http://127.0.0.1:{server.server_port}')
        session.request('/login')
        body = b'{ "label": "first", "label": "second" }\n'
        reply = session.request_raw('/notes', method='POST', body=body,
                                     headers=[['Content-Type', 'application/json'], ['X-Choice', 'one'], ['X-Choice', 'two']])
        assert reply.complete
        assert calls == [(body, ['one', 'two'], 'user=example')]
        assert [value for name, value in reply.request_headers if name.lower() == 'x-choice'] == ['one', 'two']
        assert ('Cookie', 'user=example') in reply.request_headers
        with session.observation_only(), pytest.raises(HttpFailure, match='read_only'):
            session.request_raw('/notes', method='POST', body=body)
        assert len(calls) == 1
        with pytest.raises(ValueError, match='invalid_header'):
            session.request_raw('/notes', headers=[['X-Choice', 'value\r\nOther: field']])
        assert len(calls) == 1
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
