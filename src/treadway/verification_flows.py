"""Deterministic comparative and stateful HTTP verification flows.

Generic web-workflow verification mechanics built directly on ``HttpSession``
and ``signals.SignalMatcher`` — zero security-card jargon:

1. ``run_mutation_canary``: safe reversible edit/readback/restore canary.
2. ``run_dual_actor_access_flow``: control actor vs probe actor on one route.
3. ``run_cross_object_read_flow``: single actor reading own vs foreign object.
4. ``run_state_change_flow``: ``read_before -> act -> read_after -> optional revert``.
5. ``run_session_revocation_flow``: pre-logout read -> logout -> primary-token-only
   replay (isolated from client-cache cookies) + optional full-jar replay.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Mapping

from .sessions import HttpObservation, HttpSession
from .signals import (
    ResponseFingerprint,
    SignalMatcher,
    diff_json_observations,
    fingerprint_response,
    observations_differ,
)


@dataclass(frozen=True)
class FlowObservationRef:
    """Compact receipt of one HTTP request/response executed inside a flow."""

    step: str
    actor: str
    method: str
    path: str
    status: int
    request_id: str
    content_type: str
    body_len: int
    fingerprint: ResponseFingerprint

    def to_dict(self) -> dict[str, Any]:
        return {
            'step': self.step,
            'actor': self.actor,
            'method': self.method,
            'path': self.path,
            'status': self.status,
            'request_id': self.request_id,
            'content_type': self.content_type,
            'body_len': self.body_len,
            'fingerprint': self.fingerprint.to_dict(),
        }


@dataclass(frozen=True)
class VerificationFlowResult:
    """Structured receipt emitted by any deterministic Treadway verification flow."""

    flow_type: str
    outcome: str  # allowed | denied | state_changed | unchanged | revoked | survived | inconclusive | control_failed | readback_auth_failed
    observations: tuple[FlowObservationRef, ...] = ()
    evidence_refs: tuple[str, ...] = ()
    diff: tuple[dict[str, Any], ...] = ()
    reverted: bool | None = None
    details: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            'flow_type': self.flow_type,
            'outcome': self.outcome,
            'observations': [o.to_dict() for o in self.observations],
            'evidence_refs': list(self.evidence_refs),
            'diff': list(self.diff),
            'reverted': self.reverted,
            'details': dict(self.details),
        }


def _ref(step: str, session: HttpSession, method: str, path: str, obs: HttpObservation) -> FlowObservationRef:
    ct = (obs.header('content-type') or '').split(';', 1)[0].strip().lower()
    rid = obs.header('X-SafeYolo-Request-Id') or ''
    return FlowObservationRef(
        step=step,
        actor=session.actor,
        method=method.upper(),
        path=path,
        status=obs.status,
        request_id=rid,
        content_type=ct,
        body_len=len(obs.body),
        fingerprint=fingerprint_response(obs),
    )


_DEFAULT_CSRF_COOKIE_NAMES: tuple[str, ...] = (
    'hf_csrf', 'XSRF-TOKEN', 'xsrf-token', 'csrftoken', 'csrf_token', '_csrf',
)


def _merge_headers_ci(base: Mapping[str, str] | None, extra: Mapping[str, str]) -> dict[str, str]:
    out = dict(base or {})
    present = {k.lower() for k in out}
    for k, v in extra.items():
        if k.lower() not in present and v is not None:
            out[k] = v
    return out


def _mutation_headers(
    session: HttpSession,
    headers: Mapping[str, str] | None,
    *,
    auto_csrf: bool = True,
    send_origin: bool = True,
    csrf_cookie_names: tuple[str, ...] = _DEFAULT_CSRF_COOKIE_NAMES,
    csrf_header_name: str = 'X-CSRF-Token',
    bearer_token: str | None = None,
) -> dict[str, str] | None:
    """Attach Origin, double-submit CSRF token from session cookies, and optional Bearer auth."""
    extra: dict[str, str] = {}
    if send_origin and session.origin:
        extra['Origin'] = session.origin.rstrip('/')
    if auto_csrf:
        cookies = session.export_cookies()
        by_lower = {str(c.get('name') or '').lower(): str(c.get('value') or '') for c in cookies}
        for cname in csrf_cookie_names:
            val = by_lower.get(cname.lower())
            if val:
                extra[csrf_header_name] = val
                break
    if bearer_token:
        extra['Authorization'] = f'Bearer {bearer_token}'
    if not extra:
        return dict(headers) if headers else None
    return _merge_headers_ci(headers, extra)


def _evidence_ids(refs: list[FlowObservationRef]) -> tuple[str, ...]:
    return tuple(r.request_id for r in refs if r.request_id)


def run_mutation_canary(
    session: HttpSession,
    *,
    read_path: str,
    mutate_path: str,
    field_name: str,
    original_value_getter: Any,
    canary_value: Any = None,
    max_length: int | None = None,
    pattern: str | None = None,
    mutate_method: str = 'PATCH',
    headers: Mapping[str, str] | None = None,
    auto_csrf: bool = True,
    send_origin: bool = True,
    csrf_header_name: str = 'X-CSRF-Token',
) -> VerificationFlowResult:
    """Safely edit a harmless own-user field, verify immediate readback, and restore it.

    When ``canary_value`` is ``None``, automatically derives a minimal,
    format-preserving mutation via ``openapi.mutate_value_minimally``.
    """
    from .openapi import mutate_value_minimally

    hdrs = dict(headers) if headers else None
    mut_hdrs = _mutation_headers(
        session, hdrs, auto_csrf=auto_csrf, send_origin=send_origin, csrf_header_name=csrf_header_name,
    )
    refs: list[FlowObservationRef] = []

    obs_before = session.request(read_path, method='GET', headers=hdrs)
    refs.append(_ref('read_before', session, 'GET', read_path, obs_before))
    if not (200 <= obs_before.status <= 299):
        return VerificationFlowResult(
            flow_type='mutation_canary',
            outcome='readback_auth_failed' if obs_before.status in {401, 403} else 'control_failed',
            observations=tuple(refs),
            evidence_refs=_evidence_ids(refs),
            reverted=True,
            details={'read_before_status': obs_before.status},
        )

    orig_val = original_value_getter(obs_before.json())
    eff_canary = (
        canary_value
        if canary_value is not None
        else mutate_value_minimally(orig_val, max_length=max_length, pattern=pattern)
    )
    obs_mut = session.request(mutate_path, method=mutate_method, body={field_name: eff_canary}, headers=mut_hdrs)
    refs.append(_ref('mutate', session, mutate_method, mutate_path, obs_mut))

    obs_after = session.request(read_path, method='GET', headers=hdrs)
    refs.append(_ref('read_after', session, 'GET', read_path, obs_after))
    changed = observations_differ(obs_before, obs_after)
    diffs = diff_json_observations(obs_before, obs_after)

    # Always restore original value cleanly
    obs_rev = session.request(mutate_path, method=mutate_method, body={field_name: orig_val}, headers=mut_hdrs)
    refs.append(_ref('restore', session, mutate_method, mutate_path, obs_rev))
    obs_ver = session.request(read_path, method='GET', headers=hdrs)
    refs.append(_ref('verify_restored', session, 'GET', read_path, obs_ver))
    reverted = not observations_differ(obs_before, obs_ver)

    return VerificationFlowResult(
        flow_type='mutation_canary',
        outcome='state_changed' if changed else 'unchanged',
        observations=tuple(refs),
        evidence_refs=_evidence_ids(refs),
        diff=tuple(diffs),
        reverted=reverted,
        details={
            'mutate_status': obs_mut.status,
            'mutate_fingerprint': fingerprint_response(obs_mut).to_dict(),
            'readback_immediate': changed,
            'original_value': orig_val,
            'canary_value': eff_canary,
        },
    )


def run_dual_actor_access_flow(
    control_session: HttpSession,
    probe_session: HttpSession,
    *,
    path: str,
    allowed_signal: SignalMatcher,
    denied_signal: SignalMatcher,
    method: str = 'GET',
    body: Any = None,
    headers: Mapping[str, str] | None = None,
) -> VerificationFlowResult:
    """Prove route/object exists via ``control_session``, then evaluate ``probe_session``."""
    hdrs = dict(headers) if headers else None
    refs: list[FlowObservationRef] = []

    obs_ctrl = control_session.request(path, method=method, body=body, headers=hdrs)
    refs.append(_ref('baseline', control_session, method, path, obs_ctrl))
    if not allowed_signal.matches(obs_ctrl):
        return VerificationFlowResult(
            flow_type='dual_actor_access',
            outcome='control_failed',
            observations=tuple(refs),
            evidence_refs=_evidence_ids(refs),
            details={'control_status': obs_ctrl.status},
        )

    obs_probe = probe_session.request(path, method=method, body=body, headers=hdrs)
    refs.append(_ref('attempt', probe_session, method, path, obs_probe))
    diffs = diff_json_observations(obs_ctrl, obs_probe)

    if denied_signal.matches(obs_probe):
        outcome = 'denied'
    elif allowed_signal.matches(obs_probe):
        outcome = 'allowed'
    else:
        outcome = 'inconclusive'

    return VerificationFlowResult(
        flow_type='dual_actor_access',
        outcome=outcome,
        observations=tuple(refs),
        evidence_refs=_evidence_ids(refs),
        diff=tuple(diffs),
        details={
            'control_status': obs_ctrl.status,
            'probe_status': obs_probe.status,
            'control_fingerprint': fingerprint_response(obs_ctrl).to_dict(),
            'probe_fingerprint': fingerprint_response(obs_probe).to_dict(),
        },
    )


def run_cross_object_read_flow(
    session: HttpSession,
    *,
    own_path: str,
    foreign_path: str,
    allowed_signal: SignalMatcher,
    denied_signal: SignalMatcher,
    headers: Mapping[str, str] | None = None,
) -> VerificationFlowResult:
    """Single-account cross-object read: own object baseline vs foreign object probe."""
    hdrs = dict(headers) if headers else None
    refs: list[FlowObservationRef] = []

    obs_own = session.request(own_path, method='GET', headers=hdrs)
    refs.append(_ref('baseline', session, 'GET', own_path, obs_own))
    if not allowed_signal.matches(obs_own):
        return VerificationFlowResult(
            flow_type='cross_object_read',
            outcome='control_failed',
            observations=tuple(refs),
            evidence_refs=_evidence_ids(refs),
            details={'own_status': obs_own.status},
        )

    obs_for = session.request(foreign_path, method='GET', headers=hdrs)
    refs.append(_ref('attempt', session, 'GET', foreign_path, obs_for))
    diffs = diff_json_observations(obs_own, obs_for)

    if allowed_signal.matches(obs_for) and observations_differ(obs_own, obs_for):
        outcome = 'allowed'
    elif denied_signal.matches(obs_for):
        outcome = 'denied'
    else:
        # e.g. ambiguous 404 on guessed ID with only 1 account -> never rubber-stamp denied!
        outcome = 'inconclusive'

    return VerificationFlowResult(
        flow_type='cross_object_read',
        outcome=outcome,
        observations=tuple(refs),
        evidence_refs=_evidence_ids(refs),
        diff=tuple(diffs),
        details={'own_status': obs_own.status, 'foreign_status': obs_for.status},
    )


def run_state_change_flow(
    read_session: HttpSession,
    action_session: HttpSession,
    *,
    read_path: str,
    action_path: str,
    allowed_read_signal: SignalMatcher,
    action_method: str = 'POST',
    action_body: Any = None,
    revert_path: str | None = None,
    revert_method: str = 'POST',
    revert_body: Any = None,
    read_headers: Mapping[str, str] | None = None,
    action_headers: Mapping[str, str] | None = None,
) -> VerificationFlowResult:
    """Bracket an action between authoritative before/after reads with optional revert."""
    r_hdrs = dict(read_headers) if read_headers else None
    a_hdrs = dict(action_headers) if action_headers else None
    refs: list[FlowObservationRef] = []

    obs_before = read_session.request(read_path, method='GET', headers=r_hdrs)
    refs.append(_ref('read_before', read_session, 'GET', read_path, obs_before))
    if not allowed_read_signal.matches(obs_before):
        return VerificationFlowResult(
            flow_type='state_change',
            outcome='readback_auth_failed' if obs_before.status in {401, 403} else 'control_failed',
            observations=tuple(refs),
            evidence_refs=_evidence_ids(refs),
            details={'read_before_status': obs_before.status},
        )

    obs_act = action_session.request(action_path, method=action_method, body=action_body, headers=a_hdrs)
    refs.append(_ref('attempt', action_session, action_method, action_path, obs_act))

    obs_after = read_session.request(read_path, method='GET', headers=r_hdrs)
    refs.append(_ref('read_after', read_session, 'GET', read_path, obs_after))
    if not allowed_read_signal.matches(obs_after):
        return VerificationFlowResult(
            flow_type='state_change',
            outcome='readback_auth_failed' if obs_after.status in {401, 403} else 'inconclusive',
            observations=tuple(refs),
            evidence_refs=_evidence_ids(refs),
            details={'read_after_status': obs_after.status, 'action_status': obs_act.status},
        )

    changed = observations_differ(obs_before, obs_after)
    diffs = diff_json_observations(obs_before, obs_after)

    reverted: bool | None = None
    if changed and revert_path is not None:
        obs_rev = read_session.request(revert_path, method=revert_method, body=revert_body, headers=r_hdrs)
        refs.append(_ref('revert', read_session, revert_method, revert_path, obs_rev))
        obs_ver = read_session.request(read_path, method='GET', headers=r_hdrs)
        refs.append(_ref('verify_restored', read_session, 'GET', read_path, obs_ver))
        reverted = not observations_differ(obs_before, obs_ver)

    return VerificationFlowResult(
        flow_type='state_change',
        outcome='state_changed' if changed else 'unchanged',
        observations=tuple(refs),
        evidence_refs=_evidence_ids(refs),
        diff=tuple(diffs),
        reverted=reverted,
        details={'action_status': obs_act.status},
    )


def run_session_revocation_flow(
    session: HttpSession,
    *,
    protected_path: str,
    logout_path: str,
    allowed_signal: SignalMatcher,
    denied_signal: SignalMatcher,
    primary_cookie_name: str | None = None,
    bearer_token: str | None = None,
    refresh_token: str | None = None,
    refresh_path: str | None = None,
    refresh_body_key: str = 'refresh_token',
    session_check_path: str | None = None,
    logout_method: str = 'POST',
    logout_body: Any = None,
    headers: Mapping[str, str] | None = None,
    auto_csrf: bool = True,
    send_origin: bool = True,
) -> VerificationFlowResult:
    """Verify server-side session revocation for Cookie OR Bearer + Refresh-Token sessions.

    - **Cookie mode** (``primary_cookie_name``): replays ``primary_cookie_name`` ALONE
      against ``protected_path`` after logout (eliminating signed client-cache cookie
      confounds by construction) and checks ``full_jar`` separately when supplied.
    - **Bearer + Refresh mode** (``bearer_token``): replays the access token ALONE
      against ``protected_path`` AND (when ``refresh_token`` + ``refresh_path`` are
      supplied) replays the refresh token independently so refresh-token survival is
      caught cleanly.
    - Automatically attaches ``Origin`` and double-submit CSRF headers on ``logout_path``.
    """
    if not primary_cookie_name and not bearer_token:
        raise ValueError('Either primary_cookie_name or bearer_token must be supplied.')

    read_hdrs = _merge_headers_ci(headers, {'Authorization': f'Bearer {bearer_token}'}) if bearer_token else (dict(headers) if headers else None)
    refs: list[FlowObservationRef] = []

    obs_pre = session.request(protected_path, method='GET', headers=read_hdrs)
    refs.append(_ref('baseline', session, 'GET', protected_path, obs_pre))
    if not allowed_signal.matches(obs_pre):
        return VerificationFlowResult(
            flow_type='session_revocation',
            outcome='readback_auth_failed' if obs_pre.status in {401, 403} else 'control_failed',
            observations=tuple(refs),
            evidence_refs=_evidence_ids(refs),
            details={'pre_logout_status': obs_pre.status},
        )

    eff_logout_body = dict(logout_body) if isinstance(logout_body, Mapping) else ({} if logout_body is None else logout_body)
    if refresh_token and isinstance(eff_logout_body, dict) and refresh_body_key not in eff_logout_body:
        eff_logout_body[refresh_body_key] = refresh_token

    logout_hdrs = _mutation_headers(
        session, headers, auto_csrf=auto_csrf, send_origin=send_origin, bearer_token=bearer_token,
    )

    if bearer_token:
        obs_out = session.request(logout_path, method=logout_method, body=eff_logout_body, headers=logout_hdrs)
        refs.append(_ref('logout', session, logout_method, logout_path, obs_out))

        # 1. Replay access token ALONE
        tok_replay = HttpSession(actor=f'{session.actor}:bearer_only', origin=session.origin, user_agent=session.user_agent)
        obs_tok = tok_replay.request(protected_path, method='GET', headers=read_hdrs)
        refs.append(_ref('replay_bearer_token', tok_replay, 'GET', protected_path, obs_tok))

        access_survived = allowed_signal.matches(obs_tok)
        access_revoked = denied_signal.matches(obs_tok)

        # 2. Replay refresh token ALONE (if provided)
        refresh_survived: bool | None = None
        if refresh_token and refresh_path:
            ref_replay = HttpSession(actor=f'{session.actor}:refresh_only', origin=session.origin, user_agent=session.user_agent)
            ref_hdrs = _mutation_headers(ref_replay, headers, auto_csrf=False, send_origin=send_origin)
            obs_ref = ref_replay.request(refresh_path, method='POST', body={refresh_body_key: refresh_token}, headers=ref_hdrs)
            refs.append(_ref('replay_refresh_token', ref_replay, 'POST', refresh_path, obs_ref))
            refresh_survived = (200 <= obs_ref.status <= 299) and ('access_token' in obs_ref.body.decode('utf-8', 'replace'))

        if access_survived or (refresh_survived is True):
            outcome = 'survived'
        elif access_revoked and (refresh_survived is None or refresh_survived is False):
            outcome = 'revoked'
        else:
            outcome = 'inconclusive'

        return VerificationFlowResult(
            flow_type='session_revocation',
            outcome=outcome,
            observations=tuple(refs),
            evidence_refs=_evidence_ids(refs),
            details={
                'auth_mode': 'bearer',
                'access_token_post_logout_status': obs_tok.status,
                'access_token_survived': access_survived,
                'refresh_token_survived': refresh_survived,
            },
        )

    # Cookie mode
    pre_cookies = session.export_cookies()
    primary_only_cookies = [c for c in pre_cookies if c.get('name') == primary_cookie_name]
    cache_cookie_names = [c.get('name') for c in pre_cookies if c.get('name') != primary_cookie_name]

    obs_out = session.request(logout_path, method=logout_method, body=eff_logout_body, headers=logout_hdrs)
    refs.append(_ref('logout', session, logout_method, logout_path, obs_out))

    # Replay primary token ALONE (no cache cookies!)
    tok_replay = HttpSession(actor=f'{session.actor}:token_only', origin=session.origin, user_agent=session.user_agent)
    tok_replay.import_cookies(primary_only_cookies)
    obs_tok = tok_replay.request(protected_path, method='GET', headers=read_hdrs)
    refs.append(_ref('replay_primary_token', tok_replay, 'GET', protected_path, obs_tok))

    if allowed_signal.matches(obs_tok):
        outcome = 'survived'
    elif denied_signal.matches(obs_tok):
        outcome = 'revoked'
    else:
        outcome = 'inconclusive'

    cache_replay_accepted: bool | None = None
    if session_check_path and cache_cookie_names:
        full_replay = HttpSession(actor=f'{session.actor}:full_jar', origin=session.origin, user_agent=session.user_agent)
        full_replay.import_cookies(pre_cookies)
        obs_cache = full_replay.request(session_check_path, method='GET', headers=read_hdrs)
        refs.append(_ref('replay_full_jar_cache_check', full_replay, 'GET', session_check_path, obs_cache))
        cache_replay_accepted = allowed_signal.matches(obs_cache)

    return VerificationFlowResult(
        flow_type='session_revocation',
        outcome=outcome,
        observations=tuple(refs),
        evidence_refs=_evidence_ids(refs),
        details={
            'auth_mode': 'cookie',
            'primary_cookie': primary_cookie_name,
            'other_cookies': cache_cookie_names,
            'primary_token_post_logout_status': obs_tok.status,
            'full_jar_cache_replay_accepted': cache_replay_accepted,
        },
    )


from .sse import (  # noqa: E402,F401
    SSEEvent,
    SSESubscriptionCapture,
    SSESubscriptionFlow,
    parse_sse_block,
    parse_sse_frames,
    run_sse_cross_transaction_flow,
)
