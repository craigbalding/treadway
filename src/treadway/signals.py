"""Reusable HTTP response fingerprinting and fixed-predicate signal matching.

Treadway supplies pure HTTP observation mechanics without security-card
semantics. Callers (such as adapters or assessment orchestrators) bind
application-specific dialects (REST status codes, GraphQL envelopes, JSON
``success`` flags, soft login redirects, or opaque constant acknowledgements)
using the six deterministic predicates defined here.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import json
import re
from typing import Any, Mapping, Sequence
from urllib.parse import urlsplit


VALID_PREDICATE_KINDS = frozenset({
    'status',
    'content_type',
    'location_prefix',
    'json_ptr',
    'body_diff',
    'opaque_constant',
})

_HTML_RE = re.compile(r'^\s*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)', re.IGNORECASE)
_SPA_STRONG_SHELL_RE = re.compile(
    r'(?:\bid\s*=\s*["\'](?:__next|__nuxt|___gatsby|svelte|ember-application)["\']'
    r'|__NEXT_DATA__|__NUXT__|data-reactroot|ng-version\s*=|data-sveltekit'
    r'|/_next/static/|/_nuxt/)',
    re.IGNORECASE,
)
_SPA_GENERIC_ROOT_RE = re.compile(r'\bid\s*=\s*["\'](?:root|app)["\']', re.IGNORECASE)
_SCRIPT_TAG_RE = re.compile(r'<script\b', re.IGNORECASE)
_NOISE_JSON_KEYS = frozenset({
    'timestamp', 'ts', 'requestId', 'request_id', 'now', 'serverTime', 'date',
    'eventId', 'event_id', 'receivedAt', 'received_at', 'traceId', 'trace_id',
})
_OPAQUE_ACK_KEYS = frozenset({'ok', 'status', 'accepted', 'queued', 'message'}) | _NOISE_JSON_KEYS
_ALLOW_STATUS_VALUES = frozenset({'ok', 'success', 'succeeded', 'pass', 'accepted'})
_DENY_STATUS_VALUES = frozenset({'error', 'denied', 'forbidden', 'unauthorized', 'failed', 'fail'})
_CODE_ENVELOPE_KEYS = ('code', 'responseCode', 'errorCode', 'resultCode')
_CODE_COMPANION_KEYS = frozenset({'msg', 'message', 'responseText', 'statusText', 'error', 'data'})
_STATIC_EXACT_CTS = frozenset({
    'application/javascript',
    'text/javascript',
    'application/x-javascript',
    'text/css',
    'application/octet-stream',
    'binary/octet-stream',
    'application/wasm',
    'application/font-woff',
    'application/font-woff2',
    'httpd/unix-directory',
})
_STATIC_PREFIX_CTS = ('image/', 'font/', 'audio/', 'video/')


def _is_static_asset_ct(ct: str) -> bool:
    if not ct:
        return False
    return ct in _STATIC_EXACT_CTS or any(ct.startswith(p) for p in _STATIC_PREFIX_CTS)


def _find_code_envelope_key(jdoc: Mapping[str, Any]) -> str | None:
    for ck in _CODE_ENVELOPE_KEYS:
        val = jdoc.get(ck)
        if isinstance(val, int) and not isinstance(val, bool):
            if any(comp in jdoc for comp in _CODE_COMPANION_KEYS):
                return ck
    return None


def _extract_obs(obs: Any) -> tuple[int, dict[str, str], list[tuple[str, str]], str]:
    """Normalize an ``HttpObservation`` or plain mapping into (status, ci_headers, raw_headers, body_text)."""
    if isinstance(obs, Mapping):
        status = int(obs.get('status') if obs.get('status') is not None else obs.get('status_code') or 0)
        hdrs_raw = obs.get('headers') or obs.get('response_headers') or {}
        if isinstance(hdrs_raw, Mapping):
            pairs = [(str(k), str(v)) for k, v in hdrs_raw.items()]
        else:
            pairs = [(str(k), str(v)) for k, v in hdrs_raw]
        body = obs.get('body') if 'body' in obs else obs.get('response_body', '')
    else:
        status = int(getattr(obs, 'status', 0) or 0)
        pairs = [(str(k), str(v)) for k, v in (getattr(obs, 'headers', ()) or ())]
        body = getattr(obs, 'body', b'')
    if isinstance(body, (bytes, bytearray)):
        body_text = body.decode('utf-8', 'replace')
    else:
        body_text = str(body or '')
    ci: dict[str, str] = {}
    for k, v in pairs:
        kl = k.lower()
        if kl in ci:
            ci[kl] = f'{ci[kl]}, {v}'
        else:
            ci[kl] = v
    return status, ci, pairs, body_text


def _try_parse_json(body_text: str) -> tuple[bool, Any]:
    s = (body_text or '').strip()
    if not s or s[0] not in ('{', '['):
        return False, None
    try:
        return True, json.loads(s)
    except Exception:
        return False, None


def _resolve_json_pointer(doc: Any, pointer: str) -> tuple[bool, Any]:
    """Resolve an RFC 6901 JSON Pointer (e.g. ``/data/adminAuditLog``)."""
    if not pointer or pointer == '/':
        return True, doc
    if not pointer.startswith('/'):
        return False, None
    cur = doc
    for raw_tok in pointer.split('/')[1:]:
        tok = raw_tok.replace('~1', '/').replace('~0', '~')
        if isinstance(cur, Mapping) and tok in cur:
            cur = cur[tok]
        elif isinstance(cur, list) and tok.isdigit():
            idx = int(tok)
            if 0 <= idx < len(cur):
                cur = cur[idx]
            else:
                return False, None
        else:
            return False, None
    return True, cur


def _extract_set_cookie_names(pairs: Sequence[tuple[str, str]]) -> tuple[str, ...]:
    names: list[str] = []
    for k, v in pairs:
        if k.lower() != 'set-cookie':
            continue
        first = v.split(';', 1)[0]
        if '=' in first:
            n = first.split('=', 1)[0].strip()
            if n and n not in names:
                names.append(n)
    return tuple(sorted(names))


@dataclass(frozen=True)
class ResponseFingerprint:
    """Passive dialect fingerprint used to guard prefix inheritance across mounted apps."""

    status: int
    content_type: str
    is_html: bool
    envelope_family: str  # graphql | success_flag | rfc7807 | opaque_ack | rest_json | html_page | redirect | other
    json_top_keys: tuple[str, ...] = ()
    redirect_prefix: str = ''
    powered_by: str = ''
    set_cookie_names: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            'status': self.status,
            'content_type': self.content_type,
            'is_html': self.is_html,
            'envelope_family': self.envelope_family,
            'json_top_keys': list(self.json_top_keys),
            'redirect_prefix': self.redirect_prefix,
            'powered_by': self.powered_by,
            'set_cookie_names': list(self.set_cookie_names),
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> 'ResponseFingerprint':
        return cls(
            status=int(data.get('status') or 0),
            content_type=str(data.get('content_type') or ''),
            is_html=bool(data.get('is_html')),
            envelope_family=str(data.get('envelope_family') or 'other'),
            json_top_keys=tuple(data.get('json_top_keys') or ()),
            redirect_prefix=str(data.get('redirect_prefix') or ''),
            powered_by=str(data.get('powered_by') or ''),
            set_cookie_names=tuple(data.get('set_cookie_names') or ()),
        )


def fingerprint_response(obs: Any) -> ResponseFingerprint:
    """Compute a deterministic passive fingerprint for an HTTP response."""
    status, ci, pairs, body_text = _extract_obs(obs)
    ct = ci.get('content-type', '').split(';', 1)[0].strip().lower()
    is_html = ('text/html' in ct or 'application/xhtml+xml' in ct or (not ct and bool(_HTML_RE.match(body_text[:256]))))
    loc = ci.get('location', '').strip()
    redirect_prefix = urlsplit(loc).path if (300 <= status <= 399 and loc) else ''
    powered = (
        ci.get('x-powered-by')
        or ci.get('x-graphql-engine')
        or ''
    ).strip()
    sc_names = _extract_set_cookie_names(pairs)

    ok_json, jdoc = _try_parse_json(body_text)
    top_keys: tuple[str, ...] = ()
    if redirect_prefix:
        family = 'redirect'
    elif ok_json and isinstance(jdoc, dict):
        top_keys = tuple(sorted(str(k) for k in jdoc.keys()))
        jkeys = set(jdoc.keys())
        if 'data' in jdoc and (
            isinstance(jdoc.get('errors'), list)
            or (jkeys <= {'data', 'extensions'} and isinstance(jdoc.get('data'), (dict, type(None))))
        ):
            family = 'graphql'
        elif 'success' in jdoc and isinstance(jdoc.get('success'), bool):
            family = 'success_flag'
        elif _find_code_envelope_key(jdoc) is not None:
            family = 'code_envelope'
        elif 'status' in jdoc and isinstance(jdoc.get('status'), str) and jdoc['status'].strip().lower() in _DENY_STATUS_VALUES:
            family = 'status_flag'
        elif 'problem+json' in ct or ({'type', 'title'} <= jkeys):
            family = 'rfc7807'
        elif (
            jkeys
            and jkeys <= _OPAQUE_ACK_KEYS
            and any(k in jkeys for k in ('ok', 'status', 'accepted', 'queued'))
            and len(body_text.strip()) <= 256
        ):
            family = 'opaque_ack'
        else:
            family = 'rest_json'
    elif ok_json and isinstance(jdoc, list):
        top_keys = ('<list>',)
        family = 'rest_json'
    elif ct == 'text/x-component':
        family = 'rsc_stream'
    elif _is_static_asset_ct(ct):
        family = 'static_asset'
    elif is_html:
        snippet = body_text[:16384]
        is_app_shell = (
            bool(_SPA_STRONG_SHELL_RE.search(snippet))
            or (bool(_SPA_GENERIC_ROOT_RE.search(snippet)) and bool(_SCRIPT_TAG_RE.search(snippet)))
            or any(k in ci for k in ('x-nextjs-page', 'x-nextjs-cache', 'x-nextjs-matched-path'))
            or powered.lower() in {'next.js', 'nuxt'}
        )
        family = 'html_app_shell' if is_app_shell else 'html_page'
    else:
        family = 'other'

    return ResponseFingerprint(
        status=status,
        content_type=ct,
        is_html=is_html,
        envelope_family=family,
        json_top_keys=top_keys,
        redirect_prefix=redirect_prefix,
        powered_by=powered,
        set_cookie_names=sc_names,
    )


def fingerprints_compatible(base: ResponseFingerprint, observed: ResponseFingerprint) -> bool:
    """Return False when passive clues indicate a distinct mounted mini-app / dialect.

    Works even when reverse proxies strip ``X-Powered-By`` / ``Server`` headers by
    comparing response representation, redirect behavior, and JSON envelope family.
    """
    if (base.powered_by or observed.powered_by) and base.powered_by != observed.powered_by:
        return False
    # HTML vs non-HTML layer shift is always incompatible
    if base.is_html != observed.is_html and not (observed.envelope_family == 'redirect' or base.envelope_family == 'redirect'):
        return False
    # Redirect on unauth vs REST JSON 401 is a dialect shift
    if (base.envelope_family == 'redirect') != (observed.envelope_family == 'redirect'):
        return False
    # Distinct structured JSON envelope dialects (e.g. rest_json vs success_flag vs graphql vs code_envelope)
    structured = {'graphql', 'success_flag', 'code_envelope', 'status_flag', 'rfc7807', 'rest_json', 'opaque_ack'}
    if base.envelope_family in structured and observed.envelope_family in structured:
        if base.envelope_family != observed.envelope_family:
            return False
    return True


@dataclass(frozen=True)
class SignalPredicate:
    """One deterministic HTTP observation predicate (from the 6-kind fixed vocabulary)."""

    kind: str  # status | content_type | location_prefix | json_ptr | body_diff | opaque_constant
    params: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.kind not in VALID_PREDICATE_KINDS:
            raise ValueError(f'Unsupported signal predicate kind: {self.kind!r}')

    def matches(self, obs: Any, *, baseline: Any = None) -> bool:
        status, ci, _pairs, body_text = _extract_obs(obs)
        ct = ci.get('content-type', '').split(';', 1)[0].strip().lower()
        p = self.params
        if self.kind == 'status':
            if 'in' in p:
                return status in {int(x) for x in p['in']}
            lo = int(p.get('min', 200))
            hi = int(p.get('max', 299))
            return lo <= status <= hi
        if self.kind == 'content_type':
            if 'prefix' in p and not ct.startswith(str(p['prefix']).lower()):
                return False
            if 'not_prefix' in p and ct.startswith(str(p['not_prefix']).lower()):
                return False
            return True
        if self.kind == 'location_prefix':
            loc = urlsplit(ci.get('location', '').strip()).path
            return loc.startswith(str(p.get('prefix') or ''))
        if self.kind == 'json_ptr':
            ok_json, doc = _try_parse_json(body_text)
            if not ok_json:
                return False
            found, val = _resolve_json_pointer(doc, str(p.get('pointer') or ''))
            op = str(p.get('op') or 'present')
            if op == 'present':
                return found
            if op == 'absent':
                return not found
            if op == 'non_null':
                return found and val is not None
            if op == 'null':
                return found and val is None
            if op == 'non_empty':
                return found and bool(val)
            if op == 'equals':
                return found and type(val) is type(p.get('value')) and val == p.get('value')
            return False
        if self.kind == 'body_diff':
            if baseline is None:
                return False
            differ = observations_differ(baseline, obs)
            return differ if bool(p.get('different', True)) else (not differ)
        if self.kind == 'opaque_constant':
            return 200 <= status <= 299 and fingerprint_response(obs).envelope_family == 'opaque_ack'
        return False

    def to_dict(self) -> dict[str, Any]:
        return {'kind': self.kind, **dict(self.params)}

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> 'SignalPredicate':
        kind = str(data['kind'])
        params = {k: v for k, v in data.items() if k != 'kind'}
        return cls(kind=kind, params=params)


@dataclass(frozen=True)
class SignalMatcher:
    """Boolean composition of fixed ``SignalPredicate`` rules."""

    all_of: tuple[SignalPredicate, ...] = ()
    any_of: tuple[SignalPredicate, ...] = ()

    def matches(self, obs: Any, *, baseline: Any = None) -> bool:
        if self.all_of and not all(pred.matches(obs, baseline=baseline) for pred in self.all_of):
            return False
        if self.any_of and not any(pred.matches(obs, baseline=baseline) for pred in self.any_of):
            return False
        return bool(self.all_of or self.any_of)

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {}
        if self.all_of:
            out['all_of'] = [p.to_dict() for p in self.all_of]
        if self.any_of:
            out['any_of'] = [p.to_dict() for p in self.any_of]
        return out

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> 'SignalMatcher':
        return cls(
            all_of=tuple(SignalPredicate.from_dict(p) for p in (data.get('all_of') or ())),
            any_of=tuple(SignalPredicate.from_dict(p) for p in (data.get('any_of') or ())),
        )


def observations_differ(a: Any, b: Any) -> bool:
    """Compare two HTTP observations ignoring timestamp/request-id noise."""
    sa, _ha, _pa, ba = _extract_obs(a)
    sb, _hb, _pb, bb = _extract_obs(b)
    if sa != sb:
        return True
    ba_s, bb_s = ba.strip(), bb.strip()
    if ba_s == bb_s:
        return False
    oka, ja = _try_parse_json(ba_s)
    okb, jb = _try_parse_json(bb_s)
    if oka and okb and isinstance(ja, dict) and isinstance(jb, dict):
        ca = {k: v for k, v in ja.items() if k not in _NOISE_JSON_KEYS}
        cb = {k: v for k, v in jb.items() if k not in _NOISE_JSON_KEYS}
        return ca != cb
    return True


def diff_json_observations(before: Any, after: Any, *, limit: int = 20) -> list[dict[str, Any]]:
    """Compute concise leaf-level JSON diffs between two HTTP observations."""
    _sb, _hb, _pb, bb = _extract_obs(before)
    _sa, _ha, _pa, ba = _extract_obs(after)
    okb, jb = _try_parse_json(bb)
    oka, ja = _try_parse_json(ba)
    if not (okb and oka):
        if bb.strip() == ba.strip():
            return []
        return [{'path': '$', 'before_len': len(bb), 'after_len': len(ba)}]
    diffs: list[dict[str, Any]] = []

    def walk(x: Any, y: Any, p: str) -> None:
        if len(diffs) >= limit or x == y:
            return
        if isinstance(x, dict) and isinstance(y, dict):
            for k in dict.fromkeys([*x.keys(), *y.keys()]):
                if k in _NOISE_JSON_KEYS:
                    continue
                kp = f'{p}/{k}'
                if k not in x:
                    diffs.append({'path': kp, 'added': y[k]})
                elif k not in y:
                    diffs.append({'path': kp, 'removed': x[k]})
                else:
                    walk(x[k], y[k], kp)
            return
        diffs.append({'path': p or '/', 'before': x, 'after': y})

    walk(jb, ja, '')
    return diffs


def _extract_json_discriminators(body_text: str) -> dict[str, Any]:
    """Extract semantic envelope discriminators so soft-404 baselines never match valid 200 JSON responses."""
    ok, doc = _try_parse_json(body_text)
    if not ok:
        return {}
    if isinstance(doc, list):
        return {'list_empty': len(doc) == 0}
    if not isinstance(doc, dict):
        return {}
    disc: dict[str, Any] = {}
    for bkey in ('success', 'ok'):
        if bkey in doc and isinstance(doc[bkey], bool):
            disc[bkey] = doc[bkey]
    if 'status' in doc and isinstance(doc['status'], (str, int, bool)):
        disc['status'] = str(doc['status']).strip().lower()
    ckey = _find_code_envelope_key(doc)
    if ckey is not None and isinstance(doc.get(ckey), (str, int)):
        disc[f'code:{ckey}'] = str(doc[ckey]).strip().lower()
    if 'data' in doc:
        dv = doc['data']
        disc['data_empty'] = (dv is None or dv == [] or dv == {})
    if 'errors' in doc:
        disc['has_errors'] = bool(doc['errors'])
    return disc


@dataclass(frozen=True)
class NotFoundBaseline:
    """ffuf-style calibrated 404 / soft-404 baseline signature for a mount prefix."""

    status: int
    content_type: str
    is_html: bool
    envelope_family: str
    json_top_keys: tuple[str, ...] = ()
    body_bytes: int = 0
    word_count: int = 0
    line_count: int = 0
    json_discriminators: dict[str, Any] = field(default_factory=dict)

    def matches(
        self,
        obs: Any,
        *,
        length_tolerance_ratio: float = 0.20,
        min_byte_delta: int = 48,
    ) -> bool:
        fp = fingerprint_response(obs)
        if fp.status != self.status:
            return False
        if fp.is_html != self.is_html:
            return False
        if self.content_type and fp.content_type and fp.content_type != self.content_type:
            return False
        _st, _ci, _pairs, body_text = _extract_obs(obs)
        b_len = len(body_text.encode('utf-8', errors='replace'))
        w_cnt = len(body_text.split())
        l_cnt = body_text.count('\n') + (1 if body_text else 0)
        byte_tol = max(min_byte_delta, int(self.body_bytes * length_tolerance_ratio))
        word_tol = max(8, int(self.word_count * length_tolerance_ratio))
        line_tol = max(3, int(self.line_count * length_tolerance_ratio))
        size_close = (
            abs(b_len - self.body_bytes) <= byte_tol
            or (abs(w_cnt - self.word_count) <= word_tol and abs(l_cnt - self.line_count) <= line_tol)
        )
        if self.envelope_family in {'rest_json', 'rfc7807', 'success_flag', 'code_envelope', 'status_flag', 'graphql'}:
            if fp.envelope_family != self.envelope_family:
                return False
            obs_disc = _extract_json_discriminators(body_text)
            for dk, dv in (self.json_discriminators or {}).items():
                if obs_disc.get(dk) != dv:
                    return False
            if self.json_top_keys or fp.json_top_keys:
                base_keys = set(self.json_top_keys) - _NOISE_JSON_KEYS - {'path', 'instance', 'detail', 'message'}
                obs_keys = set(fp.json_top_keys) - _NOISE_JSON_KEYS - {'path', 'instance', 'detail', 'message'}
                if base_keys != obs_keys:
                    return False
                if not base_keys:
                    if set(self.json_top_keys) != set(fp.json_top_keys):
                        return False
                    return size_close
            if 200 <= self.status < 300 and not self.json_discriminators:
                return size_close
            return True
        return size_close

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            'status': self.status,
            'content_type': self.content_type,
            'is_html': self.is_html,
            'envelope_family': self.envelope_family,
            'json_top_keys': list(self.json_top_keys),
            'body_bytes': self.body_bytes,
            'word_count': self.word_count,
            'line_count': self.line_count,
        }
        if self.json_discriminators:
            out['json_discriminators'] = dict(self.json_discriminators)
        return out

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> 'NotFoundBaseline':
        raw_disc = data.get('json_discriminators')
        return cls(
            status=int(data.get('status') or 0),
            content_type=str(data.get('content_type') or ''),
            is_html=bool(data.get('is_html')),
            envelope_family=str(data.get('envelope_family') or 'other'),
            json_top_keys=tuple(data.get('json_top_keys') or ()),
            body_bytes=int(data.get('body_bytes') or 0),
            word_count=int(data.get('word_count') or 0),
            line_count=int(data.get('line_count') or 0),
            json_discriminators=(dict(raw_disc) if isinstance(raw_disc, Mapping) else {}),
        )


def build_not_found_baseline(obs: Any) -> NotFoundBaseline:
    """Create a ``NotFoundBaseline`` from a calibrated random-path/ID observation."""
    fp = fingerprint_response(obs)
    _st, _ci, _pairs, body_text = _extract_obs(obs)
    return NotFoundBaseline(
        status=fp.status,
        content_type=fp.content_type,
        is_html=fp.is_html,
        envelope_family=fp.envelope_family,
        json_top_keys=fp.json_top_keys,
        body_bytes=len(body_text.encode('utf-8', errors='replace')),
        word_count=len(body_text.split()),
        line_count=body_text.count('\n') + (1 if body_text else 0),
        json_discriminators=_extract_json_discriminators(body_text),
    )


@dataclass(frozen=True)
class ValidationErrorSignature:
    """Calibrated request-shape / validation error signature (container parse vs framework schema)."""

    status: int
    kind: str  # transport_html_error | rfc7807_validation | json_validation_error | text_validation_error
    content_type: str
    envelope_family: str
    json_top_keys: tuple[str, ...] = ()

    def matches(self, obs: Any) -> bool:
        fp = fingerprint_response(obs)
        if fp.status != self.status:
            return False
        if self.kind == 'transport_html_error':
            return fp.is_html
        if self.content_type and fp.content_type and fp.content_type != self.content_type:
            return False
        if self.envelope_family != fp.envelope_family:
            return False
        if self.json_top_keys and fp.json_top_keys:
            base_keys = set(self.json_top_keys) - _NOISE_JSON_KEYS - {'path', 'instance', 'detail', 'message'}
            obs_keys = set(fp.json_top_keys) - _NOISE_JSON_KEYS - {'path', 'instance', 'detail', 'message'}
            if base_keys and obs_keys and base_keys != obs_keys:
                return False
        return True

    def to_dict(self) -> dict[str, Any]:
        return {
            'status': self.status,
            'kind': self.kind,
            'content_type': self.content_type,
            'envelope_family': self.envelope_family,
            'json_top_keys': list(self.json_top_keys),
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> 'ValidationErrorSignature':
        return cls(
            status=int(data.get('status') or 0),
            kind=str(data.get('kind') or 'text_validation_error'),
            content_type=str(data.get('content_type') or ''),
            envelope_family=str(data.get('envelope_family') or 'other'),
            json_top_keys=tuple(data.get('json_top_keys') or ()),
        )


def build_validation_error_signature(obs: Any) -> ValidationErrorSignature | None:
    """Extract a ``ValidationErrorSignature`` from a 400/415/422 observation (returns ``None`` otherwise)."""
    fp = fingerprint_response(obs)
    if fp.status not in {400, 415, 422}:
        return None
    if fp.is_html:
        kind = 'transport_html_error'
    elif fp.envelope_family == 'rfc7807':
        kind = 'rfc7807_validation'
    elif fp.envelope_family in {'rest_json', 'success_flag', 'code_envelope', 'status_flag', 'graphql'}:
        kind = 'json_validation_error'
    else:
        kind = 'text_validation_error'
    return ValidationErrorSignature(
        status=fp.status,
        kind=kind,
        content_type=fp.content_type,
        envelope_family=fp.envelope_family,
        json_top_keys=fp.json_top_keys,
    )


@dataclass(frozen=True)
class UrlParsingTraits:
    """Calibrated mount-level URL parsing and routing traits."""

    trailing_slash_equivalent: bool | None = None
    double_slash_normalized: bool | None = None
    method_not_allowed_status: int | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            'trailing_slash_equivalent': self.trailing_slash_equivalent,
            'double_slash_normalized': self.double_slash_normalized,
            'method_not_allowed_status': self.method_not_allowed_status,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any] | None) -> 'UrlParsingTraits':
        if not isinstance(data, Mapping):
            return cls()
        mna = data.get('method_not_allowed_status')
        return cls(
            trailing_slash_equivalent=(None if data.get('trailing_slash_equivalent') is None else bool(data.get('trailing_slash_equivalent'))),
            double_slash_normalized=(None if data.get('double_slash_normalized') is None else bool(data.get('double_slash_normalized'))),
            method_not_allowed_status=(int(mna) if isinstance(mna, int) and not isinstance(mna, bool) else None),
        )


@dataclass(frozen=True)
class MountCalibration:
    """Extended web/app framework behaviour calibration for a ``RouteSignal`` / mount prefix."""

    not_found: NotFoundBaseline | None = None
    validation_errors: tuple[ValidationErrorSignature, ...] = ()
    read_validation_vs_auth: str = 'unknown'  # auth_before_validation | validation_before_auth | transport_parse_before_auth | unknown
    write_validation_vs_auth: str = 'unknown'  # auth_before_validation | validation_before_auth | unknown
    url_parsing: UrlParsingTraits = field(default_factory=UrlParsingTraits)
    write_allowed_status: int | None = None
    write_readback_immediate: bool | None = None
    calibration_anchor: str = ''
    evidence_refs: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            'not_found': (self.not_found.to_dict() if self.not_found is not None else None),
            'validation_errors': [v.to_dict() for v in self.validation_errors],
            'read_validation_vs_auth': self.read_validation_vs_auth,
            'write_validation_vs_auth': self.write_validation_vs_auth,
            'url_parsing': self.url_parsing.to_dict(),
            'write_allowed_status': self.write_allowed_status,
            'write_readback_immediate': self.write_readback_immediate,
            'calibration_anchor': self.calibration_anchor,
            'evidence_refs': list(self.evidence_refs),
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any] | None) -> 'MountCalibration | None':
        if not isinstance(data, Mapping):
            return None
        nf_raw = data.get('not_found')
        was = data.get('write_allowed_status')
        return cls(
            not_found=(NotFoundBaseline.from_dict(nf_raw) if isinstance(nf_raw, Mapping) else None),
            validation_errors=tuple(
                ValidationErrorSignature.from_dict(v)
                for v in (data.get('validation_errors') or ())
                if isinstance(v, Mapping)
            ),
            read_validation_vs_auth=str(data.get('read_validation_vs_auth') or 'unknown'),
            write_validation_vs_auth=str(data.get('write_validation_vs_auth') or 'unknown'),
            url_parsing=UrlParsingTraits.from_dict(data.get('url_parsing')),
            write_allowed_status=(int(was) if isinstance(was, int) and not isinstance(was, bool) else None),
            write_readback_immediate=(None if data.get('write_readback_immediate') is None else bool(data.get('write_readback_immediate'))),
            calibration_anchor=str(data.get('calibration_anchor') or ''),
            evidence_refs=tuple(str(x) for x in (data.get('evidence_refs') or ()) if x),
        )


@dataclass(frozen=True)
class RouteSignal:
    """Resolved dialect & outcome signal specification for a route or mount."""

    mount_prefix: str
    layer: str  # server_api | frontend_html
    fingerprint: ResponseFingerprint
    allowed: SignalMatcher
    denied: SignalMatcher
    opaque_constant: bool = False
    middleware_order: str = 'unknown'  # authz_before_validation | validation_before_authz | unknown
    source: str = 'inferred'
    calibration: MountCalibration | None = None

    def to_dict(self) -> dict[str, Any]:
        out = {
            'mount_prefix': self.mount_prefix,
            'layer': self.layer,
            'fingerprint': self.fingerprint.to_dict(),
            'allowed': self.allowed.to_dict(),
            'denied': self.denied.to_dict(),
            'opaque_constant': self.opaque_constant,
            'middleware_order': self.middleware_order,
            'source': self.source,
        }
        if self.calibration is not None:
            out['calibration'] = self.calibration.to_dict()
        return out

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> 'RouteSignal':
        return cls(
            mount_prefix=str(data.get('mount_prefix') or '/'),
            layer=str(data.get('layer') or 'server_api'),
            fingerprint=ResponseFingerprint.from_dict(data['fingerprint']),
            allowed=SignalMatcher.from_dict(data['allowed']),
            denied=SignalMatcher.from_dict(data['denied']),
            opaque_constant=bool(data.get('opaque_constant')),
            middleware_order=str(data.get('middleware_order') or 'unknown'),
            source=str(data.get('source') or 'inferred'),
            calibration=MountCalibration.from_dict(data.get('calibration')),
        )


def classify_response_outcome(obs: Any, signal: RouteSignal) -> str:
    """Classify one HTTP observation deterministically against a calibrated ``RouteSignal``.

    Returns one of ``'allowed'``, ``'denied'``, ``'validation_error'``, ``'not_found'``, or ``'unknown'``.
    """
    fp = fingerprint_response(obs)
    cal = signal.calibration
    if cal is not None:
        if any(vs.matches(obs) for vs in cal.validation_errors):
            return 'validation_error'
        if cal.not_found is not None and cal.not_found.matches(obs):
            # A soft-404 (status 200 HTML/JSON) must be classified as not_found before generic status 2xx allowed!
            if not (signal.denied.matches(obs) and fp.status in {401, 403}):
                return 'not_found'
    if fp.status in {400, 415, 422}:
        return 'validation_error'
    if signal.denied.matches(obs):
        return 'denied'
    if signal.allowed.matches(obs):
        return 'allowed'
    if fp.status == 404:
        return 'not_found'
    return 'unknown'


def infer_route_signal(
    mount_prefix: str,
    *,
    allowed_obs: Any = None,
    denied_obs: Any = None,
    malformed_obs: Any = None,
    source: str = 'inferred',
) -> RouteSignal:
    """Deterministically infer a ``RouteSignal`` from positive/negative/malformed observations."""
    ref_obs = allowed_obs if allowed_obs is not None else denied_obs
    if ref_obs is None:
        raise ValueError('At least one observation is required to infer a RouteSignal.')

    fp_ref = fingerprint_response(ref_obs)
    fp_allow = fingerprint_response(allowed_obs) if allowed_obs is not None else None
    fp_deny = fingerprint_response(denied_obs) if denied_obs is not None else None
    fp_mal = fingerprint_response(malformed_obs) if malformed_obs is not None else None

    # Determine layer.
    # Generic 4xx/5xx HTML responses (Tomcat/Spring/nginx/Apache/Cloudflare error pages)
    # and ANY 5xx HTML response are server/container errors, never frontend HTML mounts.
    # By contrast, 2xx/3xx HTML or explicit SPA/SSR app shells on 2xx/3xx/404 genuinely
    # indicate a frontend HTML mount.
    def _is_frontend_html_fp(fp: ResponseFingerprint) -> bool:
        if fp.envelope_family == 'rsc_stream':
            return True
        if fp.envelope_family == 'html_app_shell':
            return bool(fp.status is not None and (200 <= fp.status < 400 or fp.status == 404))
        return bool(fp.is_html and fp.status is not None and 200 <= fp.status < 400)

    all_fps = [fp for fp in (fp_allow, fp_deny) if fp is not None]
    if all_fps and all(fp.envelope_family == 'static_asset' for fp in all_fps):
        layer = 'static_asset'
    elif (
        all_fps
        and any(_is_frontend_html_fp(fp) for fp in all_fps)
        and all(fp.is_html or fp.envelope_family == 'rsc_stream' for fp in all_fps)
    ):
        layer = 'frontend_html'
    else:
        layer = 'server_api'

    # Detect opaque constant 2xx ack (e.g. webhook returning identical 200 {"ok":true})
    opaque_constant = False
    if fp_deny is not None and fp_deny.envelope_family == 'opaque_ack':
        if malformed_obs is None or not observations_differ(denied_obs, malformed_obs):
            if allowed_obs is None or not observations_differ(allowed_obs, denied_obs):
                opaque_constant = True

    # Middleware-order inference from malformed probe
    mw_order = 'unknown'
    if fp_mal is not None:
        if fp_mal.status in {400, 422}:
            mw_order = 'validation_before_authz'
        elif fp_mal.status in {401, 403}:
            mw_order = 'authz_before_validation'

    def _standard_rest_allowed() -> SignalMatcher:
        preds = [SignalPredicate('status', {'min': 200, 'max': 299})]
        if layer == 'server_api':
            preds.append(SignalPredicate('content_type', {'not_prefix': 'text/html'}))
        return SignalMatcher(all_of=tuple(preds))

    ok_a, ja = _try_parse_json(_extract_obs(allowed_obs)[3]) if allowed_obs is not None else (False, None)
    ok_d, jd = _try_parse_json(_extract_obs(denied_obs)[3]) if denied_obs is not None else (False, None)
    soft_2xx_deny = bool(fp_deny is not None and 200 <= fp_deny.status <= 299)

    # Dialect-specific matcher synthesis (verified against allowed_obs vs denied_obs!).
    # Never synthesize an envelope `allowed` predicate from a 401/403 JSON error handler
    # when `allowed_obs` is bare REST JSON (e.g. a JSON list `[...]` or domain object)
    # or when only a 401/403 `denied_obs` was seen without any 2xx envelope evidence.
    if fp_ref.envelope_family == 'graphql' or (fp_deny and fp_deny.envelope_family == 'graphql'):
        has_gql_allow = (
            (ok_a and isinstance(ja, dict) and 'data' in ja and ja.get('data') is not None and not ja.get('errors'))
            or (allowed_obs is None and soft_2xx_deny)
        )
        if has_gql_allow:
            allowed_preds = [
                SignalPredicate('status', {'min': 200, 'max': 299}),
                SignalPredicate('json_ptr', {'pointer': '/data', 'op': 'non_null'}),
                SignalPredicate('json_ptr', {'pointer': '/errors', 'op': 'absent'}),
            ]
            # Narrow to specific GraphQL field when allowed_obs has a single non-null key under /data
            if ok_a and isinstance(ja, dict) and isinstance(ja.get('data'), dict) and len(ja['data']) == 1:
                field_name = next(iter(ja['data'].keys()))
                allowed_preds.append(SignalPredicate('json_ptr', {'pointer': f'/data/{field_name}', 'op': 'non_null'}))
            allowed_m = SignalMatcher(all_of=tuple(allowed_preds))
        else:
            allowed_m = _standard_rest_allowed()
        gql_deny: list[SignalPredicate] = [SignalPredicate('status', {'in': [401, 403]})]
        if soft_2xx_deny or has_gql_allow:
            gql_deny = [
                SignalPredicate('json_ptr', {'pointer': '/errors/0/extensions/code', 'op': 'equals', 'value': 'FORBIDDEN'}),
                SignalPredicate('json_ptr', {'pointer': '/errors/0/extensions/code', 'op': 'equals', 'value': 'UNAUTHENTICATED'}),
                SignalPredicate('json_ptr', {'pointer': '/errors/0', 'op': 'present'}),
                *gql_deny,
            ]
        denied_m = SignalMatcher(any_of=tuple(gql_deny))
    elif fp_ref.envelope_family == 'success_flag' or (fp_deny and fp_deny.envelope_family == 'success_flag'):
        has_sf_allow = (
            (ok_a and isinstance(ja, dict) and ja.get('success') is True)
            or (allowed_obs is None and soft_2xx_deny)
        )
        if has_sf_allow:
            allowed_m = SignalMatcher(all_of=(
                SignalPredicate('status', {'min': 200, 'max': 299}),
                SignalPredicate('json_ptr', {'pointer': '/success', 'op': 'equals', 'value': True}),
            ))
        else:
            allowed_m = _standard_rest_allowed()
        deny_any: list[SignalPredicate] = [SignalPredicate('status', {'in': [401, 403]})]
        if soft_2xx_deny or has_sf_allow:
            deny_any.insert(0, SignalPredicate('json_ptr', {'pointer': '/success', 'op': 'equals', 'value': False}))
        if fp_deny is not None and fp_deny.redirect_prefix:
            deny_any.append(SignalPredicate('location_prefix', {'prefix': fp_deny.redirect_prefix}))
        denied_m = SignalMatcher(any_of=tuple(deny_any))
    elif fp_ref.envelope_family == 'code_envelope' or (fp_deny and fp_deny.envelope_family == 'code_envelope'):
        code_key = (
            (_find_code_envelope_key(ja) if (ok_a and isinstance(ja, dict)) else None)
            or (_find_code_envelope_key(jd) if (ok_d and isinstance(jd, dict)) else None)
            or 'code'
        )
        allow_has_code = bool(
            ok_a and isinstance(ja, dict)
            and isinstance(ja.get(code_key), int)
            and not isinstance(ja.get(code_key), bool)
        )
        if allow_has_code or (allowed_obs is None and soft_2xx_deny):
            ok_code = ja.get(code_key) if allow_has_code else 0
            allowed_m = SignalMatcher(all_of=(
                SignalPredicate('status', {'min': 200, 'max': 299}),
                SignalPredicate('json_ptr', {'pointer': f'/{code_key}', 'op': 'equals', 'value': ok_code}),
            ))
        else:
            ok_code = 0
            allowed_m = _standard_rest_allowed()
        deny_any = [SignalPredicate('status', {'in': [401, 403]})]
        if (
            ok_d and isinstance(jd, dict)
            and isinstance(jd.get(code_key), int)
            and not isinstance(jd.get(code_key), bool)
            and (not allow_has_code or jd.get(code_key) != ok_code)
            and (soft_2xx_deny or allow_has_code)
        ):
            deny_any.insert(0, SignalPredicate('json_ptr', {'pointer': f'/{code_key}', 'op': 'equals', 'value': jd[code_key]}))
        denied_m = SignalMatcher(any_of=tuple(deny_any))
    elif fp_ref.envelope_family == 'status_flag' or (fp_deny and fp_deny.envelope_family == 'status_flag'):
        allow_st = (
            ja.get('status')
            if (
                ok_a and isinstance(ja, dict)
                and isinstance(ja.get('status'), str)
                and ja['status'].strip().lower() in _ALLOW_STATUS_VALUES
            )
            else None
        )
        has_st_allow = bool(allow_st is not None or (allowed_obs is None and soft_2xx_deny))
        if has_st_allow:
            allowed_m = SignalMatcher(all_of=(
                SignalPredicate('status', {'min': 200, 'max': 299}),
                SignalPredicate('json_ptr', {'pointer': '/status', 'op': 'equals', 'value': allow_st or 'ok'}),
            ))
        else:
            allowed_m = _standard_rest_allowed()
        deny_any = [SignalPredicate('status', {'in': [401, 403]})]
        if soft_2xx_deny or has_st_allow:
            deny_vals = ['error', 'denied', 'forbidden', 'unauthorized', 'failed', 'fail']
            if ok_d and isinstance(jd, dict) and isinstance(jd.get('status'), str):
                obs_dv = jd['status'].strip()
                if obs_dv and obs_dv not in deny_vals:
                    deny_vals.insert(0, obs_dv)
            for dv in deny_vals:
                deny_any.append(SignalPredicate('json_ptr', {'pointer': '/status', 'op': 'equals', 'value': dv}))
        denied_m = SignalMatcher(any_of=tuple(deny_any))
    elif opaque_constant:
        allowed_m = SignalMatcher(all_of=(SignalPredicate('opaque_constant'),))
        denied_m = SignalMatcher(any_of=(SignalPredicate('status', {'in': [401, 403]}),))
    else:
        # Standard REST / soft-redirect / 200-HTML-login-page hybrid
        allowed_m = _standard_rest_allowed()
        deny_any = [SignalPredicate('status', {'in': [401, 403]})]
        if fp_deny is not None and fp_deny.redirect_prefix:
            deny_any.append(SignalPredicate('location_prefix', {'prefix': fp_deny.redirect_prefix}))
        if layer == 'server_api' and fp_deny is not None and fp_deny.is_html and 200 <= fp_deny.status <= 299:
            deny_any.append(SignalPredicate('content_type', {'prefix': 'text/html'}))
        denied_m = SignalMatcher(any_of=tuple(deny_any))

    # Dual invariants: synthesized matchers must accept 2xx `allowed_obs` and never misclassify it as `denied`.
    if (
        allowed_obs is not None
        and not opaque_constant
        and fp_allow is not None
        and 200 <= fp_allow.status <= 299
    ):
        if not allowed_m.matches(allowed_obs):
            allowed_m = _standard_rest_allowed()
        if denied_m.matches(allowed_obs):
            fallback_deny = [SignalPredicate('status', {'in': [401, 403]})]
            if fp_deny is not None and fp_deny.redirect_prefix:
                fallback_deny.append(SignalPredicate('location_prefix', {'prefix': fp_deny.redirect_prefix}))
            denied_m = SignalMatcher(any_of=tuple(fallback_deny))

    return RouteSignal(
        mount_prefix=mount_prefix,
        layer=layer,
        fingerprint=fp_allow or fp_ref,
        allowed=allowed_m,
        denied=denied_m,
        opaque_constant=opaque_constant,
        middleware_order=mw_order,
        source=source,
    )


def probe_route_signal(
    path: str,
    *,
    mount_prefix: str | None = None,
    method: str = 'GET',
    body: Any = None,
    authorized_session: Any = None,
    unauth_session: Any = None,
    malformed_path: str | None = None,
    malformed_body: Any = None,
    headers: Mapping[str, str] | None = None,
    safe_only: bool = True,
) -> tuple[RouteSignal, dict[str, Any]]:
    """Run a bounded 2-3 shot HTTP probe to infer a route's ``RouteSignal``.

    When ``safe_only=True`` and ``method`` is mutating (not GET/HEAD/OPTIONS),
    the authorized positive shot is skipped unless the caller explicitly sets
    ``safe_only=False`` (e.g. for read-only GraphQL queries over POST).
    """
    m = method.upper()
    is_safe = m in {'GET', 'HEAD', 'OPTIONS'}
    eff_hdrs = dict(headers) if headers else None
    allowed_obs = None
    denied_obs = None
    malformed_obs = None

    if authorized_session is not None and (is_safe or not safe_only):
        allowed_obs = authorized_session.request(path, method=m, body=body, headers=eff_hdrs)
    if unauth_session is not None:
        denied_obs = unauth_session.request(path, method=m, body=body, headers=eff_hdrs)
    if (malformed_path is not None or malformed_body is not None) and (unauth_session is not None or authorized_session is not None):
        sess = authorized_session if (authorized_session is not None and is_safe) else (unauth_session or authorized_session)
        malformed_obs = sess.request(
            malformed_path or path,
            method=m,
            body=malformed_body if malformed_body is not None else body,
            headers=eff_hdrs,
        )

    prefix = mount_prefix or _default_mount_prefix(path)
    signal = infer_route_signal(
        prefix,
        allowed_obs=allowed_obs,
        denied_obs=denied_obs,
        malformed_obs=malformed_obs,
        source='live_probe',
    )
    return signal, {
        'allowed': allowed_obs,
        'denied': denied_obs,
        'malformed': malformed_obs,
    }


def _default_mount_prefix(path: str) -> str:
    clean = urlsplit(path).path or '/'
    segs = [s for s in clean.split('/') if s]
    if not segs:
        return '/'
    if len(segs) == 1:
        return '/' + segs[0]
    return '/' + '/'.join(segs[:2])


def _toggle_slash_path(path: str) -> str:
    parsed = urlsplit(path or '/')
    raw_p = parsed.path or '/'
    if raw_p == '/':
        new_p = '/.'
    elif raw_p.endswith('/'):
        new_p = raw_p.rstrip('/') or '/'
    else:
        new_p = raw_p + '/'
    return f'{new_p}?{parsed.query}' if parsed.query else new_p


def _obs_req_id(obs: Any) -> str:
    if obs is None:
        return ''
    rid = getattr(obs, 'request_id', '') or ''
    if rid:
        return str(rid)
    hdrs = getattr(obs, 'headers', ()) or ()
    pairs = hdrs.items() if isinstance(hdrs, Mapping) else hdrs
    for k, v in pairs:
        if str(k).lower() == 'x-safeyolo-request-id' and v:
            return str(v)
    return ''


def calibrate_mount_profile(
    read_path: str,
    *,
    mount_prefix: str | None = None,
    authorized_session: Any = None,
    unauth_session: Any = None,
    not_found_path: str | None = None,
    malformed_read_path: str | None = None,
    write_path: str | None = None,
    write_method: str = 'PATCH',
    write_field_name: str = '',
    original_value_getter: Any = None,
    canary_value: Any = None,
    malformed_write_body: Any = None,
    anchor_kind: str = 'safe_read',
    headers: Mapping[str, str] | None = None,
) -> tuple[RouteSignal, dict[str, Any]]:
    """Calibrate a mount's full ``RouteSignal`` + ``MountCalibration`` safely.

    Preferred anchor: the authenticated actor's own profile (``/me``) read + harmless
    reversible self-write (e.g. ``middle_name`` / ``display_name`` / ``bio`` via
    ``run_mutation_canary``), falling back cleanly to a safe read-only collection route
    on M2M/headless APIs without a user profile endpoint.
    """
    prefix = mount_prefix or _default_mount_prefix(read_path)
    eff_hdrs = dict(headers) if headers else None
    obs_map: dict[str, Any] = {}
    ev_refs: list[str] = []

    def _rec(key: str, obs: Any) -> Any:
        obs_map[key] = obs
        rid = _obs_req_id(obs)
        if rid and rid not in ev_refs:
            ev_refs.append(rid)
        return obs

    # 1. Read allowed + denied baseline
    allowed_obs = _rec('read_allowed', authorized_session.request(read_path, method='GET', headers=eff_hdrs)) if authorized_session is not None else None
    denied_obs = _rec('read_denied', unauth_session.request(read_path, method='GET', headers=eff_hdrs)) if unauth_session is not None else None

    # 2. ffuf-style 404 / soft-404 baseline
    nf_baseline: NotFoundBaseline | None = None
    nf_target = not_found_path or f"{prefix.rstrip('/')}/__proofspot_nonexistent_7c9a4e21__"
    nf_sess = authorized_session or unauth_session
    if nf_sess is not None:
        nf_obs = _rec('not_found', nf_sess.request(nf_target, method='GET', headers=eff_hdrs))
        nf_baseline = build_not_found_baseline(nf_obs)

    # 3. URL parsing calibration (trailing slash equivalence)
    ts_equiv: bool | None = None
    if authorized_session is not None and allowed_obs is not None:
        alt_path = _toggle_slash_path(read_path)
        ts_obs = _rec('trailing_slash', authorized_session.request(alt_path, method='GET', headers=eff_hdrs))
        a_st = _extract_obs(allowed_obs)[0]
        t_st = _extract_obs(ts_obs)[0]
        ts_equiv = (a_st == t_st) and (not observations_differ(allowed_obs, ts_obs))

    # 4. Read validation_vs_auth_order + ValidationErrorSignature
    val_sigs: list[ValidationErrorSignature] = []

    def _add_val_sig(obs: Any) -> None:
        vs = build_validation_error_signature(obs)
        if vs is not None and vs not in val_sigs:
            val_sigs.append(vs)

    read_order = 'unknown'
    mal_read_unauth = None
    mal_read_auth = None
    if malformed_read_path:
        if unauth_session is not None:
            mal_read_unauth = _rec('malformed_read_unauth', unauth_session.request(malformed_read_path, method='GET', headers=eff_hdrs))
            _add_val_sig(mal_read_unauth)
        if authorized_session is not None:
            mal_read_auth = _rec('malformed_read_auth', authorized_session.request(malformed_read_path, method='GET', headers=eff_hdrs))
            _add_val_sig(mal_read_auth)
        u_fp = fingerprint_response(mal_read_unauth) if mal_read_unauth is not None else None
        a_fp = fingerprint_response(mal_read_auth) if mal_read_auth is not None else None
        if u_fp is not None:
            if u_fp.status in {400, 415, 422}:
                read_order = 'transport_parse_before_auth' if u_fp.is_html else 'validation_before_auth'
            elif u_fp.status in {401, 403}:
                if a_fp is None or a_fp.status in {400, 415, 422}:
                    read_order = 'auth_before_validation'

    # 5. Optional harmless reversible self-profile write calibration + write validation_vs_auth_order
    write_allowed_status: int | None = None
    write_readback_immediate: bool | None = None
    write_order = 'unknown'
    orig_write_val: Any = None
    has_orig_write_val = False
    if write_path and authorized_session is not None:
        if write_field_name and original_value_getter is not None:
            from .verification_flows import run_mutation_canary
            canary_res = run_mutation_canary(
                authorized_session,
                read_path=read_path,
                mutate_path=write_path,
                field_name=write_field_name,
                original_value_getter=original_value_getter,
                canary_value=canary_value,
                mutate_method=write_method,
                headers=eff_hdrs,
            )
            obs_map['mutation_canary'] = canary_res
            for rid in canary_res.evidence_refs:
                if rid and rid not in ev_refs:
                    ev_refs.append(rid)
            ms = canary_res.details.get('mutate_status')
            if isinstance(ms, int):
                write_allowed_status = ms
            if 'readback_immediate' in canary_res.details:
                write_readback_immediate = bool(canary_res.details['readback_immediate'])
            if 'original' in canary_res.details:
                orig_write_val = canary_res.details['original']
                has_orig_write_val = True

        # Deliberately malformed write probe (auth vs unauth) -> write validation_error + write_validation_vs_auth
        bad_body = (
            malformed_write_body
            if malformed_write_body is not None
            else ({write_field_name: {'__invalid_type__': True}} if write_field_name else {'__proofspot_invalid_field__': {'nested': [1, 2, 3]}})
        )
        mal_w_unauth = None
        mal_w_auth = None
        if unauth_session is not None:
            mal_w_unauth = _rec('malformed_write_unauth', unauth_session.request(write_path, method=write_method, body=bad_body, headers=eff_hdrs))
            _add_val_sig(mal_w_unauth)
        mal_w_auth = _rec('malformed_write_auth', authorized_session.request(write_path, method=write_method, body=bad_body, headers=eff_hdrs))
        _add_val_sig(mal_w_auth)
        wu_fp = fingerprint_response(mal_w_unauth) if mal_w_unauth is not None else None
        wa_fp = fingerprint_response(mal_w_auth) if mal_w_auth is not None else None
        # If the server permissively accepted the malformed write (2xx), restore the original field value immediately!
        if wa_fp is not None and 200 <= wa_fp.status < 300 and write_field_name and has_orig_write_val:
            try:
                _rec(
                    'malformed_write_revert',
                    authorized_session.request(
                        write_path, method=write_method, body={write_field_name: orig_write_val}, headers=eff_hdrs,
                    ),
                )
            except Exception:
                pass
        if wu_fp is not None:
            if wu_fp.status in {400, 415, 422}:
                write_order = 'validation_before_auth'
            elif wu_fp.status in {401, 403}:
                if wa_fp is None or wa_fp.status in {400, 415, 422}:
                    write_order = 'auth_before_validation'

    base_sig = infer_route_signal(
        prefix,
        allowed_obs=allowed_obs,
        denied_obs=denied_obs,
        malformed_obs=(mal_read_unauth or mal_read_auth),
        source='calibrated_mount_profile',
    )
    eff_mw = (
        'validation_before_authz' if read_order in {'validation_before_auth', 'transport_parse_before_auth'}
        else ('authz_before_validation' if read_order == 'auth_before_validation' else base_sig.middleware_order)
    )
    cal = MountCalibration(
        not_found=nf_baseline,
        validation_errors=tuple(val_sigs),
        read_validation_vs_auth=read_order,
        write_validation_vs_auth=write_order,
        url_parsing=UrlParsingTraits(trailing_slash_equivalent=ts_equiv),
        write_allowed_status=write_allowed_status,
        write_readback_immediate=write_readback_immediate,
        calibration_anchor=f'{anchor_kind}:{read_path}',
        evidence_refs=tuple(ev_refs),
    )
    full_sig = RouteSignal(
        mount_prefix=base_sig.mount_prefix,
        layer=base_sig.layer,
        fingerprint=base_sig.fingerprint,
        allowed=base_sig.allowed,
        denied=base_sig.denied,
        opaque_constant=base_sig.opaque_constant,
        middleware_order=eff_mw,
        source='calibrated_mount_profile',
        calibration=cal,
    )
    return full_sig, obs_map
