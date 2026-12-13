# tools/egress-proxy/tests/test_server.py
"""myrmidon(EGRESS-A): what the proxy does with a request, over a real socket.

Two requests go through a real proxy on 127.0.0.1 against real local targets: a
plain HTTP one (absolute-form request line) and a CONNECT tunnel. Both must
reach the destination and be recorded; a request for the proxy itself must be a
health probe and must not appear in the journal. A destination that does not
answer must be recorded as a failure and reported to the client as 502 — the
mode records, it does not refuse, so this is the only error path it has.
"""

from __future__ import annotations

import base64
import contextlib
import errno
import io
import json
import socket
import threading
import time
import traceback
import unittest
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from unittest import mock


_Socket = socket.socket

from egress_proxy.config import BotEntry, Config
from egress_proxy.journal import DestinationJournal
from egress_proxy.server import (
    EgressProxyHandler,
    EgressProxyServer,
    _cloudflare_embedded_ipv4,
    _connect_address,
    _connect_with_cloudflare_ipv4_fallback,
    _decoded_scope_host,
    _split_host_port,
    _Tunnel,
)

#: The harness closes sockets by letting them go out of scope; the proxy's own
#: per-request connections are the runtime's business, not a leak to report here.
warnings.simplefilter("ignore", ResourceWarning)


class _TargetHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        body = b"target says hello"
        self.send_response(200, "OK")
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        pass


class CloudflareFallbackTest(unittest.TestCase):
    def test_decodes_only_cloudflare_embedded_ipv4_addresses(self) -> None:
        self.assertEqual(_cloudflare_embedded_ipv4("2606:4700::6812:1092"), "104.18.16.146")
        self.assertEqual(_cloudflare_embedded_ipv4("2606:4700::6812:1192"), "104.18.17.146")
        self.assertIsNone(_cloudflare_embedded_ipv4("2606:4701::6812:1092"))
        self.assertIsNone(_cloudflare_embedded_ipv4("2001:db8::6812:1092"))
        self.assertIsNone(_cloudflare_embedded_ipv4("2606:4700::1"))
        self.assertIsNone(_cloudflare_embedded_ipv4("104.18.16.146"))

    @mock.patch("egress_proxy.server.socket.socket")
    @mock.patch("egress_proxy.server.socket.getaddrinfo")
    def test_falls_back_to_both_decoded_ipv4_candidates_after_ipv6_no_route(
        self, getaddrinfo: mock.Mock, socket_factory: mock.Mock
    ) -> None:
        getaddrinfo.return_value = [
            (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2606:4700::6812:1092", 443, 0, 0)),
            (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2606:4700::6812:1192", 443, 0, 0)),
        ]
        first_ipv6 = mock.Mock(spec=_Socket)
        second_ipv6 = mock.Mock(spec=_Socket)
        first_ipv4 = mock.Mock(spec=_Socket)
        second_ipv4 = mock.Mock(spec=_Socket)
        first_ipv6.connect.side_effect = OSError(errno.ENETUNREACH, "network unreachable")
        second_ipv6.connect.side_effect = OSError(errno.EHOSTUNREACH, "host unreachable")
        first_ipv4.connect.side_effect = OSError(errno.ENETUNREACH, "network unreachable")
        socket_factory.side_effect = [first_ipv6, second_ipv6, first_ipv4, second_ipv4]

        result = _connect_with_cloudflare_ipv4_fallback("BRUNHILD.CHALLENGES.CLOUDFLARE.COM.", 443, 7)

        self.assertIs(result, second_ipv4)
        self.assertEqual(
            [call.args for call in first_ipv4.connect.call_args_list + second_ipv4.connect.call_args_list],
            [(('104.18.16.146', 443),), (('104.18.17.146', 443),)],
        )
        first_ipv6.close.assert_called_once()
        second_ipv6.close.assert_called_once()
        first_ipv4.close.assert_called_once()
        getaddrinfo.assert_called_once_with(
            "BRUNHILD.CHALLENGES.CLOUDFLARE.COM.", 443, 0, socket.SOCK_STREAM
        )

    @mock.patch("egress_proxy.server.socket.socket")
    @mock.patch("egress_proxy.server.socket.getaddrinfo")
    def test_normal_connection_uses_snapshot_without_fallback(
        self, getaddrinfo: mock.Mock, socket_factory: mock.Mock
    ) -> None:
        getaddrinfo.return_value = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.0.2.1", 443))]
        upstream = mock.Mock(spec=_Socket)
        socket_factory.return_value = upstream

        result = _connect_with_cloudflare_ipv4_fallback("example.com", 443, 7)

        self.assertIs(result, upstream)
        getaddrinfo.assert_called_once()
        # The whole dial on the returned socket, in order: dial-budget
        # timeout, connect, back to blocking mode. The reset after connect()
        # is the load-bearing line — before connect it would kill the dial
        # timeout, and its absence leaves the tunnel a near-instant timeout.
        self.assertEqual(
            upstream.method_calls,
            [
                mock.call.settimeout(mock.ANY),
                mock.call.connect(("192.0.2.1", 443)),
                mock.call.settimeout(None),
            ],
        )

    @mock.patch("egress_proxy.server.socket.socket")
    @mock.patch("egress_proxy.server.socket.getaddrinfo")
    def test_a_refusal_preceding_a_route_error_is_surfaced_and_blocks_fallback(
        self, getaddrinfo: mock.Mock, socket_factory: mock.Mock
    ) -> None:
        # Every candidate is a fallback-eligible Cloudflare IPv6 address, so the
        # IPv4 fallback gate is armed: a refusal (not a missing route) on the
        # first candidate must surface as the raised error, come what may after
        # it, and must not open the fallback.
        getaddrinfo.return_value = [
            (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2606:4700::6812:1092", 443, 0, 0)),
            (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2606:4700::6812:1192", 443, 0, 0)),
        ]
        first_error = OSError(errno.ECONNREFUSED, "connection refused")
        first_socket = mock.Mock(spec=_Socket)
        first_socket.connect.side_effect = first_error
        second_socket = mock.Mock(spec=_Socket)
        second_socket.connect.side_effect = OSError(errno.ENETUNREACH, "network unreachable")
        socket_factory.side_effect = [first_socket, second_socket]

        with self.assertRaises(OSError) as raised:
            _connect_with_cloudflare_ipv4_fallback("brunhild.challenges.cloudflare.com", 443, 7)

        self.assertIs(raised.exception, first_error)
        self.assertEqual(socket_factory.call_count, 2)
        first_socket.close.assert_called_once()
        second_socket.close.assert_called_once()

    @mock.patch("egress_proxy.server.socket.getaddrinfo")
    def test_dns_failure_is_not_masked(self, getaddrinfo: mock.Mock) -> None:
        failure = socket.gaierror(-2, "name or service not known")
        getaddrinfo.side_effect = failure

        with self.assertRaises(socket.gaierror) as raised:
            _connect_with_cloudflare_ipv4_fallback("brunhild.challenges.cloudflare.com", 443, 7)

        self.assertIs(raised.exception, failure)

    @mock.patch("egress_proxy.server._Tunnel")
    @mock.patch("egress_proxy.server._connect_with_cloudflare_ipv4_fallback")
    def test_connect_cleanup_closes_upstream_and_releases_cap_if_journal_raises(
        self, connect: mock.Mock, tunnel: mock.Mock
    ) -> None:
        handler = EgressProxyHandler.__new__(EgressProxyHandler)
        upstream = mock.Mock(spec=_Socket)
        # The close itself failing must not mask the journal error below.
        upstream.close.side_effect = OSError("close failed")
        connect.return_value = upstream
        handler.server = SimpleNamespace(
            config=SimpleNamespace(connect_timeout_sec=7, tunnel_idle_sec=None),
            tunnel_cap=SimpleNamespace(acquire=mock.Mock(return_value=True), release=mock.Mock()),
        )
        handler.path = "example.com:443"
        handler.connection = mock.Mock(spec=_Socket)
        handler.close_connection = False
        handler._bot = mock.Mock(return_value="agent-a")
        handler._refuses = mock.Mock(return_value=False)
        handler._journal = mock.Mock(side_effect=[RuntimeError("journal failed")])
        handler.send_response = mock.Mock()
        handler.end_headers = mock.Mock()
        handler.send_error = mock.Mock()

        with self.assertRaisesRegex(RuntimeError, "journal failed"):
            handler.do_CONNECT()

        upstream.close.assert_called_once()
        handler.proxy.tunnel_cap.release.assert_called_once_with("agent-a")
        handler.send_response.assert_not_called()
        tunnel.assert_not_called()

    @mock.patch("egress_proxy.server.socket.getaddrinfo")
    @mock.patch("egress_proxy.server.socket.socket")
    def test_unrelated_host_and_non_443_never_use_fallback(
        self, socket_factory: mock.Mock, getaddrinfo: mock.Mock
    ) -> None:
        getaddrinfo.return_value = [
            (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2606:4700::6812:1092", 8443, 0, 0)),
        ]
        connection = mock.Mock(spec=_Socket)
        connection.connect.side_effect = OSError(errno.ENETUNREACH, "network unreachable")
        socket_factory.return_value = connection

        with self.assertRaises(OSError):
            _connect_with_cloudflare_ipv4_fallback("example.com", 443, 7)
        with self.assertRaises(OSError):
            _connect_with_cloudflare_ipv4_fallback("brunhild.challenges.cloudflare.com", 8443, 7)

        self.assertEqual(socket_factory.call_count, 2)
        self.assertEqual(getaddrinfo.call_count, 2)

    @mock.patch("egress_proxy.server.socket.getaddrinfo")
    @mock.patch("egress_proxy.server.socket.socket")
    def test_a_refused_first_candidate_does_not_abort_the_remaining_ones(
        self, socket_factory: mock.Mock, getaddrinfo: mock.Mock
    ) -> None:
        # ECONNREFUSED is not an eligible errno: it must not stop the iteration
        # and must not open the fallback — but the second candidate still wins.
        getaddrinfo.return_value = [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.0.2.10", 443)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.0.2.11", 443)),
        ]
        refused = mock.Mock(spec=_Socket)
        refused.connect.side_effect = OSError(errno.ECONNREFUSED, "connection refused")
        good = mock.Mock(spec=_Socket)
        socket_factory.side_effect = [refused, good]

        result = _connect_with_cloudflare_ipv4_fallback("example.com", 443, 7)

        self.assertIs(result, good)
        refused.close.assert_called_once()
        self.assertEqual(socket_factory.call_count, 2)

    @mock.patch("egress_proxy.server.socket.getaddrinfo")
    @mock.patch("egress_proxy.server.socket.socket")
    def test_all_candidates_refused_surfaces_the_refusal_and_blocks_fallback(
        self, socket_factory: mock.Mock, getaddrinfo: mock.Mock
    ) -> None:
        # Every direct candidate refuses: the refusal (ECONNREFUSED) is the error
        # the client must see, and the IPv4 fallback must stay shut.
        getaddrinfo.return_value = [
            (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2606:4700::6812:1092", 443, 0, 0)),
            (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2606:4700::6812:1192", 443, 0, 0)),
        ]
        first = mock.Mock(spec=_Socket)
        second = mock.Mock(spec=_Socket)
        first.connect.side_effect = OSError(errno.ECONNREFUSED, "connection refused")
        second.connect.side_effect = OSError(errno.ECONNREFUSED, "connection refused")
        socket_factory.side_effect = [first, second]

        with self.assertRaises(OSError) as raised:
            _connect_with_cloudflare_ipv4_fallback("brunhild.challenges.cloudflare.com", 443, 7)

        self.assertEqual(raised.exception.errno, errno.ECONNREFUSED)
        self.assertEqual(socket_factory.call_count, 2)
        first.close.assert_called_once()
        second.close.assert_called_once()

    @mock.patch("egress_proxy.server.socket.getaddrinfo")
    @mock.patch("egress_proxy.server.socket.socket")
    def test_refused_ipv4_candidates_do_not_abort_the_fallback(
        self, socket_factory: mock.Mock, getaddrinfo: mock.Mock
    ) -> None:
        # The direct attempts all lack a route, so the fallback opens; its first
        # IPv4 address refuses, and the second one still answers.
        getaddrinfo.return_value = [
            (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2606:4700::6812:1092", 443, 0, 0)),
            (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2606:4700::6812:1192", 443, 0, 0)),
        ]
        first_ipv6 = mock.Mock(spec=_Socket)
        second_ipv6 = mock.Mock(spec=_Socket)
        first_ipv4 = mock.Mock(spec=_Socket)
        second_ipv4 = mock.Mock(spec=_Socket)
        first_ipv6.connect.side_effect = OSError(errno.ENETUNREACH, "network unreachable")
        second_ipv6.connect.side_effect = OSError(errno.EHOSTUNREACH, "host unreachable")
        first_ipv4.connect.side_effect = OSError(errno.ECONNREFUSED, "connection refused")
        socket_factory.side_effect = [first_ipv6, second_ipv6, first_ipv4, second_ipv4]

        result = _connect_with_cloudflare_ipv4_fallback("brunhild.challenges.cloudflare.com", 443, 7)

        self.assertIs(result, second_ipv4)
        self.assertEqual(socket_factory.call_count, 4)
        first_ipv4.close.assert_called_once()

    @mock.patch("egress_proxy.server.socket.getaddrinfo")
    @mock.patch("egress_proxy.server.socket.socket")
    def test_a_refusal_after_eligible_failures_is_surfaced_instead_of_the_last_route_error(
        self, socket_factory: mock.Mock, getaddrinfo: mock.Mock
    ) -> None:
        # A non-eligible error is what reaches the client even when an eligible
        # one came later, and the fallback stays shut.
        getaddrinfo.return_value = [
            (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2606:4700::6812:1092", 443, 0, 0)),
            (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2606:4700::6812:1192", 443, 0, 0)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.0.2.1", 443)),
        ]
        first = mock.Mock(spec=_Socket)
        first.connect.side_effect = OSError(errno.ECONNREFUSED, "connection refused")
        second = mock.Mock(spec=_Socket)
        second.connect.side_effect = OSError(errno.ENETUNREACH, "network unreachable")
        third = mock.Mock(spec=_Socket)
        third.connect.side_effect = OSError(errno.ECONNREFUSED, "connection refused")
        socket_factory.side_effect = [first, second, third]

        with self.assertRaises(OSError) as raised:
            _connect_with_cloudflare_ipv4_fallback("brunhild.challenges.cloudflare.com", 443, 7)

        self.assertEqual(raised.exception.errno, errno.ECONNREFUSED)
        self.assertEqual(socket_factory.call_count, 3)

    @mock.patch("egress_proxy.server.time.monotonic")
    @mock.patch("egress_proxy.server.socket.getaddrinfo")
    @mock.patch("egress_proxy.server.socket.socket")
    def test_an_exhausted_budget_raises_timeout_between_candidates(
        self, socket_factory: mock.Mock, getaddrinfo: mock.Mock, monotonic: mock.Mock
    ) -> None:
        # The first candidate eats the whole budget; the second must fail with
        # socket.timeout, not dial with settimeout(0) and fail with EINPROGRESS.
        # A scripted clock makes the budget deterministic — no real time passes:
        # 1000.00  connect() budget spent; the deadline is 1000.04
        # 1000.00  first candidate, entry check: 40 ms left, socket created
        # 1000.04  first candidate, recheck after creation: budget spent →
        #          timeout raised before connect() was ever dialed
        # 1000.05  second candidate, entry check: budget already negative, so
        #          the candidate is refused before its socket is even created
        getaddrinfo.return_value = [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.0.2.10", 443)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.0.2.11", 443)),
        ]
        monotonic.side_effect = [1000.00, 1000.00, 1000.04, 1000.05]
        first = mock.Mock(spec=_Socket)
        socket_factory.side_effect = [first]

        with self.assertRaises(socket.timeout):
            _connect_with_cloudflare_ipv4_fallback("example.com", 443, 0.04)

        # The budget check stops the second candidate before a socket is even
        # created; the failed first one was closed without ever being dialed.
        self.assertEqual(socket_factory.call_count, 1)
        first.connect.assert_not_called()
        first.close.assert_called_once()

    def test_connect_address_refuses_to_dial_without_budget(self) -> None:
        with mock.patch("egress_proxy.server.socket.socket") as socket_factory:
            with self.assertRaises(socket.timeout):
                _connect_address((socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.0.2.1", 443)), time.monotonic() - 1)
        socket_factory.assert_not_called()

    def test_connect_address_rechecks_the_budget_after_socket_creation(self) -> None:
        # Creating the socket eats the last of the budget: connect() must not be
        # dialed, and the socket must be closed, not leaked. A scripted clock
        # makes the expiry deterministic: the entry check still has budget left,
        # the recheck after the socket creation finds it spent — no sleeps.
        upstream = mock.Mock(spec=_Socket)
        with mock.patch(
            "egress_proxy.server.time.monotonic", side_effect=[1000.0, 1000.02]
        ) as monotonic:
            with mock.patch("egress_proxy.server.socket.socket", return_value=upstream):
                with self.assertRaises(socket.timeout):
                    _connect_address(
                        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.0.2.1", 443)),
                        1000.01,
                    )
        # Two reads only: one at entry, one after the creation. The expiry path
        # ended the call before the socket was configured or dialed.
        self.assertEqual(monotonic.call_count, 2)
        upstream.settimeout.assert_not_called()
        upstream.connect.assert_not_called()
        upstream.close.assert_called_once()


class SplitHostPortTest(unittest.TestCase):
    """The CONNECT authority: a missing port defaults, a broken one is `None`."""

    def test_missing_port_takes_the_default(self) -> None:
        self.assertEqual(_split_host_port("example.com", default_port=443), ("example.com", 443))
        self.assertEqual(_split_host_port("example.com:", default_port=443), ("example.com", 443))
        self.assertEqual(_split_host_port("[2001:db8::1]", default_port=443), ("2001:db8::1", 443))

    def test_valid_explicit_ports_are_kept(self) -> None:
        self.assertEqual(_split_host_port("example.com:8443", default_port=443), ("example.com", 8443))
        self.assertEqual(_split_host_port("example.com:1", default_port=443), ("example.com", 1))
        self.assertEqual(_split_host_port("example.com:65535", default_port=443), ("example.com", 65535))
        self.assertEqual(_split_host_port("[2001:db8::1]:9443", default_port=443), ("2001:db8::1", 9443))
        self.assertEqual(_split_host_port("[fe80::1%25eth0]:443", default_port=443), ("fe80::1%25eth0", 443))

    def test_a_malformed_explicit_port_is_none(self) -> None:
        for authority in (
            "example.com:abc",
            "example.com:0",
            "example.com:70000",
            "example.com:-1",
            "example.com:-443",
            "example.com:+443",
            "example.com:4_43",
        ):
            with self.subTest(authority=authority):
                self.assertEqual(_split_host_port(authority, default_port=443), ("example.com", None))
        self.assertEqual(_split_host_port("[2001:db8::1]:0", default_port=443), ("2001:db8::1", None))
        self.assertEqual(_split_host_port("[2001:db8::1]:abc", default_port=443), ("2001:db8::1", None))
        self.assertEqual(_split_host_port("[2001:db8::1]:+443", default_port=443), ("2001:db8::1", None))
        self.assertEqual(_split_host_port("[2001:db8::1]:4_43", default_port=443), ("2001:db8::1", None))

    def test_junk_after_a_bracketed_authority_is_none(self) -> None:
        # After the closing bracket only an optional `:port` may follow; anything
        # else is a malformed authority, not a destination.
        self.assertEqual(_split_host_port("[::1]junk:443", default_port=443), ("::1", None))
        self.assertEqual(_split_host_port("[::1]junk", default_port=443), ("::1", None))
        self.assertEqual(_split_host_port("[2001:db8::1]:443extra", default_port=443), ("2001:db8::1", None))

    def test_an_unclosed_bracket_is_none(self) -> None:
        # `[::1` with no `]` is a malformed authority, not a destination: with
        # the bracket never closed there is no boundary between the address and
        # a trailing port, so the whole remainder stays the host and the port is
        # `None` — even when the remainder ends in something digit-shaped.
        self.assertEqual(_split_host_port("[::1", default_port=443), ("::1", None))
        self.assertEqual(_split_host_port("[::1:443", default_port=443), ("::1:443", None))
        self.assertEqual(_split_host_port("[2001:db8::1:8443", default_port=443), ("2001:db8::1:8443", None))
        self.assertEqual(_split_host_port("[x:443", default_port=443), ("x:443", None))
        # An unclosed bracket that hides a DNS name is refused outright: the
        # remainder must look like an address literal, or the authority is
        # malformed ("[example.com" must not dial "example.com").
        self.assertEqual(_split_host_port("[example.com", default_port=443), ("", None))

    def test_a_bracketed_hostname_is_malformed(self) -> None:
        # Brackets exist to delimit an IPv6 literal; `[example.com]:443` is a
        # malformed authority, not a hostname in brackets. The host is dropped
        # (""), so the malformed authority is refused by the missing-host 400
        # path rather than dialed under a mangled name.
        for authority in (
            "[example.com]:443",
            "[example.com]",
            "[example.com]:abc",
            "[]:443",
            "[a]:443",
            "[not:ipv6]:443",
            "[v1.]:443",
            "[vG.alpha]:443",
            "[v1.alpha space]:443",
        ):
            with self.subTest(authority=authority):
                self.assertEqual(_split_host_port(authority, default_port=443), ("", None))

    def test_a_stray_bracket_in_an_unbracketed_host_is_malformed(self) -> None:
        # No DNS name carries a bracket: a stray bracket (either one) outside
        # the bracketed form is as malformed as the one it matches.
        for authority in (
            "example.com]:443",
            "example].com",
            "example.com]",
            "1]2:443",
            "]x:443",
            "example.com[:443",
            "example[.com",
            "example.com[",
            "1[2:443",
        ):
            with self.subTest(authority=authority):
                self.assertEqual(_split_host_port(authority, default_port=443), ("", None))

    def test_bracketed_ipv6_literals_still_parse(self) -> None:
        self.assertEqual(_split_host_port("[::1]:443", default_port=443), ("::1", 443))
        # RFC 6874 zone-id form is valid.
        self.assertEqual(_split_host_port("[fe80::1%25eth0]:8443", default_port=443), ("fe80::1%25eth0", 8443))
        # But a bracket inside the bracketed form is still malformed.
        self.assertEqual(_split_host_port("[[]:443", default_port=443), ("", None))

    def test_a_zone_id_scope_is_decoded_for_the_resolver_not_passed_as_uri_text(self) -> None:
        # RFC 6874 spells the zone `%25eth0` in the URI; the resolver wants
        # `%eth0`. The scope must be decoded once at the socket boundary — a
        # literal passed as URI text resolves scope "25eth0", which is wrong.
        self.assertEqual(_decoded_scope_host("fe80::1%25eth0"), "fe80::1%eth0")
        self.assertEqual(_decoded_scope_host("fe80::1"), "fe80::1")
        # A zone delimiter with no zone is a malformed target, not a dial:
        # the decoder refuses it (None) instead of silently unscoping it.
        self.assertIsNone(_decoded_scope_host("fe80::1%25"))
        # A host that is neither a scoped literal nor a plain DNS name (a `%`
        # with no IPv6 shape) is refused the same way: policy and journal must
        # never see one destination while another is dialed.
        self.assertIsNone(_decoded_scope_host("example.com%"))
        self.assertEqual(_decoded_scope_host("example.com"), "example.com")

    def test_a_bracketed_ipvfuture_literal_is_refused_before_dns(self) -> None:
        # RFC 3986 IPvFuture is a future address format this resolver does not
        # support: it fails closed instead of being dialed as a DNS name (both
        # the lowercase and the RFC-permitted uppercase `V`).
        for authority in ("[v1.alpha]:443", "[V1.alpha]:443", "[v1.fe80::a+en1]:443", "[v9.x]:443"):
            with self.subTest(authority=authority):
                self.assertEqual(_split_host_port(authority, default_port=443), ("", None))


class ProxyHarnessTestCase(unittest.TestCase):
    #: `Config.tunnel_idle_sec` of the proxy under test.
    tunnel_idle_sec: float | None = None

    def setUp(self) -> None:
        self.journal_text = io.StringIO()
        self.proxy = EgressProxyServer(
            Config(
                mode="log",
                bind="127.0.0.1",
                port=0,
                connect_timeout_sec=2,
                bots={"agent-a": BotEntry(bot_key="agent-a", project="life")},
                tunnel_idle_sec=self.tunnel_idle_sec,
            ),
            DestinationJournal(self.journal_text, {"agent-a": BotEntry(bot_key="agent-a", project="life")}),
        )
        self.proxy_thread = threading.Thread(target=self.proxy.serve_forever, daemon=True)
        self.proxy_thread.start()

        self.target = ThreadingHTTPServer(("127.0.0.1", 0), _TargetHandler)
        self.target_thread = threading.Thread(target=self.target.serve_forever, daemon=True)
        self.target_thread.start()

        self.addCleanup(self.target.shutdown)
        self.addCleanup(self.proxy.shutdown)

    # -- helpers ----------------------------------------------------------

    @staticmethod
    def _basic(user: str) -> str:
        return "Basic " + base64.b64encode(f"{user}:egress".encode("utf-8")).decode("ascii")

    def _request(self, head: bytes, keep_open: bool = False) -> bytes:
        with socket.create_connection(("127.0.0.1", self.proxy.port), timeout=5) as sock:
            sock.sendall(head)
            sock.settimeout(5)
            chunks: list[bytes] = []
            while True:
                try:
                    chunk = sock.recv(65536)
                except socket.timeout:
                    break
                if not chunk:
                    break
                chunks.append(chunk)
                if not keep_open:
                    # The proxy answers with HTTP/1.0 and closes; one read is
                    # enough, but keep draining until the peer closes.
                    pass
            return b"".join(chunks)

    def _lines(self) -> list[dict]:
        return [json.loads(line) for line in self.journal_text.getvalue().splitlines() if line.strip()]


class PlainHttpTest(ProxyHarnessTestCase):
    def test_absolute_form_request_reaches_the_target_and_is_journalled(self) -> None:
        response = self._request(
            (
                f"GET http://127.0.0.1:{self.target.server_port}/hello HTTP/1.0\r\n"
                f"Host: 127.0.0.1:{self.target.server_port}\r\n"
                f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                "\r\n"
            ).encode("ascii")
        )
        self.assertIn(b"200", response.split(b"\r\n", 1)[0])
        self.assertIn(b"target says hello", response)

        lines = self._lines()
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0]["bot"], "agent-a")
        self.assertEqual(lines[0]["project"], "life")
        self.assertEqual(lines[0]["method"], "GET")
        self.assertEqual(lines[0]["scheme"], "http")
        self.assertEqual(lines[0]["destination"], "127.0.0.1")
        self.assertEqual(lines[0]["port"], self.target.server_port)
        self.assertEqual(lines[0]["result"], "ok")

    def test_a_request_without_a_proxy_user_is_still_served_and_recorded(self) -> None:
        response = self._request(
            f"GET http://127.0.0.1:{self.target.server_port}/hello HTTP/1.0\r\n\r\n".encode("ascii")
        )
        self.assertIn(b"target says hello", response)
        self.assertEqual(self._lines()[0]["bot"], "unknown")
        self.assertEqual(self._lines()[0]["project"], "")

    def _assert_malformed_forward_target_is_400(self, target: str) -> None:
        record = mock.patch.object(self.proxy.journal, "record", wraps=self.proxy.journal.record).start()
        connect = mock.patch("egress_proxy.server.http.client.HTTPConnection").start()
        handle_error = mock.patch.object(self.proxy, "handle_error").start()
        try:
            response = self._request(
                (
                    f"GET {target} HTTP/1.0\r\n"
                    f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                    "\r\n"
                ).encode("ascii")
            )
        finally:
            mock.patch.stopall()
        self.assertIn(b"400", response.split(b"\r\n", 1)[0])
        connect.assert_not_called()
        record.assert_not_called()
        handle_error.assert_not_called()
        self.assertEqual(self._lines(), [])

    def test_an_absolute_form_with_an_empty_hostname_is_400_before_dialing_or_journalling(self) -> None:
        self._assert_malformed_forward_target_is_400("http://:0/healthz")

    def test_an_absolute_form_in_another_scheme_does_not_reach_local_endpoints(self) -> None:
        # `/healthz` and `/refusals` belong to origin-form requests; an
        # absolute URL in a scheme this proxy does not serve is a bad target,
        # not a control-plane call.
        for target in ("https://127.0.0.1/healthz", "ftp://example.com/file", "https://127.0.0.1:/healthz"):
            with self.subTest(target=target):
                self._assert_malformed_forward_target_is_400(target)

    def test_an_absolute_form_with_an_unmatched_bracket_is_400_before_dialing_or_journalling(self) -> None:
        # urlsplit itself raises on the broken IPv6 form; the proxy answers the
        # client bug rather than dying mid-request.
        for target in ("http://[::1/hello", "http://[::1:8123/hello"):
            with self.subTest(target=target):
                self._assert_malformed_forward_target_is_400(target)

    def test_a_bracketed_non_literal_url_host_is_400_before_dialing_or_journalling(self) -> None:
        # The HTTP path checks the bracketed host exactly like CONNECT: a DNS
        # name or an unsupported IPvFuture inside brackets is a bad target,
        # never a DNS lookup under the bracket-stripped name.
        for target in ("http://[example.com]/hello", "http://[v1.alpha]/hello", "http://[V1.alpha]/hello",
                       "http://user@[v1.alpha]/hello", "http://user:pw@[example.com]:8080/hello"):
            with self.subTest(target=target):
                self._assert_malformed_forward_target_is_400(target)

    def test_a_bracket_in_the_query_or_path_is_an_ordinary_character(self) -> None:
        # Brackets belong to the authority alone: a query or a path may carry
        # them (a `tag[]=blue` filter) without becoming a host check.
        captured: dict = {}
        real = __import__("http.client", fromlist=["HTTPConnection"]).HTTPConnection
        target_port = self.target.server_port

        class SpyHTTPConnection(real):
            def __init__(self, host: str, port: int | None = None, timeout: float = 0, **kwargs) -> None:
                captured["host"], captured["path"] = host, kwargs.get("path")
                super().__init__(host, target_port, timeout=timeout, **kwargs)

        for target in (f"http://127.0.0.1:{target_port}/hello?tag[]=blue", f"http://127.0.0.1:{target_port}/[x]/hello"):
            with mock.patch("egress_proxy.server.http.client.HTTPConnection", SpyHTTPConnection):
                with self.subTest(target=target):
                    response = self._request(
                        (
                            f"GET {target} HTTP/1.0\r\n"
                            f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                            "\r\n"
                        ).encode("ascii")
                    )
            self.assertIn(b"200", response.split(b"\r\n", 1)[0])
            self.assertEqual(self._lines()[0]["result"], "ok")
            self.assertEqual(captured["host"], "127.0.0.1")

    def test_an_absolute_form_with_an_explicit_port_0_is_400_before_dialing_or_journalling(self) -> None:
        # Port 0 is no destination; `parts.port or 80` would silently dial :80
        # instead, so the explicit zero must be told apart from a missing port.
        for target in ("http://127.0.0.1:0/hello", "http://[::1]:0/hello"):
            with self.subTest(target=target):
                self._assert_malformed_forward_target_is_400(target)

    def test_an_absolute_form_with_an_unusable_port_is_400_before_dialing_or_journalling(self) -> None:
        # `.port` itself raises for a non-digit or out-of-range port.
        for target in ("http://127.0.0.1:abc/hello", "http://127.0.0.1:70000/hello"):
            with self.subTest(target=target):
                self._assert_malformed_forward_target_is_400(target)

    def test_an_absolute_form_with_an_empty_port_behaves_like_a_missing_one(self) -> None:
        # `host:/path` reads as `.port is None` — the default applies, there is
        # no explicit port to refuse. Redirected to the local target, the
        # request must arrive at port 80.
        captured: dict = {}
        real = __import__("http.client", fromlist=["HTTPConnection"]).HTTPConnection
        target_port = self.target.server_port

        class SpyHTTPConnection(real):
            def __init__(self, host: str, port: int | None = None, timeout: float = 0, **kwargs) -> None:
                captured["host"], captured["port"] = host, port
                super().__init__(host, target_port, timeout=timeout, **kwargs)

        with mock.patch("egress_proxy.server.http.client.HTTPConnection", SpyHTTPConnection):
            response = self._request(
                (
                    "GET http://127.0.0.1:/hello HTTP/1.0\r\n"
                    f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                    "\r\n"
                ).encode("ascii")
            )
        self.assertIn(b"200", response.split(b"\r\n", 1)[0])
        self.assertEqual(captured["port"], 80)
        self.assertEqual(self._lines()[0]["result"], "ok")

    def test_a_scoped_literal_is_decoded_at_the_http_dial_boundary(self) -> None:
        # RFC 6874 spells the zone `%25zone` in the URI; the resolver reads
        # `%zone`. Removing the decoder at the HTTP dial boundary would leave
        # this test green, so the host HTTPConnection receives is asserted.
        captured: dict = {}
        real = __import__("http.client", fromlist=["HTTPConnection"]).HTTPConnection
        target_port = self.target.server_port

        class SpyHTTPConnection(real):
            def __init__(self, host: str, port: int | None = None, timeout: float = 0, **kwargs) -> None:
                captured["host"] = host
                super().__init__("127.0.0.1", target_port, timeout=timeout, **kwargs)

        with mock.patch("egress_proxy.server.http.client.HTTPConnection", SpyHTTPConnection):
            response = self._request(
                (
                    "GET http://[fe80::1%25eth0]/hello HTTP/1.0\r\n"
                    f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                    "\r\n"
                ).encode("ascii")
            )
        self.assertIn(b"200", response.split(b"\r\n", 1)[0])
        self.assertEqual(captured["host"], "fe80::1%eth0")
        self.assertEqual(self._lines()[0]["result"], "ok")

    def test_an_absolute_form_with_an_explicit_port_80_still_works(self) -> None:
        # 80 is the default and therefore the dial the tests can observe:
        # redirect the connection to the local target and check the port the
        # proxy asked for, so nothing depends on a listener on port 80.
        captured: dict = {}
        real = __import__("http.client", fromlist=["HTTPConnection"]).HTTPConnection
        target_port = self.target.server_port

        class SpyHTTPConnection(real):
            def __init__(self, host: str, port: int | None = None, timeout: float = 0, **kwargs) -> None:
                captured["host"], captured["port"] = host, port
                super().__init__(host, target_port, timeout=timeout, **kwargs)

        with mock.patch("egress_proxy.server.http.client.HTTPConnection", SpyHTTPConnection):
            response = self._request(
                (
                    "GET http://127.0.0.1:80/hello HTTP/1.0\r\n"
                    f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                    "\r\n"
                ).encode("ascii")
            )
        self.assertIn(b"200", response.split(b"\r\n", 1)[0])
        self.assertIn(b"target says hello", response)
        self.assertEqual(captured["host"], "127.0.0.1")
        self.assertEqual(captured["port"], 80)
        lines = self._lines()
        self.assertEqual(len(lines), 1)
        self.assertEqual((lines[0]["port"], lines[0]["result"]), (80, "ok"))


class ConnectTest(ProxyHarnessTestCase):
    def test_connect_opens_a_tunnel_and_records_the_destination(self) -> None:
        with socket.create_connection(("127.0.0.1", self.proxy.port), timeout=5) as sock:
            sock.sendall(
                (
                    f"CONNECT 127.0.0.1:{self.target.server_port} HTTP/1.0\r\n"
                    f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                    "\r\n"
                ).encode("ascii")
            )
            head = sock.recv(4096)
            self.assertIn(b"200", head.split(b"\r\n", 1)[0])

            # Speak HTTP to the target through the tunnel.
            request = f"GET /hello HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n".encode("ascii")
            sock.sendall(request)
            sock.settimeout(5)
            payload = b""
            while b"target says hello" not in payload:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                payload += chunk
            self.assertIn(b"target says hello", payload)

        lines = self._lines()
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0]["method"], "CONNECT")
        self.assertEqual(lines[0]["scheme"], "https")
        self.assertEqual(lines[0]["port"], self.target.server_port)
        self.assertEqual(lines[0]["result"], "ok")

    def test_an_unreachable_destination_is_recorded_and_answered_with_502(self) -> None:
        # A port nothing listens on: closed socket on loopback.
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            dead_port = probe.getsockname()[1]

        response = self._request(f"CONNECT 127.0.0.1:{dead_port} HTTP/1.0\r\n\r\n".encode("ascii"))
        self.assertIn(b"502", response.split(b"\r\n", 1)[0])
        lines = self._lines()
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0]["bot"], "unknown")
        self.assertTrue(lines[0]["result"].startswith("error:"), lines[0]["result"])

    def test_a_malformed_explicit_port_is_refused_before_dialing_or_journalling(self) -> None:
        for authority in (
            "example.com:abc",
            "example.com:0",
            "example.com:70000",
            "example.com:+443",
            "example.com:4_43",
            "[::1]junk:443",
            # Past CPython's int-conversion limit: int() itself raises here, so
            # the port bound must answer before the conversion is attempted.
            "example.com:" + "9" * 4301,
        ):
            with self.subTest(authority=authority):
                with mock.patch("egress_proxy.server._connect_with_cloudflare_ipv4_fallback") as connect:
                    acquire = mock.patch.object(
                        self.proxy.tunnel_cap, "acquire", wraps=self.proxy.tunnel_cap.acquire
                    ).start()
                    try:
                        response = self._request(
                            (
                                f"CONNECT {authority} HTTP/1.0\r\n"
                                f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                                "\r\n"
                            ).encode("ascii")
                        )
                    finally:
                        mock.patch.stopall()

                self.assertIn(b"400", response.split(b"\r\n", 1)[0])
                connect.assert_not_called()
                acquire.assert_not_called()
                self.assertEqual(self._lines(), [])

    def test_a_connect_authority_carrying_a_path_query_or_fragment_is_refused_before_dialing_or_journalling(self) -> None:
        # A CONNECT authority is a host[:port] and nothing else: the delimiters
        # of a URL beyond it make the target malformed — and its query (tokens!)
        # must never reach the journal verbatim under a mangled host.
        for authority in ("example.com/path", "example.com/path?token=value", "example.com#frag", "example.com?x=1",
                          "[fe80::1%25eth0]/path?x=1", "[::1]?x=1", "[fe80::1%25]#frag",
                          # The delimiter INSIDE the bracketed form: Python's
                          # IPv6 parser accepts ? and # in a scope, so the
                          # early check is what catches these.
                          "[fe80::1%25eth0?x=1]:443", "[fe80::1%25eth0#frag]:443"):
            with self.subTest(authority=authority):
                with mock.patch("egress_proxy.server._connect_with_cloudflare_ipv4_fallback") as connect:
                    record = mock.patch.object(self.proxy.journal, "record", wraps=self.proxy.journal.record).start()
                    acquire = mock.patch.object(
                        self.proxy.tunnel_cap, "acquire", wraps=self.proxy.tunnel_cap.acquire
                    ).start()
                    try:
                        response = self._request(
                            (
                                f"CONNECT {authority} HTTP/1.0\r\n"
                                f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                                "\r\n"
                            ).encode("ascii")
                        )
                    finally:
                        mock.patch.stopall()

                self.assertIn(b"400", response.split(b"\r\n", 1)[0])
                connect.assert_not_called()
                acquire.assert_not_called()
                record.assert_not_called()
                self.assertEqual(self._lines(), [])

    def test_an_unclosed_bracket_authority_is_refused_before_dialing_or_journalling(self) -> None:
        # `[::1` never closes the bracket: the port is `None`, so the same
        # guarantees as a malformed explicit port apply — 400, no dial, no cap,
        # no journal line. Regression: this must not depend on the length or the
        # shape of what follows the bracket.
        for authority in ("[::1", "[::1:443", "[2001:db8::1:8443"):
            with self.subTest(authority=authority):
                with mock.patch("egress_proxy.server._connect_with_cloudflare_ipv4_fallback") as connect:
                    acquire = mock.patch.object(
                        self.proxy.tunnel_cap, "acquire", wraps=self.proxy.tunnel_cap.acquire
                    ).start()
                    try:
                        response = self._request(
                            (
                                f"CONNECT {authority} HTTP/1.0\r\n"
                                f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                                "\r\n"
                            ).encode("ascii")
                        )
                    finally:
                        mock.patch.stopall()

                self.assertIn(b"400", response.split(b"\r\n", 1)[0])
                connect.assert_not_called()
                acquire.assert_not_called()
                self.assertEqual(self._lines(), [])

    def test_a_bracketed_hostname_is_refused_before_dialing_or_journalling(self) -> None:
        # `[example.com]:443` is a malformed authority — brackets delimit IPv6
        # literals, not hostnames — and so is a stray `]` outside the bracketed
        # form. Both get the same guarantees as a malformed explicit port: 400,
        # no dial, no cap, no journal line.
        for authority in (
            "[example.com]:443",
            "[example.com]",
            "[example.com]:abc",
            "example.com]:443",
            "example].com",
        ):
            with self.subTest(authority=authority):
                with mock.patch("egress_proxy.server._connect_with_cloudflare_ipv4_fallback") as connect:
                    acquire = mock.patch.object(
                        self.proxy.tunnel_cap, "acquire", wraps=self.proxy.tunnel_cap.acquire
                    ).start()
                    try:
                        response = self._request(
                            (
                                f"CONNECT {authority} HTTP/1.0\r\n"
                                f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                                "\r\n"
                            ).encode("ascii")
                        )
                    finally:
                        mock.patch.stopall()

                self.assertIn(b"400", response.split(b"\r\n", 1)[0])
                connect.assert_not_called()
                acquire.assert_not_called()
                self.assertEqual(self._lines(), [])

    def test_a_bracketed_ipv6_authority_is_accepted_and_dialed_as_ipv6(self) -> None:
        # The host validation must not eat the legitimate form: a bracketed
        # IPv6 literal still reaches the dialer with its brackets stripped.
        upstream = mock.Mock(spec=_Socket)
        upstream.recv.return_value = b""
        with mock.patch(
            "egress_proxy.server._connect_with_cloudflare_ipv4_fallback", return_value=upstream
        ) as connect:
            with socket.create_connection(("127.0.0.1", self.proxy.port), timeout=5) as sock:
                sock.sendall(
                    (
                        f"CONNECT [2001:db8::1]:{self.target.server_port} HTTP/1.0\r\n"
                        f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                        "\r\n"
                    ).encode("ascii")
                )
                head = sock.recv(4096)
        self.assertIn(b"200", head.split(b"\r\n", 1)[0])
        connect.assert_called_once()
        args, _kwargs = connect.call_args
        self.assertEqual((args[0], args[1]), ("2001:db8::1", self.target.server_port))
        lines = self._lines()
        self.assertEqual(len(lines), 1)
        self.assertEqual((lines[0]["method"], lines[0]["result"]), ("CONNECT", "ok"))

    def test_a_failing_journal_and_a_failing_close_still_release_the_cap(self) -> None:
        # The upstream close failing (close #1) must not mask the journal error
        # (journal #2) and must not skip the release. The proxy under test has
        # a real cap, so the test proves the slot actually went one -> zero.
        released = threading.Event()
        upstream = mock.Mock(spec=_Socket)
        upstream.close.side_effect = OSError("close failed")
        real_release = self.proxy.tunnel_cap.release
        self.proxy.tunnel_cap._max = 1

        def release_and_signal(bot: str) -> None:
            real_release(bot)
            released.set()

        with (
            mock.patch("egress_proxy.server._connect_with_cloudflare_ipv4_fallback", return_value=upstream),
            mock.patch.object(self.proxy.journal, "record", side_effect=RuntimeError("journal failed")),
            mock.patch.object(self.proxy.tunnel_cap, "release", side_effect=release_and_signal),
            contextlib.redirect_stderr(io.StringIO()) as stderr,
        ):
            response = self._request(
                (
                    f"CONNECT 127.0.0.1:{self.target.server_port} HTTP/1.0\r\n"
                    f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                    "\r\n"
                ).encode("ascii")
            )

        self.assertTrue(released.wait(3), "the tunnel cap was never released")
        self.assertIn("RuntimeError: journal failed", stderr.getvalue())
        # With the cap of one slot: acquire counted the CONNECT, release must
        # have returned the count to zero — the slot is free again.
        self.assertEqual(self.proxy.tunnel_cap.snapshot(), {})
        self.assertEqual(response, b"")


class _RawTarget:
    """A TCP server on localhost for what travels through a tunnel.

    `serve(target, conn)` runs on its own thread for every connection.
    `closed` is set when that connection ends: for a tunnel, the proxy let go of
    its side. `received` counts the bytes `_hold` read.
    """

    def __init__(self, serve) -> None:
        self._serve = serve
        self.received = 0
        self.closed = threading.Event()
        self._listener = socket.create_server(("127.0.0.1", 0))
        self.port = self._listener.getsockname()[1]
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self) -> None:
        while True:
            try:
                conn, _ = self._listener.accept()
            except OSError:
                return
            threading.Thread(target=self._run, args=(conn,), daemon=True).start()

    def _run(self, conn: socket.socket) -> None:
        with conn:
            try:
                self._serve(self, conn)
            except OSError:
                pass
            finally:
                self.closed.set()

    def stop(self) -> None:
        try:
            self._listener.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self._listener.close()


def _hold(target: _RawTarget, conn: socket.socket) -> None:
    """Read and count until the peer closes; never answer."""
    while True:
        data = conn.recv(4096)
        if not data:
            return
        target.received += len(data)


def _echo(target: _RawTarget, conn: socket.socket) -> None:
    while True:
        data = conn.recv(4096)
        if not data:
            return
        conn.sendall(data)


def _stream_when_asked(chunks: int, interval: float):
    """After the first bytes from the client, send `chunks` kilobytes, `interval` apart."""

    def serve(target: _RawTarget, conn: socket.socket) -> None:
        conn.recv(4096)
        for _ in range(chunks):
            conn.sendall(b"x" * 1024)
            time.sleep(interval)
        _hold(target, conn)

    return serve


class TunnelHarnessTestCase(ProxyHarnessTestCase):
    """A CONNECT tunnel to a raw TCP target; what ends it, and how, is observed.

    `tunnel_done` is set when the proxy has finished with a tunnel (both pump
    threads joined, sockets closed); `errors` collects whatever a thread of the
    proxy raised instead of ending quietly.
    """

    def setUp(self) -> None:
        super().setUp()
        self.errors: list[str] = []
        self.tunnel_done = threading.Event()

        def record_handler_error(request, client_address) -> None:
            self.errors.append("handler: " + traceback.format_exc())

        self.proxy.handle_error = record_handler_error

        previous_hook = threading.excepthook
        threading.excepthook = lambda args: self.errors.append(
            f"thread {getattr(args.thread, 'name', '?')}: {args.exc_type.__name__}: {args.exc_value}"
        )
        self.addCleanup(setattr, threading, "excepthook", previous_hook)

        original_run = _Tunnel.run

        def run_and_report(tunnel: _Tunnel) -> None:
            try:
                original_run(tunnel)
            finally:
                self.tunnel_done.set()

        patcher = mock.patch.object(_Tunnel, "run", run_and_report)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _target(self, serve) -> _RawTarget:
        target = _RawTarget(serve)
        self.addCleanup(target.stop)
        return target

    def _open_tunnel(self, target: _RawTarget) -> socket.socket:
        sock = socket.create_connection(("127.0.0.1", self.proxy.port), timeout=5)
        self.addCleanup(sock.close)
        sock.sendall(
            (
                f"CONNECT 127.0.0.1:{target.port} HTTP/1.0\r\n"
                f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                "\r\n"
            ).encode("ascii")
        )
        head = b""
        while b"\r\n\r\n" not in head:
            part = sock.recv(4096)
            self.assertTrue(part, "the proxy closed before answering CONNECT")
            head += part
        self.assertIn(b"200", head.split(b"\r\n", 1)[0])
        return sock

    @staticmethod
    def _wait_closed(sock: socket.socket, limit: float) -> float:
        """Seconds until the proxy closes `sock` (reading it); fails if it does not within `limit`."""
        started = time.monotonic()
        while time.monotonic() - started < limit:
            sock.settimeout(limit - (time.monotonic() - started))
            try:
                data = sock.recv(4096)
            except socket.timeout:
                break
            except ConnectionResetError:
                return time.monotonic() - started
            if not data:
                return time.monotonic() - started
        raise AssertionError(f"the tunnel was still open after {limit} s")

    def _assert_tunnel_released_cleanly(self) -> None:
        self.assertTrue(self.tunnel_done.wait(3), "the proxy did not finish with the tunnel")
        self.assertEqual(self.errors, [])


class TunnelIdleTest(TunnelHarnessTestCase):
    """`tunnel_idle_sec`: a tunnel with no byte in either direction is closed."""

    tunnel_idle_sec = 1

    def test_an_idle_tunnel_is_closed_after_the_timeout_and_frees_its_threads(self) -> None:
        target = self._target(_hold)
        sock = self._open_tunnel(target)

        elapsed = self._wait_closed(sock, limit=4)

        self.assertGreaterEqual(elapsed, 0.8, "closed before the idle timeout")
        self.assertTrue(target.closed.wait(2), "the upstream side was left open")
        self._assert_tunnel_released_cleanly()
        # The journal still has the one CONNECT line and nothing about the close.
        lines = self._lines()
        self.assertEqual(len(lines), 1)
        self.assertEqual((lines[0]["method"], lines[0]["result"]), ("CONNECT", "ok"))

    def test_a_trickle_in_both_directions_keeps_the_tunnel_open_until_it_stops(self) -> None:
        target = self._target(_echo)
        sock = self._open_tunnel(target)
        sock.settimeout(2)

        # 2.4 s of traffic, well over the 1 s limit, never silent for 0.3 s.
        for number in range(8):
            sock.sendall(b"x")
            self.assertEqual(sock.recv(16), b"x", f"closed during the trickle, at byte {number}")
            time.sleep(0.3)
        self.assertFalse(target.closed.is_set())

        elapsed = self._wait_closed(sock, limit=4)
        self.assertGreaterEqual(elapsed, 0.5, "the silence was not counted from the last byte")
        self._assert_tunnel_released_cleanly()

    def test_a_download_the_client_never_answers_is_not_idle(self) -> None:
        target = self._target(_stream_when_asked(chunks=8, interval=0.3))
        sock = self._open_tunnel(target)
        sock.settimeout(2)
        sock.sendall(b"go")

        received = 0
        while received < 8 * 1024:
            data = sock.recv(65536)
            self.assertTrue(data, f"closed during the download, after {received} bytes")
            received += len(data)
        self.assertFalse(target.closed.is_set())

        self._wait_closed(sock, limit=4)
        self._assert_tunnel_released_cleanly()

    def test_an_upload_nothing_answers_is_not_idle(self) -> None:
        target = self._target(_hold)
        sock = self._open_tunnel(target)

        for _ in range(8):
            sock.sendall(b"x" * 1024)
            time.sleep(0.3)
        deadline = time.monotonic() + 2
        while target.received < 8 * 1024 and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertEqual(target.received, 8 * 1024)
        self.assertFalse(target.closed.is_set())

        self.assertTrue(target.closed.wait(4), "the tunnel stayed open after the upload stopped")
        self._assert_tunnel_released_cleanly()


class TunnelWithoutIdleLimitTest(TunnelHarnessTestCase):
    """The default: nothing but the two ends closes a tunnel."""

    def test_no_limit_is_configured_by_default(self) -> None:
        self.assertIsNone(self.proxy.config.tunnel_idle_sec)

    def test_an_idle_tunnel_stays_open_far_past_the_limit_the_other_tests_use(self) -> None:
        target = self._target(_echo)
        sock = self._open_tunnel(target)
        sock.settimeout(2)

        time.sleep(2.5)  # the idle tests close a silent tunnel after 1 s

        sock.sendall(b"still here")
        self.assertEqual(sock.recv(64), b"still here")
        self.assertFalse(target.closed.is_set())
        self.assertFalse(self.tunnel_done.is_set())
        sock.shutdown(socket.SHUT_WR)
        self.assertEqual(sock.recv(64), b"")
        self._assert_tunnel_released_cleanly()


class TunnelSendTest(unittest.TestCase):
    """The idle clock counts bytes moved, so a reader that takes a little now and then is not idle."""

    def setUp(self) -> None:
        self.sink, self.reader = socket.socketpair()
        self.other, self.other_peer = socket.socketpair()
        for sock in (self.sink, self.reader, self.other, self.other_peer):
            self.addCleanup(sock.close)
        # Tiny buffers, so that the chunk below cannot be absorbed in one go.
        self.sink.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
        self.reader.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
        self.tunnel = _Tunnel(self.sink, self.other, idle_sec=1)

    def _send(self, chunk: bytes, limit: float = 8) -> tuple[bool, float]:
        """`_Tunnel._send` on its own thread, so a send that never ends fails the test instead of hanging it."""
        outcome: dict[str, float | bool] = {}

        def work() -> None:
            started = time.monotonic()
            outcome["whole"] = self.tunnel._send(self.sink, chunk)
            outcome["seconds"] = time.monotonic() - started

        thread = threading.Thread(target=work, daemon=True)
        thread.start()
        thread.join(limit)
        self.assertFalse(thread.is_alive(), "the send did not end")
        return bool(outcome["whole"]), float(outcome["seconds"])

    def test_a_slow_reader_that_keeps_taking_bytes_does_not_time_the_chunk_out(self) -> None:
        stop = threading.Event()
        self.reader.settimeout(0.3)

        def read_slowly() -> None:
            while not stop.is_set():
                time.sleep(0.2)
                try:
                    self.reader.recv(2048)
                except OSError:
                    pass

        thread = threading.Thread(target=read_slowly, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(stop.set)

        whole, seconds = self._send(b"x" * 40000)

        self.assertTrue(whole)
        self.assertGreater(seconds, 2.0, "the chunk was absorbed at once; the test proves nothing")

    def test_a_reader_that_takes_nothing_ends_the_send_once_idle(self) -> None:
        whole, seconds = self._send(b"x" * 1_000_000)

        self.assertFalse(whole)
        self.assertGreaterEqual(seconds, 0.8)

    def test_a_non_positive_limit_is_refused(self) -> None:
        for bad in (0, -1, 0.0):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    _Tunnel(self.sink, self.other, idle_sec=bad)


class HealthTest(ProxyHarnessTestCase):
    def test_the_proxy_itself_is_a_health_probe_and_not_a_destination(self) -> None:
        response = self._request(b"GET /healthz HTTP/1.0\r\n\r\n")
        self.assertIn(b"200", response.split(b"\r\n", 1)[0])
        body = json.loads(response.split(b"\r\n\r\n", 1)[1])
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["mode"], "log")
        self.assertEqual(body["destinations"], 0)
        self.assertEqual(self._lines(), [])

    def test_any_other_local_path_is_404(self) -> None:
        response = self._request(b"GET /nothing-here HTTP/1.0\r\n\r\n")
        self.assertIn(b"404", response.split(b"\r\n", 1)[0])
        self.assertEqual(self._lines(), [])


class EnforceTest(unittest.TestCase):
    """myrmidon(EGRESS-B): the same proxy, now with a decision."""

    def setUp(self) -> None:
        from egress_proxy.policy import BotPolicy, Destination, EgressPolicy, ProjectPolicy

        self.journal_text = io.StringIO()
        self.target = ThreadingHTTPServer(("127.0.0.1", 0), _TargetHandler)
        threading.Thread(target=self.target.serve_forever, daemon=True).start()
        self.addCleanup(self.target.shutdown)

        self.policy = EgressPolicy(
            bots={
                "agent-a": BotPolicy(project="example-project", allow=(Destination("127.0.0.1", 9999),)),
                "agent-b": BotPolicy(project="other-project"),
            },
            projects={
                "example-project": ProjectPolicy(mode="block", allow=(Destination("127.0.0.1", self.target.server_port),)),
                "other-project": ProjectPolicy(mode="log"),
            },
        )
        self.proxy = EgressProxyServer(
            Config(
                mode="enforce",
                bind="127.0.0.1",
                port=0,
                connect_timeout_sec=2,
                bots={"agent-a": BotEntry(bot_key="agent-a", project="from-the-file")},
            ),
            DestinationJournal(self.journal_text, {}),
            policy=self.policy,
        )
        threading.Thread(target=self.proxy.serve_forever, daemon=True).start()
        self.addCleanup(self.proxy.shutdown)

    @staticmethod
    def _basic(user: str) -> str:
        return "Basic " + base64.b64encode(f"{user}:egress".encode("utf-8")).decode("ascii")

    def _request(self, head: bytes) -> bytes:
        with socket.create_connection(("127.0.0.1", self.proxy.port), timeout=5) as sock:
            sock.sendall(head)
            sock.settimeout(5)
            chunks: list[bytes] = []
            while True:
                try:
                    chunk = sock.recv(65536)
                except socket.timeout:
                    break
                if not chunk:
                    break
                chunks.append(chunk)
            return b"".join(chunks)

    def _lines(self) -> list[dict]:
        return [json.loads(line) for line in self.journal_text.getvalue().splitlines() if line.strip()]

    def test_an_allowed_destination_still_goes_through(self) -> None:
        response = self._request(
            (
                f"GET http://127.0.0.1:{self.target.server_port}/hello HTTP/1.0\r\n"
                f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                "\r\n"
            ).encode("ascii")
        )
        self.assertIn(b"200", response.split(b"\r\n", 1)[0])
        self.assertEqual(self._lines()[0]["result"], "ok")
        self.assertEqual(self._lines()[0]["project"], "example-project")

    def test_a_destination_on_no_list_is_refused_and_recorded(self) -> None:
        response = self._request(
            (
                f"CONNECT 127.0.0.1:{self.target.server_port + 1} HTTP/1.0\r\n"
                f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                "\r\n"
            ).encode("ascii")
        )
        self.assertIn(b"403", response.split(b"\r\n", 1)[0])
        lines = self._lines()
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0]["result"], "blocked")
        self.assertEqual(lines[0]["project"], "example-project")

    def test_the_bot_s_own_list_is_added_to_its_project_s(self) -> None:
        response = self._request(
            (
                f"GET http://127.0.0.1:9999/hello HTTP/1.0\r\n"
                f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                "\r\n"
            ).encode("ascii")
        )
        # Nothing listens on 9999: the point is that the policy let it through,
        # so the answer is the upstream 502, not the policy's 403.
        self.assertIn(b"502", response.split(b"\r\n", 1)[0])

    def test_a_project_in_log_mode_is_only_recorded(self) -> None:
        response = self._request(
            (
                f"CONNECT 127.0.0.1:{self.target.server_port} HTTP/1.0\r\n"
                f"Proxy-Authorization: {self._basic('agent-b')}\r\n"
                "\r\n"
            ).encode("ascii")
        )
        self.assertIn(b"200", response.split(b"\r\n", 1)[0])
        self.assertEqual(self._lines()[0]["project"], "other-project")
        self.assertEqual(self._lines()[0]["result"], "ok")

    def test_the_refusal_feed_lists_what_was_refused(self) -> None:
        self._request(
            (
                f"CONNECT 127.0.0.1:{self.target.server_port + 1} HTTP/1.0\r\n"
                f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                "\r\n"
            ).encode("ascii")
        )
        response = self._request(b"GET /refusals HTTP/1.0\r\n\r\n")
        self.assertIn(b"200", response.split(b"\r\n", 1)[0])
        body = json.loads(response.split(b"\r\n\r\n", 1)[1])
        self.assertEqual(len(body["refusals"]), 1)
        self.assertEqual(body["refusals"][0]["result"], "blocked")
        self.assertEqual(body["refusals"][0]["destination"], "127.0.0.1")

    def test_log_mode_is_the_rollback_switch(self) -> None:
        # The same document, but the service is in `log`: nothing may be refused
        # even though the project's policy says `block`.
        log_proxy = EgressProxyServer(
            Config(mode="log", bind="127.0.0.1", port=0, connect_timeout_sec=2),
            DestinationJournal(io.StringIO(), {}),
            policy=self.policy,
        )
        threading.Thread(target=log_proxy.serve_forever, daemon=True).start()
        self.addCleanup(log_proxy.shutdown)
        with socket.create_connection(("127.0.0.1", log_proxy.port), timeout=5) as sock:
            sock.sendall(
                (
                    f"CONNECT 127.0.0.1:{self.target.server_port + 1} HTTP/1.0\r\n"
                    f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                    "\r\n"
                ).encode("ascii")
            )
            head = sock.recv(4096)
        # 502 (nothing there) is the upstream answer; a 403 would mean the policy
        # was enforced in a mode that must only record.
        self.assertIn(b"502", head.split(b"\r\n", 1)[0])


class TunnelCapTest(unittest.TestCase):
    """myrmidon(OPE-10718): per-client concurrent CONNECT tunnel cap.

    A browser inside a bot container can open enough idle HTTPS tunnels to
    starve the proxy's thread budget. The cap turns that into a clear 429
    error instead of a stuck flow. Reserved destinations (e.g.
    api.telegram.org:443) always get a tunnel so the bot's sendChatAction
    keeps working even when the browser holds every proxy slot.
    """

    def setUp(self) -> None:
        self.journal_text = io.StringIO()
        self.target = ThreadingHTTPServer(("127.0.0.1", 0), _TargetHandler)
        threading.Thread(target=self.target.serve_forever, daemon=True).start()
        self.addCleanup(self.target.shutdown)

    @staticmethod
    def _basic(user: str) -> str:
        return "Basic " + base64.b64encode(f"{user}:egress".encode("utf-8")).decode("ascii")

    def _make_proxy(self, max_tunnels: int, reserve: tuple[str, ...] = ()) -> EgressProxyServer:
        proxy = EgressProxyServer(
            Config(
                mode="log",
                bind="127.0.0.1",
                port=0,
                connect_timeout_sec=2,
                max_tunnels_per_client=max_tunnels,
                tunnel_reserve_destinations=reserve,
            ),
            DestinationJournal(self.journal_text, {}),
        )
        threading.Thread(target=proxy.serve_forever, daemon=True).start()
        self.addCleanup(proxy.shutdown)
        return proxy

    def _open_tunnel(self, proxy: EgressProxyServer, user: str, host: str, port: int) -> socket.socket:
        sock = socket.create_connection(("127.0.0.1", proxy.port), timeout=5)
        sock.sendall(
            (
                f"CONNECT {host}:{port} HTTP/1.0\r\n"
                f"Proxy-Authorization: {self._basic(user)}\r\n"
                "\r\n"
            ).encode("ascii")
        )
        head = b""
        while b"\r\n\r\n" not in head:
            part = sock.recv(4096)
            self.assertTrue(part, "the proxy closed before answering CONNECT")
            head += part
        return sock

    def _lines(self) -> list[dict]:
        return [json.loads(line) for line in self.journal_text.getvalue().splitlines() if line.strip()]

    def test_a_client_under_the_cap_opens_tunnels_normally(self) -> None:
        proxy = self._make_proxy(max_tunnels=2)
        sock = self._open_tunnel(proxy, "agent-a", "127.0.0.1", self.target.server_port)
        try:
            self.assertEqual(self._lines()[0]["result"], "ok")
        finally:
            sock.close()

    def test_a_client_at_the_cap_gets_429_and_the_journal_records_the_cap(self) -> None:
        proxy = self._make_proxy(max_tunnels=1)
        sock1 = self._open_tunnel(proxy, "agent-a", "127.0.0.1", self.target.server_port)
        try:
            # The second tunnel from the same client must be refused with 429.
            sock2 = socket.create_connection(("127.0.0.1", proxy.port), timeout=5)
            sock2.sendall(
                (
                    f"CONNECT 127.0.0.1:{self.target.server_port} HTTP/1.0\r\n"
                    f"Proxy-Authorization: {self._basic('agent-a')}\r\n"
                    "\r\n"
                ).encode("ascii")
            )
            head = b""
            while b"\r\n\r\n" not in head:
                part = sock2.recv(4096)
                self.assertTrue(part, "the proxy closed before answering CONNECT")
                head += part
            sock2.close()
            self.assertIn(b"429", head.split(b"\r\n", 1)[0])

            lines = self._lines()
            self.assertEqual(len(lines), 2)
            self.assertEqual(lines[0]["result"], "ok")
            self.assertEqual(lines[1]["result"], "error:tunnel_cap")
        finally:
            sock1.close()

    def test_a_different_client_is_not_affected_by_another_client_s_cap(self) -> None:
        proxy = self._make_proxy(max_tunnels=1)
        sock1 = self._open_tunnel(proxy, "agent-a", "127.0.0.1", self.target.server_port)
        try:
            sock2 = self._open_tunnel(proxy, "agent-b", "127.0.0.1", self.target.server_port)
            sock2.close()
            lines = self._lines()
            self.assertEqual(len(lines), 2)
            self.assertEqual(lines[0]["result"], "ok")
            self.assertEqual(lines[1]["result"], "ok")
        finally:
            sock1.close()

    def test_a_reserved_destination_opens_a_tunnel_even_at_the_cap(self) -> None:
        # Use a reserved destination that maps to the local target, so the
        # tunnel opens successfully and we can prove the cap was bypassed.
        reserve_host = "127.0.0.1"
        reserve_port = self.target.server_port
        proxy = self._make_proxy(max_tunnels=1, reserve=(f"{reserve_host}:{reserve_port}",))
        sock1 = self._open_tunnel(proxy, "agent-a", "127.0.0.1", self.target.server_port)
        try:
            # The reserved destination is the local target; the cap must let
            # the CONNECT through and the tunnel must work.
            sock2 = self._open_tunnel(proxy, "agent-a", reserve_host, reserve_port)
            try:
                # Speak HTTP through the tunnel to prove it is live.
                sock2.sendall(b"GET /hello HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
                sock2.settimeout(5)
                payload = b""
                while b"target says hello" not in payload:
                    chunk = sock2.recv(65536)
                    if not chunk:
                        break
                    payload += chunk
                self.assertIn(b"target says hello", payload)
            finally:
                sock2.close()
            lines = self._lines()
            self.assertEqual(len(lines), 2)
            self.assertEqual(lines[0]["result"], "ok")
            self.assertEqual(lines[1]["result"], "ok")
        finally:
            sock1.close()

    def test_releasing_a_tunnel_frees_the_slot(self) -> None:
        proxy = self._make_proxy(max_tunnels=1)
        sock1 = self._open_tunnel(proxy, "agent-a", "127.0.0.1", self.target.server_port)
        sock1.close()
        # Give the proxy a moment to notice the close and release the slot.
        time.sleep(0.2)
        sock2 = self._open_tunnel(proxy, "agent-a", "127.0.0.1", self.target.server_port)
        try:
            lines = self._lines()
            self.assertEqual(len(lines), 2)
            self.assertEqual(lines[0]["result"], "ok")
            self.assertEqual(lines[1]["result"], "ok")
        finally:
            sock2.close()

    def test_zero_cap_means_unlimited(self) -> None:
        proxy = self._make_proxy(max_tunnels=0)
        socks = []
        try:
            for _ in range(5):
                socks.append(self._open_tunnel(proxy, "agent-a", "127.0.0.1", self.target.server_port))
            lines = self._lines()
            self.assertEqual(len(lines), 5)
            for line in lines:
                self.assertEqual(line["result"], "ok")
        finally:
            for sock in socks:
                sock.close()

    def test_the_health_endpoint_reports_the_cap_and_open_tunnels(self) -> None:
        proxy = self._make_proxy(max_tunnels=2)
        sock = self._open_tunnel(proxy, "agent-a", "127.0.0.1", self.target.server_port)
        try:
            with socket.create_connection(("127.0.0.1", proxy.port), timeout=5) as sock2:
                sock2.sendall(b"GET /healthz HTTP/1.0\r\n\r\n")
                response = b""
                while True:
                    part = sock2.recv(4096)
                    if not part:
                        break
                    response += part
            body = json.loads(response.split(b"\r\n\r\n", 1)[1])
            self.assertEqual(body["max_tunnels_per_client"], 2)
            self.assertEqual(body["open_tunnels"], {"agent-a": 1})
        finally:
            sock.close()


if __name__ == "__main__":
    unittest.main()