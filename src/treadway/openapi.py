"""Generic OpenAPI 3.x catalog parser and runtime binding helper for Treadway.

Extracts structured route metadata, authentication schemes, list->detail pairs,
and reversible own-user mutation canary candidates from an OpenAPI 3.x JSON
document so callers do not hand-code route paths, cookie names, parameter types,
or seeded record IDs.

Pure web-automation plumbing — zero security-card semantics.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import json
import re
from typing import Any, Mapping, Sequence

from .sessions import HttpObservation, HttpSession


_HTTP_VERBS = frozenset({'get', 'post', 'put', 'patch', 'delete', 'head', 'options'})
_PATH_PARAM_RE = re.compile(r'\{([^}]+)\}')
_LOGOUT_RE = re.compile(r'(?:^|/)(?:logout|log-out|signout|sign-out)(?:/|$)', re.IGNORECASE)
_SESSION_RE = re.compile(r'(?:^|/)(?:session|get-session|me|whoami)$', re.IGNORECASE)
_PROFILE_RE = re.compile(r'(?:^|/)(?:me/profile|profile|account/profile|users/me)(?:/|$)', re.IGNORECASE)
_SENSITIVE_FIELD_RE = re.compile(r'(?:password|secret|token|role|admin|email|permission|mfa|totp)', re.IGNORECASE)


@dataclass(frozen=True)
class OpenAPIAuthScheme:
    name: str
    scheme_type: str  # apiKey | http | oauth2 | openIdConnect
    location: str = ''  # cookie | header | query
    param_name: str = ''  # e.g. 'hf_sid' or 'X-API-Key'
    http_scheme: str = ''  # e.g. 'bearer'


@dataclass(frozen=True)
class OpenAPIRoute:
    path: str
    method: str
    operation_id: str = ''
    summary: str = ''
    tags: tuple[str, ...] = ()
    path_params: dict[str, str] = field(default_factory=dict)  # param_name -> format_or_type (uuid|integer|string)
    request_fields: dict[str, str] = field(default_factory=dict)  # field_name -> schema_type
    response_list_key: str = ''
    response_item_id_field: str = ''
    requires_auth: bool = False
    required_roles: tuple[str, ...] = ()


@dataclass(frozen=True)
class ListDetailPair:
    list_path: str
    detail_template: str  # e.g. '/api/v1/statements/{statement_id}'
    param_name: str       # e.g. 'statement_id'
    param_type: str       # e.g. 'integer' | 'uuid' | 'string'
    list_key: str = ''    # e.g. 'statements'
    id_field: str = ''    # e.g. 'statement_id'

    def concrete_path(self, item_id: Any) -> str:
        return self.detail_template.replace('{' + self.param_name + '}', str(item_id))


@dataclass(frozen=True)
class CanaryCandidate:
    read_path: str
    mutate_path: str
    mutate_method: str
    field_name: str
    wrapper_key: str = ''  # e.g. 'profile' if GET returns {'profile': {'display_name': ...}}

    def read_field(self, json_body: Any) -> Any:
        if isinstance(json_body, Mapping):
            if self.wrapper_key and isinstance(json_body.get(self.wrapper_key), Mapping):
                return json_body[self.wrapper_key].get(self.field_name)
            if self.field_name in json_body:
                return json_body[self.field_name]
            # Fallback: search 1-level nested dict
            for val in json_body.values():
                if isinstance(val, Mapping) and self.field_name in val:
                    return val[self.field_name]
        raise KeyError(f'Canary field {self.field_name!r} not found in read response')


@dataclass(frozen=True)
class OpenAPICatalog:
    title: str
    version: str
    auth_schemes: tuple[OpenAPIAuthScheme, ...]
    routes: tuple[OpenAPIRoute, ...]
    list_detail_pairs: tuple[ListDetailPair, ...]
    canary_candidates: tuple[CanaryCandidate, ...]
    logout_routes: tuple[OpenAPIRoute, ...]
    session_routes: tuple[OpenAPIRoute, ...]

    @property
    def primary_cookie_name(self) -> str | None:
        for s in self.auth_schemes:
            if s.scheme_type == 'apiKey' and s.location == 'cookie' and s.param_name:
                return s.param_name
        return None

    @property
    def uses_bearer(self) -> bool:
        return any(s.scheme_type == 'http' and s.http_scheme.lower() == 'bearer' for s in self.auth_schemes)

    def find_routes(self, *, method: str | None = None, path_contains: str | None = None) -> list[OpenAPIRoute]:
        out: list[OpenAPIRoute] = []
        for r in self.routes:
            if method and r.method != method.upper():
                continue
            if path_contains and path_contains not in r.path:
                continue
            out.append(r)
        return out


def malformed_value_for_param(param_type: str) -> str:
    """Return a deterministic malformed path/query value for a given OpenAPI parameter type."""
    t = (param_type or '').strip().lower()
    if t == 'uuid':
        return 'not-a-uuid'
    if t in {'integer', 'int', 'int32', 'int64', 'number'}:
        return 'not-an-integer'
    return 'invalid%00probe'


def _resolve_ref(doc: Mapping[str, Any], schema: Any) -> Mapping[str, Any]:
    if not isinstance(schema, Mapping):
        return {}
    ref = schema.get('$ref')
    if not isinstance(ref, str) or not ref.startswith('#/'):
        return schema
    cur: Any = doc
    for part in ref[2:].split('/'):
        if isinstance(cur, Mapping) and part in cur:
            cur = cur[part]
        else:
            return {}
    return cur if isinstance(cur, Mapping) else {}


def _extract_json_schema(doc: Mapping[str, Any], obj: Any) -> Mapping[str, Any]:
    if not isinstance(obj, Mapping):
        return {}
    content = obj.get('content')
    if not isinstance(content, Mapping):
        return {}
    for mime, media in content.items():
        if 'json' in str(mime).lower() and isinstance(media, Mapping):
            return _resolve_ref(doc, media.get('schema'))
    return {}


def parse_openapi(source: Mapping[str, Any] | HttpObservation | str | bytes) -> OpenAPICatalog:
    """Parse an OpenAPI 3.x document (dict, JSON text, or ``HttpObservation``)."""
    if isinstance(source, HttpObservation):
        doc = source.json()
    elif isinstance(source, (str, bytes, bytearray)):
        doc = json.loads(source)
    elif isinstance(source, Mapping):
        doc = source
    else:
        raise TypeError('Expected OpenAPI mapping, JSON string/bytes, or HttpObservation')

    if not isinstance(doc, Mapping) or 'paths' not in doc:
        raise ValueError('Not a valid OpenAPI 3.x document (missing "paths").')

    info = doc.get('info') if isinstance(doc.get('info'), Mapping) else {}
    title = str(info.get('title') or '')
    version = str(info.get('version') or '')

    # 1. Auth schemes
    schemes: list[OpenAPIAuthScheme] = []
    comps = doc.get('components') if isinstance(doc.get('components'), Mapping) else {}
    raw_sec = comps.get('securitySchemes') if isinstance(comps.get('securitySchemes'), Mapping) else {}
    for name, sdef in raw_sec.items():
        if not isinstance(sdef, Mapping):
            continue
        schemes.append(OpenAPIAuthScheme(
            name=str(name),
            scheme_type=str(sdef.get('type') or ''),
            location=str(sdef.get('in') or '').lower(),
            param_name=str(sdef.get('name') or ''),
            http_scheme=str(sdef.get('scheme') or '').lower(),
        ))

    top_security = doc.get('security') if isinstance(doc.get('security'), list) else []

    # 2. Routes
    routes: list[OpenAPIRoute] = []
    get_resp_schemas: dict[str, Mapping[str, Any]] = {}
    for path, path_item in (doc.get('paths') or {}).items():
        if not isinstance(path_item, Mapping):
            continue
        shared_params = path_item.get('parameters') if isinstance(path_item.get('parameters'), list) else []
        for verb, op in path_item.items():
            if verb.lower() not in _HTTP_VERBS or not isinstance(op, Mapping):
                continue
            method = verb.upper()
            op_params = list(shared_params) + (op.get('parameters') if isinstance(op.get('parameters'), list) else [])
            path_params: dict[str, str] = {}
            for p in op_params:
                p_obj = _resolve_ref(doc, p)
                if str(p_obj.get('in') or '').lower() == 'path':
                    pschema = _resolve_ref(doc, p_obj.get('schema'))
                    ptype = str(pschema.get('format') or pschema.get('type') or 'string').lower()
                    path_params[str(p_obj.get('name') or '')] = ptype
            for pname in _PATH_PARAM_RE.findall(path):
                path_params.setdefault(pname, 'string')

            req_schema = _extract_json_schema(doc, op.get('requestBody'))
            req_fields: dict[str, str] = {}
            for fname, fdef in (req_schema.get('properties') or {}).items():
                if isinstance(fdef, Mapping):
                    req_fields[str(fname)] = str(fdef.get('format') or fdef.get('type') or 'string').lower()

            # Inspect 200/201 JSON response schema for list keys & wrapper keys
            responses = op.get('responses') if isinstance(op.get('responses'), Mapping) else {}
            ok_resp = responses.get('200') or responses.get('201') or responses.get(200) or {}
            resp_schema = _extract_json_schema(doc, ok_resp)
            if method == 'GET' and resp_schema:
                get_resp_schemas[path] = resp_schema

            list_key = ''
            id_field = ''
            for rkey, rprop in (resp_schema.get('properties') or {}).items():
                rp = _resolve_ref(doc, rprop)
                if rp.get('type') == 'array':
                    list_key = str(rkey)
                    item_schema = _resolve_ref(doc, rp.get('items'))
                    item_props = item_schema.get('properties') if isinstance(item_schema.get('properties'), Mapping) else {}
                    for ipk in item_props:
                        if ipk == 'id' or ipk.endswith('_id') or ipk.endswith('Id') or ipk.endswith('_uuid'):
                            id_field = str(ipk)
                            break
                    break

            op_sec = op.get('security')
            eff_sec = top_security if op_sec is None else op_sec
            requires_auth = bool(eff_sec)
            roles = tuple(str(r) for r in (op.get('x-required-roles') or ()))

            routes.append(OpenAPIRoute(
                path=str(path),
                method=method,
                operation_id=str(op.get('operationId') or ''),
                summary=str(op.get('summary') or ''),
                tags=tuple(str(t) for t in (op.get('tags') or ())),
                path_params=path_params,
                request_fields=req_fields,
                response_list_key=list_key,
                response_item_id_field=id_field,
                requires_auth=requires_auth,
                required_roles=roles,
            ))

    # 3. List -> Detail pairs
    get_by_path = {r.path: r for r in routes if r.method == 'GET'}
    pairs: list[ListDetailPair] = []
    for r in routes:
        if r.method != 'GET' or len(r.path_params) != 1:
            continue
        pname, ptype = next(iter(r.path_params.items()))
        suffix = '/{' + pname + '}'
        if r.path.endswith(suffix):
            parent = r.path[:-len(suffix)]
            if parent in get_by_path:
                parent_r = get_by_path[parent]
                pairs.append(ListDetailPair(
                    list_path=parent,
                    detail_template=r.path,
                    param_name=pname,
                    param_type=ptype,
                    list_key=parent_r.response_list_key,
                    id_field=parent_r.response_item_id_field or pname,
                ))

    # 4. Reversible own-user canary candidates (GET + PATCH/PUT on profile-like path with benign string field)
    canaries: list[CanaryCandidate] = []
    for r in routes:
        if r.method not in {'PATCH', 'PUT'} or r.path_params:
            continue
        if r.path not in get_by_path:
            continue
        if not _PROFILE_RE.search(r.path):
            continue
        benign = next(
            (fname for fname, ftype in r.request_fields.items() if ftype == 'string' and not _SENSITIVE_FIELD_RE.search(fname)),
            None,
        )
        if not benign:
            continue
        wrapper = ''
        gs = get_resp_schemas.get(r.path) or {}
        gprops = gs.get('properties') if isinstance(gs.get('properties'), Mapping) else {}
        for gk, gdef in gprops.items():
            gd = _resolve_ref(doc, gdef)
            if isinstance(gd.get('properties'), Mapping) and benign in gd['properties']:
                wrapper = str(gk)
                break
        canaries.append(CanaryCandidate(
            read_path=r.path,
            mutate_path=r.path,
            mutate_method=r.method,
            field_name=benign,
            wrapper_key=wrapper,
        ))

    logout_routes = tuple(r for r in routes if r.method in {'POST', 'DELETE'} and _LOGOUT_RE.search(r.path))
    session_routes = tuple(r for r in routes if r.method == 'GET' and _SESSION_RE.search(r.path))

    return OpenAPICatalog(
        title=title,
        version=version,
        auth_schemes=tuple(schemes),
        routes=tuple(routes),
        list_detail_pairs=tuple(pairs),
        canary_candidates=tuple(canaries),
        logout_routes=logout_routes,
        session_routes=session_routes,
    )


def fetch_openapi_catalog(
    session: HttpSession,
    *,
    path: str = '/openapi.json',
    headers: Mapping[str, str] | None = None,
) -> OpenAPICatalog:
    """Fetch and parse an OpenAPI 3.x spec via ``HttpSession``."""
    obs = session.request(path, method='GET', headers=dict(headers) if headers else None)
    if obs.status != 200:
        raise RuntimeError(f'Failed to fetch OpenAPI spec from {path}: HTTP {obs.status}')
    return parse_openapi(obs)


def resolve_live_item_ids(
    session: HttpSession,
    pair: ListDetailPair,
    *,
    headers: Mapping[str, str] | None = None,
) -> list[Any]:
    """Call ``pair.list_path`` live and extract real record IDs (no hardcoded IDs!)."""
    obs = session.request(pair.list_path, method='GET', headers=dict(headers) if headers else None)
    if not (200 <= obs.status <= 299):
        return []
    body = obs.json()
    items: Sequence[Any] = ()
    if isinstance(body, list):
        items = body
    elif isinstance(body, Mapping):
        if pair.list_key and isinstance(body.get(pair.list_key), list):
            items = body[pair.list_key]
        else:
            for v in body.values():
                if isinstance(v, list):
                    items = v
                    break
    ids: list[Any] = []
    for item in items:
        if isinstance(item, Mapping):
            val = item.get(pair.id_field) if pair.id_field in item else item.get('id')
            if val is not None:
                ids.append(val)
    return ids
