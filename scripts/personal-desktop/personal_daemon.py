"""Start the opted-in Personal daemon after login or an unexpected exit.

Run from the user's launchd session. The managed CLI alone owns the process
lock, socket, login validation and remote transport. Never enable a relay,
restart a process, install an upstream package or supersede pending recovery.
"""
import json
import os
from pathlib import Path
import subprocess


def read_object(path):
    data = json.loads(path.read_bytes())
    if not isinstance(data, dict):
        raise ValueError("expected settings object")
    return data


def start_command(home):
    state = home / "app-server-daemon"
    prefs = read_object(state / "settings.json")
    if prefs.get("remoteControlEnabled") is not True:
        return None
    if prefs.get("updater", {}).get("autoUpdateEnabled") is not False:
        return None
    if (state / "loaded-threads.json").exists():
        return None
    pid_file = state / "daemon.pid"
    if pid_file.exists():
        pid = read_object(pid_file)["pid"]
        if type(pid) is not int or pid <= 1:
            return None
        try:
            os.kill(pid, 0)
            return None
        except ProcessLookupError:
            pass
    profiles = read_object(home / "chat-workspaces.json")
    relay = read_object(home / "chat-workspaces" / "Native settings.json").get("remote_control_plus")
    if profiles.get("enabled") is not True or not relay or relay != profiles.get("personal"):
        return None
    if not (home / "chat-workspaces" / "personal" / "auth.json").is_file():
        return None
    package = home / "packages" / "app-server-daemon" / "current"
    if not read_object(package / "codex-package.json").get("customBuild"):
        return None
    args = [str(package / "bin" / "codex"), "app-server", "daemon", "start"]
    for name, enabled in prefs.get("featureOverrides", {}).items():
        if type(enabled) is not bool:
            return None
        args.extend(["--enable" if enabled else "--disable", name])
    return args


def main():
    home = Path.home() / ".codex"
    try:
        args = start_command(home)
        if args:
            env = dict(os.environ, CODEX_HOME=str(home), CODEX_AUTO_RESUME_HOME=str(home))
            result = subprocess.run(args, cwd=home, env=env, timeout=90, check=True,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            # Only warm a daemon we actually started. The GUI owns periodic refresh.
            if json.loads(result.stdout).get("status") == "started":
                subprocess.run([args[0], "app-server", "workspaces", "--prepare"],
                               cwd=home, env=env, timeout=45, check=False,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, ValueError, KeyError, AttributeError, subprocess.SubprocessError):
        # Fail closed. launchd will retry on its next interval.
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
