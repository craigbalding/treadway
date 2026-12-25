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
_OWN_USER_PATH_RE = re.compile(
    r'(?:^|/)(?:me/profile|profile|account/profile|users/me|settings(?:/preferences)?|preferences|account(?:/contact)?|update[-_]?profile)(?:/|$)',
    re.IGNORECASE,
)
_OWN_USER_PARAM_PATH_RE = re.compile(
    r'(?:^|/)(?:users|accounts|members|profiles)/\{([^}]+)\}(?:/profile|/settings)?$',
    re.IGNORECASE,
)
_SENSITIVE_FIELD_RE = re.compile(
    r'(?:password|passwd|secret|token|role|admin|email|permission|mfa|totp|webhook|callback|api[_-]?key|hash|pin|salt)',
    re.IGNORECASE,
)
_PREFERRED_BENIGN_FIELDS: tuple[str, ...] = (
    'display_name', 'displayname', 'nickname', 'bio', 'notes', 'note', 'about',
    'phone_ext', 'extension', 'title', 'preferred_name', 'full_name', 'fullname',
    'first_name', 'last_name', 'department', 'job_title',
)
_CONSTRAINED_FIELDS_RE = re.compile(
    r'(?:username|user_name|handle|slug|url|uri|website|postcode|zip|postal|iban|bic|swift|country|locale|timezone|lang)',
    re.IGNORECASE,
)


@dataclass(frozen=True)
class OpenAPIAuthScheme:
    name: str
    scheme_type: str  # apiKey | http | oauth2 | openIdConnect
    location: str = ''  # cookie | header | query
    param_name: str = ''  # e.g. 'hf_sid' or 'X-API-Key'
    http_scheme: str = ''  # e.g. 'bearer'


@dataclass(frozen=True)
class FieldConstraint:
    field_type: str = 'string'
    max_length: int | None = None
    min_length: int | None = None
    pattern: str | None = None


@dataclass(frozen=True)
class OpenAPIRoute:
    path: str
    method: str
    operation_id: str = ''
    summary: str = ''
    tags: tuple[str, ...] = ()
    path_params: dict[str, str] = field(default_factory=dict)  # param_name -> format_or_type (uuid|integer|string)
    request_fields: dict[str, str] = field(default_factory=dict)  # field_name -> schema_type
    request_field_constraints: dict[str, FieldConstraint] = field(default_factory=dict)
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
    actor_id_param: str | None = None  # e.g. 'user_id' when path is '/api/v1/users/{user_id}'
    field_type: str = 'string'
    max_length: int | None = None
    pattern: str | None = None
    score: int = 0

    def bind_actor_id(self, actor_id: Any) -> 'CanaryCandidate':
        """Resolve a parameterized own-user path (e.g. ``/users/{user_id}``) to a concrete actor ID."""
        if not self.actor_id_param:
            return self
        tok = '{' + self.actor_id_param + '}'
        return CanaryCandidate(
            read_path=self.read_path.replace(tok, str(actor_id)),
            mutate_path=self.mutate_path.replace(tok, str(actor_id)),
            mutate_method=self.mutate_method,
            field_name=self.field_name,
            wrapper_key=self.wrapper_key,
            actor_id_param=None,
            field_type=self.field_type,
            max_length=self.max_length,
            pattern=self.pattern,
            score=self.score,
        )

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


def mutate_value_minimally(
    orig: Any,
    *,
    max_length: int | None = None,
    pattern: str | None = None,
) -> Any:
    """Produce a minimal, format-preserving canary mutation of ``orig``.

    Preserves digit-only strings, ``maxLength`` caps, and regex ``pattern``
    constraints where declared so strict server validators accept the canary
    and revert cleanly without side effects.
    """
    if isinstance(orig, bool):
        return not orig
    if isinstance(orig, int):
        return orig + 1 if orig < 999999 else orig - 1
    text = str(orig if orig is not None else '')

    compiled = re.compile(pattern) if pattern else None

    def _valid(cand: str) -> bool:
        if cand == text:
            return False
        if max_length is not None and len(cand) > max_length:
            return False
        if compiled is not None and compiled.fullmatch(cand) is None:
            return False
        return True

    # 1. Pure digit string (e.g. phone extension '4102') -> flip last digit keeping exact length
    if text and text.isascii() and text.isdigit():
        last = int(text[-1])
        for alt in ((last + 1) % 10, (last - 1) % 10):
            cand = text[:-1] + str(alt)
            if _valid(cand):
                return cand

    # 2. Free-text string: try minimal suffix toggle first, then minimal last-alnum character swap
    candidates: list[str] = []
    if text:
        if text.endswith('.'):
            candidates.append(text[:-1])
        else:
            candidates.append(text + '.')
        # Swap last ASCII letter/digit in place (preserves exact length AND character class!)
        for idx in range(len(text) - 1, -1, -1):
            ch = text[idx]
            if 'a' <= ch <= 'z':
                nxt = 'b' if ch == 'a' else chr(ord(ch) - 1)
                candidates.append(text[:idx] + nxt + text[idx + 1:])
                break
            if 'A' <= ch <= 'Z':
                nxt = 'B' if ch == 'A' else chr(ord(ch) - 1)
                candidates.append(text[:idx] + nxt + text[idx + 1:])
                break
            if '0' <= ch <= '9':
                nxt = '1' if ch == '0' else chr(ord(ch) - 1)
                candidates.append(text[:idx] + nxt + text[idx + 1:])
                break
        candidates.append(text + '1')
    else:
        candidates.extend(['A', '1', 'canary'])

    for cand in candidates:
        if _valid(cand):
            return cand

    # Last-resort fallback when no constraint matched
    fallback = (text[:-1] + ('a' if not text.endswith('a') else 'b')) if text else 'a'
    if max_length is not None and len(fallback) > max_length:
        fallback = fallback[:max_length]
    return fallback


def _score_canary_field(fname: str, ftype: str) -> int:
    """Rank benign free-text fields highest, penalize constrained fields, reject sensitive ones."""
    if _SENSITIVE_FIELD_RE.search(fname):
        return -100
    if ftype not in {'string', 'boolean', 'integer'}:
        return -100
    fl = fname.lower()
    if fl in _PREFERRED_BENIGN_FIELDS:
        # Earlier entries in _PREFERRED_BENIGN_FIELDS score slightly higher
        return 100 - _PREFERRED_BENIGN_FIELDS.index(fl)
    if _CONSTRAINED_FIELDS_RE.search(fname):
        return 10
    return 50 if ftype == 'string' else 35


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
            req_constraints: dict[str, FieldConstraint] = {}
            for fname, fdef in (req_schema.get('properties') or {}).items():
                if isinstance(fdef, Mapping):
                    ftype = str(fdef.get('format') or fdef.get('type') or 'string').lower()
                    req_fields[str(fname)] = ftype
                    ml = fdef.get('maxLength')
                    mnl = fdef.get('minLength')
                    pat = fdef.get('pattern')
                    req_constraints[str(fname)] = FieldConstraint(
                        field_type=ftype,
                        max_length=int(ml) if isinstance(ml, int) else None,
                        min_length=int(mnl) if isinstance(mnl, int) else None,
                        pattern=str(pat) if isinstance(pat, str) and pat else None,
                    )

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
                request_field_constraints=req_constraints,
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

    # 4. Reversible own-user canary candidates:
    #    - Parameterless own-user paths (/me/profile, /settings, /preferences, /account, /updateProfile)
    #    - Parameterized own-user paths (/users/{user_id}, /accounts/{id}) bindable via actor_id
    #    - Supports PATCH, PUT, and POST update endpoints; ranks benign free-text fields first!
    def _find_wrapper(read_path: str, field_name: str) -> str:
        gs = get_resp_schemas.get(read_path) or {}
        gprops = gs.get('properties') if isinstance(gs.get('properties'), Mapping) else {}
        for gk, gdef in gprops.items():
            gd = _resolve_ref(doc, gdef)
            if isinstance(gd.get('properties'), Mapping) and field_name in gd['properties']:
                return str(gk)
        return ''

    canaries: list[CanaryCandidate] = []
    for r in routes:
        if r.method not in {'PATCH', 'PUT', 'POST'} or not r.request_fields:
            continue
        if _LOGOUT_RE.search(r.path) or 'login' in r.path.lower() or 'token' in r.path.lower() or 'refresh' in r.path.lower():
            continue

        actor_param: str | None = None
        read_path: str | None = None
        path_bonus = 0

        if not r.path_params:
            if not _OWN_USER_PATH_RE.search(r.path):
                continue
            if r.path in get_by_path:
                read_path = r.path
                path_bonus = 30
            else:
                # e.g. POST /api/updateProfile paired with GET /api/profile or GET /api/me/profile
                parent = r.path.rsplit('/', 1)[0]
                for gp in get_by_path:
                    if gp.startswith(parent) and _OWN_USER_PATH_RE.search(gp) and not get_by_path[gp].path_params:
                        read_path = gp
                        path_bonus = 20
                        break
        elif len(r.path_params) == 1:
            pm = _OWN_USER_PARAM_PATH_RE.search(r.path)
            if pm and r.path in get_by_path:
                actor_param = pm.group(1)
                read_path = r.path
                path_bonus = 15

        if not read_path:
            continue

        method_bonus = 10 if r.method in {'PATCH', 'PUT'} else 0
        for fname, ftype in r.request_fields.items():
            fscore = _score_canary_field(fname, ftype)
            if fscore <= 0:
                continue
            fc = r.request_field_constraints.get(fname) or FieldConstraint(field_type=ftype)
            canaries.append(CanaryCandidate(
                read_path=read_path,
                mutate_path=r.path,
                mutate_method=r.method,
                field_name=fname,
                wrapper_key=_find_wrapper(read_path, fname),
                actor_id_param=actor_param,
                field_type=ftype,
                max_length=fc.max_length,
                pattern=fc.pattern,
                score=fscore + path_bonus + method_bonus,
            ))

    canaries.sort(key=lambda c: (-c.score, c.mutate_path, c.field_name))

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
