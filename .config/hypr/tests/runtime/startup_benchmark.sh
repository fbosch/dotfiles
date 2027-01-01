#!/usr/bin/env bash

set -euo pipefail

hypr_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
recorder="$hypr_dir/benchmarks/startup-recorder.sh"
state_dir="$(mktemp -d)"
trap 'rm -rf "$state_dir"' EXIT

run_recorder() {
  HYPRLAND_INSTANCE_SIGNATURE="current-session" HYPR_STARTUP_BENCHMARK_STATE_DIR="$state_dir" "$recorder" "$@"
}

run_recorder arm
campaign="$state_dir/campaigns/$(<"$state_dir/current")"

# The session used to arm the campaign cannot create a login sample.
run_recorder mark current-session waybar-layer-mapped 1.000000000
[[ -z "$(find "$campaign" -mindepth 1 -maxdepth 1 -type d -name 'run-*' -print -quit)" ]]

# Markers may finish before begin's asynchronous helper without being lost.
run_recorder mark login-1 waybar-layer-mapped 11.000000000
run_recorder begin login-1 10.000000000
run_recorder mark login-1 waybar-layer-mapped 12.000000000
run_recorder mark login-1 ags-component-host-main-complete 13.000000000
[[ "$(<"$campaign/run-1/waybar-layer-mapped")" == "11.000000000" ]]

# Repeated callbacks in the same compositor session cannot overwrite milestones.
run_recorder mark login-1 ags-component-host-main-complete 14.000000000
run_recorder mark login-1 waybar-layer-mapped 131.000000000
[[ "$(<"$campaign/run-1/ags-component-host-main-complete")" == "13.000000000" ]]
[[ ! -e "$campaign/run-1/timed-out" ]]

run_recorder begin login-2 20.000000000
run_recorder mark login-2 waybar-layer-mapped 19.000000000
run_recorder mark login-2 ags-component-host-main-complete 21.000000000

run_recorder begin login-3 30.000000000
report="$(run_recorder report)"
grep -Fq 'run-1: Waybar layer mapped 1000 ms; AGS component-host main complete 3000 ms' <<<"$report"
grep -Fq 'run-2: invalid monotonic ordering or duration; excluded' <<<"$report"
grep -Fq 'run-3: incomplete (compositor=recorded, waybar=missing, ags=missing)' <<<"$report"
grep -Fq 'n=1' <<<"$report"

run_recorder mark login-3 waybar-layer-mapped 151.000000000
report="$(run_recorder report)"
grep -Fq 'run-3: timed out after 120 s (compositor=recorded, waybar=missing, ags=missing)' <<<"$report"

run_recorder disarm
run_recorder mark login-3 waybar-layer-mapped 31.000000000
[[ ! -e "$campaign/run-3/waybar-layer-mapped" ]]

# A fully valid three-run campaign automatically stops accepting observations.
run_recorder arm
campaign="$state_dir/campaigns/$(<"$state_dir/current")"
run_recorder begin complete-1 10.000000000
run_recorder mark complete-1 waybar-layer-mapped 11.000000000
run_recorder mark complete-1 ags-component-host-main-complete 12.000000000
run_recorder begin complete-2 20.000000000
run_recorder mark complete-2 waybar-layer-mapped 21.000000000
run_recorder mark complete-2 ags-component-host-main-complete 22.000000000
run_recorder begin complete-3 30.000000000
run_recorder mark complete-3 waybar-layer-mapped 31.000000000
run_recorder mark complete-3 ags-component-host-main-complete 32.000000000
[[ ! -e "$state_dir/armed" ]]
grep -Fq 'n=3' < <(run_recorder report)

fake_bin="$state_dir/bin"
mkdir -p "$fake_bin"
cat >"$fake_bin/hyprctl" <<'EOF'
#!/usr/bin/env bash
if [[ "${FAKE_WAYBAR_MAPPED:-false}" == "true" ]]; then
  printf '%s\n' '{"DP-2":{"levels":{"0":[{"namespace":"waybar"}]}}}'
else
  printf '%s\n' '{}'
fi
EOF
cat >"$fake_bin/systemctl" <<'EOF'
#!/usr/bin/env bash
[[ "${FAKE_WAYBAR_SERVICE_ACTIVE:-false}" == "true" ]]
EOF
chmod +x "$fake_bin/hyprctl" "$fake_bin/systemctl"

PATH="$fake_bin:$PATH" run_recorder arm lazy-waybar
campaign="$state_dir/campaigns/$(<"$state_dir/current")"
for run in 1 2 3; do
  run_recorder begin "lazy-$run" "$((run * 10)).000000000"
  PATH="$fake_bin:$PATH" run_recorder mark "lazy-$run" ags-component-host-main-complete "$((run * 10 + 2)).000000000"
  [[ "$(<"$campaign/run-$run/waybar-at-ags-ready")" == "absent" ]]
  [[ ! -e "$campaign/run-$run/waybar-layer-mapped" ]]
done
[[ ! -e "$state_dir/armed" ]]
report="$(run_recorder report)"
grep -Fq 'run-1: Waybar absent at AGS readiness; AGS component-host main complete 2000 ms' <<<"$report"
grep -Fq 'Waybar absent at AGS readiness: 3/3 complete runs' <<<"$report"
grep -Fq 'AGS component-host main complete: median 2000 ms; range 2000–2000 ms (n=3)' <<<"$report"

PATH="$fake_bin:$PATH" run_recorder arm lazy-waybar
campaign="$state_dir/campaigns/$(<"$state_dir/current")"
run_recorder begin mapped-lazy 10.000000000
FAKE_WAYBAR_MAPPED=true PATH="$fake_bin:$PATH" \
  run_recorder mark mapped-lazy ags-component-host-main-complete 12.000000000
[[ "$(<"$campaign/run-1/waybar-at-ags-ready")" == "mapped" ]]
run_recorder begin service-lazy 20.000000000
FAKE_WAYBAR_SERVICE_ACTIVE=true PATH="$fake_bin:$PATH" \
  run_recorder mark service-lazy ags-component-host-main-complete 22.000000000
[[ "$(<"$campaign/run-2/waybar-at-ags-ready")" == "service-active" ]]
report="$(run_recorder report)"
grep -Fq 'run-1: Waybar state at AGS readiness was mapped; excluded' <<<"$report"
grep -Fq 'run-2: Waybar state at AGS readiness was service-active; excluded' <<<"$report"
grep -Fq 'summary: no comparable complete runs' <<<"$report"
run_recorder disarm

set +e
invalid_mode_output="$(run_recorder arm unknown 2>&1)"
invalid_mode_status=$?
set -e
[[ "$invalid_mode_status" -eq 2 ]]
[[ "$invalid_mode_output" == *'unknown capture mode: unknown'* ]]

run_recorder arm desktop
campaign="$state_dir/campaigns/$(<"$state_dir/current")"
run_recorder begin current-session 8.000000000
run_recorder mark desktop-1 workspace-routed 10.250000000 start=10.1
run_recorder begin desktop-1 10.000000000 begin=9.80 end=9.95 plugins=1.500 wall.plugins=10
mkdir "$state_dir/generation"
printf '%s\n' cache-hit=1 boundary.bun-entry=10.4 boundary.bun-finish=10.5 cache.traversal=12500 cache.hashing=18250 cache.verification=5100 cache.publication=750 >"$state_dir/generation/cache-timing"
AGS_RUNTIME_ARTIFACT_GENERATION_DIR="$state_dir/generation" run_recorder mark desktop-1 ags-component-host-main-complete 11.000000000 component.clock=1250 artifact-start=10.3 artifact-end=10.6 \
  boundary.lock-wait=10.31 boundary.lock-held=10.33 boundary.bun-start=10.35 boundary.bun-end=10.57 \
  boundary.host-exec=10.62 boundary.bootstrap-entry=10.72 boundary.gjs-entry=10.8 launch.bundle-evaluation=42500 launch.css=2500 launch.app-start-to-main=14000
run_recorder begin desktop-2 20.000000000
run_recorder mark desktop-2 ags-component-host-main-complete 21.000000000
run_recorder mark desktop-2 workspace-routed 22.000000000
run_recorder begin desktop-3 30.000000000
run_recorder mark desktop-3 workspace-routed 30.100000000
run_recorder mark desktop-3 waybar-layer-mapped 30.200000000
[[ -e "$state_dir/armed" ]]
run_recorder mark desktop-3 ags-component-host-main-complete 33.000000000
[[ ! -e "$state_dir/armed" ]]
run_recorder mark desktop-3 startup-actions-done 35.100000000
run_recorder mark desktop-3 waybar-layer-mapped 999.000000000
printf '9.0\n' >"$campaign/run-1/login"
printf '9.3\n' >"$campaign/run-1/compositor-process"
report="$(run_recorder report)"
grep -Fq 'Callback to desktop ready: 2000.00 [1000.00, 3000.00] (n=3)' <<<"$report"
grep -Fq 'Login to desktop ready: 2000.00' <<<"$report"
grep -Fq 'Lua CPU: plugins: 1.50' <<<"$report"
grep -Fq 'AGS init: clock: 1.25' <<<"$report"
grep -Fq 'Routing to sound script end: 5000.00' <<<"$report"
grep -Fq 'AGS artifact preparation: 300.00' <<<"$report"
grep -Fq 'run-1: AGS cache hit' <<<"$report"
grep -Fq 'AGS shell: acquire lock: 20.00' <<<"$report"
grep -Fq 'AGS Bun: spawn to script entry: 50.00' <<<"$report"
grep -Fq 'AGS Bun: finish to shell return: 70.00' <<<"$report"
grep -Fq 'AGS runtime: spawn to bootstrap: 100.00' <<<"$report"
grep -Fq 'AGS runtime: spawn to bundle entry: 180.00' <<<"$report"
grep -Fq 'AGS launch: bundle-evaluation: 42.50' <<<"$report"
grep -Fq 'AGS launch: css: 2.50' <<<"$report"
grep -Fq 'AGS launch: app-start-to-main: 14.00' <<<"$report"
grep -Fq 'AGS cache: traversal: 12.50 [12.50, 12.50] (n=1)' <<<"$report"
grep -Fq 'AGS cache: hashing: 18.25' <<<"$report"
grep -Fq 'AGS cache: verification: 5.10' <<<"$report"
grep -Fq 'AGS cache: publication: 0.75' <<<"$report"
grep -Fq 'Login to compositor process: 300.00' <<<"$report"
grep -Fq 'Login to start callback: 1000.00' <<<"$report"
grep -Fq 'Compositor process to start callback: 700.00' <<<"$report"

# Collect the first backend setup only, not subsequent display changes.
fixture="$state_dir/backend"
mkdir -p "$fixture/hypr/session" "$fixture/run-1"
cp /proc/sys/kernel/random/boot_id "$fixture/run-1/boot-id"
printf 'session\n' >"$fixture/run-1/session"
cp "$campaign/run-1/"{compositor-start,ags-component-host-main-complete,workspace-routed} "$fixture/run-1/"
cat >"$fixture/hypr/session/hyprland.log" <<'LOG'
DEBUG @ 01:55:59.600000000 from aquamarine ]: Creating an Aquamarine backend!
DEBUG @ 01:55:59.800000000 from aquamarine ]: Starting the Aquamarine backend!
DEBUG @ 01:56:00.100000000 from aquamarine ]: drm: Modesetting HDMI-A-2 with 2560x1440@59.95Hz
DEBUG @ 01:56:00.200000000 from aquamarine ]: drm: Modesetting DP-2 with 3440x1440@164.90Hz
DEBUG @ 01:56:00.250000000 from aquamarine ]: backend: poll fd 13 for implementation headless
DEBUG @ 01:56:03.250000000 from aquamarine ]: backend: poll fd 14 for session
LOG
printf 'decision=prepared saved=[DP-2,HDMI-A-2] current=[DP-2]\n' >"$fixture/hypr/session/wallpaper-startup"
printf '10.250000000\n' >"$fixture/run-1/wallpaper-mapped"
XDG_RUNTIME_DIR="$fixture" luajit "$hypr_dir/benchmarks/desktop-timing.lua" collect "$fixture/run-1"
backend_report="$(luajit "$hypr_dir/benchmarks/desktop-timing.lua" report "$fixture" 120)"
grep -Fq 'Aquamarine: create-to-start: 200.00' <<<"$backend_report"
grep -Fq 'Aquamarine: start-to-first-modeset: 300.00' <<<"$backend_report"
grep -Fq 'Aquamarine: first-modeset-to-poll: 150.00' <<<"$backend_report"
grep -Fq 'Callback to wallpaper layer: 250.00' <<<"$backend_report"
grep -Fq 'run-1: wallpaper decision=prepared saved=[DP-2,HDMI-A-2] current=[DP-2]' <<<"$backend_report"
run_recorder arm desktop
run_recorder begin bad-login 10.000000000
run_recorder mark bad-login routing-failed 10.100000000
run_recorder mark bad-login ags-init-failed 11.000000000
grep -Fq 'excluded: ags-init-failed, routing-failed' < <(run_recorder report)
run_recorder disarm
runtime_dir="$state_dir/runtime"
mkdir -p \
	"$runtime_dir/hypr/login-lua" \
	"$runtime_dir/hypr/unarmed-lua" \
	"$runtime_dir/hypr/faulty-load" \
	"$runtime_dir/hypr/faulty-callback"

commands_file="$state_dir/commands"
mkdir -p "$state_dir/home/.local/state/hypr-startup-benchmark"
printf 'desktop\n' >"$state_dir/home/.local/state/hypr-startup-benchmark/armed"
HYPR_DIR="$hypr_dir" COMMANDS_FILE="$commands_file" HOME="$state_dir/home" \
  XDG_RUNTIME_DIR="$runtime_dir" XDG_STATE_HOME="$state_dir/home/.local/state" \
  HYPRLAND_INSTANCE_SIGNATURE="login-lua" luajit - <<'LUA'
local root = assert(os.getenv("HYPR_DIR"))
package.path = root .. "/?.lua;" .. root .. "/?/init.lua;" .. package.path
local events = {}
package.loaded["lib.system"] = { hostname = function() return "rvn-pc" end }
local function monitor(name)
  local wide = name == "DP-2"
  return { name = name, enabled = true, focused = wide, active_workspace = {name = wide and "2" or "1"},
    x = 0, y = 0, width = 3440, height = 1440, scale = 1 }
end
hl = {
  get_monitor = monitor,
  get_workspace = function(name)
    if name == "1" or name == "2" then
      return { monitor = monitor(name == "1" and "HDMI-A-2" or "DP-2") }
    end
  end,
  get_cursor_pos = function() return { x = 1720, y = 720 } end,
  exec_cmd = function(command)
    local file = assert(io.open(assert(os.getenv("COMMANDS_FILE")), "a"))
    file:write(command, "\n")
    file:close()
  end,
  on = function(name, callback)
    events[name] = callback
  end,
}
require("autostart")
assert(events["config.reloaded"] == nil)
assert(type(events["layer.opened"]) == "function")
assert(type(events["layer.closed"]) == "function")
events["hyprland.start"]()
local command_count = 0
for _ in io.lines(assert(os.getenv("COMMANDS_FILE"))) do
  command_count = command_count + 1
end
events["hyprland.start"]()
local repeated_count = 0
for _ in io.lines(assert(os.getenv("COMMANDS_FILE"))) do
  repeated_count = repeated_count + 1
end
assert(repeated_count == command_count)
events["layer.opened"]({ namespace = "waybar" })
events["layer.closed"]({ namespace = "waybar" })
LUA
[[ "$(head -n 1 "$commands_file")" == *"startup-recorder.sh' 'begin' 'login-lua'"* ]]
grep -Fq "startup-recorder.sh' 'mark' 'login-lua' 'waybar-layer-mapped'" "$commands_file"
grep -Fq "/runtime/session/app.sh session env HYPR_STARTUP_BENCHMARK_SESSION='login-lua' ~/.config/ags/start-daemons.sh" "$commands_file"
grep -Fq "startup-recorder.sh' 'mark' 'login-lua' 'workspace-routed'" "$commands_file"
grep -Fq "HYPR_STARTUP_BENCHMARK_SESSION='login-lua' " "$commands_file"
[[ "$(grep -c 'startup-desktop-ready.sh' "$commands_file")" == 1 ]]
grep -Fq 'runtime/desktop/waybar-monitor.sh' "$commands_file"
grep -Fq "waybar-monitor.sh' 'layer-opened'" "$commands_file"
grep -Fq "waybar-monitor.sh' 'layer-closed'" "$commands_file"
if grep -Fq '/runtime/session/app.sh session waybar' "$commands_file"; then
  exit 1
fi

unarmed_commands="$state_dir/unarmed-commands"
HYPR_DIR="$hypr_dir" COMMANDS_FILE="$unarmed_commands" HOME="$state_dir/unarmed-home" \
  XDG_RUNTIME_DIR="$runtime_dir" XDG_STATE_HOME="$state_dir/unarmed-home/.local/state" \
  HYPRLAND_INSTANCE_SIGNATURE="unarmed-lua" luajit - <<'LUA'
local root = assert(os.getenv("HYPR_DIR"))
package.path = root .. "/?.lua;" .. root .. "/?/init.lua;" .. package.path
local events = {}
hl = {
  get_monitor = function() return nil end,
  exec_cmd = function(command)
    local file = assert(io.open(assert(os.getenv("COMMANDS_FILE")), "a"))
    file:write(command, "\n")
    file:close()
  end,
  on = function(name, callback)
    events[name] = callback
  end,
}
require("autostart")
assert(type(events["layer.opened"]) == "function")
assert(type(events["layer.closed"]) == "function")
events["hyprland.start"]()
LUA
if grep -Fq 'startup-recorder.sh' "$unarmed_commands"; then
  exit 1
fi
grep -Fq '/runtime/session/app.sh session ~/.config/ags/start-daemons.sh' "$unarmed_commands"
grep -Fq 'runtime/desktop/waybar-monitor.sh' "$unarmed_commands"
if grep -Fq '/runtime/session/app.sh session waybar' "$unarmed_commands"; then
  exit 1
fi

# Recorder load failures must not block the normal desktop launch path.
faulty_load_commands="$state_dir/faulty-load-commands"
HYPR_DIR="$hypr_dir" COMMANDS_FILE="$faulty_load_commands" XDG_RUNTIME_DIR="$runtime_dir" \
  HYPRLAND_INSTANCE_SIGNATURE="faulty-load" luajit - <<'LUA'
local root = assert(os.getenv("HYPR_DIR"))
package.path = root .. "/?.lua;" .. root .. "/?/init.lua;" .. package.path
package.preload["benchmarks.startup-recorder"] = function()
  error("simulated recorder load failure")
end
local events = {}
hl = {
  get_monitor = function() return nil end,
  exec_cmd = function(command)
    local file = assert(io.open(assert(os.getenv("COMMANDS_FILE")), "a"))
    file:write(command, "\n")
    file:close()
  end,
  on = function(name, callback)
    events[name] = callback
  end,
}
require("autostart")
assert(type(events["layer.opened"]) == "function")
assert(type(events["layer.closed"]) == "function")
events["hyprland.start"]()
LUA
grep -Fq '/runtime/session/app.sh session ~/.config/ags/start-daemons.sh' "$faulty_load_commands"
if grep -Fq 'startup-recorder.sh' "$faulty_load_commands"; then
  exit 1
fi

# Recorder generation and dispatch failures must not block app startup or escape event handlers.
faulty_callback_commands="$state_dir/faulty-callback-commands"
HYPR_DIR="$hypr_dir" COMMANDS_FILE="$faulty_callback_commands" XDG_RUNTIME_DIR="$runtime_dir" \
  HYPRLAND_INSTANCE_SIGNATURE="faulty-callback" luajit - <<'LUA'
local root = assert(os.getenv("HYPR_DIR"))
package.path = root .. "/?.lua;" .. root .. "/?/init.lua;" .. package.path
package.preload["benchmarks.startup-recorder"] = function()
  return {
    armed = function() return true end,
    wrap_ags_command = function(command) return command end,
    begin = function() return "benchmark-command" end,
    mark_waybar_layer_mapped = function() error("simulated marker failure") end,
  }
end
local events = {}
hl = {
  get_monitor = function() return nil end,
  exec_cmd = function(command)
    if command == "benchmark-command" then error("simulated dispatch failure") end
    local file = assert(io.open(assert(os.getenv("COMMANDS_FILE")), "a"))
    file:write(command, "\n")
    file:close()
  end,
  on = function(name, callback)
    events[name] = callback
  end,
}
require("autostart")
events["hyprland.start"]()
events["layer.opened"]({ namespace = "waybar" })
LUA
grep -Fq '/runtime/session/app.sh session ~/.config/ags/start-daemons.sh' "$faulty_callback_commands"
if grep -Fq 'startup-recorder.sh' "$faulty_callback_commands"; then
  exit 1
fi
