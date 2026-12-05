"""Exercise the packaged receiver's native windows, CLI and trusted Settings."""

import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import pyatspi


PLAYER = "YouTubeTV"
SETTINGS = "YouTubeTV Settings"


def await_value(predicate, description, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = predicate()
        if result:
            return result
        time.sleep(0.08)
    raise AssertionError(f"Timed out waiting for {description}")


def windows():
    # The Xvfb session contains only this application. Include any titled
    # dialog so that an unexpected error window can never count as hidden.
    tree = subprocess.check_output(["xwininfo", "-root", "-tree"], text=True)
    titles = []
    for line in tree.splitlines():
        match = re.match(r'^\s+(0x[0-9a-fA-F]+) "([^"]+)"', line)
        if match:
            state = subprocess.check_output(["xwininfo", "-id", match[1]], text=True)
            if "Map State: IsViewable" in state:
                titles.append(match[2])
    return sorted(titles)


def hidden():
    # Sample the native window tree through asynchronous initialization.
    deadline = time.monotonic() + 0.6
    while time.monotonic() < deadline:
        assert windows() == [], "receiver unexpectedly mapped a window"
        time.sleep(0.05)


def accessible_nodes(node):
    yield node
    for child in node:
        yield from accessible_nodes(child)


def find(role, name):
    desktop = pyatspi.Registry.getDesktop(0)
    for node in accessible_nodes(desktop):
        if node.name == name and node.getRole() == role:
            return node
    return None


def rendered_notification(text):
    desktop = pyatspi.Registry.getDesktop(0)
    return any(
        node.getRole() == pyatspi.ROLE_NOTIFICATION
        and node.queryText().getText(0, -1) == text
        for node in accessible_nodes(desktop)
    )

def focus(node):
    subprocess.run(["xdotool", "search", "--onlyvisible", "--name", f"^{SETTINGS}$",
                    "windowfocus"], check=True)
    assert node.queryComponent().grabFocus(), f"Could not focus {node.name!r}"


def click(node):
    focus(node)
    subprocess.run(["xdotool", "key", "--clearmodifiers", "space"], check=True)


def set_text(node, text):
    focus(node)
    subprocess.run(["xdotool", "key", "--clearmodifiers", "ctrl+a"], check=True)
    subprocess.run(["xdotool", "type", "--clearmodifiers", "--", text], check=True)
    await_value(lambda: node.queryText().getText(0, -1) == text, f"edited {node.name!r}")


def cli(binary, env, *args, expected=0, stderr=None):
    result = subprocess.run(
        [binary, *args], env=env, text=True, capture_output=True, timeout=8,
    )
    assert result.returncode == expected, (
        f"{args}: expected exit {expected}, got {result.returncode}: {result.stderr}"
    )
    if stderr is not None:
        assert stderr in result.stderr, result.stderr
        assert result.stdout == "", result.stdout
    return result.stdout


def exercise(binary, directory):
    assert [name for _, name in socket.if_nameindex()] == ["lo"], (
        "Run the native desktop integration in a network-isolated container"
    )
    env = dict(os.environ)
    for key, name in {
        "HOME": "home",
        "XDG_CACHE_HOME": "cache",
        "XDG_CONFIG_HOME": "config",
        "XDG_DATA_HOME": "data",
        "XDG_RUNTIME_DIR": "runtime",
    }.items():
        path = directory / name
        path.mkdir(mode=0o700)
        env[key] = str(path)
        # AT-SPI is a separate process, but GTK-launched accessibility helpers
        # and the client need the same session and paths.
        os.environ[key] = str(path)
    env.update(GDK_BACKEND="x11", NO_AT_BRIDGE="0", GTK_MODULES="atk-bridge")
    no_display = {key: value for key, value in env.items()
                  if key not in {"DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS"}}

    config = directory / "config/YouTubeTV/settings.json"
    config.parent.mkdir()
    invalid = b'{"version":'
    config.write_bytes(invalid)
    cli(binary, env, expected=1, stderr="Cannot load")
    assert config.read_bytes() == invalid
    assert windows() == []
    config.unlink()

    cli(binary, no_display, "--control", "invalid", expected=2, stderr="Unknown control action")
    cli(binary, no_display, "--control", "status", expected=1, stderr="Receiver control is unavailable")
    assert not config.exists(), "headless control created configuration"
    assert windows() == []

    def control(action):
        return json.loads(cli(binary, no_display, "--control", action))

    def hidden_status():
        assert windows() == [], "receiver mapped a window during cold startup"
        reply = subprocess.run(
            [binary, "--control", "status"], env=no_display,
            text=True, capture_output=True, timeout=3,
        )
        return reply.returncode == 0 and json.loads(reply.stdout).get("ok") is True

    with (directory / "receiver.log").open("w+") as log:
        process = subprocess.Popen([binary], env=env, stdout=log, stderr=log)
        try:
            await_value(hidden_status, "receiver control socket")
            initial = json.loads(config.read_bytes())
            assert initial["tv"]["enabled"] is False
            hidden()

            control_socket = Path(env["XDG_RUNTIME_DIR"]) / "youtube-tv.sock"
            identity = control_socket.stat().st_ino
            cli(binary, env)
            hidden()
            assert process.poll() is None
            assert control_socket.stat().st_ino == identity

            assert control("show")["ok"]
            await_value(lambda: windows() == [PLAYER], "visible receiver window")
            assert control("hide")["ok"]
            await_value(lambda: windows() == [], "hidden receiver window")

            cli(binary, env, "--settings")
            await_value(lambda: windows() == [SETTINGS], "Settings without a player window")
            name = await_value(
                lambda: find(pyatspi.ROLE_ENTRY, "Receiver name"), "accessible Settings form",
            )
            await_value(
                lambda: name.queryText().getText(0, -1) == initial["receiver"]["name"],
                "settings read-back",
            )
            save = await_value(
                lambda: find(pyatspi.ROLE_PUSH_BUTTON, "Save settings"), "Settings save button",
            )
            autostart = await_value(
                lambda: find(pyatspi.ROLE_CHECK_BOX, "Start hidden in the tray when I log in"),
                "autostart setting",
            )

            # The HTML accepts 22, so this exercises validation by the trusted
            # IPC handler and verifies that rejected values cannot replace disk state.
            port = await_value(
                lambda: find(pyatspi.ROLE_ENTRY, "Discovery HTTP port"),
                "discovery port field",
            )
            set_text(port, "22")
            click(save)
            await_value(
                lambda: rendered_notification("Discovery HTTP port must be 0 or at least 1024"),
                "native rejection of a privileged port",
            )
            assert json.loads(config.read_bytes())["receiver"]["port"] == initial["receiver"]["port"]

            set_text(port, str(initial["receiver"]["port"]))
            set_text(name, "Native integration receiver")
            click(autostart)
            click(save)

            def saved():
                config_after = json.loads(config.read_bytes())
                return (config_after["receiver"]["name"] == "Native integration receiver"
                        and config_after["autostart"] is True and config_after)

            updated = await_value(saved, "saved native Settings")
            assert updated["receiver"]["uuid"] == initial["receiver"]["uuid"]
            assert updated["tv"] == initial["tv"]
            launcher = directory / "config/autostart/youtube-tv.desktop"
            assert "Exec=youtube-tv --background" in launcher.read_text()
            assert windows() == [SETTINGS]

            assert control("quit")["ok"]
            assert process.wait(timeout=8) == 0
            assert not control_socket.exists()
            assert windows() == []
            cli(binary, no_display, "--control", "status", expected=1,
                stderr="Receiver control is unavailable")
        except Exception:
            log.seek(0)
            print(log.read()[-6000:], file=sys.stderr)
            raise
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="youtube-tv-native-desktop-") as temp:
        exercise(str(Path(sys.argv[1]).resolve()), Path(temp))
    print("Native desktop and headless control integration passed")
