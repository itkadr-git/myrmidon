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
                 main_model=MAIN_MODEL, same_route=False):
        import anthropic
        import httpx
        from agent import anthropic_adapter, auxiliary_client as aux, context_compressor as cc

        aux_code, main_code = "key_model_access_denied", "main_route_rejected"
        trace = []
        routes = []
        options = dict(provider=aux_provider, model=AUX_MODEL, base_url=f"https://{AUX_HOST}/v1",
                       api_key="fixture-aux", api_mode="chat_completions")
        main_host = AUX_HOST if same_route else MAIN_HOST
        main_provider = "custom" if same_route else "custom:main-pool"
        main_mode = "chat_completions" if same_route else "anthropic_messages"
        main_base = f"https://{main_host}/v1" if same_route else f"https://{main_host}/anthropic"
        messages = [{"role": role, "content": f"Synthetic turn {i}: " + "sample " * 300}
                    for i in range(24) for role in ("user", "assistant")]
        original = copy.deepcopy(messages)

        def respond(request):
            host = request.url.host
            payload = json.loads(request.content)
            if host == AUX_HOST:
                self.assertEqual(request.headers.get("authorization") == "Bearer fixture-aux", True,
                                 "auxiliary credential not used on auxiliary route")
                mode = "chat_completions"
                self.assertEqual(request.url.path, "/v1/chat/completions")
                status, code = aux_status, aux_code
                body = {"id": "aux", "model": payload["model"], "choices": [
                    {"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": SUMMARY}}
                ]}
            else:
                self.assertEqual(host, MAIN_HOST)
                self.assertEqual(request.headers.get("x-api-key") == "fixture-main", True,
                                 "main credential not used on main route")
                self.assertFalse("authorization" in request.headers, "auxiliary auth leaked to main route")
                self.assertNotIn("aux_only", payload)
                mode = "anthropic_messages"
                self.assertEqual(request.url.path, "/anthropic/v1/messages")
                status, code = main_status, main_code
                body = {"id": "main", "type": "message", "role": "assistant", "model": payload["model"],
                        "content": [{"type": "text", "text": SUMMARY}], "stop_reason": "end_turn",
                        "usage": {"input_tokens": 9, "output_tokens": 9}}
            trace.append((payload["model"], host, mode, status))
            if status == 200 and host == AUX_HOST and payload.get("stream"):
                chunk = {"id": "aux", "object": "chat.completion.chunk", "created": 0,
                         "model": payload["model"], "choices": [
                             {"index": 0, "finish_reason": "stop", "delta": {"content": SUMMARY}}
                         ]}
                return httpx.Response(200, headers={"content-type": "text/event-stream"},
                                      text=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n")
            return httpx.Response(status, json=body if status == 200 else {"error": {"message": code, "code": code}})

        def call(**kwargs):
            try:
                return aux.call_llm(**kwargs)
            finally:
                route = kwargs["route_info"]
                routes.append((route.get("provider"), route.get("model")))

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
            patch.object(cc, "call_llm", side_effect=call),
        ):
            compressor = cc.ContextCompressor(
                model=main_model, provider=main_provider, base_url=main_base, api_mode=main_mode,
                api_key="fixture-aux" if same_route else "fixture-main", config_context_length=8192,
                summary_model_override=override, quiet_mode=True, protect_first_n=2, protect_last_n=4,
            )
            compressed = compressor.compress(messages, current_tokens=15000, force=True)

        expected = [(override or AUX_MODEL, AUX_HOST, "chat_completions", aux_status)]
        expected_providers = ["custom"]
        if aux_status != 200 and not same_route:
            expected.append((main_model, MAIN_HOST, "anthropic_messages", main_status))
            expected_providers.append(main_provider)
        print(f"{self._testMethodName}: resolver={routes}; HTTP model/endpoint/mode/status={trace}", flush=True)
        self.assertEqual(trace, expected)
        self.assertEqual([provider for provider, _ in routes if provider], expected_providers)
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
