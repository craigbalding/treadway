"""Unit tests for Treadway response fingerprinting, signal matchers, and verification flows."""

from __future__ import annotations

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading

from treadway.sessions import HttpSession
from treadway.signals import (
    SignalMatcher,
    SignalPredicate,
    fingerprint_response,
    fingerprints_compatible,
    infer_route_signal,
    probe_route_signal,
)
from treadway.verification_flows import (
    run_cross_object_read_flow,
    run_dual_actor_access_flow,
    run_mutation_canary,
    run_session_revocation_flow,
    run_state_change_flow,
)


@contextmanager
def _mini_polyglot_server(*, enforce_controls: bool = True):
    state = {
        'profile_name': 'Alice',
        'call_status': 'IN_PROGRESS',
        'revoked': set(),
    }

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _json(self, code, doc, extra=None):
            raw = json.dumps(doc).encode()
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            for k, v in (extra or ()):
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(raw)

        def _cookies(self):
            out = {}
            for p in (self.headers.get('Cookie') or '').split(';'):
                if '=' in p:
                    k, v = p.split('=', 1)
                    out[k.strip()] = v.strip()
            return out

        def _role(self):
            tok = self._cookies().get('sid')
            if not tok or tok in state['revoked']:
                return None
            return 'admin' if tok == 'adm' else 'user'

        def do_GET(self):
            role = self._role()
            if self.path == '/api/v1/profile':
                if not role:
                    return self._json(401, {'error': 'unauth'})
                return self._json(200, {'profile': {'display_name': state['profile_name']}})
            if self.path == '/api/v1/session':
                if role:
                    return self._json(200, {'user': role})
                if self._cookies().get('sdata') == 'cached':
                    return self._json(200, {'user': 'user', 'cached': True})
                return self._json(401, {'error': 'unauth'})
            if self.path == '/api/v1/doc/1':
                if not role:
                    return self._json(401, {'error': 'unauth'})
                return self._json(200, {'doc': 'secret-1'})
            if self.path in {'/api/v1/obj/1', '/api/v1/obj/2'}:
                if not role:
                    return self._json(401, {'error': 'unauth'})
                if self.path == '/api/v1/obj/2' and enforce_controls and role != 'admin':
                    return self._json(403, {'error': 'forbidden'})
                return self._json(200, {'id': self.path[-1], 'owner': 'u1' if self.path[-1] == '1' else 'u2'})
            if self.path == '/api/billing/invoices':
                hdrs = [('X-Powered-By', 'LegacyBilling/1.4')]
                if not role:
                    self.send_response(302)
                    self.send_header('Location', '/legacy-login')
                    self.send_header('X-Powered-By', 'LegacyBilling/1.4')
                    self.send_header('Content-Length', '0')
                    self.end_headers()
                    return
                if enforce_controls and role != 'admin':
                    return self._json(200, {'success': False, 'message': 'Access denied'}, extra=hdrs)
                return self._json(200, {'success': True, 'records': [{'id': 'INV-1'}]}, extra=hdrs)
            if self.path == '/api/v1/calls/c1':
                if not role:
                    return self._json(401, {'error': 'unauth'})
                return self._json(200, {'call': {'id': 'c1', 'status': state['call_status']}})
            self._json(404, {'error': 'not found'})

        def do_PATCH(self):
            n = int(self.headers.get('Content-Length') or 0)
            body = json.loads(self.rfile.read(n) or b'{}')
            if self.path == '/api/v1/profile':
                if not self._role():
                    return self._json(401, {'error': 'unauth'})
                state['profile_name'] = body['display_name']
                return self._json(200, {'profile': {'display_name': state['profile_name']}})
            self._json(404, {'error': 'not found'})

        def do_POST(self):
            n = int(self.headers.get('Content-Length') or 0)
            body = json.loads(self.rfile.read(n) or b'{}')
            if self.path == '/login':
                tok = 'adm' if body.get('role') == 'admin' else 'usr'
                return self._json(200, {'ok': True}, extra=[
                    ('Set-Cookie', f'sid={tok}; Path=/'),
                    ('Set-Cookie', 'sdata=cached; Path=/'),
                ])
            if self.path == '/logout':
                tok = self._cookies().get('sid')
                if enforce_controls and tok:
                    state['revoked'].add(tok)
                return self._json(200, {'status': 'out'}, extra=[
                    ('Set-Cookie', 'sid=; Max-Age=0; Path=/'),
                    ('Set-Cookie', 'sdata=; Max-Age=0; Path=/'),
                ])
            if self.path == '/graphql':
                role = self._role()
                hdrs = [('X-GraphQL-Engine', 'HF-Apollo/3')]
                if not role:
                    return self._json(200, {'data': None, 'errors': [{'extensions': {'code': 'UNAUTHENTICATED'}}]}, extra=hdrs)
                if enforce_controls and role != 'admin':
                    return self._json(200, {'data': {'adminLog': None}, 'errors': [{'extensions': {'code': 'FORBIDDEN'}}]}, extra=hdrs)
                return self._json(200, {'data': {'adminLog': [{'id': 1}]}}, extra=hdrs)
            if self.path == '/v1/webhook':
                if not enforce_controls:
                    state['call_status'] = body.get('status', 'COMPLETED')
                return self._json(200, {'ok': True})
            self._json(404, {'error': 'not found'})

    srv = ThreadingHTTPServer(('127.0.0.1', 0), H)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        yield f'http://127.0.0.1:{srv.server_address[1]}'
    finally:
        srv.shutdown()
        srv.server_close()


def _session(origin: str, role: str) -> HttpSession:
    s = HttpSession(actor=role, origin=origin)
    assert s.request('/login', method='POST', body={'role': role}).status == 200
    return s


def test_fingerprints_detect_mounted_mini_app_drift():
    with _mini_polyglot_server(enforce_controls=True) as origin:
        adm = _session(origin, 'admin')
        anon = HttpSession(actor='anon', origin=origin)
        fp_rest = fingerprint_response(adm.request('/api/v1/profile'))
        fp_billing = fingerprint_response(adm.request('/api/billing/invoices'))
        fp_gql = fingerprint_response(adm.request('/graphql', method='POST', body={'query': '{ adminLog }'}))
        fp_billing_anon = fingerprint_response(anon.request('/api/billing/invoices'))

        assert fp_rest.envelope_family == 'rest_json'
        assert fp_billing.envelope_family == 'success_flag'
        assert fp_gql.envelope_family == 'graphql'
        assert fp_billing_anon.envelope_family == 'redirect'
        assert not fingerprints_compatible(fp_rest, fp_billing)
        assert not fingerprints_compatible(fp_rest, fp_gql)


def test_probe_route_signal_and_dual_actor_flow_across_graphql_and_legacy_billing():
    with _mini_polyglot_server(enforce_controls=True) as origin:
        adm = _session(origin, 'admin')
        usr = _session(origin, 'user')
        anon = HttpSession(actor='anon', origin=origin)

        # GraphQL always-200 dialect
        gql_sig, _ = probe_route_signal(
            '/graphql', method='POST', body={'query': '{ adminLog }'},
            authorized_session=adm, unauth_session=anon, safe_only=False,
        )
        assert gql_sig.layer == 'server_api'
        res_gql = run_dual_actor_access_flow(
            adm, usr, path='/graphql', method='POST', body={'query': '{ adminLog }'},
            allowed_signal=gql_sig.allowed, denied_signal=gql_sig.denied,
        )
        assert res_gql.outcome == 'denied'

        # Legacy /api/billing/* 200 {success:bool} + 302 /legacy-login dialect
        bill_sig, _ = probe_route_signal('/api/billing/invoices', authorized_session=adm, unauth_session=anon)
        res_bill = run_dual_actor_access_flow(
            adm, usr, path='/api/billing/invoices',
            allowed_signal=bill_sig.allowed, denied_signal=bill_sig.denied,
        )
        assert res_bill.outcome == 'denied'

    # Flip to vulnerable -> both flows flip deterministically to 'allowed'!
    with _mini_polyglot_server(enforce_controls=False) as origin:
        adm = _session(origin, 'admin')
        usr = _session(origin, 'user')
        assert run_dual_actor_access_flow(
            adm, usr, path='/graphql', method='POST', body={'query': '{ adminLog }'},
            allowed_signal=gql_sig.allowed, denied_signal=gql_sig.denied,
        ).outcome == 'allowed'
        assert run_dual_actor_access_flow(
            adm, usr, path='/api/billing/invoices',
            allowed_signal=bill_sig.allowed, denied_signal=bill_sig.denied,
        ).outcome == 'allowed'


def test_mutation_canary_cross_object_state_change_and_session_revocation():
    rest_allow = SignalMatcher(all_of=(SignalPredicate('status', {'min': 200, 'max': 299}),))
    rest_deny = SignalMatcher(any_of=(SignalPredicate('status', {'in': [401, 403]}),))

    with _mini_polyglot_server(enforce_controls=True) as origin:
        usr = _session(origin, 'user')
        anon = HttpSession(actor='anon', origin=origin)

        # Reversible profile canary
        canary = run_mutation_canary(
            usr, read_path='/api/v1/profile', mutate_path='/api/v1/profile',
            field_name='display_name', canary_value='Alice-Canary',
            original_value_getter=lambda j: j['profile']['display_name'],
        )
        assert canary.outcome == 'state_changed'
        assert canary.reverted is True
        assert usr.request('/api/v1/profile').json()['profile']['display_name'] == 'Alice'

        # Single-account cross-object read (patched -> denied)
        assert run_cross_object_read_flow(
            usr, own_path='/api/v1/obj/1', foreign_path='/api/v1/obj/2',
            allowed_signal=rest_allow, denied_signal=rest_deny,
        ).outcome == 'denied'

        # Silent-drop webhook (patched -> unchanged despite 200 {"ok":true}!)
        sc_p = run_state_change_flow(
            usr, anon, read_path='/api/v1/calls/c1', action_path='/v1/webhook',
            allowed_read_signal=rest_allow, action_body={'status': 'COMPLETED'},
        )
        assert sc_p.outcome == 'unchanged'

        # Dual-cookie session revocation (patched -> primary token revoked, cache replay reported separately!)
        rev_p = run_session_revocation_flow(
            usr, protected_path='/api/v1/doc/1', logout_path='/logout',
            primary_cookie_name='sid', allowed_signal=rest_allow, denied_signal=rest_deny,
            session_check_path='/api/v1/session',
        )
        assert rev_p.outcome == 'revoked'
        assert rev_p.details['full_jar_cache_replay_accepted'] is True

    with _mini_polyglot_server(enforce_controls=False) as origin:
        usr = _session(origin, 'user')
        anon = HttpSession(actor='anon', origin=origin)

        # Single-account cross-object read (vuln -> allowed!)
        assert run_cross_object_read_flow(
            usr, own_path='/api/v1/obj/1', foreign_path='/api/v1/obj/2',
            allowed_signal=rest_allow, denied_signal=rest_deny,
        ).outcome == 'allowed'

        # Vulnerable webhook -> state_changed with exact JSON diff!
        sc_v = run_state_change_flow(
            usr, anon, read_path='/api/v1/calls/c1', action_path='/v1/webhook',
            allowed_read_signal=rest_allow, action_body={'status': 'COMPLETED'},
        )
        assert sc_v.outcome == 'state_changed'
        assert any(d['path'] == '/call/status' and d['after'] == 'COMPLETED' for d in sc_v.diff)

        # Vulnerable logout -> primary token survived!
        rev_v = run_session_revocation_flow(
            usr, protected_path='/api/v1/doc/1', logout_path='/logout',
            primary_cookie_name='sid', allowed_signal=rest_allow, denied_signal=rest_deny,
        )
        assert rev_v.outcome == 'survived'


def test_auto_csrf_origin_and_bearer_refresh_revocation():
    """Verify Treadway attaches Origin + double-submit CSRF cookie and supports Bearer+refresh revocation."""
    state = {'name': 'Bob', 'revoked_access': False, 'revoked_refresh': False}

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _json(self, code, doc, extra=None):
            raw = json.dumps(doc).encode()
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            for k, v in (extra or ()):
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(raw)

        def _cookies(self):
            out = {}
            for p in (self.headers.get('Cookie') or '').split(';'):
                if '=' in p:
                    k, v = p.split('=', 1)
                    out[k.strip()] = v.strip()
            return out

        def do_GET(self):
            auth = self.headers.get('Authorization') or ''
            if self.path == '/profile':
                return self._json(200, {'profile': {'display_name': state['name']}})
            if self.path == '/protected':
                if auth == 'Bearer acc_1' and not state['revoked_access']:
                    return self._json(200, {'ok': True})
                return self._json(401, {'error': 'unauth'})
            self._json(404, {})

        def do_PATCH(self):
            n = int(self.headers.get('Content-Length') or 0)
            body = json.loads(self.rfile.read(n) or b'{}')
            if not self.headers.get('Origin') or self.headers.get('X-CSRF-Token') != self._cookies().get('XSRF-TOKEN'):
                return self._json(403, {'error': 'csrf'})
            state['name'] = body['display_name']
            return self._json(200, {'profile': {'display_name': state['name']}})

        def do_POST(self):
            n = int(self.headers.get('Content-Length') or 0)
            body = json.loads(self.rfile.read(n) or b'{}')
            if self.path == '/login':
                return self._json(200, {'ok': True}, extra=[('Set-Cookie', 'XSRF-TOKEN=tok123; Path=/')])
            if self.path == '/logout':
                state['revoked_access'] = True
                if body.get('revoke_refresh', False):
                    state['revoked_refresh'] = True
                return self._json(200, {'status': 'out'})
            if self.path == '/refresh':
                if body.get('refresh_token') == 'ref_1' and not state['revoked_refresh']:
                    return self._json(200, {'access_token': 'acc_2'})
                return self._json(401, {'error': 'revoked'})
            self._json(404, {})

    srv = ThreadingHTTPServer(('127.0.0.1', 0), H)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    origin = f'http://127.0.0.1:{srv.server_address[1]}'
    try:
        s = HttpSession(actor='u1', origin=origin)
        assert s.request('/login', method='POST', body={}).status == 200
        # Missing CSRF rejected with 403
        assert s.request('/profile', method='PATCH', body={'display_name': 'Fail'}).status == 403
        # Treadway canary succeeds automatically via XSRF-TOKEN cookie -> X-CSRF-Token + Origin
        c = run_mutation_canary(
            s, read_path='/profile', mutate_path='/profile',
            field_name='display_name', canary_value='Bob2',
            original_value_getter=lambda j: j['profile']['display_name'],
        )
        assert c.outcome == 'state_changed' and c.reverted is True

        # Bearer revoked, refresh survives -> 'survived'!
        allow = SignalMatcher(all_of=(SignalPredicate('status', {'min': 200, 'max': 299}),))
        deny = SignalMatcher(any_of=(SignalPredicate('status', {'in': [401, 403]}),))
        r1 = run_session_revocation_flow(
            s, protected_path='/protected', logout_path='/logout',
            bearer_token='acc_1', refresh_token='ref_1', refresh_path='/refresh',
            allowed_signal=allow, denied_signal=deny,
        )
        assert r1.outcome == 'survived' and r1.details['access_token_survived'] is False and r1.details['refresh_token_survived'] is True

        # Both revoked -> 'revoked'!
        state['revoked_access'] = False
        r2 = run_session_revocation_flow(
            s, protected_path='/protected', logout_path='/logout',
            bearer_token='acc_1', refresh_token='ref_1', refresh_path='/refresh',
            logout_body={'revoke_refresh': True},
            allowed_signal=allow, denied_signal=deny,
        )
        assert r2.outcome == 'revoked' and r2.details['refresh_token_survived'] is False
    finally:
        srv.shutdown()
        srv.server_close()


def test_infer_route_signal_does_not_classify_4xx_5xx_html_error_pages_as_frontend_html():
    """Tomcat/Spring/nginx 400/401/403/404/500 HTML error pages must stay server_api, while 200 HTML stays frontend_html."""
    for status in (400, 401, 403, 404, 500):
        sig = infer_route_signal(
            '/cells',
            denied_obs={
                'status': status,
                'headers': {'content-type': 'text/html;charset=utf-8'},
                'body': f'<!doctype html><html><head><title>HTTP Status {status}</title></head><body><h1>Error {status}</h1></body></html>',
            },
        )
        assert sig.layer == 'server_api', f'HTTP {status} HTML error page misclassified as {sig.layer}'

    # Real 200 HTML page (+ 403 HTML denial) still classifies as frontend_html
    spa_sig = infer_route_signal(
        '/app',
        allowed_obs={'status': 200, 'headers': {'content-type': 'text/html'}, 'body': '<html><body><div id="root"></div></body></html>'},
        denied_obs={'status': 403, 'headers': {'content-type': 'text/html'}, 'body': '<html><body>Forbidden</body></html>'},
    )
    assert spa_sig.layer == 'frontend_html'

    # 200 JSON allowed + 403 HTML denial -> server_api
    api_sig = infer_route_signal(
        '/api/orders',
        allowed_obs={'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"id":1}'},
        denied_obs={'status': 403, 'headers': {'content-type': 'text/html'}, 'body': '<html><body>403 Forbidden</body></html>'},
    )
    assert api_sig.layer == 'server_api'

    # Genuine SPA/SSR 404 HTML shell (Next.js / React / Nuxt) still classifies as frontend_html!
    spa_404 = infer_route_signal(
        '/en/missing-page',
        allowed_obs={
            'status': 404,
            'headers': {'content-type': 'text/html; charset=utf-8'},
            'body': '<!doctype html><html><head><title>404</title></head><body><div id="__next">404</div></body></html>',
        },
        denied_obs={
            'status': 404,
            'headers': {'content-type': 'text/html; charset=utf-8'},
            'body': '<!doctype html><html><head><title>404</title></head><body><div id="__next">404</div></body></html>',
        },
    )
    assert spa_404.layer == 'frontend_html'

    # 500 HTML error page containing <div id="app"> (or Next.js 500) must NOT classify as frontend_html!
    err_500 = infer_route_signal(
        '/api/crash',
        denied_obs={
            'status': 500,
            'headers': {'content-type': 'text/html'},
            'body': '<!doctype html><html><body><div id="__next">Internal Server Error</div></body></html>',
        },
    )
    assert err_500.layer == 'server_api'

    # P0-3: Soft-404 JSON baselines must NEVER match valid 200 JSON responses!
    from treadway.signals import build_not_found_baseline
    nf_msg = build_not_found_baseline({
        'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"message":"Not found"}',
    })
    assert nf_msg.matches({'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"message":"Not found"}'}) is True
    assert nf_msg.matches({'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"id":1,"secret":"xyz"}'}) is False

    nf_flag = build_not_found_baseline({
        'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"success":false,"data":null}',
    })
    assert nf_flag.matches({'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"success":true,"data":{"id":1}}'}) is False

    nf_empty_list = build_not_found_baseline({
        'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '[]',
    })
    assert nf_empty_list.matches({'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '[{"id":1}]'}) is False


def test_calibrate_mount_profile_self_profile_read_write_and_classify_outcome():
    """calibrate_mount_profile captures ffuf-style 404, URL parsing, validation_vs_auth_order, and reversible self-write."""
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import json
    import threading
    from treadway.sessions import HttpSession
    from treadway.signals import (
        RouteSignal,
        calibrate_mount_profile,
        classify_response_outcome,
    )

    state = {'middle_name': 'Marie'}

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def _send(self, status: int, body: bytes, ct: str = 'application/json'):
            self.send_response(status)
            self.send_header('Content-Type', ct)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            auth = self.headers.get('Authorization', '')
            # Simulate container URL parse 400 HTML before auth on literal braces
            if '{' in self.path or '%7B' in self.path:
                self._send(400, b'<!doctype html><html><title>HTTP Status 400</title><body>Bad Request</body></html>', 'text/html')
                return
            if self.path in {'/api/v1/me', '/api/v1/me/'}:
                if auth != 'Bearer live-tok':
                    self._send(401, json.dumps({'error': 'unauthorized'}).encode())
                    return
                self._send(200, json.dumps({'id': 'u1', 'middle_name': state['middle_name']}).encode())
                return
            self._send(404, json.dumps({'error': 'not_found', 'path': self.path}).encode())

        def do_PATCH(self):
            auth = self.headers.get('Authorization', '')
            n = int(self.headers.get('Content-Length', '0') or '0')
            raw = self.rfile.read(n) if n else b'{}'
            if auth != 'Bearer live-tok':
                self._send(401, json.dumps({'error': 'unauthorized'}).encode())
                return
            doc = json.loads(raw.decode('utf-8'))
            val = doc.get('middle_name')
            if not isinstance(val, str):
                self._send(422, json.dumps({'errors': ['middle_name must be string']}).encode())
                return
            state['middle_name'] = val
            self._send(200, json.dumps({'id': 'u1', 'middle_name': state['middle_name']}).encode())

    srv = ThreadingHTTPServer(('127.0.0.1', 0), _Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        origin = f'http://127.0.0.1:{port}'
        auth_sess = HttpSession(actor='user_a', origin=origin, credential_headers=lambda: {'Authorization': 'Bearer live-tok'})
        anon_sess = HttpSession(actor='anon', origin=origin)
        sig, obs = calibrate_mount_profile(
            '/api/v1/me',
            mount_prefix='/api/v1',
            authorized_session=auth_sess,
            unauth_session=anon_sess,
            malformed_read_path='/api/v1/items/%7Bid%7D',
            write_path='/api/v1/me',
            write_method='PATCH',
            write_field_name='middle_name',
            original_value_getter=lambda j: j['middle_name'],
            canary_value='Marie-Test',
            anchor_kind='self_profile',
        )
        assert sig.calibration is not None
        cal = sig.calibration
        assert cal.calibration_anchor == 'self_profile:/api/v1/me'
        assert cal.not_found is not None and cal.not_found.status == 404
        assert cal.url_parsing.trailing_slash_equivalent is True
        assert cal.read_validation_vs_auth == 'transport_parse_before_auth'
        assert cal.write_validation_vs_auth == 'auth_before_validation'
        assert cal.write_allowed_status == 200
        assert cal.write_readback_immediate is True
        assert state['middle_name'] == 'Marie'  # Reverted cleanly!
        kinds = {v.kind for v in cal.validation_errors}
        assert 'transport_html_error' in kinds and 'json_validation_error' in kinds

        # Outcome classifier distinguishes all 4 outcomes deterministically
        assert classify_response_outcome(obs['read_allowed'], sig) == 'allowed'
        assert classify_response_outcome(obs['read_denied'], sig) == 'denied'
        assert classify_response_outcome(obs['malformed_write_auth'], sig) == 'validation_error'
        assert classify_response_outcome({'status': 404, 'headers': {'content-type': 'application/json'}, 'body': '{"error":"not_found","path":"/api/v1/other"}'}, sig) == 'not_found'

        # Round-trip JSON serialization preserves calibration identically
        roundtrip = RouteSignal.from_dict(sig.to_dict())
        assert roundtrip == sig
    finally:
        srv.shutdown()
        srv.server_close()


def test_infer_route_signal_does_not_synthesize_bogus_envelope_allowed_from_401_error_body():
    """REST endpoints returning bare JSON arrays/objects on 200 must never get a bogus
    /status=='ok', /success==true, or /code==0 allowed predicate just because 401/403
    error handlers emit {"status":"unauthorized"}, {"success":false}, or {"code":401}."""
    list_200 = {
        'status': 200,
        'headers': {'content-type': 'application/json'},
        'body': '[{"id": 1, "name": "Alpha"}, {"id": 2, "name": "Beta"}]',
    }
    geojson_200 = {
        'status': 200,
        'headers': {'content-type': 'application/json'},
        'body': '{"type": "FeatureCollection", "features": []}',
    }
    domain_status_200 = {
        'status': 200,
        'headers': {'content-type': 'application/json'},
        'body': '{"id": 42, "status": "pending"}',
    }

    # 1. status_flag on 401 + bare list 200 (the /cells regression!)
    deny_status_401 = {
        'status': 401,
        'headers': {'content-type': 'application/json'},
        'body': '{"status": "unauthorized", "message": "Missing bearer token"}',
    }
    sig_list = infer_route_signal('/items', allowed_obs=list_200, denied_obs=deny_status_401)
    assert sig_list.allowed.matches(list_200) is True
    assert sig_list.allowed.matches(geojson_200) is True
    assert sig_list.allowed.matches(deny_status_401) is False
    assert sig_list.denied.matches(deny_status_401) is True
    assert all(p.kind != 'json_ptr' for p in sig_list.allowed.all_of)

    # Domain field "status": "pending" must not be mistaken for an envelope "status": "ok"
    sig_domain = infer_route_signal('/orders', allowed_obs=domain_status_200, denied_obs=deny_status_401)
    assert sig_domain.allowed.matches(domain_status_200) is True
    assert sig_domain.allowed.matches({'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"id":43,"status":"delivered"}'}) is True
    assert all(p.kind != 'json_ptr' for p in sig_domain.allowed.all_of)

    # 2. success_flag on 401 + bare list 200
    deny_sf_401 = {
        'status': 401,
        'headers': {'content-type': 'application/json'},
        'body': '{"success": false, "error": "Unauthorized"}',
    }
    sig_sf = infer_route_signal('/items', allowed_obs=list_200, denied_obs=deny_sf_401)
    assert sig_sf.allowed.matches(list_200) is True
    assert sig_sf.denied.matches(deny_sf_401) is True
    assert all(p.kind != 'json_ptr' for p in sig_sf.allowed.all_of)

    # 3. code_envelope on 401 + bare list 200
    deny_code_401 = {
        'status': 401,
        'headers': {'content-type': 'application/json'},
        'body': '{"code": 401, "message": "Unauthorized"}',
    }
    sig_code = infer_route_signal('/items', allowed_obs=list_200, denied_obs=deny_code_401)
    assert sig_code.allowed.matches(list_200) is True
    assert sig_code.denied.matches(deny_code_401) is True
    assert all(p.kind != 'json_ptr' for p in sig_code.allowed.all_of)

    # 4. denied_obs-only 401 {"status":"unauthorized"} must NOT assume 200 responses have /status=="ok"
    sig_deny_only = infer_route_signal('/items', denied_obs=deny_status_401)
    assert sig_deny_only.allowed.matches(list_200) is True
    assert sig_deny_only.denied.matches(deny_status_401) is True

    # 5. Genuine soft-200 status_flag API STILL synthesizes /status == "ok"
    ok_sf_200 = {
        'status': 200,
        'headers': {'content-type': 'application/json'},
        'body': '{"status": "ok", "records": [1, 2]}',
    }
    deny_sf_200 = {
        'status': 200,
        'headers': {'content-type': 'application/json'},
        'body': '{"status": "denied", "message": "Forbidden"}',
    }
    sig_genuine = infer_route_signal('/legacy', allowed_obs=ok_sf_200, denied_obs=deny_sf_200)
    assert sig_genuine.allowed.matches(ok_sf_200) is True
    assert sig_genuine.allowed.matches(deny_sf_200) is False
    assert sig_genuine.denied.matches(deny_sf_200) is True
    assert any(p.kind == 'json_ptr' and p.params.get('pointer') == '/status' for p in sig_genuine.allowed.all_of)


def test_run_object_lifecycle_canary_put_reuse_tombstone_and_post_cleanup():
    """Verify safe create -> readback -> delete lifecycle canary, 409 ID increment, and ID-reuse detection."""
    from treadway.verification_flows import run_object_lifecycle_canary

    store: dict[str, dict] = {'234': {'id': '234', 'name': 'pre-existing'}}
    tombstones: set[str] = set()
    tombstone_mode = {'enabled': False}
    seq = {'next': 500}

    class _H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, code: int, doc: dict | None = None):
            raw = b'' if doc is None else json.dumps(doc).encode()
            self.send_response(code)
            if doc is not None:
                self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            if raw:
                self.wfile.write(raw)

        def do_GET(self):
            if self.path.startswith('/items/'):
                oid = self.path.split('/items/', 1)[1]
                if oid in store:
                    return self._send(200, store[oid])
                return self._send(404, {'error': 'not_found'})
            return self._send(404, {})

        def do_PUT(self):
            n = int(self.headers.get('Content-Length') or 0)
            body = json.loads(self.rfile.read(n) or b'{}')
            if self.path.startswith('/items/'):
                oid = self.path.split('/items/', 1)[1]
                if oid in store or (tombstone_mode['enabled'] and oid in tombstones):
                    return self._send(409, {'error': 'id_in_use'})
                store[oid] = {'id': oid, **body}
                return self._send(200, store[oid])
            return self._send(404, {})

        def do_POST(self):
            n = int(self.headers.get('Content-Length') or 0)
            body = json.loads(self.rfile.read(n) or b'{}')
            if self.path == '/items':
                oid = str(seq['next'])
                seq['next'] += 1
                store[oid] = {'id': oid, **body}
                return self._send(201, store[oid])
            return self._send(404, {})

        def do_DELETE(self):
            if self.path.startswith('/items/'):
                oid = self.path.split('/items/', 1)[1]
                if oid in store:
                    del store[oid]
                    tombstones.add(oid)
                    return self._send(204, None)
                return self._send(404, {'error': 'not_found'})
            return self._send(404, {})

    srv = ThreadingHTTPServer(('127.0.0.1', 0), _H)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        origin = f'http://127.0.0.1:{srv.server_address[1]}'
        s = HttpSession(actor='tester', origin=origin)

        # 1. PUT /items/234 collides (409) -> increments to 235 -> readback -> DELETE -> id_reusable=True -> cleaned up!
        res_reuse = run_object_lifecycle_canary(
            s, create_path='/items/234', create_method='PUT',
            create_body={'name': 'canary'},
            next_id_candidates=('235', '236'),
            check_id_reusable=True,
        )
        assert res_reuse.outcome == 'state_changed'
        assert res_reuse.reverted is True
        assert res_reuse.details['created_id'] == '235'
        assert res_reuse.details['id_collision_skips'] == 1
        assert res_reuse.details['readback_immediate'] is True
        assert res_reuse.details['delete_verified'] is True
        assert res_reuse.details['id_reusable'] is True
        assert list(store.keys()) == ['234']  # zero residual canary left!

        # 2. Tombstone mode: deleted ID cannot be re-PUT -> id_reusable=False!
        tombstone_mode['enabled'] = True
        res_tomb = run_object_lifecycle_canary(
            s, create_path='/items/237', create_method='PUT',
            create_body={'name': 'canary2'},
            check_id_reusable=True,
        )
        assert res_tomb.outcome == 'state_changed'
        assert res_tomb.reverted is True
        assert res_tomb.details['id_reusable'] is False
        assert list(store.keys()) == ['234']

        # 3. POST /items -> server assigns ID 500 -> readback -> DELETE verified 404!
        res_post = run_object_lifecycle_canary(
            s, create_path='/items', create_method='POST',
            create_body={'name': 'post-canary'},
        )
        assert res_post.outcome == 'state_changed'
        assert res_post.reverted is True
        assert res_post.details['created_id'] == '500'
        assert res_post.details['delete_verified'] is True
        assert list(store.keys()) == ['234']
    finally:
        srv.shutdown()
        srv.server_close()


def test_hard_bastard_wave2_lifecycle_delete_safety_and_signal_dual_invariant():
    """P0-2: refuse DELETE on empty/'..'/'items' IDs and preserve query strings.
    P1-4: bare REST 200 {'id':42,'status':'failed'} must not be misclassified as 'denied'."""
    from treadway.signals import classify_response_outcome
    from treadway.verification_flows import run_object_lifecycle_canary

    # P1-4: bare REST 200 with domain status='failed' + 401 {'status':'error'} -> allowed, NEVER denied!
    rest_job_200 = {'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"id": 42, "status": "failed"}'}
    deny_401 = {'status': 401, 'headers': {'content-type': 'application/json'}, 'body': '{"status": "error"}'}
    sig = infer_route_signal('/jobs', allowed_obs=rest_job_200, denied_obs=deny_401)
    assert classify_response_outcome(rest_job_200, sig) == 'allowed'
    assert classify_response_outcome(deny_401, sig) == 'denied'

    # Genuine soft-200 status_flag catches 'fail' and verbatim 'ERROR'
    ok_env = {'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"status": "ok", "items": []}'}
    deny_upper = {'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"status": "ERROR"}'}
    deny_fail = {'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"status": "fail"}'}
    sig_env = infer_route_signal('/rpc', allowed_obs=ok_env, denied_obs=deny_upper)
    assert classify_response_outcome(ok_env, sig_env) == 'allowed'
    assert classify_response_outcome(deny_upper, sig_env) == 'denied'
    assert classify_response_outcome(deny_fail, sig_env) == 'denied'

    # P0-2: Unsafe/missing IDs must NEVER trigger DELETE /items/ or DELETE /api/v1/items/..
    deletes_seen: list[str] = []

    class _UnsafeIdHandler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            n = int(self.headers.get('Content-Length') or 0)
            body = json.loads(self.rfile.read(n) or b'{}')
            mode = body.get('mode', 'empty')
            resp = {'ok': True} if mode == 'empty' else {'id': '..'}
            raw = json.dumps(resp).encode()
            self.send_response(201)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_DELETE(self):
            deletes_seen.append(self.path)
            self.send_response(204)
            self.send_header('Content-Length', '0')
            self.end_headers()

    srv = ThreadingHTTPServer(('127.0.0.1', 0), _UnsafeIdHandler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        s = HttpSession(actor='t', origin=f'http://127.0.0.1:{srv.server_address[1]}')
        for mode in ('empty', 'traversal'):
            res = run_object_lifecycle_canary(
                s, create_path='/api/v1/items', create_method='POST',
                create_body={'mode': mode},
                delete_path_template='/api/v1/items/{id}',
            )
            assert res.reverted is False
            assert res.details.get('cleanup_skipped') == 'missing_or_unsafe_id'
        assert deletes_seen == []
    finally:
        srv.shutdown()
        srv.server_close()




