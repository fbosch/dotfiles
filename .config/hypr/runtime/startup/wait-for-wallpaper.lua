#!/usr/bin/env luajit
local root = os.getenv("HOME") .. "/.config/hypr"
package.path = root .. "/?.lua;" .. package.path

local socket = require("socket")
local ipc = require("runtime.lib.hypr-ipc")
local json = require("lib.json")
local wallpaper = { wallpaper = true, hyprpaper = true }

local function wait()
	local deadline = socket.gettime() + 2
	-- Socket2 has no replay. Subscribe first so a layer mapping during the
	-- snapshot cannot leave the apps waiting for a second monitor.
	local events = ipc.connect_event_socket()
	for _, output in pairs(json.decode(ipc.request("j/layers"))) do
		for _, layer in ipairs(output.levels["0"] or {}) do
			if wallpaper[layer.namespace] then
				return true
			end
		end
	end

	while true do
		local remaining = deadline - socket.gettime()
		if remaining <= 0 then
			return false
		end
		events:settimeout(remaining, "t")
		local line = events:receive("*l")
		if not line then
			return false
		end
		if wallpaper[line:match("^openlayer>>(.+)$")] then
			return true
		end
	end
end

local ok, ready = pcall(wait)
if not ok or not ready then
	io.stderr:write("Wallpaper not detected; starting optional apps anyway.\n")
end
