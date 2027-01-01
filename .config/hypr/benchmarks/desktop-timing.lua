-- Collect optional systemd timings after login; the recorder owns campaign locking.
local function read(path)
	local f = io.open(path, "r")
	if not f then
		return nil
	end
	local value = f:read("*l")
	f:close()
	return type(value) == "string" and value or nil
end

local function quote(value)
	return "'" .. value:gsub("'", "'\\''") .. "'"
end

-- Compare only timestamped messages from the initial backend setup. These
-- wall-clock intervals overlap the boot-clock phases; never mix the clocks.
local function collect_backend(path, write)
	local log = io.open(path, "r")
	if not log then
		return
	end
	local created, started, modeset
	for line in log:lines() do
		local h, m, s, msg = line:match("@ (%d%d):(%d%d):(%d%d%.%d+) from aquamarine %]: (.*)")
		if h then
			local now = tonumber(h) * 3600 + tonumber(m) * 60 + tonumber(s)
			if msg == "Creating an Aquamarine backend!" then
				created = now
			elseif msg == "Starting the Aquamarine backend!" then
				started = now
			elseif msg:find("drm: Modesetting ", 1, true) then
				modeset = modeset or now
			elseif msg:find("backend: poll fd ", 1, true) then
				if
					created
					and started
					and modeset
					and created <= started
					and started <= modeset
					and modeset <= now
					and now - created < 10
				then
					write("backend-create-to-start", started - created)
					write("backend-start-to-first-modeset", modeset - started)
					write("backend-first-modeset-to-poll", now - modeset)
				end
				break
			end
		end
	end
	log:close()
end

local function collect_wallpaper(path, write)
	local trace = io.open(path, "r")
	if not trace then
		return
	end
	local first, cpu_start, loading, painting
	local decode, paint = 0, 0
	for line in trace:lines() do
		local stage, boot_us, cpu_us = line:match("^(%a+) (%d+) (%d+)$")
		if not stage then
			break
		end
		local now, cpu = tonumber(boot_us) / 1e6, tonumber(cpu_us) / 1e6
		if stage == "launcher" or stage == "exec" or stage == "connect" or stage == "direct" then
			write("swaybg-" .. stage, now)
		elseif stage == "load" then
			loading = now
			if not first then
				first, cpu_start = now, cpu
				write("swaybg-load", now)
			end
		elseif stage == "loaded" and loading then
			decode = decode + now - loading
			loading = nil
		elseif stage == "paint" then
			painting = now
		elseif stage == "painted" and painting then
			paint = paint + now - painting
			painting = nil
		elseif stage == "submitted" and first and not loading and not painting then
			write("swaybg-submitted", now)
			write("render-image-load", decode)
			write("render-cairo-paint", paint)
			write("render-other-preparation", math.max(0, now - first - decode - paint))
			write("render-batch-cpu", cpu - cpu_start)
			break
		end
	end
	trace:close()
end
local function collect(run)
	local start = tonumber(read(run .. "/compositor-start"))
	local boot = read("/proc/sys/kernel/random/boot_id")
	local session = read(run .. "/session")
	if not start or not boot or boot ~= read(run .. "/boot-id") or not session then
		return
	end
	-- systemd timestamps exclude suspend time; the recorder uses boot time.
	local ffi = require("ffi")
	ffi.cdef([[
 struct timing_timespec { long sec; long nsec; };
 int clock_gettime(int clock, struct timing_timespec *time);
 ]])
	local function clock(id)
		---@type { sec: integer, nsec: integer }
		local t = ffi.new("struct timing_timespec")
		assert(ffi.C.clock_gettime(id, t) == 0)
		return tonumber(t.sec) + tonumber(t.nsec) / 1e9
	end
	local offset = clock(7) - clock(1) -- CLOCK_BOOTTIME - CLOCK_MONOTONIC
	local function write(key, value)
		local f = io.open(run .. "/" .. key, "w")
		if f then
			f:write(string.format("%.6f\n", value))
			f:close()
		end
	end
	local function save(key, command)
		local pipe = io.popen("timeout 2 " .. command .. " --value 2>/dev/null")
		if not pipe then
			return
		end
		local micros = tonumber(pipe:read("*l") or "")
		pipe:close()
		if not micros or micros <= 0 then
			return
		end
		local value = micros / 1e6 + offset
		if math.abs(value - start) >= 120 then
			return
		end
		write(key, value)
	end
	local function unit(key, name, field)
		save(
			key,
			"systemctl --user show " .. quote(name) .. " -p " .. (field or "ExecMainStart") .. "TimestampMonotonic"
		)
	end
	local login = os.getenv("XDG_SESSION_ID")
	save(
		"login",
		"loginctl show-session " .. quote(login and login ~= "" and login or "auto") .. " -p TimestampMonotonic"
	)
	unit("uwsm", "wayland-wm-env@hyprland.desktop.service")
	unit("hyprland", "wayland-wm@hyprland.desktop.service")
	local runtime = os.getenv("XDG_RUNTIME_DIR")
	if runtime and session:match("^[%w_-]+$") then
		local dir = runtime .. "/hypr/" .. session
		local pid = read(dir .. "/hyprland.lock")
		local stat = pid and pid:match("^%d+$") and read("/proc/" .. pid .. "/stat")
		-- Linux /proc/PID/stat field 22 is boot time in user clock ticks.
		local fields = stat and stat:match("^%d+ %(.+%) (.+)$")
		if fields then
			ffi.cdef("unsigned long getauxval(unsigned long type);")
			local hz = tonumber(ffi.C.getauxval(17)) -- AT_CLKTCK
			local index = 3
			for field in fields:gmatch("%S+") do
				if index == 22 and hz > 0 then
					local born = tonumber(field) / hz
					if born <= start and start - born < 120 then
						write("compositor-process", born)
					end
					break
				end
				index = index + 1
			end
		end
		collect_backend(dir .. "/hyprland.log", write)
		collect_wallpaper(dir .. "/swaybg-timing", write)
		local decision = read(dir .. "/wallpaper-startup")
		if decision then
			local file = io.open(run .. "/wallpaper-startup", "w")
			if file then
				file:write(decision, "\n")
				file:close()
			end
		end
	end
	unit("graphical", "graphical-session.target", "ActiveEnter")
	unit("zen-start", "zen-prewarm.service")
	unit("zen-end", "zen-prewarm.service", "ExecMainExit")
	unit("waybar-start", "app-Hyprland-waybar-demand-" .. session .. ".service")
end

local phases = {
	{ "Login to desktop ready", "login", "ready" },
	{ "Login to UWSM environment", "login", "uwsm" },
	{ "UWSM environment to launch", "uwsm", "hyprland" },
	{ "Hyprland launch to start callback", "hyprland", "compositor-start" },
	{ "UWSM service to compositor process", "hyprland", "compositor-process" },
	{ "Compositor process to start callback", "compositor-process", "compositor-start" },
	{ "Lua entrypoint wall time", "config-begin", "config-end" },
	{ "Launch to graphical target", "hyprland", "graphical" },
	{ "Callback to desktop ready", "compositor-start", "ready" },
	{ "Callback to workspace routing", "compositor-start", "workspace-routed" },
	{ "Workspace routing", "routing-start", "workspace-routed" },
	{ "Callback to wallpaper layer", "compositor-start", "wallpaper-mapped" },
	{ "Callback to direct swaybg dispatch", "compositor-start", "swaybg-direct" },
	{ "Direct swaybg dispatch to Wayland connect", "swaybg-direct", "swaybg-connect" },
	{ "Callback to wallpaper launcher", "compositor-start", "swaybg-launcher" },
	{ "Wallpaper launcher to exec", "swaybg-launcher", "swaybg-exec" },
	{ "swaybg exec to Wayland connect", "swaybg-exec", "swaybg-connect" },
	{ "swaybg connect to first image", "swaybg-connect", "swaybg-load" },
	{ "swaybg image batch wall time", "swaybg-load", "swaybg-submitted" },
	{ "swaybg submission to layer", "swaybg-submitted", "wallpaper-mapped" },
	{ "Callback to AGS launcher", "compositor-start", "ags-start" },
	{ "AGS checks and startup lock", "ags-start", "ags-artifact-start" },
	{ "AGS artifact preparation", "ags-artifact-start", "ags-artifact-end" },
	{ "AGS launch through component init", "ags-artifact-end", "ags-component-host-main-complete" },
	{ "Callback to AGS ready", "compositor-start", "ags-component-host-main-complete" },
	{ "Callback to Waybar mapped", "compositor-start", "waybar-layer-mapped" },
	{ "Waybar request to layer", "waybar-request", "waybar-layer-mapped" },
	{ "Waybar process to layer", "waybar-start", "waybar-layer-mapped" },
	{ "Zen prewarm (parallel)", "zen-start", "zen-end" },
	{ "Routing to sound script end", "workspace-routed", "startup-actions-done" },
}

local function report(campaign, timeout)
	local totals, labels = {}, {}
	local function add(label, value)
		if not totals[label] then
			table.insert(labels, label)
			totals[label] = {}
		end
		table.insert(totals[label], value)
	end
	local function summarize(run, values, names)
		local failures = {}
		for _, key in ipairs({ "ags-init-failed", "boot-mismatch", "routing-failed", "timed-out" }) do
			if names[key] then
				table.insert(failures, key)
			end
		end
		if #failures > 0 then
			print(run .. ": excluded: " .. table.concat(failures, ", "))
			return
		end
		local start = values["compositor-start"]
		local routed = values["workspace-routed"]
		local ags = values["ags-component-host-main-complete"]
		if not start or not routed or not ags then
			print(run .. ": incomplete; waiting for compositor, workspace routing and AGS")
			return
		end
		local ready = math.max(ags, routed)
		if math.min(ags, routed) < start or ready - start > timeout then
			print(run .. ": invalid order or timeout; excluded")
			return
		end
		print(string.format("%s: desktop ready %.0f ms after hyprland.start", run, (ready - start) * 1000))
		if names["wallpaper-startup"] then
			print(run .. ": wallpaper " .. read(campaign .. "/" .. run .. "/wallpaper-startup"))
		end
		values.ready = ready
		for _, phase in ipairs(phases) do
			local a, b = values[phase[2]], values[phase[3]]
			if a and b and b >= a and b - a <= timeout then
				add(phase[1], (b - a) * 1000)
			end
		end
		local keys = {}
		for name in pairs(values) do
			table.insert(keys, name)
		end
		table.sort(keys)
		for _, name in ipairs(keys) do
			local component = name:match("^ags%-component%.(.+)")
			local wall = name:match("^config%-wall%.(.+)")
			local cpu = name:match("^config%-(.+)")
			local backend = name:match("^backend%-(.+)")
			local render = name:match("^render%-(.+)")
			if render then
				add("swaybg: " .. render, values[name] * 1000)
			elseif backend then
				add("Aquamarine: " .. backend, values[name] * 1000)
			elseif component then
				add("AGS init: " .. component, values[name] / 1000)
			elseif wall then
				add("Lua wall: " .. wall, values[name])
			elseif cpu and cpu ~= "begin" and cpu ~= "end" then
				add("Lua CPU: " .. cpu, values[name])
			end
		end
	end
	-- Read only flat, regular marker files. Never follow links out of the campaign.
	local runs = {}
	local pipe = assert(io.popen("find " .. quote(campaign) .. " -mindepth 2 -maxdepth 2 -type f -printf '%P\\n'"))
	for path in pipe:lines() do
		local run, name = path:match("^(run%-%d+)/([%w._-]+)$")
		if run and name then
			runs[run] = runs[run] or { values = {}, names = {} }
			runs[run].names[name] = true
			runs[run].values[name] = tonumber(read(campaign .. "/" .. path))
		end
	end
	pipe:close()
	for i = 1, 3 do
		local run = "run-" .. i
		local data = runs[run]
		if data then
			summarize(run, data.values, data.names)
		end
	end
	if #labels == 0 then
		return
	end
	print("Median [min, max] in ms. Phases overlap; Lua plugin times are included in plugins.")
	for _, label in ipairs(labels) do
		local samples = totals[label]
		table.sort(samples)
		local n = #samples
		local median = (samples[math.floor((n + 1) / 2)] + samples[math.floor((n + 2) / 2)]) / 2
		print(string.format("%s: %.2f [%.2f, %.2f] (n=%d)", label, median, samples[1], samples[n], n))
	end
end

if arg[1] == "collect" then
	collect(arg[2])
elseif arg[1] == "report" then
	report(arg[2], assert(tonumber(arg[3])))
else
	error("expected collect or report")
end
