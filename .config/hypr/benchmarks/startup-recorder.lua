local helper = os.getenv("HOME") .. "/.config/hypr/benchmarks/startup-recorder.sh"

local function quote(value)
	return "'" .. value:gsub("'", "'\\''") .. "'"
end

local function timestamp()
	local file = assert(io.open("/proc/uptime", "r"))
	local value = file:read("*l") or ""
	file:close()

	local seconds, fraction = value:match("^(%d+)%.(%d+)")
	assert(seconds and fraction, "invalid /proc/uptime value")
	fraction = fraction:sub(1, 9)
	return seconds .. "." .. fraction .. string.rep("0", 9 - #fraction)
end

local function session_id()
	local value = os.getenv("HYPRLAND_INSTANCE_SIGNATURE") or ""
	if not value:match("^[%w._-]+$") or #value > 200 then
		return nil
	end
	return value
end

local function command(action, marker)
	local session = assert(session_id(), "missing Hyprland session identity")
	local args = { quote(helper), quote(action), quote(session) }
	if marker then
		table.insert(args, quote(marker))
	end
	table.insert(args, quote(timestamp()))
	return table.concat(args, " ")
end

local recorder = {}
local phases

local function state_root()
	local base = os.getenv("XDG_STATE_HOME")
	if not base or base == "" then
		base = os.getenv("HOME") .. "/.local/state"
	end
	return base .. "/hypr-startup-benchmark"
end

local function mode()
	local file = io.open(state_root() .. "/armed", "r")
	if not file then
		return false
	end
	local value = file:read("*l") or "eager"
	file:close()
	return value
end

function recorder.armed()
	return not not mode()
end

function recorder.desktop()
	return mode() == "desktop"
end

function recorder.wrap_swaybg(launch)
	local root = state_root()
	local current = assert(io.open(root .. "/current", "r"))
	local campaign = current:read("*l")
	current:close()
	if not campaign or not campaign:match("^%w[%w._-]*$") then
		return launch
	end
	local probe = root .. "/campaigns/" .. campaign .. "/swaybg-timing.so"
	if not require("lib.fs").exists(probe) then
		return launch
	end
	local path = require("runtime.lib.hypr-ipc").instance_path("swaybg-timing")
	local trace = assert(io.open(path, "w"))
	trace:write("direct ", string.format("%.0f", tonumber(timestamp()) * 1e6), " 0\n")
	trace:close()
	local preload = os.getenv("LD_PRELOAD")
	if preload and preload ~= "" then
		probe = probe .. ":" .. preload
	end
	return "env " .. quote("SWAYBG_STARTUP_TRACE=" .. path) .. " " .. quote("LD_PRELOAD=" .. probe) .. " " .. launch
end
-- Keep startup instrumentation synchronous in memory, then export once on start.
-- /proc/uptime has 10 ms resolution; os.clock measures process CPU, not wall time.
local function measure(name, callback, ...)
	local before = tonumber(timestamp())
	local cpu = os.clock()
	local result = callback(...)
	local elapsed = os.clock() - cpu
	local wall = tonumber(timestamp()) - before
	table.insert(phases, quote(name .. "=" .. string.format("%.3f", elapsed * 1000):gsub(",", ".")))
	table.insert(phases, quote("wall." .. name .. "=" .. string.format("%.0f", wall * 1000)))
	return result
end

function recorder.start_config()
	if not recorder.desktop() then
		return
	end
	phases = { quote("begin=" .. timestamp()) }
	-- Timestamp existing Aquamarine messages without enabling additional logging.
	hl.config({ debug = { disable_time = false } })
	return measure
end

function recorder.load_plugin(name)
	if phases then
		return measure(name, require, name)
	end
	return require(name)
end

function recorder.finish_config()
	if phases then
		table.insert(phases, quote("end=" .. timestamp()))
	end
end

function recorder.mark_wallpaper()
	return command("mark", "wallpaper-mapped")
end

function recorder.wrap_ags_command(command_value)
	local session = assert(session_id(), "missing Hyprland session identity")
	return "env HYPR_STARTUP_BENCHMARK_SESSION=" .. quote(session) .. " " .. command_value
end

function recorder.begin()
	return command("begin") .. (phases and " " .. table.concat(phases, " ") or "")
end

function recorder.mark_waybar_request()
	if recorder.desktop() then
		os.execute(command("mark", "waybar-request") .. " >/dev/null 2>&1 &")
	end
end
function recorder.mark_waybar_layer_mapped()
	return command("mark", "waybar-layer-mapped")
end

return recorder
