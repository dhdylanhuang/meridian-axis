import plistlib
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock, call, patch

import forecast_check_in as runner


class ForecastCheckInTests(unittest.TestCase):
    origin = "https://axis.example"

    @patch("forecast_check_in.http.client.HTTPSConnection")
    @patch("forecast_check_in.keychain_token", return_value="example")
    def test_origin_bound_post_refuses_redirect(self, keychain, connection):
        client = connection.return_value
        panel = Mock(status=200)
        panel.read.return_value = b'{"basis":"broker_gbp_price_v1","dates":[],"holding_levels":[],"benchmark_levels":[]}'
        client.getresponse.side_effect = [panel, Mock(status=307)]
        with self.assertRaisesRegex(RuntimeError, "HTTP 307"):
            runner.check_in(self.origin)
        keychain.assert_called_once_with(self.origin)
        connection.assert_called_once_with("axis.example", None, timeout=20)
        self.assertEqual(client.request.call_args_list, [
            call("GET", "/api/v1/forecast/inputs", headers={"Authorization": "Bearer example"}),
            call("POST", runner.ENDPOINT, body=b"", headers={"Authorization": "Bearer example"})])
        client.close.assert_called_once()

    @patch("forecast_check_in.http.client.HTTPSConnection")
    @patch("forecast_check_in.keychain_token", return_value="example")
    def test_malformed_panel_prevents_heartbeat(self, keychain, connection):
        client = connection.return_value
        response = client.getresponse.return_value
        response.status = 200
        response.read.return_value = b'{}'
        with self.assertRaisesRegex(RuntimeError, "invalid broker input panel"):
            runner.check_in(self.origin)
        self.assertEqual(client.request.call_count, 1)
        client.close.assert_called_once()

    @patch("forecast_check_in.keychain_token")
    def test_invalid_origin_rejected_before_keychain(self, keychain):
        for url in ["http://axis.example", "https://x@axis.example", "https://axis.example/path"]:
            with self.subTest(url=url), self.assertRaises(ValueError):
                runner.check_in(url)
        keychain.assert_not_called()

    @patch("forecast_check_in.check_in", side_effect=[RuntimeError("offline"), None, None])
    def test_retry_and_catchup_across_weekend(self, send):
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / "slot"
            friday = datetime.fromisoformat("2026-12-04T22:05:00+00:00")
            weekend = datetime.fromisoformat("2026-12-06T12:10:00+00:00")
            monday = datetime.fromisoformat("2026-12-07T22:05:00+00:00")
            with self.assertRaises(RuntimeError):
                runner.scheduled(self.origin, marker, friday)
            self.assertFalse(marker.exists())
            runner.scheduled(self.origin, marker, weekend)
            runner.scheduled(self.origin, marker, weekend)
            self.assertEqual(marker.read_text(), "2026-12-04")
            runner.scheduled(self.origin, marker, monday)
            self.assertEqual(marker.read_text(), "2026-12-07")
            self.assertEqual(send.call_count, 3)

    def test_launch_agent_command_is_roundtrippable(self):
        script = str(Path(runner.__file__).resolve())
        result = subprocess.check_output([sys.executable, script, "--origin",
                                          self.origin, "--print-launch-agent"])
        agent = plistlib.loads(result)
        self.assertEqual(agent["StartInterval"], 600)
        self.assertEqual(agent["ProgramArguments"], [sys.executable, script, "--origin",
                                                     self.origin, "--scheduled"])
