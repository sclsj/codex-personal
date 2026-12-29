from pathlib import Path
import json
import os
import tempfile
import unittest
from unittest.mock import patch

from personal_daemon import main, start_command


class PersonalDaemonTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.settings = {"remoteControlEnabled": True, "updater": {"autoUpdateEnabled": False},
                         "featureOverrides": {"one": True, "two": False}}
        self.write("app-server-daemon/settings.json", self.settings)
        self.write("chat-workspaces.json", {"enabled": True, "personal": "plus"})
        self.write("chat-workspaces/Native settings.json", {"remote_control_plus": "plus"})
        self.write("chat-workspaces/personal/auth.json", {})
        self.write("packages/app-server-daemon/current/codex-package.json", {"customBuild": "fork"})

    def write(self, name, obj):
        path = self.home / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(obj))

    def test_login_and_crash(self):
        args = start_command(self.home)
        self.assertEqual(args[1:], ["app-server", "daemon", "start", "--enable", "one", "--disable", "two"])
        self.write("app-server-daemon/daemon.pid", {"pid": 123})
        with patch("os.kill", side_effect=ProcessLookupError) as probe:
            self.assertEqual(start_command(self.home), args)
            probe.assert_called_once_with(123, 0)

    @patch("personal_daemon.subprocess.run")
    @patch("personal_daemon.start_command", return_value=["codex", "app-server", "daemon", "start"])
    def test_only_warm_on_actual_start(self, command, run):
        run.return_value.stdout = b'{"status":"alreadyRunning"}'
        self.assertEqual(main(), 0)
        self.assertEqual(run.call_count, 1)
        run.return_value.stdout = b'{"status":"started"}'
        self.assertEqual(main(), 0)
        self.assertEqual(run.call_count, 3)
        self.assertEqual(run.call_args.args[0], ["codex", "app-server", "workspaces", "--prepare"])

    def test_running_or_recovering(self):
        self.write("app-server-daemon/daemon.pid", {"pid": os.getpid()})
        self.assertIsNone(start_command(self.home))
        self.write("app-server-daemon/loaded-threads.json", {})
        with patch("os.kill", side_effect=ProcessLookupError):
            self.assertIsNone(start_command(self.home))

    def test_opt_out_or_different_identity(self):
        self.write("app-server-daemon/settings.json", dict(self.settings, remoteControlEnabled=False))
        self.assertIsNone(start_command(self.home))
        self.write("app-server-daemon/settings.json", self.settings)
        self.write("chat-workspaces/Native settings.json", {"remote_control_plus": "other"})
        self.assertIsNone(start_command(self.home))


if __name__ == "__main__":
    unittest.main()
