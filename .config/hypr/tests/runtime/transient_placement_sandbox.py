#!/usr/bin/env python3
"""Private Hyprland placement probe with a nested Wayland and a headless output."""
import json
import os
import select
import subprocess
import sys
import tempfile
import time
from pathlib import Path

benchmark = sys.argv[1:] == ["--benchmark"]
if not __debug__:
    raise RuntimeError("Sandbox safety checks require Python assertions")
root = Path(tempfile.mkdtemp(prefix="tp."))
print("ARTIFACTS", root, flush=True)
primary_signature = os.environ["HYPRLAND_INSTANCE_SIGNATURE"]
primary_runtime = Path(os.environ["XDG_RUNTIME_DIR"])
parent_display = primary_runtime / os.environ["WAYLAND_DISPLAY"]
bins = Path(os.environ["TEST_HYPRLAND_DIR"])
plugin = Path(os.environ["TEST_PLUGIN"])
gtk_library = Path(os.environ["TEST_GTK_LIBRARY"])
assert parent_display.is_socket() and plugin.is_file() and gtk_library.is_file()
assert plugin.name == "libtransient-placement.so"
assert (bins / "Hyprland").is_file() and (bins / "hyprctl").is_file()
for name in ("home", "config", "state", "cache", "data"):
    (root / name).mkdir(mode=0o700)
env = {
    "PATH": os.environ["PATH"], "HOME": str(root / "home"),
    "XDG_RUNTIME_DIR": str(root), "XDG_CONFIG_HOME": str(root / "config"),
    "XDG_STATE_HOME": str(root / "state"), "XDG_CACHE_HOME": str(root / "cache"),
    "XDG_DATA_HOME": str(root / "data"), "WAYLAND_DISPLAY": str(parent_display),
    "AQ_BACKEND": "wayland", "HYPRLAND_NO_SD_VARS": "1", "HYPRLAND_NO_SD_TARGET": "1",
    "HYPRLAND_NO_SD_NOTIFY": "1", "NO_SD_TARGET": "1", "NO_SD_NOTIFY": "1",
    "DBUS_SESSION_BUS_ADDRESS": "unix:path=" + str(root / "no-bus"),
    "HYPR_TRANSIENT_PLACEMENT_PLUGIN": str(plugin),
}
config = root / "config/hyprland.lua"
opened = root / "opened.log"
config.write_text(
    "hl.monitor({output='',mode='preferred',position='0x0',scale=1})\n"
    "hl.monitor({output='TP-SECOND',mode='1280x900@60',position='4000x100',scale=1,reserved={top=40,left=20}})\n"
    "hl.config({general={float_gaps=0},animations={enabled=false},input={follow_mouse=0},"
    "misc={new_float_force_onscreen=0}})\n"
    "hl.window_rule({match={title='^Edge$'},float=true,size='520 380',move='0 0'})\n"
    "hl.window_rule({match={title='^Owner-.*$'},float=true,size='520 380',move='100 80'})\n"
    "hl.window_rule({match={title='^Partial$'},float=true,size='520 380',move='1000 640'})\n"
    "hl.window_rule({match={title='^Auto-explicit$'},float=true,move='45 70'})\n"
    "hl.window_rule({match={initial_title='^Parent-A$'},float=true,size='520 380',move='100 80'})\n"
    "hl.window_rule({match={initial_title='^Parent-B$'},float=true,size='500 350',move='650 80'})\n"
    "hl.window_rule({match={initial_title='^Child-.*$'},float=true,size='240 140'})\n"
    "hl.window_rule({match={initial_title='^Child-zen$'},size='730 900'})\n"
    "hl.window_rule({match={initial_title='^Child-minimum$'},min_size='485 160'})\n"
    "hl.window_rule({match={title='^Native-.*$'},float=true})\n"
    "hl.window_rule({match={initial_title='^Child-explicit$'},move='30 40'})\n"
    + ("" if benchmark else (
    "hl.on('window.open',function(w)\n"
    " if w.initial_title then\n"
    f"  local f=assert(io.open({json.dumps(str(opened))},'a'))\n"
    "  f:write(w.initial_title,'|',w.at.x,'|',w.at.y,'|',w.size.x,'|',w.size.y,'\\n'); f:close()\n"
    " end\n"
    "end)\n"
    ))
)
proc = None
fixture = None
signature = None
log = (root / "compositor.log").open("wb")
fixture_log = (root / "fixture.log").open("wb")
checks = []


def private():
    assert proc and proc.poll() is None, "private compositor stopped"
    assert signature and signature != primary_signature
    assert root != primary_runtime
    assert (root / "hypr" / signature / ".socket.sock").is_socket()


def call(*args):
    private()
    assert signature is not None
    result = subprocess.run(
        [str(bins / "hyprctl"), "-i", signature, *args],
        env={**env, "HYPRLAND_INSTANCE_SIGNATURE": signature},
        capture_output=True, text=True, timeout=8,
    )
    with (root / "commands.log").open("a") as record:
        record.write(json.dumps({"args": args, "exit": result.returncode,
                                 "stdout": result.stdout, "stderr": result.stderr}) + "\n")
    assert result.returncode == 0, (args, result.stdout, result.stderr)
    return result.stdout.strip()


def lua(expression):
    output = call("eval", expression)
    assert "error" not in output.lower() and "stack traceback" not in output.lower(), output
    return output


def clients():
    return json.loads(call("-j", "clients"))


def window(title):
    for _ in range(80):
        found = [w for w in clients() if w["title"] == title]
        if found:
            return found[0]
        assert fixture and fixture.poll() is None, "fixture exited"
        time.sleep(0.025)
    raise AssertionError("window did not map: " + title)


def command(**options):
    assert fixture and fixture.poll() is None
    assert fixture.stdin is not None
    fixture.stdin.write(json.dumps(options) + "\n")
    fixture.stdin.flush()


def focus(title):
    address = window(title)["address"]
    call("dispatch", f"hl.dsp.focus({{window='address:{address}'}})")
    assert json.loads(call("-j", "activewindow"))["address"] == address


def configure(class_name, infer=True, prefixes=None):
    prefixes = prefixes if prefixes is not None else ["Child-"]
    fields = (f"parent_class={json.dumps(class_name)},child_class={json.dumps(class_name)},"
              f"infer_focused_parent={'true' if infer else 'false'},no_anim=true,"
              "child_title_prefixes={" + ",".join(map(json.dumps, prefixes)) + "}")
    rule = "{{" + fields + "}}"
    lua("assert(hl.plugin.transient_placement.configure(" + rule + "))")
    return rule


def initial(title):
    for _ in range(80):
        if opened.exists():
            for line in opened.read_text().splitlines():
                name, *values = line.split("|")
                if name == title:
                    return list(map(float, values))
        time.sleep(0.025)
    raise AssertionError("no first-open geometry for " + title)


def child(title, parent=None, centered_on=None, *, requested=(60, 40), expected_size=(240, 140),
          bounds=None, app_id=None):
    animate = centered_on and title.startswith("Child-")
    lua("hl.config({animations={enabled=" + ("true" if animate else "false") + "}})")
    command(action="open", title=title, parent=parent, width=requested[0], height=requested[1], app_id=app_id)
    current = window(title)
    if app_id:
        assert current["initialClass"] == app_id, current
    geometry = initial(title)
    if centered_on:
        owner = window(centered_on)
        x, y, width, height = bounds or (*owner["at"], *owner["size"])
        expected = [x + (width - expected_size[0]) / 2, y + (height - expected_size[1]) / 2]
        assert current["monitor"] == owner["monitor"], (title, current, owner)
        assert all(abs(a - b) <= 1 for a, b in zip(geometry[:2], expected, strict=True)), (title, geometry, expected)
        assert all(abs(a - b) <= 1 for a, b in zip(current["at"], expected, strict=True)), (title, current, expected)
        assert geometry[2:] == list(expected_size), (title, geometry, expected_size)
        assert current["size"] == list(expected_size), (title, current["size"], expected_size)
        assert current.get("floating") is True
    checks.append({"title": title, "initial": geometry, "final_at": current["at"],
                   "final_size": current["size"], "centered_on": centered_on, "floating": current["floating"],
                   "fullscreen": current["fullscreen"], "fullscreen_client": current["fullscreenClient"],
                   "monitor": current["monitor"], "workspace": current["workspace"]["name"]})
    command(action="close", title=title)
    for _ in range(80):
        if not any(w["title"] == title for w in clients()):
            break
        time.sleep(0.025)
    else:
        raise AssertionError("child did not close")
    return geometry


try:
    proc = subprocess.Popen([str(bins / "Hyprland"), "--config", str(config)],
                            env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    for _ in range(100):
        assert proc.poll() is None, "compositor exited at startup"
        paths = list((root / "hypr").glob("*/.socket.sock"))
        if len(paths) == 1:
            signature = paths[0].parent.name
            break
        time.sleep(0.1)
    private()
    instances = json.loads(call("-j", "instances"))
    assert any(w["instance"] == signature and w["pid"] == proc.pid for w in instances)
    assert not call("configerrors")
    print("VERSION", call("version").splitlines()[0], flush=True)
    if not benchmark or os.environ["TP_MODE"] != "unloaded":
        call("plugin", "load", str(plugin))
        lua("assert(hl.plugin.transient_placement.configure({}))")
    monitors = json.loads(call("-j", "monitors"))
    assert len(monitors) == 1 and monitors[0]["width"] >= 650 and monitors[0]["height"] >= 500, monitors
    display = next(p for p in root.glob("wayland-*") if p.is_socket())
    fixture = subprocess.Popen(
        [sys.executable, str(Path(__file__).with_name("transient_placement_client.py"))],
        env={**env, "WAYLAND_DISPLAY": str(display), "GDK_BACKEND": "wayland",
             "TEST_GTK_LIBRARY": str(gtk_library),
             **({"TP_BENCHMARK": "1", "GSK_RENDERER": "cairo"} if benchmark else {})},
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=fixture_log, text=True,
    )
    assert fixture.stdout is not None
    assert select.select([fixture.stdout], [], [], 5)[0], "fixture readiness timed out"
    assert fixture.stdout.readline().strip() == "ready", "fixture startup failed"
    if benchmark:
        import runpy

        driver = Path(__file__).resolve().parents[2] / "benchmarks/transient_placement.py"
        runpy.run_path(str(driver))["measure"](root, proc, fixture, call, lua, command)
        raise SystemExit(0)
    command(action="open", title="Parent-A", width=520, height=380)
    a = window("Parent-A")
    command(action="open", title="Parent-B", width=500, height=350)
    window("Parent-B")
    class_name = a["initialClass"]
    rule = configure(class_name)
    focus("Parent-A")
    child("Child-inferred", centered_on="Parent-A")
    focus("Parent-B")
    probe = "hl.plugin.transient_placement.probe_size"
    lua(f"assert({probe}() == 'idle')")
    lua(f"assert({probe}({json.dumps(class_name)},'Child-declared') == 'armed')")
    child("Child-unrelated", parent="Parent-A", centered_on="Parent-A")
    lua(f"assert({probe}() == 'armed')")
    child("Child-declared", parent="Parent-A", centered_on="Parent-A")
    # hyprctl eval only reports success, not the Lua return value.
    result_path = root / "probe.txt"
    lua(f"local f=assert(io.open({json.dumps(str(result_path))},'w'));f:write({probe}());f:close()")
    report = result_path.read_text()
    print("SIZE_PROBE", report, flush=True)
    for field in ("acked=0x0", "client=60x40", "min=", "max=", "parent=declared",
                  "parent_size=520x380", "size_rule=true", "layout=240x140",
                  "opened=240x140", "fullscreen=0", "fullscreen_client=0"):
        assert field in report, (field, report)
    lua(f"assert({probe}('', 'Natural') == nil)")
    lua(f"assert({probe}({json.dumps(class_name)},'Natural') == 'armed')")
    command(action="open", title="Natural", parent="Parent-A", width=315, height=205)
    natural = window("Natural")
    assert natural["floating"] and natural["size"] == [315, 205], natural
    lua(f"local s={probe}();assert(s:find('client=315x205') and s:find('size_rule=false') "
        "and s:find('layout=315x205') and s:find('opened=315x205'), s)")
    command(action="close", title="Natural")
    lua(f"assert({probe}(nil) == 'idle')")
    configure(class_name, prefixes=["Child-", "Native-"])
    focus("Parent-A")
    child("Child-zen", centered_on="Parent-A", expected_size=(472, 332))
    child("Native-small", parent="Parent-A", centered_on="Parent-A", requested=(315, 205), expected_size=(315, 205))
    child("Native-boundary", parent="Parent-A", centered_on="Parent-A", requested=(472, 332), expected_size=(472, 332))
    child("Native-over-by-one", parent="Parent-A", centered_on="Parent-A", requested=(473, 333), expected_size=(472, 332))
    child("Native-wide", parent="Parent-A", centered_on="Parent-A", requested=(640, 205), expected_size=(472, 205))
    child("Native-tall", parent="Parent-A", centered_on="Parent-A", requested=(315, 450), expected_size=(315, 332))
    child("Child-minimum", parent="Parent-A", centered_on="Parent-A", expected_size=(485, 160))
    configure(class_name, infer=False)
    focus("Parent-A")
    child("Child-declared-no-inference", parent="Parent-A", centered_on="Parent-A")
    baseline = child("Child-inference-disabled")
    configure(class_name)
    focus("Parent-A")
    explicit = child("Child-explicit")
    assert explicit[:2] == [30, 40], explicit
    configure(class_name, prefixes=["Allowed-"])
    focus("Parent-A")
    ignored = child("Child-title-filtered")
    assert ignored[:2] == baseline[:2], (ignored, baseline)
    rule = configure(class_name)
    invalid_inputs = [
        "{{parent_class='',child_class='x'}}",
        "{{parent_class='x',child_class='x',unknown=true}}",
        "{{parent_class='x',child_class='x',infer_focused_parent='true'}}",
        "{{parent_class='x',child_class='x',child_title_prefixes={''}}}",
        "{{parent_class='nemo',child_class='nemo',child_title_suffix=''}}",
        "{[2]={parent_class='x',child_class='x'}}",
        "{false}",
    ]
    for invalid in invalid_inputs:
        lua("local ok,err=hl.plugin.transient_placement.configure(" + invalid +
            ");assert(ok==nil and type(err)=='string')")
    focus("Parent-A")
    child("Child-after-invalid", centered_on="Parent-A")
    lua("assert(hl.plugin.transient_placement.configure({}))")
    focus("Parent-A")
    disabled = child("Child-empty-disabled")
    assert disabled[:2] == baseline[:2], (disabled, baseline)
    call("reload")
    assert not call("configerrors")
    rule = configure(class_name)
    focus("Parent-A")
    child("Child-after-reload", centered_on="Parent-A")
    call("plugin", "unload", str(plugin))
    focus("Parent-A")
    unloaded = child("Child-unloaded")
    assert unloaded[:2] == baseline[:2], (unloaded, baseline)
    call("plugin", "load", str(plugin))
    configure(class_name)
    focus("Parent-A")
    child("Child-plugin-reloaded", centered_on="Parent-A")
    config_root = str(Path(__file__).resolve().parents[2])
    lua("package.path=" + json.dumps(config_root + "/?.lua;" + config_root + "/?/init.lua;") +
        "..package.path;assert(require('rules.transient_placement').register())")
    print("PASS Lua adapter configures the actual native API", flush=True)
    # Use the real Lua selectors without relying on any installed desktop application.
    for owner_class, app_id, title in [
        ("app.zen_browser.zen", "app.zen_browser.zen-popup", "Zen Browser"),
        ("helium", "helium-popup", "Helium"),
        ("nemo", "zenity", "Confirm"),
        ("nemo", "org.gnome.FileRoller", "Archive"),
        ("nemo", "org.gnome.Loupe", "Image"),
        ("nemo", "nemo", "Downloads Properties"),
        ("md.obsidian.Obsidian", "md.obsidian.Obsidian", "Settings - Test"),
        ("md.obsidian.Obsidian", "md.obsidian.Obsidian", "Community plugins - Test"),
        ("limo", "limo", "Install Mod"),
        ("limo", "limo", "Edit Prefix"),
    ]:
        owner = "Owner-" + title + "-main"
        command(action="open", title=owner, app_id=owner_class)
        assert window(owner)["initialClass"] == owner_class
        focus(owner)
        child(title, centered_on=owner, app_id=app_id, requested=(360, 240),
              expected_size=(472, 332) if title == "Zen Browser" else (360, 240))
        command(action="close", title=owner)
    print("PASS all eight Lua relationships", flush=True)
    focus("Parent-B")
    child("Auto-declared", parent="Parent-A", centered_on="Parent-A",
          requested=(700, 500), expected_size=(472, 332))
    command(action="open", title="Auto-owner", parent="Parent-A", width=360, height=240)
    assert window("Auto-owner")["size"] == [360, 240]
    child("Auto-nested", parent="Auto-owner", centered_on="Auto-owner",
          requested=(700, 500), expected_size=(312, 192))
    command(action="close", title="Auto-owner")
    explicit = child("Auto-explicit", parent="Parent-A", requested=(300, 180))
    assert explicit == [45, 70, 300, 180], explicit
    lua("assert(hl.plugin.transient_placement.configure({}))")
    disabled = child("Auto-disabled", parent="Parent-A", requested=(550, 410))
    assert disabled[2:] == [550, 410], disabled
    lua("assert(require('rules.transient_placement').register())")

    call("output", "create", "headless", "TP-SECOND")
    outputs = json.loads(call("-j", "monitors"))
    second = next((m for m in outputs if m["name"] == "TP-SECOND"), None)
    assert second and [second["x"], second["y"], second["width"]] == [4000, 100, 1280], outputs
    assert second["reserved"] == [20, 40, 0, 0], second
    call("dispatch", "hl.dsp.focus({monitor='TP-SECOND'})")
    command(action="open", title="Edge", width=520, height=380)
    edge = window("Edge")
    assert edge["monitor"] == second["id"] and edge["at"] == [4000, 100], edge
    child("Auto-reserved", parent="Edge", centered_on="Edge", bounds=(4020, 140, 500, 340),
          requested=(700, 500), expected_size=(452, 292))
    command(action="open", title="Partial", width=520, height=380)
    partial = window("Partial")
    assert partial["at"] == [5000, 740], partial
    child("Auto-partial", parent="Partial", centered_on="Partial", bounds=(5000, 740, 280, 260),
          requested=(700, 500), expected_size=(232, 212))
    child("Auto-partial-small", parent="Partial", centered_on="Partial", bounds=(5000, 740, 280, 260),
          requested=(160, 120), expected_size=(160, 120))
    print("PASS second output and reserved edges", flush=True)
    assert not call("configerrors")
    (root / "results.json").write_text(json.dumps(checks, indent=2) + "\n")
    print("PASS", len(checks), "isolated initial-placement/lifecycle cases", flush=True)
    print("SKIP real app workflows, XWayland", flush=True)
finally:
    if fixture and fixture.poll() is None:
        fixture.terminate()
        try:
            fixture.wait(timeout=4)
        except subprocess.TimeoutExpired:
            fixture.kill()
            fixture.wait()
    if signature and proc and proc.poll() is None:
        try:
            call("dispatch", "hl.dsp.exit()")
            proc.wait(timeout=4)
        except (AssertionError, subprocess.TimeoutExpired, OSError):
            pass
    if proc and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
    log.close()
    fixture_log.close()
    print("SANDBOX_STOPPED", proc is None or proc.poll() is not None, flush=True)
