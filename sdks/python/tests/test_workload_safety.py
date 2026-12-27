import unittest
from unittest.mock import patch

from keepsave.client import KeepSaveClient, KeepSaveError


class WorkloadTests(unittest.TestCase):
    def setUp(self):
        self.sdk = KeepSaveClient("https://synthetic.invalid", api_key="test-only")

    def test_conditional_and_legacy_update(self):
        with patch.object(self.sdk, "_do_request", return_value={"secret": {"revision": 2}}) as send:
            self.sdk.update_secret("p", "s", "sample")
            self.assertEqual(send.call_args.args[2], {"value": "sample"})
            self.assertEqual(self.sdk.update_secret("p", "s", "sample", expected_revision=1), {"revision": 2})
            self.assertEqual(send.call_args.args[2], {"value": "sample", "expected_revision": 1})
            send.side_effect = KeepSaveError("conflict", 409)
            with self.assertRaises(KeepSaveError) as err:
                self.sdk.update_secret("p", "s", "sample", expected_revision=1)
            self.assertEqual(err.exception.code, 409)
            self.assertEqual(send.call_count, 3)

    def test_bad_revision_never_reaches_transport(self):
        with patch.object(self.sdk, "_do_request") as send:
            for value in (True, False, 0, -1, "1", 1.5, 2**63):
                with self.subTest(value=value), self.assertRaises(ValueError):
                    self.sdk.update_secret("p", "s", "sample", expected_revision=value)
            send.assert_not_called()

    @patch("time.sleep")
    def test_writes_and_status_reports_are_never_replayed(self, _):
        for failure in (TimeoutError(), KeepSaveError("unavailable", 503), KeepSaveError("limited", 429)):
            for submit in (
                lambda: self.sdk.update_secret("p", "s", "sample"),
                lambda: self.sdk.create_secret("p", "FOO", "sample", "alpha"),
                lambda: self.sdk.report_workload_health("p", "success"),
            ):
                self.sdk = KeepSaveClient("https://synthetic.invalid", api_key="test-only")
                with patch.object(self.sdk, "_do_request", side_effect=failure) as send:
                    with self.assertRaises(type(failure)):
                        submit()
                    self.assertEqual(send.call_count, 1)
        with patch.object(self.sdk, "_do_request", side_effect=[TimeoutError(), {"projects": []}]) as send:
            self.assertEqual(self.sdk.list_projects(), [])
            self.assertEqual(send.call_count, 2)

    def test_health_accepts_only_a_category_and_a_workload_key(self):
        with patch.object(self.sdk, "_do_request", return_value={}) as send:
            for status in ("success", "vault_denied", "provider_rejected", "provider_unavailable"):
                self.sdk.report_workload_health("p", status)
                self.assertEqual(send.call_args.args[:3], ("POST", "/projects/p/workload-health", {"status": status}))
            with self.assertRaises(ValueError):
                self.sdk.report_workload_health("p", "exception: synthetic input")
            self.sdk.api_key = None
            self.sdk.token = "test-only"
            with self.assertRaises(KeepSaveError):
                self.sdk.report_workload_health("p", "success")
            self.assertEqual(send.call_count, 4)


    def test_pending_list_cannot_refill_a_cleared_cache(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Event

        started, release = Event(), Event()
        def late(*args):
            started.set()
            if not release.wait(timeout=3):
                self.fail("response barrier timed out")
            return {"secrets": [{"key": "OLD"}]}

        with patch.object(self.sdk, "_do_request", side_effect=late) as send, ThreadPoolExecutor(1) as pool:
            pending = pool.submit(self.sdk.list_secrets, "p", "alpha")
            self.assertTrue(started.wait(timeout=3))
            self.sdk.clear_cache()
            release.set()
            pending.result(timeout=3)
            send.side_effect = KeepSaveError("revoked", 401)
            with self.assertRaises(KeepSaveError):
                self.sdk.list_secrets("p", "alpha")
            self.assertEqual(send.call_count, 2)

    def test_uncertain_write_drops_overlapping_reads(self):
        def transport(method, *args):
            if method == "PUT":
                self.sdk.list_secrets("p", "alpha")
                raise TimeoutError()
            return {"secrets": [{"key": "OLD"}]}

        with patch.object(self.sdk, "_do_request", side_effect=transport) as send:
            with self.assertRaises(TimeoutError):
                self.sdk.update_secret("p", "s", "fixture", expected_revision=1)
            send.side_effect = None
            send.return_value = {"secrets": [{"key": "CURRENT"}]}
            self.assertEqual(self.sdk.list_secrets("p", "alpha"), [{"key": "CURRENT"}])
            self.assertEqual(send.call_count, 3)

    def test_credentials_do_not_follow_a_redirect(self):
        import urllib.request
        redirect = next(h for h in self.sdk._opener.handlers if isinstance(h, urllib.request.HTTPRedirectHandler))
        req = urllib.request.Request("https://synthetic.invalid/", headers={"X-API-Key": "test-only"})
        self.assertIsNone(redirect.redirect_request(req, None, 302, "", {}, "https://other.invalid/"))
