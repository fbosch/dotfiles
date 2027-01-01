local async = require("lib.async")
local roles = require("lib.monitor_role")
local gaming = require("gaming.policies")
local primary = roles.name_for(roles.ultrawide)
local portrait = roles.name_for(roles.portrait)

local function placed(workspace, output)
	return workspace and workspace.monitor and workspace.monitor.name == output
end

local function correct(name, output)
	-- Leave absent workspaces to the declarative rules when first opened.
	local workspace = hl.get_workspace(name)
	if workspace and not placed(workspace, output) then
		hl.dispatch(hl.dsp.workspace.move({ workspace = name, monitor = output }))
	end
end

local function showing(monitor, name)
	return monitor and monitor.active_workspace and monitor.active_workspace.name == name
end

local function reconcile(wide)
	correct("1", portrait)
	correct("2", primary)
	correct(gaming.workspace, primary)
	if not showing(hl.get_monitor(portrait), "1") then
		hl.dispatch(hl.dsp.focus({ workspace = "1" }))
	end
	if not showing(hl.get_monitor(primary), "2") then
		hl.dispatch(hl.dsp.focus({ workspace = "2" }))
	end
	if not hl.get_monitor(primary).focused then
		hl.dispatch(hl.dsp.focus({ monitor = primary }))
	end

	local cursor = hl.get_cursor_pos()
	local x = wide.x + math.floor(wide.width / wide.scale / 2)
	local y = wide.y + math.floor(wide.height / wide.scale / 2)
	if cursor and (cursor.x ~= x or cursor.y ~= y) then
		hl.dispatch(hl.dsp.cursor.move({ x = x, y = y }))
	end
	local game = hl.get_workspace(gaming.workspace)
	local target = hl.get_monitor(primary)
	return showing(hl.get_monitor(portrait), "1")
		and showing(target, "2")
		and target.focused
		and (not game or placed(game, primary))
end

return function(done)
	local pending = false

	local function attempt()
		if not pending then
			return
		end
		local wide, tall = hl.get_monitor(primary), hl.get_monitor(portrait)
		if not (wide and wide.enabled and tall and tall.enabled) then
			return
		end
		pending = false
		local ok, routed = pcall(reconcile, wide)
		if not ok then
			print("Startup workspace routing failed: " .. tostring(routed))
		end
		done(ok and routed or false)
	end

	hl.on("monitor.added", attempt)

	return function()
		pending = true
		attempt()
		if pending then
			-- Bound the startup window; never correct a later hotplug.
			async.defer(function()
				attempt()
				if pending then
					pending = false
					done(false)
				end
			end, 3000)
		end
	end
end
