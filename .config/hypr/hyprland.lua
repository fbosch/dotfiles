-- Hyprland Lua entrypoint.

local config_dir = os.getenv("HOME") .. "/.config/hypr"

package.path = config_dir .. "/?.lua;" .. config_dir .. "/?/init.lua;" .. package.path

local ok, recorder = pcall(require, "benchmarks.startup-recorder")
local timing, measure = pcall(function()
	return ok and recorder.start_config()
end)
if not timing or type(measure) ~= "function" then
	measure = function(_, callback, ...)
		return callback(...)
	end
end

local function load(name)
	return measure(name, require, name)
end

local loader = load("rule_loader")

load("base")
load("plugins")
load("programs")
load("monitors")
load("layouts.ultrawide_master")
load("layouts.portrait_rows")
load("rules.workspace")
load("keybinds")
load("runtime.windows.minimized-state").register_lifecycle()
load("animations")

local generated = measure("generated-rules", loader.apply_window_rule_phase, config_dir, "generated")

load("rules")

load("environment")
load("appearance")
-- Config loading covers startup and reload; restore the in-session overlay without another reload.
measure("profile-overlay", load("profiles").apply_current)
load("rules.layer")
load("input")
load("autostart")

loader.report_results({ generated })
if timing and ok and recorder.finish_config then
	pcall(recorder.finish_config)
end
