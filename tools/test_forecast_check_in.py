import json
from decimal import Decimal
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

    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        mock_home = patch.object(Path, "home", return_value=self.home)
        mock_home.start()
        self.addCleanup(mock_home.stop)

    def test_training_windows_and_exclusions(self):
        days = [datetime(2026, 1, 1).date() + runner.timedelta(days=i) for i in range(90)]
        levels = [Decimal(100 + i) for i in range(90)]
        bench = [Decimal(100)] * 90
        counts = runner.readiness(days, levels, bench)
        self.assertEqual((counts["eligible"], counts["wins"], counts["warmup"], counts["pending"]),
                         (65, 65, 20, 5))
        levels[21] = None
        counts = runner.readiness(days, levels, bench)
        self.assertEqual((counts["missing_features"], counts["missing_endpoint"], counts["eligible"]),
                         (20, 2, 44))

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
            call("POST", runner.ENDPOINT, body=json.dumps(runner.readiness([], [], []), separators=(",", ":")).encode(), headers={"Authorization": "Bearer example", "Content-Type": "application/json"})])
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

    @patch("forecast_check_in.check_in", side_effect=[RuntimeError("offline"), None, None, None])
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
            self.assertEqual(send.call_count, 4)
            self.assertEqual(send.call_args_list[2], call(self.origin, only_if_pending=True))

    @patch("forecast_check_in.http.client.HTTPSConnection")
    @patch("forecast_check_in.keychain_token", return_value="example")
    def test_polling_runs_a_full_check_only_while_pending(self, keychain, connection):
        client = connection.return_value
        idle = Mock(status=200)
        idle.read.return_value = b'{"pending":false}'
        queued = Mock(status=200)
        queued.read.return_value = b'{"pending":true}'
        inputs = Mock(status=200)
        inputs.read.return_value = b'{"basis":"broker_gbp_price_v1","dates":[],"holding_levels":[],"benchmark_levels":[]}'
        receipt = Mock(status=200)
        receipt.read.return_value = json.dumps({"readiness": runner.readiness([], [], [])}).encode()
        client.getresponse.side_effect = [idle, queued, inputs, receipt]
        runner.check_in(self.origin, only_if_pending=True)
        runner.check_in(self.origin, only_if_pending=True)
        files = list(self.home.rglob("*.json"))
        self.assertEqual(len(files), 1)
        saved = json.loads(files[0].read_text())
        self.assertIsNotNone(datetime.fromisoformat(saved["received_at"]).tzinfo)
        self.assertEqual(saved["panel"], json.loads(inputs.read.return_value))
        self.assertEqual(files[0].stat().st_mode & 0o777, 0o600)
        self.assertEqual([c.args[:2] for c in client.request.call_args_list], [
            ("GET", "/api/v1/forecast/pending"), ("GET", "/api/v1/forecast/pending"),
            ("GET", "/api/v1/forecast/inputs"), ("POST", runner.ENDPOINT)])

    def test_launch_agent_command_is_roundtrippable(self):
        script = str(Path(runner.__file__).resolve())
        result = subprocess.check_output([sys.executable, script, "--origin",
                                          self.origin, "--print-launch-agent"])
        agent = plistlib.loads(result)
        self.assertEqual(agent["StartInterval"], 600)
        self.assertEqual(agent["ProgramArguments"], [sys.executable, script, "--origin",
                                                     self.origin, "--scheduled"])
