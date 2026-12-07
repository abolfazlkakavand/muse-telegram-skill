"""Negative tests for the credential-helper security check.

`_check_url` is the allow-list that stops a surrogate/token URL from ever
being built for a host outside api.telegram.org. Until now no test referenced
it at all, so a regression here (e.g. accepting http, a wrong host, or a
non-443 port) would have gone unnoticed. These tests pin the rejection
behaviour, plus the `_surrogate` / `_url` failure paths.
"""
import importlib.util
import os
import sys
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
spec = importlib.util.spec_from_file_location(
    "tg", os.path.join(HERE, "..", "connectors", "telegram", "bin", "telegram.py"))
tg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tg)


def _good_entry(surrogate="hsurr:abc123:def456"):
    return {"placement": {"url_path_segment": "/bot{}"},
            "surrogate": surrogate}


class FakeHelper:
    """Stand-in helper whose entry behaviour each test controls."""

    def __init__(self, entry=None, entry_exc=None, ensure_exc=None):
        self._entry = entry
        self._entry_exc = entry_exc
        self._ensure_exc = ensure_exc

    def dynamic_credential_entry(self, name):
        if self._entry_exc is not None:
            raise self._entry_exc
        return self._entry

    def ensure_allowed_url(self, url, hosts):
        if self._ensure_exc is not None:
            raise self._ensure_exc


class NoEntryHelper:
    """Helper with no dynamic_credential_entry attribute at all."""

    def __init__(self, url_fn=None):
        self._url_fn = url_fn

    def url_with_surrogate_path_segment(self, template, name, allowed_hosts=()):
        if self._url_fn is None:
            raise AttributeError("no url_with_surrogate_path_segment")
        return self._url_fn(template, name, allowed_hosts)

    def ensure_allowed_url(self, url, hosts):
        pass


class CheckUrlTests(unittest.TestCase):
    def test_accepts_plain_https_api_host(self):
        url = "https://api.telegram.org/botX/getMe"
        self.assertEqual(tg._check_url(url), url)

    def test_accepts_explicit_443(self):
        url = "https://api.telegram.org:443/botX/getMe"
        self.assertEqual(tg._check_url(url), url)

    def test_rejects_http_scheme(self):
        with self.assertRaises(tg.CliError):
            tg._check_url("http://api.telegram.org/botX/getMe")

    def test_rejects_wrong_host(self):
        with self.assertRaises(tg.CliError):
            tg._check_url("https://evil.example.com/botX/getMe")

    def test_rejects_lookalike_host(self):
        # api.telegram.org.evil.com is not api.telegram.org.
        with self.assertRaises(tg.CliError):
            tg._check_url("https://api.telegram.org.evil.com/botX/getMe")

    def test_rejects_userinfo_spoof(self):
        # Hostname is evil.com here, not api.telegram.org.
        with self.assertRaises(tg.CliError):
            tg._check_url("https://api.telegram.org@evil.com/botX/getMe")

    def test_rejects_non_443_port(self):
        for port in (80, 8443, 8080):
            with self.subTest(port=port):
                with self.assertRaises(tg.CliError):
                    tg._check_url(
                        f"https://api.telegram.org:{port}/botX/getMe")

    def test_helper_ensure_rejection_propagates(self):
        # _check_url delegates to the helper's ensure_allowed_url after its
        # own allow-list check; if the helper refuses, the call must fail
        # rather than silently proceeding.
        fake = FakeHelper(entry=_good_entry(),
                          ensure_exc=RuntimeError("host not allowed"))
        with mock.patch.object(tg, "_dc", fake):
            with self.assertRaises(RuntimeError):
                tg._check_url("https://api.telegram.org/botX/getMe")


class SurrogateTests(unittest.TestCase):
    def test_returns_raw_surrogate(self):
        with mock.patch.object(tg, "_dc", FakeHelper(entry=_good_entry())):
            self.assertEqual(tg._surrogate(), "hsurr:abc123:def456")

    def test_no_entry_function_returns_none(self):
        # Helper without dynamic_credential_entry: _surrogate() is None and
        # _url() must fall through to url_with_surrogate_path_segment.
        with mock.patch.object(tg, "_dc", NoEntryHelper()):
            self.assertIsNone(tg._surrogate())

    def test_entry_without_placement_rejected(self):
        fake = FakeHelper(entry={"surrogate": "hsurr:abc123:def456"})
        with mock.patch.object(tg, "_dc", fake):
            with self.assertRaises(tg.CliError) as ctx:
                tg._surrogate()
            self.assertIn("URL-path-segment", str(ctx.exception))

    def test_entry_without_url_path_segment_rejected(self):
        fake = FakeHelper(entry={"placement": {"other": "x"},
                                 "surrogate": "hsurr:abc123:def456"})
        with mock.patch.object(tg, "_dc", fake):
            with self.assertRaises(tg.CliError):
                tg._surrogate()

    def test_non_surrogate_value_rejected(self):
        fake = FakeHelper(entry=_good_entry(surrogate="plain-token-value"))
        with mock.patch.object(tg, "_dc", fake):
            with self.assertRaises(tg.CliError) as ctx:
                tg._surrogate()
            self.assertIn("non-surrogate", str(ctx.exception))

    def test_all_names_failing_raises_no_credential(self):
        fake = FakeHelper(entry_exc=RuntimeError("vault unreachable"))
        with mock.patch.object(tg, "_dc", fake):
            with self.assertRaises(tg.CliError) as ctx:
                tg._surrogate()
            self.assertIn("no Telegram credential found", str(ctx.exception))


class UrlBuilderTests(unittest.TestCase):
    def test_url_uses_raw_surrogate(self):
        with mock.patch.object(tg, "_dc", FakeHelper(entry=_good_entry())):
            url = tg._url("bot", "getMe")
            self.assertEqual(
                url, "https://api.telegram.org/bothsurr:abc123:def456/getMe")
            self.assertNotIn("%3A", url)

    def test_url_without_any_builder_raises(self):
        # Helper with neither entry function nor URL builder.
        with mock.patch.object(tg, "_dc", types.SimpleNamespace()):
            with self.assertRaises(tg.CliError) as ctx:
                tg._url("bot", "getMe")
            self.assertIn("no usable URL builder", str(ctx.exception))

    def test_url_builder_exception_becomes_credential_problem(self):
        def boom(template, name, allowed_hosts=()):
            raise RuntimeError("helper blew up")

        with mock.patch.object(tg, "_dc", NoEntryHelper(url_fn=boom)):
            with self.assertRaises(tg.CliError) as ctx:
                tg._url("bot", "getMe")
            self.assertIn("credential problem", str(ctx.exception))


class HelperMissingTests(unittest.TestCase):
    def test_missing_helper_raises_clean_error(self):
        # Simulate a runtime with no credential helper installed at all:
        # no helper dirs on the path, no stub module importable. Note an
        # earlier helper() call in this process already appended the real
        # HELPER_DIRS to sys.path, so those must be filtered out too.
        def _no_helper_entry(p):
            ap = os.path.abspath(p)
            return (ap != HERE and not os.path.isfile(
                os.path.join(ap, "dynamic_credentials.py")))

        saved_mod = sys.modules.pop("dynamic_credentials", None)
        saved_path = list(sys.path)
        try:
            with mock.patch.object(tg, "_dc", None), \
                    mock.patch.object(tg, "HELPER_DIRS", ()), \
                    mock.patch.object(sys, "path",
                                      [p for p in sys.path
                                       if _no_helper_entry(p)]):
                with self.assertRaises(tg.CliError) as ctx:
                    tg.helper()
                self.assertIn("not found", str(ctx.exception))
        finally:
            sys.path = saved_path
            if saved_mod is not None:
                sys.modules["dynamic_credentials"] = saved_mod


if __name__ == "__main__":
    unittest.main()
