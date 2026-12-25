"""Unit tests for ``treadway.openapi`` and expanded headerless ``treadway.signals`` dialects."""

from __future__ import annotations

from treadway.openapi import malformed_value_for_param, parse_openapi
from treadway.signals import fingerprint_response, fingerprints_compatible, infer_route_signal


_SAMPLE_OPENAPI = {
    'openapi': '3.0.3',
    'info': {'title': 'Demo Portal', 'version': '1.0.0'},
    'components': {
        'securitySchemes': {
            'cookieAuth': {'type': 'apiKey', 'in': 'cookie', 'name': 'app_sid'},
            'bearerAuth': {'type': 'http', 'scheme': 'bearer'},
        },
    },
    'security': [{'cookieAuth': []}],
    'paths': {
        '/api/v1/auth/logout': {'post': {'operationId': 'logout', 'responses': {'200': {'description': 'ok'}}}},
        '/api/v1/auth/session': {'get': {'operationId': 'session', 'responses': {'200': {'description': 'ok'}}}},
        '/api/v1/me/profile': {
            'get': {'responses': {'200': {'content': {'application/json': {'schema': {
                'type': 'object',
                'properties': {'profile': {'type': 'object', 'properties': {'display_name': {'type': 'string'}}}},
            }}}}}},
            'patch': {'requestBody': {'content': {'application/json': {'schema': {
                'type': 'object',
                'properties': {'password': {'type': 'string'}, 'display_name': {'type': 'string'}},
            }}}}, 'responses': {'200': {'description': 'ok'}}},
        },
        '/api/v1/orders': {
            'get': {'responses': {'200': {'content': {'application/json': {'schema': {
                'type': 'object',
                'properties': {'orders': {'type': 'array', 'items': {'type': 'object', 'properties': {'order_id': {'type': 'integer'}}}}},
            }}}}}},
        },
        '/api/v1/orders/{order_id}': {
            'get': {'parameters': [{'name': 'order_id', 'in': 'path', 'schema': {'type': 'integer'}}], 'responses': {'200': {'description': 'ok'}}},
        },
        '/api/v1/cases/{case_uuid}': {
            'get': {'parameters': [{'name': 'case_uuid', 'in': 'path', 'schema': {'type': 'string', 'format': 'uuid'}}], 'responses': {'200': {'description': 'ok'}}},
        },
    },
}


def test_parse_openapi_extracts_auth_pairs_canaries_and_malformed_probes():
    cat = parse_openapi(_SAMPLE_OPENAPI)
    assert cat.primary_cookie_name == 'app_sid'
    assert cat.uses_bearer is True
    assert len(cat.logout_routes) == 1 and cat.logout_routes[0].path == '/api/v1/auth/logout'
    assert len(cat.session_routes) == 1 and cat.session_routes[0].path == '/api/v1/auth/session'

    assert len(cat.list_detail_pairs) == 1
    p = cat.list_detail_pairs[0]
    assert p.list_path == '/api/v1/orders'
    assert p.detail_template == '/api/v1/orders/{order_id}'
    assert p.list_key == 'orders' and p.id_field == 'order_id' and p.param_type == 'integer'
    assert p.concrete_path(42) == '/api/v1/orders/42'

    # Skips sensitive 'password' field and picks benign 'display_name'
    assert len(cat.canary_candidates) == 1
    c = cat.canary_candidates[0]
    assert c.field_name == 'display_name' and c.wrapper_key == 'profile'
    assert c.read_field({'profile': {'display_name': 'Alice'}}) == 'Alice'

    assert malformed_value_for_param('uuid') == 'not-a-uuid'
    assert malformed_value_for_param('integer') == 'not-an-integer'


def test_signals_handle_headerless_drift_and_ugly_real_world_dialects():
    # 1. Headerless drift detection (no X-Powered-By or X-GraphQL-Engine!)
    fp_rest = fingerprint_response({'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"statements":[]}'})
    fp_gql = fingerprint_response({'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"data":{"adminLog":null},"errors":[{"message":"Not authorized"}]}'})
    fp_legacy = fingerprint_response({'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"success":false,"message":"Access denied"}'})
    assert fp_gql.envelope_family == 'graphql'
    assert fp_legacy.envelope_family == 'success_flag'
    assert not fingerprints_compatible(fp_rest, fp_gql)
    assert not fingerprints_compatible(fp_rest, fp_legacy)

    # 2. Numeric business code envelope (always 200: code=0 vs code=40301)
    c_sig = infer_route_signal(
        '/rpc',
        allowed_obs={'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"code":0,"data":{"x":1}}'},
        denied_obs={'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"code":40301,"msg":"no perm"}'},
    )
    assert c_sig.allowed.matches({'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"code":0,"data":{}}'})
    assert c_sig.denied.matches({'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"code":40301,"msg":"no perm"}'})

    # 3. String status flag envelope (always 200: status="ok" vs status="error")
    s_sig = infer_route_signal(
        '/legacy',
        allowed_obs={'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"status":"ok","items":[1]}'},
        denied_obs={'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"status":"error","message":"denied"}'},
    )
    assert s_sig.allowed.matches({'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"status":"ok","items":[]}'})
    assert s_sig.denied.matches({'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"status":"error","message":"denied"}'})

    # 4. 95-byte opaque ack with dynamic eventId + receivedAt (previously missed by <=32B check!)
    ack1 = {'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"ok":true,"eventId":"evt_001","receivedAt":"2026-12-25T22:00:00Z"}'}
    ack2 = {'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"ok":true,"eventId":"evt_002","receivedAt":"2026-12-25T22:00:01Z"}'}
    w_sig = infer_route_signal('/webhooks', denied_obs=ack1, malformed_obs=ack2)
    assert w_sig.opaque_constant is True

    # 5. Soft 200 text/html login page on unauth (no 302!)
    h_sig = infer_route_signal(
        '/export',
        allowed_obs={'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"rows":[1,2]}'},
        denied_obs={'status': 200, 'headers': {'content-type': 'text/html'}, 'body': '<html><title>Sign in</title></html>'},
    )
    assert h_sig.allowed.matches({'status': 200, 'headers': {'content-type': 'application/json'}, 'body': '{"rows":[]}'})
    assert h_sig.denied.matches({'status': 200, 'headers': {'content-type': 'text/html'}, 'body': '<html><title>Sign in</title></html>'})
