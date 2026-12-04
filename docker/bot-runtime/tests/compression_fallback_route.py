#!/usr/bin/env python3
"""OPE-15732: exercise compression against real SDKs with an offline HTTP transport."""

import copy
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

AUX_HOST = "aux.invalid"
MAIN_HOST = "main.invalid"
AUX_MODEL = "nous-beam-free"
MAIN_MODEL = "gpt-6.1-terra"
SUMMARY = "Recovered checkpoint from the summarizer."


class CompressionFallback(unittest.TestCase):
    def run_case(self, *, override=None, aux_provider="auto", aux_status=403, main_status=200,
                 main_model=MAIN_MODEL, same_route=False, main_chat=False):
        import anthropic
        import httpx
        from agent import anthropic_adapter, auxiliary_client as aux, context_compressor as cc

        aux_code = "key_model_access_denied"
        main_code = "main_route_rejected: stream not supported" if main_status == 400 else "main_route_rejected"
        trace = []
        routes = []
        options = dict(provider=aux_provider, model=AUX_MODEL, base_url=f"https://{AUX_HOST}/v1",
                       api_key="fixture-aux", api_mode="chat_completions", extra_body={"aux_only": True})
        main_host = AUX_HOST if same_route else MAIN_HOST
        main_provider = "custom:main-pool"
        main_mode = "chat_completions" if same_route or main_chat else "anthropic_messages"
        main_path = "/v1" if main_mode == "chat_completions" else "/anthropic"
        main_base = f"https://{main_host}{main_path}"
        messages = [{"role": role, "content": f"Synthetic turn {i}: " + "sample " * 300}
                    for i in range(24) for role in ("user", "assistant")]
        original = copy.deepcopy(messages)

        def respond(request):
            host = request.url.host
            payload = json.loads(request.content)
            if host == AUX_HOST:
                self.assertTrue(request.headers.get("authorization") == "Bearer fixture-aux",
                                "auxiliary credential not used on auxiliary route")
                self.assertIs(payload.get("aux_only"), True)
                mode, status, code = "chat_completions", aux_status, aux_code
            else:
                self.assertEqual(host, MAIN_HOST)
                mode, status, code = main_mode, main_status, main_code
                if mode == "anthropic_messages":
                    self.assertTrue(request.headers.get("x-api-key") == "fixture-main",
                                    "main credential not used on Messages route")
                    self.assertNotIn("authorization", request.headers.keys())
                else:
                    self.assertTrue(request.headers.get("authorization") == "Bearer fixture-main",
                                    "main credential not used on chat route")
                self.assertNotIn("aux_only", payload.keys())
            self.assertEqual(request.url.path, "/anthropic/v1/messages" if mode == "anthropic_messages"
                             else "/v1/chat/completions")
            trace.append((payload["model"], host, mode, status))
            if status != 200:
                headers = {"location": f"https://{MAIN_HOST}/redirected"} if status == 307 else {}
                return httpx.Response(status, headers=headers,
                                      json={"error": {"message": code, "code": code.split(':')[0]}})
            if mode == "chat_completions":
                self.assertTrue(payload.get("stream"))
                chunk = {"id": "aux", "object": "chat.completion.chunk", "created": 0,
                         "model": payload["model"], "choices": [
                             {"index": 0, "finish_reason": "stop", "delta": {"content": SUMMARY}}
                         ]}
                return httpx.Response(200, headers={"content-type": "text/event-stream"},
                                      text=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n")
            message = dict(id="main", type="message", role="assistant", model=payload["model"],
                           content=[], stop_reason=None, usage={"input_tokens": 9, "output_tokens": 0})
            events = [
                dict(type="message_start", message=message),
                dict(type="content_block_start", index=0, content_block={"type": "text", "text": SUMMARY}),
                dict(type="content_block_stop", index=0),
                dict(type="message_delta", delta={"stop_reason": "end_turn"}, usage={"output_tokens": 9}),
                dict(type="message_stop"),
            ]
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, text="".join(
                f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events))

        record_route = aux._record_route_info

        def record(route, provider, model):
            record_route(route, provider, model)
            if route is not None:
                routes.append((route.get("provider"), route.get("model"), route.get("source")))

        with (
            httpx.Client(transport=httpx.MockTransport(respond)) as http,
            patch.object(aux, "_openai_http_client_kwargs", return_value={"http_client": http}),
            patch.object(anthropic_adapter, "_new_sdk_client", side_effect=lambda sdk, kw, headers, **_: (
                anthropic.Anthropic(**kw, http_client=http, default_headers=headers))),
            patch("hermes_cli.config.load_config_readonly", return_value={
                "auxiliary": {"compression": options}, "providers": {
                    "main-pool": {"base_url": f"https://{MAIN_HOST}/wrong-config-endpoint", "api_mode": "chat_completions"},
                },
            }),
            patch.object(aux, "_client_cache", {}),
            patch.object(aux, "_record_route_info", side_effect=record),
        ):
            compressor = cc.ContextCompressor(
                model=main_model, provider=main_provider, base_url=main_base, api_mode=main_mode,
                api_key="fixture-aux" if same_route else "fixture-main", config_context_length=8192,
                summary_model_override=override, quiet_mode=True, protect_first_n=2, protect_last_n=4,
            )
            compressed = compressor.compress(messages, current_tokens=15000, force=True)

        expected = [(override or AUX_MODEL, AUX_HOST, "chat_completions", aux_status)]
        expected_routes = [("custom", override or AUX_MODEL, "auxiliary_resolver")]
        if aux_status != 200 and not same_route:
            expected.append((main_model, MAIN_HOST, main_mode, main_status))
            expected_routes.append((main_provider, main_model, "active_main"))
        print(f"{self._testMethodName}: resolver={routes}; HTTP model/endpoint/mode/status={trace}", flush=True)
        self.assertEqual(trace, expected)
        self.assertEqual(routes, expected_routes)
        if same_route or main_status != 200:
            self.assertEqual(messages, original)
            self.assertEqual(compressed, original)
            self.assertIn(aux_code if same_route else main_code, compressor._last_summary_error)
            if not same_route:
                self.assertNotIn(aux_code, compressor._last_summary_error)
        else:
            self.assertLess(len(compressed), len(messages))
            self.assertTrue(any(SUMMARY in msg.get("content", "") for msg in compressed))

    def test_explicit_summary_model(self):
        self.run_case(override="explicit-aux", aux_provider="custom")

    def test_auto_custom_summary_model(self):
        self.run_case()

    def test_same_model_on_distinct_endpoints(self):
        self.run_case(main_model=AUX_MODEL)

    def test_main_denied_preserves_history_and_reports_main_error(self):
        self.run_case(main_status=403)

    def test_main_chat_completions(self):
        self.run_case(main_chat=True)

    def test_main_stream_rejection_does_not_downgrade(self):
        self.run_case(main_status=400)

    def test_main_server_error_is_not_retried(self):
        self.run_case(main_status=503, main_chat=True)

    def test_main_redirect_is_not_followed(self):
        self.run_case(main_status=307, main_chat=True)

    def test_same_route_is_not_retried(self):
        self.run_case(main_model=AUX_MODEL, same_route=True)

    def test_successful_aux_is_unchanged(self):
        self.run_case(aux_status=200)


if __name__ == "__main__":
    root = Path(sys.argv.pop(1) if len(sys.argv) > 1 else os.environ.get("HERMES_SRC", "/opt/hermes-src"))
    if not (root / "agent" / "context_compressor.py").is_file():
        sys.exit("usage: compression_fallback_route.py <patched-Hermes-root>")
    sys.path.insert(0, str(root.resolve()))
    with tempfile.TemporaryDirectory(prefix="hermes-fallback-") as profile:
        os.environ["HERMES_HOME"] = profile
        unittest.main()
