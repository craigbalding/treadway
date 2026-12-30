"""Bounded Server-Sent Events (SSE) subscription flow for Treadway.

Supports holding a bounded background ``text/event-stream`` subscription open
on one ``HttpSession`` while a second actor executes concurrent REST requests,
preserving per-frame receipt timestamps and raw wire bytes for causal proof.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from http.client import HTTPConnection, HTTPException, HTTPResponse, HTTPSConnection
import io
import json
import select
import threading
import time
from typing import TYPE_CHECKING, Any, Mapping
from urllib.error import HTTPError
from urllib.request import HTTPHandler, HTTPCookieProcessor, HTTPSHandler, Request, build_opener

from .limits import MAX_REQUEST_TIMEOUT_SECONDS
from .sessions import HttpObservation, HttpSession, NoRedirect
from .signals import fingerprint_response

if TYPE_CHECKING:
    from .verification_flows import VerificationFlowResult


class _SSEStopped(Exception):
    """Internal control-flow signal when SSESubscriptionFlow.stop() interrupts a wait."""


class _SSEReader(io.RawIOBase):
    """Interruptible raw socket reader that polls with select() so SocketIO never poisons itself."""

    def __init__(self, raw, *, deadline: float, stop_event: threading.Event, poll_slice: float = 0.05):
        self.raw = raw
        self.deadline = deadline
        self.stop_event = stop_event
        self.poll_slice = poll_slice

    def readable(self) -> bool:
        return True

    def readinto(self, buffer):
        sock = getattr(self.raw, '_sock', None)
        while True:
            if self.stop_event.is_set():
                raise _SSEStopped()
            remaining = self.deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError('sse_read_deadline')
            if sock is not None:
                has_ssl_pending = bool(hasattr(sock, 'pending') and sock.pending() > 0)
                if not has_ssl_pending:
                    readable, _, _ = select.select([sock], [], [], min(self.poll_slice, remaining))
                    if not readable:
                        continue
                sock.settimeout(remaining)
            return self.raw.readinto(buffer)

    def close(self) -> None:
        self.raw.close()
        super().close()


class _SSEResponse(HTTPResponse):
    def __init__(self, *args, deadline: float, stop_event: threading.Event, poll_slice: float, **kwargs):
        super().__init__(*args, **kwargs)
        raw = self.fp.detach()
        self.fp = io.BufferedReader(
            _SSEReader(raw, deadline=deadline, stop_event=stop_event, poll_slice=poll_slice)
        )


def _sse_client(jar, *, deadline: float, stop_event: threading.Event, poll_slice: float, default_user_agent):
    def connection(connection_type, host, **kwargs):
        client = connection_type(host, **kwargs)
        client.response_class = lambda *args, **options: _SSEResponse(
            *args, deadline=deadline, stop_event=stop_event, poll_slice=poll_slice, **options
        )
        return client

    class Plain(HTTPHandler):
        def http_open(self, request):
            return self.do_open(lambda host, **options: connection(HTTPConnection, host, **options), request)

    class Secure(HTTPSHandler):
        def https_open(self, request):
            return self.do_open(
                lambda host, **options: connection(HTTPSConnection, host, **options),
                request,
                context=self._context,
            )

    opener = build_opener(Plain(), Secure(), NoRedirect(), HTTPCookieProcessor(jar))
    opener.addheaders = [('User-Agent', default_user_agent)] if default_user_agent else []
    return opener

_KEEPALIVE_EVENT_TYPES = frozenset({'connected', 'heartbeat', 'ping', 'keepalive', 'keep-alive'})


@dataclass(frozen=True)
class SSEEvent:
    """One decoded Server-Sent Event frame."""

    event: str = 'message'
    data: str = ''
    event_id: str | None = None
    retry_ms: int | None = None
    received_at_unix: float | None = None
    received_offset_ms: float | None = None

    def json_data(self) -> Any:
        try:
            return json.loads(self.data)
        except (TypeError, ValueError):
            return None

    def is_keepalive(self) -> bool:
        ev = self.event.strip().lower()
        if ev in _KEEPALIVE_EVENT_TYPES:
            return True
        if ev == 'message' and not self.data.strip():
            return True
        return False

    def to_dict(self) -> dict[str, Any]:
        return {
            'event': self.event,
            'data': self.data,
            'event_id': self.event_id,
            'retry_ms': self.retry_ms,
            'received_at_unix': self.received_at_unix,
            'received_offset_ms': self.received_offset_ms,
        }


def parse_sse_block(
    block: bytes | str,
    *,
    received_at_unix: float | None = None,
    received_offset_ms: float | None = None,
) -> SSEEvent | None:
    """Parse a single SSE event block (delimited by a blank line) per WHATWG spec."""
    text = block.decode('utf-8', 'replace') if isinstance(block, (bytes, bytearray)) else str(block)
    event_name = ''
    data_lines: list[str] = []
    event_id: str | None = None
    retry_ms: int | None = None
    saw_field = False

    for raw_line in text.splitlines():
        if not raw_line or raw_line.startswith(':'):
            continue
        saw_field = True
        if ':' in raw_line:
            fname, value = raw_line.split(':', 1)
            if value.startswith(' '):
                value = value[1:]
        else:
            fname, value = raw_line, ''
        if fname == 'event':
            event_name = value
        elif fname == 'data':
            data_lines.append(value)
        elif fname == 'id':
            if '\x00' not in value:
                event_id = value
        elif fname == 'retry':
            if value.isascii() and value.isdigit():
                retry_ms = int(value)

    if not saw_field or (not data_lines and not event_name):
        return None
    return SSEEvent(
        event=event_name or 'message',
        data='\n'.join(data_lines),
        event_id=event_id,
        retry_ms=retry_ms,
        received_at_unix=received_at_unix,
        received_offset_ms=received_offset_ms,
    )


def parse_sse_frames(raw: bytes | str) -> list[SSEEvent]:
    """Parse all complete SSE event blocks from a captured byte stream."""
    text = raw.decode('utf-8', 'replace') if isinstance(raw, (bytes, bytearray)) else str(raw)
    normalized = text.replace('\r\n', '\n').replace('\r', '\n')
    events: list[SSEEvent] = []
    for chunk in normalized.split('\n\n'):
        if not chunk.strip():
            continue
        ev = parse_sse_block(chunk)
        if ev is not None:
            events.append(ev)
    return events


@dataclass(frozen=True)
class SSESubscriptionCapture:
    """Bounded capture emitted when an ``SSESubscriptionFlow`` finishes."""

    actor: str
    session_id: str
    path: str
    status: int
    content_type: str
    headers: tuple[tuple[str, str], ...] = field(default=(), repr=False)
    request_headers: tuple[tuple[str, str], ...] = field(default=(), repr=False)
    events: tuple[SSEEvent, ...] = ()
    raw_body: bytes = field(default=b'', repr=False)
    body_truncated: bool = False
    connected_at_unix: float = 0.0
    closed_at_unix: float = 0.0
    stop_reason: str = ''
    error: str = ''

    def business_events(self) -> tuple[SSEEvent, ...]:
        return tuple(ev for ev in self.events if not ev.is_keepalive())

    def to_observation(self) -> HttpObservation:
        return HttpObservation(
            actor=self.actor,
            session_id=self.session_id,
            status=self.status,
            complete=(not self.body_truncated and self.stop_reason != 'error'),
            body=self.raw_body,
            headers=self.headers,
            body_truncated=self.body_truncated,
            body_limit_bytes=len(self.raw_body) if self.body_truncated else None,
            request_headers=self.request_headers,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            'actor': self.actor,
            'session_id': self.session_id,
            'path': self.path,
            'status': self.status,
            'content_type': self.content_type,
            'events': [ev.to_dict() for ev in self.events],
            'business_event_count': len(self.business_events()),
            'body_len': len(self.raw_body),
            'body_truncated': self.body_truncated,
            'connected_at_unix': self.connected_at_unix,
            'closed_at_unix': self.closed_at_unix,
            'stop_reason': self.stop_reason,
            'error': self.error,
        }


def _find_delimiter(buf: bytearray) -> tuple[int, int] | None:
    """Return ``(start_idx, delimiter_len)`` of the earliest SSE blank-line delimiter."""
    idx_lf = buf.find(b'\n\n')
    idx_crlf = buf.find(b'\r\n\r\n')
    if idx_lf == -1 and idx_crlf == -1:
        return None
    if idx_lf != -1 and (idx_crlf == -1 or idx_lf < idx_crlf):
        return idx_lf, 2
    return idx_crlf, 4


class SSESubscriptionFlow:
    """Background SSE stream listener with explicit time, event, and byte bounds.

    Usage::

        with SSESubscriptionFlow(observer_session, "/stream/orders", max_seconds=3.0) as sub:
            sub.wait_connected(timeout=2.0)
            trigger_session.request("/orders", method="POST", body={...})
            sub.wait_for_business_event(timeout=1.5)
        cap = sub.capture()
    """

    def __init__(
        self,
        session: HttpSession,
        path: str,
        *,
        headers: Mapping[str, str] | None = None,
        last_event_id: str | None = None,
        max_seconds: float = 5.0,
        max_events: int = 50,
        connect_timeout_seconds: float = 10.0,
        poll_slice_seconds: float = 0.1,
    ) -> None:
        session._url(path)
        if not isinstance(max_seconds, (int, float)) or not (0 < max_seconds <= MAX_REQUEST_TIMEOUT_SECONDS):
            raise ValueError('bounded_max_seconds_required')
        if type(max_events) is not int or max_events <= 0:
            raise ValueError('positive_max_events_required')
        if not isinstance(connect_timeout_seconds, (int, float)) or not (0 < connect_timeout_seconds <= MAX_REQUEST_TIMEOUT_SECONDS):
            raise ValueError('bounded_connect_timeout_required')

        self._session = session
        self._path = path
        self._headers = dict(headers) if headers else {}
        self._last_event_id = last_event_id
        self._max_seconds = float(max_seconds)
        self._max_events = max_events
        self._connect_timeout = float(connect_timeout_seconds)
        self._poll_slice = max(0.02, min(float(poll_slice_seconds), 0.5))

        self._stop_event = threading.Event()
        self._connected_event = threading.Event()
        self._done_event = threading.Event()
        self._business_event = threading.Event()
        self._events_lock = threading.Lock()
        self._events: list[SSEEvent] = []
        self._thread: threading.Thread | None = None
        self._capture: SSESubscriptionCapture | None = None

    def start(self) -> 'SSESubscriptionFlow':
        if self._thread is not None:
            raise RuntimeError('sse_subscription_already_started')
        self._thread = threading.Thread(target=self._run, name=f'treadway-sse-{self._session.actor}', daemon=True)
        self._thread.start()
        return self

    def wait_connected(self, timeout: float | None = None) -> bool:
        return self._connected_event.wait(timeout=self._connect_timeout if timeout is None else timeout)

    def wait_for_business_event(self, timeout: float = 1.5, *, min_count: int = 1) -> bool:
        deadline = time.monotonic() + max(0.0, float(timeout))
        while time.monotonic() < deadline:
            with self._events_lock:
                if sum(1 for ev in self._events if not ev.is_keepalive()) >= min_count:
                    return True
            if self._done_event.is_set():
                break
            self._business_event.wait(timeout=min(0.05, max(0.0, deadline - time.monotonic())))
            self._business_event.clear()
        with self._events_lock:
            return sum(1 for ev in self._events if not ev.is_keepalive()) >= min_count

    def events_snapshot(self) -> tuple[SSEEvent, ...]:
        with self._events_lock:
            return tuple(self._events)

    def stop(self, *, join_timeout: float = 2.0) -> SSESubscriptionCapture:
        self._stop_event.set()
        if self._thread is not None:
            self._thread.join(timeout=join_timeout)
        return self.capture()

    def capture(self) -> SSESubscriptionCapture:
        if self._capture is None:
            raise RuntimeError('sse_subscription_not_finished')
        return self._capture

    def __enter__(self) -> 'SSESubscriptionFlow':
        self.start()
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.stop()

    def _run(self) -> None:
        url = self._session._url(self._path)
        connected_unix = 0.0
        status = 0
        resp_ct = ''
        resp_headers: tuple[tuple[str, str], ...] = ()
        req_headers: tuple[tuple[str, str], ...] = ()
        raw_content = bytearray()
        body_truncated = False
        stop_reason = 'eof'
        err_text = ''
        max_bytes = self._session.max_body_bytes

        try:
            extra = dict(self._headers)
            lower_keys = {k.lower() for k in extra}
            if 'accept' not in lower_keys:
                extra['Accept'] = 'text/event-stream'
            if 'cache-control' not in lower_keys:
                extra['Cache-Control'] = 'no-cache'
            if self._last_event_id is not None and 'last-event-id' not in lower_keys:
                extra['Last-Event-ID'] = str(self._last_event_id)

            with self._session._lease():
                prepared = self._session._headers(extra)
                request = Request(url, data=None, headers=prepared, method='GET')
                connect_deadline = time.monotonic() + self._connect_timeout
                client = _sse_client(
                    self._session._jar,
                    deadline=connect_deadline,
                    stop_event=self._stop_event,
                    poll_slice=self._poll_slice,
                    default_user_agent=self._session.user_agent,
                )
                try:
                    response = client.open(request, timeout=self._connect_timeout)
                except HTTPError as error:
                    response = error

                with response:
                    status = int(response.code)
                    resp_headers = tuple(response.headers.items())
                    req_headers = tuple(request.header_items())
                    resp_ct = str(response.headers.get('Content-Type') or '').split(';', 1)[0].strip().lower()
                    connected_mono = time.monotonic()
                    connected_unix = time.time()
                    self._connected_event.set()

                    stream = response.fp if isinstance(response, HTTPError) else response
                    if status != 200 or resp_ct != 'text/event-stream':
                        stop_reason = 'non_sse_status'
                        data = stream.read(max_bytes + 1)
                        if data:
                            if len(data) > max_bytes:
                                body_truncated = True
                                raw_content.extend(data[:max_bytes])
                            else:
                                raw_content.extend(data)
                    else:
                        read_deadline = connected_mono + self._max_seconds
                        reader = getattr(getattr(stream, 'fp', None), 'raw', None)
                        if isinstance(reader, _SSEReader):
                            reader.deadline = read_deadline
                        parse_buf = bytearray()

                        while True:
                            if self._stop_event.is_set():
                                stop_reason = 'stopped'
                                break
                            remaining = read_deadline - time.monotonic()
                            if remaining <= 0:
                                stop_reason = 'max_seconds'
                                break
                            with self._events_lock:
                                if len(self._events) >= self._max_events:
                                    stop_reason = 'max_events'
                                    break
                            try:
                                chunk = stream.read1(min(16384, max(1, max_bytes + 1 - len(raw_content))))
                            except _SSEStopped:
                                stop_reason = 'stopped'
                                break
                            except TimeoutError:
                                stop_reason = 'max_seconds'
                                break
                            except (OSError, HTTPException):
                                stop_reason = 'eof' if raw_content else 'error'
                                break
                            if not chunk:
                                stop_reason = 'eof'
                                break

                            if len(raw_content) + len(chunk) > max_bytes:
                                take = max(0, max_bytes - len(raw_content))
                                raw_content.extend(chunk[:take])
                                body_truncated = True
                                parse_buf.extend(chunk[:take])
                            else:
                                raw_content.extend(chunk)
                                parse_buf.extend(chunk)

                            while True:
                                found = _find_delimiter(parse_buf)
                                if found is None:
                                    break
                                idx, dlen = found
                                block = bytes(parse_buf[:idx])
                                del parse_buf[:idx + dlen]
                                now_unix = time.time()
                                offset_ms = round((time.monotonic() - connected_mono) * 1000.0, 2)
                                ev = parse_sse_block(
                                    block,
                                    received_at_unix=now_unix,
                                    received_offset_ms=offset_ms,
                                )
                                if ev is not None:
                                    with self._events_lock:
                                        self._events.append(ev)
                                        reached = len(self._events) >= self._max_events
                                    if not ev.is_keepalive():
                                        self._business_event.set()
                                    if reached:
                                        stop_reason = 'max_events'
                                        break

                            if body_truncated or stop_reason == 'max_events':
                                break
        except Exception as exc:
            stop_reason = 'error'
            err_text = f'{type(exc).__name__}: {exc}'
        finally:
            self._connected_event.set()
            with self._events_lock:
                events_tuple = tuple(self._events)
            self._capture = SSESubscriptionCapture(
                actor=self._session.actor,
                session_id=self._session.session_id,
                path=self._path,
                status=status,
                content_type=resp_ct,
                headers=resp_headers,
                request_headers=req_headers,
                events=events_tuple,
                raw_body=bytes(raw_content),
                body_truncated=body_truncated,
                connected_at_unix=connected_unix,
                closed_at_unix=time.time(),
                stop_reason=stop_reason,
                error=err_text,
            )
            self._done_event.set()


def run_sse_cross_transaction_flow(
    observer_session: HttpSession,
    trigger_session: HttpSession,
    *,
    sse_path: str,
    trigger_path: str,
    trigger_method: str = 'POST',
    trigger_body: Any = None,
    trigger_headers: Mapping[str, str] | None = None,
    sse_headers: Mapping[str, str] | None = None,
    last_event_id: str | None = None,
    settle_seconds: float = 0.08,
    post_trigger_seconds: float = 1.5,
    max_seconds: float = 5.0,
    max_events: int = 50,
    timeout_seconds: float = 10.0,
) -> VerificationFlowResult:
    """Subscribe as ``observer_session``, fire a REST write as ``trigger_session``, and capture SSE frames."""
    from .verification_flows import FlowObservationRef, VerificationFlowResult

    with SSESubscriptionFlow(
        observer_session,
        sse_path,
        headers=sse_headers,
        last_event_id=last_event_id,
        max_seconds=max_seconds,
        max_events=max_events,
        connect_timeout_seconds=timeout_seconds,
    ) as sub:
        sub.wait_connected(timeout=timeout_seconds)
        if settle_seconds > 0:
            time.sleep(settle_seconds)
        before_count = len(sub.events_snapshot())
        trigger_started_unix = time.time()
        trigger_obs = trigger_session.request(
            trigger_path,
            method=trigger_method,
            body=trigger_body,
            headers=dict(trigger_headers) if trigger_headers else None,
            timeout_seconds=timeout_seconds,
        )
        # Wait briefly for any triggered business event to arrive on the SSE stream
        sub.wait_for_business_event(timeout=post_trigger_seconds, min_count=1)
    sse_cap = sub.capture()
    sse_obs = sse_cap.to_observation()

    events_before = sse_cap.events[:before_count]
    events_after = sse_cap.events[before_count:]
    biz_after = tuple(ev for ev in events_after if not ev.is_keepalive())

    sse_ref = FlowObservationRef(
        step='sse_subscribe',
        actor=observer_session.actor,
        method='GET',
        path=sse_path,
        status=sse_cap.status,
        request_id=sse_obs.header('X-SafeYolo-Request-Id') or '',
        content_type=sse_cap.content_type,
        body_len=len(sse_cap.raw_body),
        fingerprint=fingerprint_response(sse_obs),
    )
    trig_ct = (trigger_obs.header('content-type') or '').split(';', 1)[0].strip().lower()
    trig_ref = FlowObservationRef(
        step='trigger',
        actor=trigger_session.actor,
        method=trigger_method.upper(),
        path=trigger_path,
        status=trigger_obs.status,
        request_id=trigger_obs.header('X-SafeYolo-Request-Id') or '',
        content_type=trig_ct,
        body_len=len(trigger_obs.body),
        fingerprint=fingerprint_response(trigger_obs),
    )
    refs = (sse_ref, trig_ref)
    evidence_ids = tuple(r.request_id for r in refs if r.request_id)

    if sse_cap.status in {401, 403}:
        outcome = 'denied'
    elif sse_cap.status != 200 or sse_cap.content_type != 'text/event-stream':
        outcome = 'inconclusive'
    elif not (200 <= trigger_obs.status <= 299):
        outcome = 'control_failed'
    elif biz_after:
        outcome = 'allowed'
    else:
        outcome = 'denied'

    return VerificationFlowResult(
        flow_type='sse_cross_transaction',
        outcome=outcome,
        observations=refs,
        evidence_refs=evidence_ids,
        details={
            'sse_capture': sse_cap.to_dict(),
            'trigger_status': trigger_obs.status,
            'trigger_started_unix': trigger_started_unix,
            'events_before_trigger': [ev.to_dict() for ev in events_before],
            'events_after_trigger': [ev.to_dict() for ev in events_after],
            'business_events_after_trigger': [ev.to_dict() for ev in biz_after],
        },
    )


__all__ = [
    'SSEEvent',
    'SSESubscriptionCapture',
    'SSESubscriptionFlow',
    'parse_sse_block',
    'parse_sse_frames',
    'run_sse_cross_transaction_flow',
]
