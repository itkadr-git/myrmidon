# tools/egress-proxy/src/egress_proxy/server.py
"""The fleet's forward proxy: journalled (EGRESS-A) and, per project, enforcing (EGRESS-B).

Two shapes of request arrive here, and both are treated the same way — recorded,
then either passed on or refused according to the policy:

  - plain HTTP, as an absolute-form request line (`GET http://host/path`),
    which is what a client that read `HTTP_PROXY` sends;
  - `CONNECT host:port`, which is what an HTTPS client sends first (curl,
    httpx, git, apt — all of them). The proxy sees the host and port and the
    tunnel carries TLS it never decrypts: that is the destination record this
    mode is after, without any certificate of ours inside a bot.

In mode `log` nothing is refused: a destination that does not answer is recorded
with the failure and reported to the client as 502, one that answers is recorded
and relayed. In mode `enforce`, a project whose policy says `block` also refuses
a destination that is on neither its list nor the bot's, and the refusal is
recorded with `result` `blocked` and answered as 403 — the bot sees the refusal,
and so does the board's refusal feed (`GET /refusals`, read by the board for the
project page). A request addressed to the proxy itself (a relative path) is a
health probe, not a destination, and is not journalled.
"""

from __future__ import annotations

import errno
import http.client
import ipaddress
import json
import re
import socket
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, cast
from urllib.parse import urlsplit

from .config import Config
from .journal import DestinationJournal, parse_proxy_user
from .policy import EgressPolicy, PolicyError, PolicyRefresher, load_policy_file

#: Headers that belong to the client-proxy hop (RFC 9110 §7.6.1) plus the one
#: credential a proxy request carries; none of them is forwarded upstream.
HOP_BY_HOP_HEADERS = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    }
)

MAX_REQUEST_BYTES = 64 * 1024 * 1024

#: How many refused destinations the refusal feed keeps. The durable record is
#: the journal (the container log); this is what the board reads for the project
#: page, so a bounded ring is enough — and it keeps a busy project from growing
#: the process without a limit.
REFUSAL_FEED_LIMIT = 200

#: The `result` a refused destination is recorded with. The board's feed and the
#: project page key on it.
BLOCKED_RESULT = "blocked"

#: The `result` a CONNECT that hit the per-client tunnel cap is recorded with.
TUNNEL_CAP_RESULT = "error:tunnel_cap"

#: The HTTP status a capped CONNECT is answered with: the client should back off
#: and retry, not treat the destination as unreachable.
TUNNEL_CAP_STATUS = 429


class _Tunnel:
    """Copies bytes both ways between the client socket and the upstream one.

    With `idle_sec`, a tunnel that carried no byte in either direction for that
    long is closed, which frees its two threads. One clock serves both
    directions: a long download, where the client sends nothing, is not idle. A
    blocked pump looks at the clock a few times per `idle_sec`, so the close
    comes a little after `idle_sec`, never before. Without `idle_sec` a tunnel
    stays open until one side closes it.
    """

    #: How often a blocked pump looks at the clock, per `idle_sec`.
    _CHECKS_PER_IDLE = 4

    def __init__(self, client: socket.socket, upstream: socket.socket, idle_sec: float | None = None) -> None:
        if idle_sec is not None and idle_sec <= 0:
            raise ValueError(f"idle_sec must be positive or None, got {idle_sec!r}")
        self.client = client
        self.upstream = upstream
        self.idle_sec = idle_sec
        # time.monotonic() of the last byte moved in either direction. Both pump
        # threads write it; assigning a float is atomic, so no lock.
        self._last_byte = time.monotonic()
        if idle_sec is not None:
            for sock in (client, upstream):
                sock.settimeout(idle_sec / self._CHECKS_PER_IDLE)

    def _idle_expired(self) -> bool:
        return self.idle_sec is not None and time.monotonic() - self._last_byte >= self.idle_sec

    def _send(self, sink: socket.socket, chunk: bytes) -> bool:
        """Send all of `chunk`; False if the tunnel went idle before that.

        Sent in pieces so that a slow reader that takes some bytes now and then
        counts as traffic instead of timing the whole chunk out.
        """
        view = memoryview(chunk)
        while view:
            try:
                sent = sink.send(view)
            except socket.timeout:
                if self._idle_expired():
                    return False
                continue
            view = view[sent:]
            self._last_byte = time.monotonic()
        return True

    def _abort(self) -> None:
        """End both directions, so the pump still blocked in `recv` wakes up now."""
        for sock in (self.client, self.upstream):
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def _pump(self, source: socket.socket, sink: socket.socket) -> None:
        try:
            while True:
                try:
                    chunk = source.recv(65536)
                except socket.timeout:
                    if self._idle_expired():
                        break
                    continue
                if not chunk:
                    break
                self._last_byte = time.monotonic()
                if not self._send(sink, chunk):
                    break
        except OSError:
            pass
        finally:
            try:
                sink.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            if self._idle_expired():
                self._abort()

    def run(self) -> None:
        upstream_to_client = threading.Thread(target=self._pump, args=(self.upstream, self.client), daemon=True)
        upstream_to_client.start()
        self._pump(self.client, self.upstream)
        upstream_to_client.join(timeout=5)
        for sock in (self.client, self.upstream):
            try:
                sock.close()
            except OSError:
                pass


class _TunnelCap:
    """Per-proxy-user count of open CONNECT tunnels.

    `acquire` returns True when the client is under the cap (or the cap is 0,
    meaning unlimited) and the count was incremented; False when the cap is
    reached. `release` decrements. Reserved destinations bypass the check but
    still count toward it, so a reserved slot is always available even when
    the client is at the cap.
    """

    def __init__(self, max_per_client: int, reserve_destinations: tuple[str, ...] = ()) -> None:
        self._max = max_per_client
        self._reserve = frozenset(reserve_destinations)
        self._counts: dict[str, int] = {}
        self._lock = threading.Lock()

    def _is_reserved(self, host: str, port: int) -> bool:
        return f"{host.lower()}:{port}" in self._reserve

    def acquire(self, client: str, host: str, port: int) -> bool:
        """Try to open one tunnel for `client` to `host:port`.

        Reserved destinations always acquire (but still count). Non-reserved
        destinations acquire only when the client is under the cap. A client
        with no entry starts at 0.
        """
        if self._max <= 0 and not self._reserve:
            return True
        reserved = self._is_reserved(host, port)
        with self._lock:
            count = self._counts.get(client, 0)
            if not reserved and self._max > 0 and count >= self._max:
                return False
            self._counts[client] = count + 1
            return True

    def release(self, client: str) -> None:
        with self._lock:
            count = self._counts.get(client, 0)
            if count <= 1:
                self._counts.pop(client, None)
            else:
                self._counts[client] = count - 1

    def snapshot(self) -> dict[str, int]:
        """A copy of the current counts, for the health endpoint."""
        with self._lock:
            return dict(self._counts)


class EgressProxyHandler(BaseHTTPRequestHandler):
    """Serves one connection. `server` is an `EgressProxyServer`."""

    protocol_version = "HTTP/1.0"
    server_version = "myrmidon-egress-proxy"
    sys_version = ""

    @property
    def proxy(self) -> "EgressProxyServer":
        return cast("EgressProxyServer", self.server)

    # -- journal ----------------------------------------------------------

    def _bot(self) -> str:
        return parse_proxy_user(self.headers.get("Proxy-Authorization"))

    def _project(self, bot: str) -> str:
        """The project the journal names for this bot.

        The board's policy wins over the local bots file: once the lists are
        managed from the board, a name typed in a file on the host would
        quietly disagree with the project whose list is being enforced.
        """
        from_policy = self.proxy.policy.project_of(bot)
        if from_policy:
            return from_policy
        entry = self.proxy.config.bots.get(bot)
        return entry.project if entry is not None else ""

    def _journal(self, *, bot: str, method: str, host: str, port: int, scheme: str, result: str) -> None:
        record = self.proxy.journal.record(
            bot=bot,
            method=method,
            host=host,
            port=port,
            scheme=scheme,
            result=result,
            project=self._project(bot),
        )
        self.proxy.journal.emit(record)
        if result == BLOCKED_RESULT:
            self.proxy.record_refusal(record)

    def _refuses(self, bot: str, host: str, port: int) -> bool:
        """Whether the policy refuses this destination for this bot.

        Only `enforce` asks at all: in `log` mode the service must behave exactly
        as EGRESS-A left it, whatever the document says — that is what makes the
        mode the rollback switch.
        """
        if self.proxy.config.mode != "enforce":
            return False
        return self.proxy.policy.decides_to_block(bot, host, port)

    # -- CONNECT ----------------------------------------------------------

    def do_CONNECT(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler's naming
        bot = self._bot()
        host, port = _split_host_port(self.path, default_port=443)
        if not host:
            self.send_error(400, "CONNECT needs host:port")
            return
        if port is None:
            # A malformed explicit port is a client bug, not a destination: there
            # is nothing to reach, so nothing to record or to count against the cap.
            self.send_error(400, "bad CONNECT")
            return
        resolved_host = _decoded_scope_host(host)
        if resolved_host is None:
            # A scoped literal with no zone (or a host that is neither a DNS
            # name nor an IPv6 literal): a malformed target, not a destination
            # — answered before policy, the cap, the journal or any dial.
            self.send_error(400, "bad CONNECT")
            return
        if self._refuses(bot, host, port):
            # myrmidon(EGRESS-B): recorded before answering, so a refusal is
            # visible both in the journal and on the project page.
            self._journal(bot=bot, method="CONNECT", host=host, port=port, scheme="https", result=BLOCKED_RESULT)
            self.send_error(403, "destination is not on this project's egress list")
            return
        if not self.proxy.tunnel_cap.acquire(bot, host, port):
            # Per-client cap reached. 429 (not 502/503) tells the client the
            # destination is fine but it must back off; the journal records
            # the cap hit so the operator sees who is exhausting the proxy.
            self._journal(bot=bot, method="CONNECT", host=host, port=port, scheme="https", result=TUNNEL_CAP_RESULT)
            self.send_error(TUNNEL_CAP_STATUS, "per-client tunnel limit reached; retry later")
            return
        upstream: socket.socket | None = None
        try:
            try:
                upstream = _connect_with_cloudflare_ipv4_fallback(
                    resolved_host,
                    port,
                    self.proxy.config.connect_timeout_sec,
                )
            except (OSError, UnicodeError) as exc:
                errno_value = getattr(exc, "errno", 0)
                self._journal(
                    bot=bot,
                    method="CONNECT",
                    host=host,
                    port=port,
                    scheme="https",
                    result=f"error:{errno_value or 0}",
                )
                self.send_error(502, "cannot reach the destination")
                return
            self._journal(bot=bot, method="CONNECT", host=host, port=port, scheme="https", result="ok")
            self.send_response(200, "Connection Established")
            self.end_headers()
            self.close_connection = True
            _Tunnel(self.connection, upstream, idle_sec=self.proxy.config.tunnel_idle_sec).run()
        finally:
            if upstream is not None:
                # The cap must be freed and a pending journal/tunnel error must
                # reach the caller even if the close itself fails.
                try:
                    upstream.close()
                except OSError:
                    pass
            self.proxy.tunnel_cap.release(bot)

    # -- plain HTTP -------------------------------------------------------

    def _send_malformed_forward_target(self) -> None:
        self.send_error(400, "malformed forward target")
        self.close_connection = True

    def _handle_forward(self) -> None:
        bot = self._bot()
        # A bracket that never closes (or otherwise misuses the IPv6 form)
        # breaks urlsplit itself; a port that is not digits or out of range
        # breaks the `.port` property; an explicit port 0 is no destination
        # either. All three are client bugs — 400, and nothing is recorded or
        # dialed. An empty port (`host:/`) reads as `.port is None`, exactly
        # like a missing one, so both take the default and only an explicit 0
        # is refused.
        try:
            parts = urlsplit(self.path)
        except ValueError:
            self._send_malformed_forward_target()
            return
        if parts.scheme == "http" and not parts.hostname:
            self._send_malformed_forward_target()
            return
        if parts.scheme != "http":
            # Only relative-form (origin-form) requests reach the proxy's own
            # control endpoints. Any nonempty scheme this proxy does not serve
            # — with or without an authority — is a bad target, never a local
            # call.
            if parts.scheme:
                self._send_malformed_forward_target()
                return
            self._handle_local(parts)
            return
        host = parts.hostname
        # A URL-host may only be bracketed when it is an address literal
        # (IPv6, zone ID); a DNS name or an unsupported IPvFuture inside
        # brackets is refused exactly like the CONNECT path, before policy,
        # journal or dial.
        if parts.scheme == "http" and _bracketed_url_host(self.path) is False:
            # A bracketed URL-host that is not an address literal (a DNS name
            # in brackets) or one this resolver cannot dial (an IPvFuture):
            # refused exactly like the CONNECT path, before policy, journal
            # or dial. Brackets in the path or the query are ordinary
            # characters and never trigger this.
            self._send_malformed_forward_target()
            return
        try:
            parsed_port = parts.port
        except ValueError:
            self._send_malformed_forward_target()
            return
        if parsed_port == 0:
            self._send_malformed_forward_target()
            return
        port = parsed_port or 80
        path = parts.path or "/"
        if parts.query:
            path = f"{path}?{parts.query}"

        resolved_host = _decoded_scope_host(host)
        if resolved_host is None:
            # A scoped literal with no zone (or a host that is neither a DNS
            # name nor an IPv6 literal): a malformed target, answered before
            # policy, the journal, the body or any dial.
            self._send_malformed_forward_target()
            return

        if self._refuses(bot, host, port):
            # myrmidon(EGRESS-B): refused before the body is read and before any
            # upstream connection, so a blocked POST never leaves the container.
            self._journal(bot=bot, method=self.command, host=host, port=port, scheme="http", result=BLOCKED_RESULT)
            self.send_error(403, "destination is not on this project's egress list")
            return

        body = self._read_body()
        upstream: http.client.HTTPConnection | None = None
        try:
            upstream = http.client.HTTPConnection(resolved_host, port, timeout=self.proxy.config.connect_timeout_sec)
            upstream.request(self.command, path, body=body, headers=self._forward_headers())
            response = upstream.getresponse()
            payload = response.read()
        except (OSError, http.client.HTTPException, UnicodeError) as exc:
            self._journal(bot=bot, method=self.command, host=host, port=port, scheme="http", result=f"error:{type(exc).__name__}")
            self.send_error(502, "cannot reach the destination")
            return
        finally:
            if upstream is not None:
                try:
                    upstream.close()
                except OSError:
                    pass
        self._journal(bot=bot, method=self.command, host=host, port=port, scheme="http", result="ok")

        self.send_response(response.status, response.reason)
        for name, value in response.getheaders():
            if name.lower() in HOP_BY_HOP_HEADERS or name.lower() == "content-length":
                continue
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(payload)
        self.close_connection = True

    def _read_body(self) -> bytes | None:
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            return None
        try:
            length = int(raw_length)
        except ValueError:
            return None
        if length <= 0:
            return None
        return self.rfile.read(min(length, MAX_REQUEST_BYTES))

    def _forward_headers(self) -> dict[str, str]:
        headers: dict[str, str] = {}
        for name, value in self.headers.items():
            if name.lower() in HOP_BY_HOP_HEADERS:
                continue
            headers[name] = value
        return headers

    def _handle_local(self, parts: Any) -> None:
        if parts.path in ("/healthz", "/"):
            body = json.dumps(
                {
                    "status": "ok",
                    "mode": self.proxy.config.mode,
                    "destinations": self.proxy.journal.count,
                    "bots": len(self.proxy.config.bots),
                    "projects": len(self.proxy.policy.projects),
                    "policy_revision": self.proxy.policy_revision,
                    "policy_error": self.proxy.policy_error,
                    "max_tunnels_per_client": self.proxy.config.max_tunnels_per_client,
                    "open_tunnels": self.proxy.tunnel_cap.snapshot(),
                },
                separators=(",", ":"),
            ).encode("utf-8")
            self.send_response(200, "OK")
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if parts.path == "/refusals":
            # myrmidon(EGRESS-B): what the board reads for the project page. The
            # durable record stays the journal; this is the recent tail.
            body = json.dumps({"refusals": self.proxy.refusals()}, separators=(",", ":")).encode("utf-8")
            self.send_response(200, "OK")
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_error(404, "this is a forward proxy; it has no pages of its own")

    def do_GET(self) -> None:  # noqa: N802
        self._handle_forward()

    def do_HEAD(self) -> None:  # noqa: N802
        self._handle_forward()

    def do_POST(self) -> None:  # noqa: N802
        self._handle_forward()

    def do_PUT(self) -> None:  # noqa: N802
        self._handle_forward()

    def do_PATCH(self) -> None:  # noqa: N802
        self._handle_forward()

    def do_DELETE(self) -> None:  # noqa: N802
        self._handle_forward()

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._handle_forward()

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        """The journal is the record; the ACCESS-LOG line would only repeat it
        and would print the absolute URL, which carries query strings (tokens
        included, in some APIs). Errors still reach stderr through base's
        `log_error`."""

    def log_error(self, format: str, *args: Any) -> None:  # noqa: A002
        message = format % args
        print(f"{self.address_string()} {message}", flush=True)


_CLOUDFLARE_CHALLENGE_HOST = "brunhild.challenges.cloudflare.com"
_FALLBACK_ERRNOS = frozenset(
    {
        errno.EAFNOSUPPORT,
        errno.EHOSTUNREACH,
        errno.ENETUNREACH,
        errno.EPROTONOSUPPORT,
    }
)


def _cloudflare_embedded_ipv4(address: str) -> str | None:
    """Decode Cloudflare's IPv4-mapped IPv6 address form, if applicable."""
    try:
        parsed = ipaddress.IPv6Address(address)
    except ipaddress.AddressValueError:
        return None
    packed = parsed.packed
    prefix = ipaddress.IPv6Address("2606:4700::").packed[:4]
    if packed[:4] != prefix or packed[4:12] != b"\x00" * 8 or packed[12:14] != b"\x68\x12":
        return None
    return str(ipaddress.IPv4Address(packed[12:]))


def _connect_address(address: tuple, deadline: float) -> socket.socket:
    family, _, _, _, sockaddr = address
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise socket.timeout("connect budget exhausted before connect()")
    upstream = socket.socket(family, socket.SOCK_STREAM)
    try:
        # Creating the socket costs time too; the budget is rechecked here so a
        # connect() is never dialed with an already spent timeout.
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise socket.timeout("connect budget exhausted after socket creation")
        upstream.settimeout(remaining)
        upstream.connect(sockaddr)
        # The dial budget is spent: an established tunnel must not inherit it
        # as a near-instant socket timeout (the idle limit is `_Tunnel`'s own).
        upstream.settimeout(None)
        return upstream
    except BaseException:
        # A close that fails must not mask the error that is already on its way
        # up; the socket is going away with the call either way.
        try:
            upstream.close()
        except OSError:
            pass
        raise


def _connect_with_cloudflare_ipv4_fallback(host: str, port: int, timeout: float) -> socket.socket:
    """Connect from one DNS snapshot, with a narrow Cloudflare IPv4 fallback.

    `host` arrives already decoded (`_decoded_scope_host` at the handler); it
    is resolved as given, never decoded twice — a numeric zone would become a
    bare `%25` on the second pass and be refused as malformed."""
    addresses = socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM)
    if not addresses:
        raise OSError(errno.EHOSTUNREACH, "no addresses returned")
    deadline = time.monotonic() + timeout
    all_cloudflare_ipv6 = all(
        family == socket.AF_INET6 and _cloudflare_embedded_ipv4(sockaddr[0]) is not None
        for family, _, _, _, sockaddr in addresses
    )
    # Every candidate is tried; the one that answered wins. A failure stops
    # nothing — a proxy answers on several addresses, and the next one is as
    # good as the first. If none answers, the last error is remembered, and a
    # non-eligible one (a refusal, not a missing route) is surfaced instead:
    # it must reach the client and must not open the IPv4 fallback.
    last_error: OSError | None = None
    last_non_eligible_error: OSError | None = None
    for address in addresses:
        try:
            return _connect_address(address, deadline)
        except OSError as exc:
            last_error = exc
            if exc.errno not in _FALLBACK_ERRNOS:
                last_non_eligible_error = exc
    assert last_error is not None  # the loop only ends here when every candidate failed
    if last_non_eligible_error is not None:
        raise last_non_eligible_error
    if (
        host.rstrip(".").lower() != _CLOUDFLARE_CHALLENGE_HOST
        or port != 443
        or not all_cloudflare_ipv6
    ):
        raise last_error

    fallback_hosts: list[str] = []
    for _, _, _, _, sockaddr in addresses:
        decoded = _cloudflare_embedded_ipv4(sockaddr[0])
        assert decoded is not None
        if decoded not in fallback_hosts:
            fallback_hosts.append(decoded)
    # Same rule inside the fallback: the eligible errnos that opened it have
    # already been checked, so only the last error decides here.
    fallback_errors: list[OSError] = []
    for fallback_host in fallback_hosts:
        try:
            return _connect_address(
                (socket.AF_INET, socket.SOCK_STREAM, 0, "", (fallback_host, port)),
                deadline,
            )
        except OSError as exc:
            fallback_errors.append(exc)
    raise fallback_errors[-1]


def _bracketed_literal_host(host: str) -> bool:
    """True for a bracketed address literal in URL-host form (`::1` or an RFC
    6874 zone ID): what sits between `[ ]` is never a DNS name. An RFC 3986
    IPvFuture is a bracketed literal too, but a format this resolver does not
    support — callers that must fail closed reject it separately."""
    if "[" in host or "]" in host:
        return False
    if re.fullmatch(r"[vV][0-9A-Fa-f]+\.[A-Za-z0-9._~!$&'()*+,;=:-]+", host):
        return True
    try:
        ipaddress.IPv6Address(host)
    except ipaddress.AddressValueError:
        return False
    return True


def _unsupported_literal_host(host: str) -> bool:
    """True for a bracketed literal whose format the resolver cannot dial: an
    RFC 3986 IPvFuture would be sent to DNS as if its payload were a name."""
    return bool(re.fullmatch(r"[vV][0-9A-Fa-f]+\.[A-Za-z0-9._~!$&'()*+,;=:-]+", host))


def _decoded_scope_host(host: str) -> str | None:
    """The host as the resolver wants it — for a scoped IPv6 literal only:
    RFC 6874 spells the zone `%25zone` in a URI, but `socket` reads `%zone`,
    so the scope is decoded once here. `None` for a host this resolver cannot
    dial: a scoped literal with no zone (a bare `%25`) or anything that is
    not an IPv6 literal at all with a `%` in it — the caller refuses it as a
    malformed target instead of dialing a different destination than policy
    and journal saw."""
    if "%" not in host:
        return host
    try:
        ipaddress.IPv6Address(host)
    except ipaddress.AddressValueError:
        return None
    if host.endswith("%25"):
        return None  # a zone delimiter with no zone
    decoded = host.replace("%25", "%", 1)
    return decoded[:-1] if decoded.endswith("%") else decoded


def _bracketed_url_host(target: str) -> bool | None:
    """The bracketed-host verdict of an absolute-form HTTP target, or `None`
    when the target has no bracketed host.

    Only the authority may carry brackets: the part between `://` and the
    first `/` or `?`. A bracketed host that is not an address literal (a DNS
    name in brackets) or that this resolver cannot dial (an IPvFuture) is
    False; a real literal is True; no bracketed host is None — brackets in
    the path or the query are ordinary characters, not host markers."""
    authority = target.split("//", 1)[1] if "//" in target else ""
    authority = authority.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
    # urlsplit applies the userinfo@ host split, but the brackets live in the
    # raw authority: the host check must look at what follows the last `@`,
    # exactly where the bracketed host sits.
    hostpart = authority.rpartition("@")[2]
    if not hostpart.startswith("["):
        return None
    closing = hostpart.find("]")
    if closing == -1:
        return False
    host = hostpart[1:closing]
    return _bracketed_literal_host(host) and not _unsupported_literal_host(host)


def _split_host_port(authority: str, *, default_port: int) -> tuple[str, int | None]:
    """The host and port of a CONNECT authority, or `None` for a malformed port.

    `default_port` answers only a missing port: an explicit port must still be
    nothing but ASCII digits in 1..65535, and anything else is `None` — the
    caller refuses such an authority before dialing, journaling or counting a
    tunnel. `int()` would also take `+443`, `4_43` and `-443`, so the digits are
    checked by hand.
    """
    authority = authority.strip()
    # A CONNECT authority is a host[:port] and nothing else, bracketed or not:
    # the delimiters of a URL beyond it make the target malformed — and its
    # query (tokens!) must never reach the journal verbatim under a mangled
    # host. Checked before either branch.
    if any(c in authority for c in "/?#"):
        return "", None
    if authority.startswith("["):  # [::1]:443
        host, closing, rest = authority[1:].partition("]")
        if not closing:
            # The bracket is never closed: the remainder must at least look
            # like an address literal (it carries `:`), else the `[` is a
            # malformed edge of a DNS name and the authority is refused.
            if ":" not in host:
                return "", None
            return host, None
        # Bracketed literals are either IPv6 (including RFC 6874 zone IDs) or
        # RFC 3986 IPvFuture; brackets do not delimit DNS names.
        if not _bracketed_literal_host(host):
            return "", None
        if re.fullmatch(r"[vV][0-9A-Fa-f]+\.[A-Za-z0-9._~!$&'()*+,;=:-]+", host):
            # A bracketed IPvFuture literal is a future address format this
            # resolver does not support: it must fail closed here, never be
            # handed to DNS as if the future-version payload were a hostname.
            return "", None
        # After the closing bracket only an optional `:port` may follow;
        # `[::1]junk:443` is a malformed authority, not a destination.
        if rest and not rest.startswith(":"):
            return host, None
        return host, _port_or_default(rest[1:] if rest else "", default_port)
    # A stray bracket outside the bracketed form is as malformed as the one
    # it matches: no DNS name carries one.
    if "]" in authority or "[" in authority:
        return "", None
    host, sep, raw_port = authority.partition(":")
    return host.strip(), _port_or_default(raw_port if sep else "", default_port)


def _port_or_default(raw: str, default: int) -> int | None:
    if not raw:
        return default
    if not (raw.isascii() and raw.isdigit()):
        return None
    # int() raises ValueError for a digit string longer than CPython's
    # int-conversion limit, and it counts leading zeros too, so the digits are
    # stripped and bounded here and the conversion runs on them: a port has at
    # most 5 significant digits, anything longer is not a port.
    digits = raw.lstrip("0")
    if len(digits) > 5:
        return None
    value = int(digits or "0")
    return value if 0 < value < 65536 else None


class EgressProxyServer(ThreadingHTTPServer):
    """One process, one journal, one settings object, one policy."""

    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        config: Config,
        journal: DestinationJournal | None = None,
        policy: EgressPolicy | None = None,
        refresher: PolicyRefresher | None = None,
    ) -> None:
        super().__init__((config.bind, config.port), EgressProxyHandler)
        self.config = config
        self.journal = journal if journal is not None else DestinationJournal(bots=config.bots)
        self.refresher = refresher
        self._policy = policy if policy is not None else EgressPolicy()
        self.tunnel_cap = _TunnelCap(config.max_tunnels_per_client, config.tunnel_reserve_destinations)
        self._refusals: deque[dict[str, Any]] = deque(maxlen=REFUSAL_FEED_LIMIT)
        self._refusals_lock = threading.Lock()

    @property
    def port(self) -> int:
        return int(self.server_address[1])

    @property
    def policy(self) -> EgressPolicy:
        """The current list. Read per request; the refresher swaps it whole."""
        if self.refresher is not None:
            return self.refresher.policy
        return self._policy

    @property
    def policy_revision(self) -> int:
        return self.refresher.revision if self.refresher is not None else 0

    @property
    def policy_error(self) -> str | None:
        return self.refresher.last_error if self.refresher is not None else None

    def record_refusal(self, record: dict[str, Any]) -> None:
        with self._refusals_lock:
            self._refusals.append(record)

    def refusals(self) -> list[dict[str, Any]]:
        with self._refusals_lock:
            return list(self._refusals)


def build_policy(config: Config, on_error: Any = None) -> tuple[EgressPolicy, PolicyRefresher | None]:
    """The policy the service starts with, and the refresher that keeps it current.

    A file is read once (the operator's copy, useful on a stand that has no
    board). A URL is fetched once before the socket opens and again on a timer:
    a document that is wrong at startup must stop the service, not be replaced
    by an empty one — an enforcing proxy with no policy would block a project by
    accident. A refresh that fails later keeps the last good document.
    """
    if config.policy_url:
        refresher = PolicyRefresher(
            url=config.policy_url,
            token=config.policy_token or None,
            interval_sec=config.policy_refresh_sec,
            on_error=on_error,
        )
        refresher.refresh_once()
        if refresher.last_error is not None:
            raise PolicyError(refresher.last_error)
        return refresher.policy, refresher
    if config.policy_file:
        return load_policy_file(config.policy_file), None
    return EgressPolicy(), None


def serve(config: Config) -> None:
    refresher: PolicyRefresher | None = None
    try:
        policy, refresher = build_policy(
            config,
            on_error=lambda message: print(f"egress-proxy: policy refresh failed: {message}", flush=True),
        )
    except (PolicyError, OSError) as exc:
        raise SystemExit(f"egress-proxy: cannot read the egress policy: {exc}") from exc

    server = EgressProxyServer(config, policy=policy, refresher=refresher)
    if refresher is not None:
        refresher.start()
    print(
        f"egress-proxy: mode={config.mode} listening on {config.bind}:{server.port} "
        f"bots_in_map={len(config.bots)} projects={len(policy.projects)} "
        f"policy_url={config.policy_url or '-'} policy_file={config.policy_file or '-'} "
        f"tunnel_idle_sec={'-' if config.tunnel_idle_sec is None else format(config.tunnel_idle_sec, 'g')} "
        f"max_tunnels_per_client={config.max_tunnels_per_client or 'unlimited'} "
        f"tunnel_reserve_destinations={len(config.tunnel_reserve_destinations)}"
        + (
            " (log-only: every destination is recorded, none is refused)"
            if config.mode == "log"
            else " (enforce: a project in block mode refuses destinations that are not on its list)"
        ),
        flush=True,
    )
    server.serve_forever()