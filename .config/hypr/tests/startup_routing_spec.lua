local root = debug.getinfo(1, "S").source:sub(2):match("^(.*)/tests/startup_routing_spec%.lua$") or ".config/hypr"

local function fixture()
	local wide =
		{ name = "DP-2", enabled = true, focused = true, x = 1440, y = 500, width = 3440, height = 1440, scale = 1 }
	local tall = { name = "HDMI-A-2", enabled = true }
	local screens = { [wide.name] = wide, [tall.name] = tall }
	local workspaces = { ["1"] = { name = "1", monitor = tall }, ["2"] = { name = "2", monitor = wide } }
	tall.active_workspace, wide.active_workspace = workspaces["1"], workspaces["2"]
	local state = { wide = wide, tall = tall, workspaces = workspaces, cursor = { x = 3160, y = 1220 } }
	local timers, events, results, actions = {}, {}, {}, {}
	local modules = {
		["lib.monitor_role"] = dofile(root .. "/lib/monitor_role.lua"),
		["gaming.policies"] = { workspace = "10" },
		["lib.async"] = {
			defer = function(callback, delay)
				timers[delay] = callback
			end,
		},
	}
	local function action(kind)
		return function(args)
			args.kind = kind
			return args
		end
	end
	local hl = {
		on = function(event, callback)
			events[event] = callback
		end,
		get_monitor = function(name)
			return screens[name]
		end,
		get_workspace = function(name)
			return workspaces[name]
		end,
		get_cursor_pos = function()
			return state.cursor
		end,
		dsp = { workspace = { move = action("move") }, focus = action("focus"), cursor = { move = action("cursor") } },
		dispatch = function(args)
			table.insert(actions, args.kind)
			if args.kind == "move" then
				workspaces[args.workspace].monitor = screens[args.monitor]
			elseif args.kind == "focus" then
				local ws = workspaces[args.workspace]
				local monitor = screens[args.monitor] or ws.monitor
				monitor.active_workspace = ws or monitor.active_workspace
				wide.focused = monitor == wide
			else
				state.cursor = { x = args.x, y = args.y }
			end
		end,
	}
	local env = setmetatable({
		hl = hl,
		require = function(name)
			return assert(modules[name])
		end,
	}, { __index = _G })
	local register = assert(loadfile(root .. "/lib/startup_routing.lua", "t", env))()
	state.start = register(function(ok)
		table.insert(results, ok)
	end)
	state.add = events["monitor.added"]
	state.results, state.timers, state.actions = results, timers, actions
	return state
end

describe("desktop startup routing", function()
	it("accepts native workspace defaults without creating the gaming workspace or moving the cursor", function()
		local s = fixture()
		s.add()
		s.start()
		s.add()
		assert.same({ true }, s.results)
		assert.same({}, s.actions)
	end)

	for _, name in ipairs({ "wide", "tall" }) do
		it("waits for the " .. name .. " display and corrects placement only once", function()
			local s = fixture()
			s[name].enabled = false
			s.workspaces["10"] = { name = "10", monitor = s.tall }
			s.wide.focused = false
			s.cursor = { x = 10, y = 10 }
			s.start()
			assert.same({}, s.results)
			s[name].enabled = true
			s.add()
			assert.same({ true }, s.results)
			s.timers[3000]()
			s.wide.focused = false
			s.add()
			assert.same({ true }, s.results)
			assert.same({ "move", "focus", "cursor" }, s.actions)
			assert.same({ x = 3160, y = 1220 }, s.cursor)
			assert.is_false(s.wide.focused)
		end)
	end

	it("restores both active workspaces and leaves focus on the ultrawide", function()
		local s = fixture()
		s.wide.active_workspace, s.tall.active_workspace = nil, nil
		s.start()
		assert.same({ "focus", "focus" }, s.actions)
		assert.same({ true }, s.results)
	end)

	it("checks the final monitor state if the added event was missed", function()
		local s = fixture()
		s.wide.enabled = false
		s.start()
		s.wide.enabled = true
		s.timers[3000]()
		assert.same({ true }, s.results)
	end)

	it("finishes on timeout without stealing focus on a later hotplug", function()
		local s = fixture()
		s.wide.enabled = false
		s.start()
		s.timers[3000]()
		s.wide.enabled = true
		s.add()
		assert.same({ false }, s.results)
		assert.same({}, s.actions)
	end)
end)
