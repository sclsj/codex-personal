#!/usr/bin/env python3
"""Try independent Codex logins in a separate home without sending a prompt."""

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys


def prepare(home):
    marker = home / ".personal-chat-trial"
    if not home.exists():
        home.mkdir(mode=0o700)
        marker.touch(mode=0o600)
    if home.is_symlink() or not marker.is_file() or marker.is_symlink():
        raise SystemExit("Refusing to use an existing non-trial directory.")
    if home.stat().st_uid != os.getuid() or home.stat().st_mode & 0o077:
        raise SystemExit("The trial directory must be private to your user.")
    guard = marker.open("r")
    try:
        fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise SystemExit("A profile trial is already in progress.") from None
    return guard


def sign_in(binary, env, root, name, instructions):
    if root.is_symlink() or (root / "auth.json").is_symlink():
        raise SystemExit("The trial needs independent credentials, without symlinks.")
    root.mkdir(mode=0o700, exist_ok=True)
    if (root / "auth.json").exists():
        print(f"Reusing the trial login for {name}.")
        return
    print(f"Sign in for {name}. {instructions}", flush=True)
    subprocess.run(
        [binary, "-c", 'cli_auth_credentials_store="file"', "login"],
        cwd=root, env=dict(env, CODEX_HOME=str(root)), check=True,
    )
    if not (root / "auth.json").is_file():
        raise SystemExit(f"No file login saved for {name}.")


def check(binary, env, home, profiles):
    work = home / "empty-project"
    work.mkdir(mode=0o700, exist_ok=True)
    server = subprocess.Popen(
        [binary, "app-server", "--listen", "stdio://"],
        cwd=work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        text=True, encoding="utf-8",
    )
    sequence = 0

    def rpc(method, params, notify=False):
        nonlocal sequence
        sequence += 1
        request = {"method": method, "params": params}
        if not notify:
            request["id"] = sequence
        print(json.dumps(request), file=server.stdin, flush=True)
        if notify:
            return
        for line in server.stdout:
            message = json.loads(line)
            if message.get("id") != sequence or "method" in message:
                continue
            if "error" in message:
                raise SystemExit(f"{method} failed. {message['error']['message']}")
            return message["result"]
        raise SystemExit("The trial server exited before responding.")

    try:
        rpc("initialize", {"clientInfo": {"name": "profile-trial", "version": "1.0"},
                           "capabilities": {"experimentalApi": True}})
        rpc("initialized", {}, notify=True)
        for name in profiles + [None]:
            params = {"ephemeral": True, "cwd": str(work),
                      "environments": [{"environmentId": "local", "cwd": str(work)}]}
            if name:
                print(f"Checking {name}...", flush=True)
                params["config"] = {"chat_workspace": name}
            result = rpc("thread/start", params)
            selection = rpc("thread/workspace", {"threadId": result["thread"]["id"]})
            selected = selection["workspace"]
            if selected not in profiles or (name and selected != name):
                raise SystemExit("Unexpected account selection. Check your trial settings.")
            if not name:
                print(f"Lowest-usage eligible profile for a new chat is {selected}.")
    finally:
        server.stdin.close()
        try:
            server.wait(timeout=6)
        except subprocess.TimeoutExpired:
            server.terminate()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("codex", type=Path, help="Path to the unpacked bin/codex executable")
    parser.add_argument("extra", nargs="*", help="Additional Business names, such as studio office")
    args = parser.parse_args()
    profiles = ["personal", "business", *args.extra]
    if len(set(profiles)) != len(profiles) or any(
        not re.fullmatch("[a-z][a-z0-9_-]{0,63}", name) or name == "threads"
        for name in args.extra
    ):
        parser.error("Use unique lowercase names beginning with a letter. personal, business and threads are reserved.")
    binary = str(args.codex.expanduser().resolve(strict=True))
    os.umask(0o077)
    home = Path.home() / ".codex-chat-trial"
    if Path(os.getenv("CODEX_HOME", str(Path.home() / ".codex"))).resolve() == home.resolve():
        raise SystemExit("Run the trial outside your active Codex home.")
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(("CODEX_", "OPENAI_", "CHATGPT_"))}
    env["CODEX_HOME"] = str(home)
    with prepare(home):
        print(f"Private trial home is {home}. Trial logins are saved for repeat checks.")
        command = [binary, "app-server", "workspaces"]
        help_text = subprocess.check_output(command + ["--help"], cwd=home, env=env, text=True)
        if "--auto-select" not in help_text:
            raise SystemExit("This executable is missing automatic profile selection.")
        config = home / "config.toml"
        if not config.exists():
            config.write_text('cli_auth_credentials_store = "file"\n[analytics]\nenabled = false\n')
        sign_in(binary, env, home, "the trial owner", "Choose your Personal account.")
        folder = home / "chat-workspaces"
        if folder.is_symlink():
            raise SystemExit("Refusing to use linked profile directories.")
        folder.mkdir(mode=0o700, exist_ok=True)
        for name in profiles:
            instructions = {
                "personal": "Choose Plus again for an independent login.",
                "business": "Choose the paired Business workspace of the same user.",
            }.get(name, "Use the intended Business account and workspace.")
            sign_in(binary, env, folder / name, name, instructions)
        preview = subprocess.check_output(
            command + ["--auto-select", "--setup", *args.extra], cwd=home, env=env, text=True,
        )
        settings = json.loads(preview)
        if settings.get("auto_select") != profiles or settings["enabled"]:
            raise SystemExit("Unexpected trial configuration.")
        settings["enabled"] = True
        tmp = home / "chat-workspaces.json.tmp"
        with tmp.open("x") as stream:
            json.dump(settings, stream)
        tmp.replace(home / "chat-workspaces.json")
        check(binary, env, home, profiles)
        print("Trial complete. No model turn was started.")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        sys.exit(f"Trial command failed with exit code {error.returncode}.")
