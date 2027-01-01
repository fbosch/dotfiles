local command = require("lib.command")
local fs = require("lib.fs")
local json = require("lib.json")
local M = {}

local binary = "/run/current-system/sw/bin/swaybg"
local modes = { fill = true, fit = true, stretch = true, tile = true }

-- At hyprland.start only the first output may have a mode. swaybg listens
-- for later wl_output announcements, so send all saved rules immediately.
local function compatible_outputs(saved, monitors)
	if #saved == 0 then
		return false
	end
	local by_name = {}
	for _, output in ipairs(saved) do
		by_name[output.name] = output
	end
	for _, monitor in ipairs(monitors) do
		if monitor.name ~= "FALLBACK" and monitor.width > 0 and monitor.height > 0 then
			local output = by_name[monitor.name]
			if
				not output
				or output.width ~= monitor.width
				or output.height ~= monitor.height
				or output.transform ~= monitor.transform
				or output.scale ~= monitor.scale
			then
				return false
			end
			by_name[monitor.name] = nil
		end
	end
	return true
end

-- Cache data is not a shell command. Only accept Vicinae's fixed argument
-- groups and local, content-addressed files; quote each argument separately.
function M.prepare(state, monitors, layers, directory)
	if state.renderer ~= "auto" and state.renderer ~= "swaybg" then
		return nil, "renderer"
	end
	for _, layer in ipairs(layers) do
		if layer.namespace == "wallpaper" or layer.namespace == "hyprpaper" then
			return nil, "active-layer"
		end
	end
	local plan = state.swaybg
	if not plan then
		return nil, "no-plan"
	end
	if not compatible_outputs(plan.monitors, monitors) then
		return nil, "display-mismatch"
	end
	local args = plan.args
	if #args == 0 or #args % 6 ~= 0 then
		return nil, "invalid-arguments"
	end
	local parts = { binary }
	for i = 1, #args, 6 do
		local name, path, mode = args[i + 1], args[i + 3], args[i + 5]
		if args[i] ~= "-o" or args[i + 2] ~= "-i" or args[i + 4] ~= "-m" or not modes[mode] then
			return nil, "invalid-mode"
		end
		if name ~= "*" and not name:match("^[%w_.-]+$") then
			return nil, "invalid-output"
		end
		local file = path:sub(#directory + 1)
		local digest = file:match("^(%x+)%.[%w.]+$")
		if path:sub(1, #directory) ~= directory or not digest or #digest ~= 64 then
			return nil, "invalid-path"
		end
		local image = io.open(path, "rb")
		if not image then
			return nil, "missing-image"
		end
		local bytes = image:seek("end")
		image:close()
		if not bytes or bytes == 0 or bytes ~= plan.sizes[path] then
			return nil, "size-mismatch"
		end
		table.insert(parts, command.line("-o", name, "-i", path, "-m", mode))
	end
	return table.concat(parts, " "), "prepared"
end

local function describe(outputs)
	local result = {}
	for _, m in ipairs(outputs) do
		table.insert(result, string.format("%s:%sx%s/t%s/s%s", m.name, m.width, m.height, m.transform, m.scale))
	end
	return table.concat(result, ",")
end

local function prepare_startup(info)
	if not fs.exists(binary) then
		return nil, "missing-binary"
	end
	local home = os.getenv("HOME")
	local state = os.getenv("XDG_STATE_HOME")
	if not state or state == "" then
		state = home .. "/.local/state"
	end
	local input = io.open(state .. "/vicinae/local-wallpaper/layout.json", "r")
	if not input then
		return nil, "missing-layout"
	end
	local data = input:read(65536)
	input:close()
	local layout = json.decode_or(data, nil)
	if type(layout) ~= "table" then
		return nil, "invalid-layout"
	end
	local monitors = hl.get_monitors() or {}
	info.saved = layout.swaybg and layout.swaybg.monitors or {}
	info.current = monitors
	return M.prepare(layout, monitors, hl.get_layers(), home .. "/.cache/vicinae/local-wallpaper/images/")
end

local function record(info, reason)
	local path = require("runtime.lib.hypr-ipc").instance_path("wallpaper-startup")
	local line =
		string.format("decision=%s saved=[%s] current=[%s]\n", reason, describe(info.saved), describe(info.current))
	local file = assert(io.open(path, "w"))
	file:write(line)
	file:close()
end

function M.startup()
	local info = { saved = {}, current = {} }
	local ok, launch, reason = pcall(prepare_startup, info)
	pcall(record, info, ok and reason or "invalid-state")
	if ok then
		return launch, reason
	end
	return nil, "invalid-state"
end

return M
