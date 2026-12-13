# Browser and session reference

Use [Use browser sessions](SESSIONS.md) for the working example. This reference covers
configuration, API behaviour and limits.

## Browser lifecycle

`drive` leases one session exclusively; distinct sessions can run concurrently.
Use it around the entire dependent operation, including identity checks and action.
Attach verifies the owned process, browser generation and exact page target.
A closed page requires explicit recovery; another tab is never substituted.
Owned endpoint verification has a two-second total budget. Set
`BrowserManager(root, verification_seconds=5)` explicitly when the environment
needs a longer bounded check; values must be finite, positive and at most 60
seconds. Startup verification also stays within the remaining startup budget.
An endpoint timeout retains its phase and generation and does not relax any
ownership or target check.
Stop asks Chrome to close gracefully and flush profile data, allowing three
seconds before forcibly stopping remaining owned processes. A forced stop can
lose unflushed state. Stop preserves profiles/logs. Delete an artifact directory only after its sessions
are stopped and the retained state is no longer needed. There is no global reset.
Chrome's temporary socket files use a separate private directory directly under
`/tmp`, keeping socket paths short even when artifact paths are deeply nested.
The manifest records this directory; startup failure and explicit shutdown remove
it. Persistent browser data remains in the named profile.

Startup allows 15 seconds by default and returns as soon as the exact page is
ready. Python callers can set `startup_seconds` up to 60 seconds; the reference
runner also bounds startup by its remaining overall deadline.

`persistent=True` explicitly reuses that named profile after restart. Restart
returns a new generation, invalidating old handles. A running configuration
mismatch fails rather than relaunching. The effective configuration is retained
privately with the manifest. Proxy settings inherit the caller's environment;
CA variables remain intact. No certificate-verification bypass is added.

The same lifecycle is available through `python -m treadway.browsers --root DIR`
with `start NAME --executable PATH`, `attach NAME`, `list`, and `stop NAME`.
`start` accepts `--persistent`, `--headful`, `--no-sandbox` and repeated
`--disable-feature NAME`. Feature changes are explicit test conditions.

The default Chromium switches are `--no-first-run`, `--no-default-browser-check`,
`--disable-background-networking`, `--disable-dev-shm-usage`,
`--remote-debugging-address=127.0.0.1`, `--remote-debugging-port=0`,
`--user-data-dir=PROFILE` and `--headless`, followed by a generation-marked blank
page. The OS chooses the debugging port. Explicit options can omit headless mode,
add `--no-sandbox` or `--disable-features=...`; configured proxy settings add
`--proxy-server=...` and, when present, `--proxy-bypass-list=...`.

## HTTPS through a trusted inspection proxy

Chrome must trust the proxy's supplied CA in its own certificate store. Preserving
Python and Node CA environment variables does not establish Chrome's trust. A
working loopback fixture or Python HTTPS request does not establish it either.
If Chrome reports `net::ERR_CERT_AUTHORITY_INVALID`, retain the failed observation
and configure the supplied CA using the environment's documented trust setup.
Keep certificate verification enabled.

On Linux, consult Chromium's [certificate management guide](https://chromium.googlesource.com/chromium/src/+/main/docs/linux/cert_management.md).
Since Chromium 146, the default NSS database is `$HOME/.local/share/pki/nssdb`;
an existing `$HOME/.pki/nssdb` takes precedence. Inspect the selected database
before changing trust. Trust is environment setup, separate from the named
workflow profiles. Verify it with an actual HTTPS application observation before
attempting login or another consequential action.

## Chromium sandbox in gVisor

Sandboxed Chromium startup and Treadway's generated example flow have both been
verified in a SafeYolo environment using gVisor, with user namespaces enabled.
Keep the sandbox enabled by default, including under gVisor. Do not pass
`--no-sandbox`, set `sandbox=False` or set `TREADWAY_CHROME_SANDBOX=off` just
because the runtime is gVisor.

For a normal run, leave `TREADWAY_CHROME_SANDBOX` unset or set it to `on`. Use
`BrowserManager.start(...)` with its default `sandbox=True`. Start the browser
and check the actual result instead of assuming that a container or gVisor
requires disabling its sandbox. A nonzero `/proc/sys/user/max_user_namespaces`
alone does not establish that the browser can use the required namespaces.

If startup fails, inspect the retained Chrome log named in the error. A timeout
alone is not a sandbox diagnosis; browser installation, namespace permissions
and other runtime failures need their own diagnosis. Only an environment that
demonstrably cannot support the Chromium sandbox may explicitly opt out with
`sandbox=False` or the CLI's `--no-sandbox`; the reference runner exposes the
same choice as `TREADWAY_CHROME_SANDBOX=off`. The library never falls back
automatically. These opt-outs disable Chromium's own sandbox.


## Actor and HTTP APIs

`browser/actors.js` exports `ActorBrowser(session, {name, origin, probe, expected,
generation})`. Supply a read-only application JSON identity path and exact dotted
identity/tenant/role expectations. `request(path, {method, body})` checks those
expectations through the same browser session, then dispatches once. It returns
the actual response, dispatch status and completeness, including refusals.
`expected: {principal: null}` can establish an application-declared anonymous
state; missing identity fields do not establish anonymous access.

`observePrincipal()` performs only the declared observation. Explicit setup may
use `request(..., {verify:false})`; it neither logs in nor renews automatically.
The application response remains authoritative if identity changes after a probe.
Probes can touch sliding expiry or last-seen state, so keep them out of deliberate
idle-expiry intervals. Preserve pinned anonymous, expired and revoked sessions.

`fillSecret(selector, value)` replaces a credential field and returns only a
boolean receipt. Load secrets inside the helper process, recheck credential
equality immediately before submission in the application login recipe, and keep
credentials out of generic input journals, command arguments and evidence.
This helper does not implement SSO, MFA or application-specific login transitions.
For named identity references, native Robot `Secret` values, 1Password and optional
vault providers, see [credentials](CREDENTIALS.md). The collaboration walkthrough
uses this boundary instead of embedding a password in its browser helper.

`treadway.sessions.HttpSession` owns an independent cookie jar and optional
`credential_headers` callable, read only when requesting its configured origin.
`request` sends one explicit request; redirects are retained, never followed.
`attempt(..., probe="/api/session", expected={...})` verifies identity first.
Neither operation renews credentials, retries work or uses browser cookies
implicitly. Body limits expose incomplete responses; they never turn missing
data into an empty successful result. `observation.headers` is an immutable
tuple of `(name, value)` pairs preserving repeated headers; `observation.header(name,
default=None)` returns the first value with case-insensitive lookup. Headers are
retained on error, redirect and incomplete-body responses, so an adapter can
inspect response metadata without replacing the HTTP transport. Retain bodies
and headers privately: cookies and other credentials may appear in them. Both
are excluded from the observation's default representation. Metadata does not
establish principal identity, permission enforcement or a completed effect.
Response-header and body progress use the remaining timeout budget. DNS and
connection establishment retain the standard library's timeout limitations;
use `run_json_process` around a helper when a strict overall process deadline is
required.

## Payload and observation budgets

Ordinary response bodies use a 64 MiB default in Python `HttpSession`, JavaScript
`ActorBrowser`, provider lifecycle HTTP and correlated response-body observation. Browser
state snapshots also allow 64 MiB. Browser IPC and remote CDP messages allow
256 MiB to leave room for JSON/base64 and paired parsed/text representations;
their reply/evidence readers use the corresponding larger envelope.

File upload/download defaults allow 256 MiB, independently of HTTP body capture.
Explicit file limits can be set up to 1 GiB. `HttpSession.request`/`attempt` and
`ActorBrowser.request` default to 30 seconds; download observation defaults to
60 seconds. Recovery HTTP operations and Entra principal probes also default to
30 seconds; standalone screenshot capture allows 10 seconds. These are deadlines,
not sleeps: successful observations return as
soon as they complete. Request observation defaults to 1,000 matching requests,
with an explicit maximum of 10,000.

Python HTTP/recovery request deadlines can be explicitly set up to one hour for
known long-running operations. Set the enclosing process/flow deadline to cover
all phases; a larger request budget cannot extend an already expired caller.

Use these defaults for ordinary workflows rather than copying a small bound from
a negative test. HTTP and actor body budgets can be explicitly configured for
larger expected responses. Request observation accepts explicit body budgets up
to 256 MiB, and remote transport accepts explicit messages up to 1 GiB. Preserve
incomplete/truncated observations and uncertain effects if a budget is exhausted;
they are not evidence that an application's security control held or failed.

An incomplete Python HTTP observation exposes `body_truncated` and
`body_limit_bytes`, so a body-budget failure can be distinguished from another
incomplete response without interpreting a short body as application rejection.

Identifier, token-format, fixed protocol and diagnostic-record bounds serve
different purposes from application payload budgets. Do not change them merely
because a page is large or mistake a streaming chunk size for a whole-body limit.

## Authorization and collaborative handoffs

Share resource IDs, run scope and expected revisions between actors. Each actor
observes the resource through its own session and builds its own DOM/prepared
bindings. Never share a browser snapshot, credential or prepared edit across
sessions. Do not silently refresh an old resource revision after another actor
writes it.

Distinguish execution prerequisites from the permission under test. A self-approval
test must submit the intended, otherwise valid action. A cross-user private-ID
test must request that exact known resource as the other user. Do not require
ownership before such an attempt, switch to the owner, repair inputs, or interpret
a missing UI button as server enforcement. Preserve ordinary execution safeguards:
correct session, origin, resource and intentional payload.

Use a positive control to establish resource existence and the other user's
working session. Then require the application's actual refusal, absence of
protected content and independent unchanged persisted state where appropriate.
A transport failure, malformed request, expired prerequisite, truncated body or
missing observation is inconclusive. An independent privileged observer can
inspect effects but cannot stand in for the requesting actor.

## Scoped state and target observation

`browser/state.js` exports `OriginState(session, {origin})`. `observe()` returns
counts or an explicit incomplete observation. `clear()` explicitly clears the
declared origin's storage and verifies it, including a separate HttpOnly-capable
cookie observation. Cookies have domain/path scope rather than port isolation.
HTTP cache and other origins are outside this operation, and other live documents
can repopulate storage. Fresh profiles are the stronger isolation choice.

`browser/targets.js` exports `connectBrowser(proxy, browserPath)` and
`TargetMonitor(cdp, {actor, origin, record, maxEvents})`. Use an explicit owned
browser generation. It observes pages, frames and workers without pausing them,
scopes request IDs by CDP session, omits query strings/headers/bodies, and records
capture limits. It cannot recover traffic before attachment. Declared actor labels
are caller-supplied provenance, not verified application identities.
Use `RequestObserver` for bounded response-body evidence tied to an action.

For an explicitly selected local page, `browser/traffic-observer.js` exports
`TrafficObserver(session, {origin, context, record})`. It observes full HTTP
request/response body content plus actual sent/received WebSocket frames using
the existing CDP session. Call `await observer.start()` before browsing and
`await observer.close()` when done. The record callback receives private
exchange/message records; full capture is opt-in because it can contain session
headers, credentials and application data. `context` carries declared user/tab
labels; it does not verify a principal or prove UI action causality.

The observer scopes HTTP and WebSocket origins, records message connection IDs,
direction and browser timing, and retains binary message/body bytes as base64.
It uses the SDK's 64 MiB per-body default. Explicit truncation, failed body
retrieval, pending requests at shutdown and pre-attachment gaps remain visible.
CDP supplies decoded response bodies and browser header fields, not wire
compression or exact header whitespace. Multipart file bytes can be omitted by
CDP. Other pages, workers and child targets need their own attachment; earlier
connections/messages cannot be recovered. The current remote worker transport
does not yet advertise full message observation and is refused explicitly.

The same module has a foreground journal entry point:

```sh
node traffic-observer.js --config private-observer.json --output private-traffic.jsonl
```

The private configuration is
`{"connection": <owned session connection>, "origin": "http://127.0.0.1:PORT", "context": {"user": "member", "tab": "owned-tab"}}`.
Readiness is a small JSON stdout record. Captures are append-only JSONL with
private file permissions. The caller owns this process and stops it with
SIGTERM/SIGINT; the observer never stops the browser. No captured content or
browser connection credentials appear in readiness or error output.

## Exact request bytes

For an operator-edited request, Python `HttpSession.request_raw(path,
method='POST', body=b'...', headers=[('Content-Type', 'application/json')])`
sends the supplied bytes without JSON re-encoding. Header pairs preserve their
order and repeated names. Explicit fields replace the session's default fields
of that name; the cookie jar supplies cookies when no explicit Cookie is given.
The same origin, proxy, deadline and observation-only rules apply. This method
does not probe identity, renew a session, follow redirects or retry a request.

`HttpObservation.request_headers` retains the outgoing header pairs, including
cookies supplied by the session. Treat these as private evidence. An application
adapter decides which identity check and volatile values are needed before
preparing a normal step. Keep deliberate edits separate from that maintenance;
inspect an incomplete observation before choosing any further execution.
