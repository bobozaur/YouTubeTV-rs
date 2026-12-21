"""Exercise hidden receiver startup, DIAL, desktop D-Bus and native Settings."""

import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import urlopen
from xml.etree import ElementTree

import pyatspi


SETTINGS = "YouTubeTV Settings"


def await_value(predicate, description, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = predicate()
        if result:
            return result
        time.sleep(0.08)
    raise AssertionError(f"Timed out waiting for {description}")


def toplevels(env):
    tree = subprocess.check_output(["swaymsg", "-t", "get_tree"], env=env)
    pending = [json.loads(tree)]
    windows = []
    while pending:
        node = pending.pop()
        pending.extend(node["nodes"])
        pending.extend(node["floating_nodes"])
        if node.get("app_id") or node.get("window"):
            assert node["shell"] == "xdg_shell", node
            windows.append(node["name"])
    return sorted(windows)


def hidden(windows):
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


def check_preferences(expected):
    labels = {"Start hidden in the tray when I log in", "Show on playback"}
    desktop = pyatspi.Registry.getDesktop(0)
    checkboxes = [node for node in accessible_nodes(desktop)
                  if node.getRole() == pyatspi.ROLE_CHECK_BOX]
    assert {node.name for node in checkboxes} == labels | {"Mute system output"}
    for node in checkboxes:
        if node.name in labels:
            assert node.getState().contains(pyatspi.STATE_CHECKED) == expected
    assert find(pyatspi.ROLE_PUSH_BUTTON, "Save settings") is not None
    assert find(pyatspi.ROLE_PUSH_BUTTON, "TV On") is None
    assert find(pyatspi.ROLE_PUSH_BUTTON, "TV Off") is None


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
    for key in ("DISPLAY", "WAYLAND_DISPLAY", "WAYLAND_SOCKET", "SWAYSOCK"):
        env.pop(key, None)
    env.update(WLR_BACKENDS="headless", WLR_RENDERER="pixman", WLR_LIBINPUT_NO_DEVICES="1",
               XDG_SESSION_TYPE="wayland")
    runtime = Path(env["XDG_RUNTIME_DIR"])
    compositor_log = directory / "sway.log"
    with compositor_log.open("wb") as log:
        compositor = subprocess.Popen(["sway", "-c", "/dev/null"], env=env,
                                      stdout=log, stderr=log)
        try:
            display = await_value(
                lambda: next((path for path in runtime.glob("wayland-*") if path.is_socket()), None),
                "Wayland compositor socket",
            )
            ipc = await_value(lambda: next(iter(runtime.glob("sway-ipc.*.sock")), None),
                              "sway IPC socket")
            env.update(WAYLAND_DISPLAY=display.name, SWAYSOCK=str(ipc), GDK_BACKEND="x11",
                       NO_AT_BRIDGE="0", GTK_MODULES="atk-bridge")
            exercise_receiver(binary, directory, env, lambda: toplevels(env))
        except Exception:
            print(compositor_log.read_text()[-4000:], file=sys.stderr)
            raise
        finally:
            compositor.terminate()
            compositor.wait(timeout=5)


def exercise_receiver(binary, directory, env, windows):
    no_display = {key: value for key, value in env.items()
                  if key not in {"WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "SWAYSOCK"}}

    config = directory / "config/YouTubeTV/settings.json"
    config.parent.mkdir()
    invalid = b'{"version":'
    config.write_bytes(invalid)
    cli(binary, env, expected=1, stderr="Cannot load")
    assert config.read_bytes() == invalid
    assert windows() == []
    config.unlink()

    assert cli(binary, no_display, "--version").startswith("YouTubeTV ")
    assert "--control" not in cli(binary, no_display, "--help")
    cli(binary, no_display, "--control", "status", expected=1, stderr="Unknown launch argument")
    assert not config.exists(), "launch argument check created configuration"
    assert windows() == []

    log_path = directory / "receiver.log"
    control_socket = Path(env["XDG_RUNTIME_DIR"]) / "youtube-tv.sock"

    def hidden_discovery():
        assert windows() == [], "receiver mapped a window during cold startup"
        port = re.search(r"Phone discovery listening on port (\d+)", log_path.read_text())
        if not port:
            return None
        try:
            with urlopen(f"http://127.0.0.1:{port.group(1)}/description.xml", timeout=1) as response:
                return ElementTree.fromstring(response.read()).findtext(".//{*}UDN")
        except URLError:
            return None

    def desktop_interfaces():
        result = subprocess.run(
            ["gdbus", "introspect", "--session", "--xml", "--dest", "org.mpris.MediaPlayer2.youtube_tv",
             "--object-path", "/org/mpris/MediaPlayer2"],
            env=env, capture_output=True, text=True, timeout=3,
        )
        if result.returncode:
            return None
        return ElementTree.ElementTree(ElementTree.fromstring(result.stdout))

    with log_path.open("w+") as log:
        process = subprocess.Popen([binary], env=env, stdout=log, stderr=log)
        try:
            receiver_id = await_value(hidden_discovery, "hidden receiver discovery")
            await_value(
                lambda: "Player uses full-frame compositing" in log_path.read_text(),
                "WebKit to confirm full-frame compositing for the hidden player",
            )
            initial = json.loads(config.read_bytes())
            assert set(initial) == {"version", "receiver", "autostart", "window"}
            assert set(initial["receiver"]) == {"uuid"}
            assert initial["autostart"] is True
            assert initial["window"] == {"showOnPlay": True}
            launcher = directory / "config/autostart/youtube-tv.desktop"
            assert "Exec=youtube-tv --background" in launcher.read_text()
            hidden(windows)

            assert receiver_id == f'uuid:{initial["receiver"]["uuid"]}'
            interfaces = await_value(desktop_interfaces, "receiver session D-Bus interfaces")
            player = interfaces.find("interface[@name='org.mpris.MediaPlayer2.Player']")
            assert player.find("method[@name='Pause']") is not None
            playback = interfaces.find("interface[@name='io.github.bobozaur.YouTubeTV.Playback']")
            signal = playback.find("signal[@name='PlaybackStarted']")
            assert [argument.attrib["type"] for argument in signal.findall("arg")] == ["b", "t"]
            assert not control_socket.exists()
            cli(binary, env)
            hidden(windows)
            assert process.poll() is None
            assert hidden_discovery() == receiver_id

            cli(binary, env, "--settings")
            await_value(lambda: windows() == [SETTINGS], "Settings without a player window")
            await_value(
                lambda: find(pyatspi.ROLE_CHECK_BOX, "Show on playback"),
                "accessible Settings form",
            )
            await_value(
                lambda: find(pyatspi.ROLE_CHECK_BOX, "Show on playback")
                .getState().contains(pyatspi.STATE_CHECKED),
                "loaded preferences",
            )
            check_preferences(expected=True)

            process.terminate()
            process.wait(timeout=8)
            await_value(lambda: windows() == [], "all windows closed")
            log.seek(0)
            log.truncate()

            initial["autostart"] = False
            initial["window"]["showOnPlay"] = False
            config.write_text(json.dumps(initial))
            process = subprocess.Popen([binary, "--background"], env=env, stdout=log, stderr=log)
            assert await_value(hidden_discovery, "receiver discovery after background launch") == receiver_id
            assert not control_socket.exists()
            hidden(windows)
            assert not launcher.exists()
            cli(binary, env, "--settings")
            await_value(lambda: windows() == [SETTINGS], "Settings after background launch")
            await_value(
                lambda: (field := find(pyatspi.ROLE_CHECK_BOX, "Show on playback"))
                and field.getState().contains(pyatspi.STATE_ENABLED),
                "loaded saved preferences",
            )
            check_preferences(expected=False)
            assert process.poll() is None
            process.terminate()
            process.wait(timeout=8)
            assert json.loads(config.read_bytes()) == initial
            await_value(lambda: windows() == [], "all windows closed")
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
    print("Native desktop, Settings and discovery integration passed")
