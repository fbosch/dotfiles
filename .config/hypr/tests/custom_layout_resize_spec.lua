local script_path = debug.getinfo(1, "S").source:sub(2)
local config_dir = script_path:match("^(.*)/tests/custom_layout_resize_spec%.lua$") or ".config/hypr"
package.path = config_dir .. "/?.lua;" .. config_dir .. "/?/init.lua;" .. package.path

local active_window
local dispatched
local animations
local plugin_args
local plugin_stops
local restored
local active_workspace
local drop_intents

local function load_module(with_plugin, supports_direct_updates)
	dispatched = {}
	animations = {}
	plugin_args = nil
	plugin_stops = 0
	restored = 0
	drop_intents = {}

	local plugin = nil
	if with_plugin then
		plugin = {
			start = function(...)
				plugin_args = { ... }
				return true, true
			end,
			stop = function()
				plugin_stops = plugin_stops + 1
				return true
			end,
			supports_direct_updates = function()
				return supports_direct_updates ~= false
			end,
		}
	end

	_G.hl = {
		plugin = { custom_layout_resize = plugin },
		dsp = {
			event = function(value)
				return { op = "event", value = value }
			end,
			layout = function(value)
				return { op = "layout", value = value }
			end,
			window = {
				float = function()
					return { op = "float" }
				end,
				set_prop = function(args)
					return { op = "set_prop", args = args }
				end,
				resize = function()
					return { op = "resize" }
				end,
			},
		},
		dispatch = function(value)
			dispatched[#dispatched + 1] = value
		end,
		animation = function(value)
			animations[#animations + 1] = value
		end,
		get_active_workspace = function()
			return active_workspace
		end,
	}

	package.loaded["lib.monitor_role"] = {
		portrait = "portrait",
		ultrawide = "ultrawide",
		for_window = function(window)
			return window and window.monitor_role
		end,
		for_monitor = function(monitor)
			return monitor and monitor.role
		end,
		name_for = function(role)
			return role == "portrait" and "HDMI-A-2" or "DP-2"
		end,
	}
	package.loaded["lib.window.state"] = {
		active = function()
			return active_window
		end,
		uses_any_custom_layout = function(target)
			local workspace = target and target.workspace
			local layout = workspace and workspace.tiled_layout
			return layout == "lua:portrait_rows" or layout == "lua:ultrawide_master"
		end,
	}
	package.loaded["layouts.shared.order_state"] = {
		window_id = function(window)
			return window and "address:" .. window.address
		end,
	}
	package.loaded["layouts.shared.intents"] = {
		record_placement_intent = function() end,
		clear_drop_intent = function() end,
		record_drop_intent = function(window, intent)
			drop_intents[#drop_intents + 1] = { window = window, intent = intent }
			return true
		end,
	}
	package.loaded["lib.window_tags"] = { non_resizable = "non-resizable" }
	package.loaded["lib.profile_state"] = {
		resolved = function()
			return "default"
		end,
	}
	package.loaded["profiles"] = {
		apply_current = function()
			restored = restored + 1
		end,
	}
	package.loaded["animations"] = {
		restore_windows_move = function()
			restored = restored + 1
		end,
	}
	package.loaded["lib.window.custom_layout"] = nil
	return require("lib.window.custom_layout")
end

before_each(function()
	active_workspace = {
		id = 2,
		name = "2",
		tiled_layout = "lua:ultrawide_master",
		monitor = { role = "ultrawide" },
	}
	active_window = {
		address = "0xabc",
		floating = false,
		workspace = active_workspace,
		monitor_role = "ultrawide",
	}
end)

describe("custom layout resize adapter", function()
	it("queues an addressed drop with captured release coordinates", function()
		local custom_layout = load_module(false)
		local target = { address = "0xabc", floating = false, workspace = active_workspace }

		assert.is_true(custom_layout.request_drop(target, active_workspace, 880, 340))

		assert.are.equal(0, #dispatched)
		assert.are.equal(target, drop_intents[1].window)
		assert.are.equal(880, drop_intents[1].intent.position)
	end)

	it("queues placement for the requested workspace when focus changes", function()
		local custom_layout = load_module(false)
		local target = { address = "0xabc", floating = false, workspace = active_workspace }
		active_workspace = { id = 3, name = "3", tiled_layout = "dwindle" }

		assert.is_true(custom_layout.request_drop(target, target.workspace, 880, 340))

		assert.are.equal(0, #dispatched)
		assert.are.equal("2", drop_intents[1].intent.workspace_key)
	end)

	it("does not queue a native drop for a non-custom destination layout", function()
		local custom_layout = load_module(false)
		local target = { address = "0xabc", floating = false, workspace = active_workspace }
		local destination = {
			id = 3,
			name = "3",
			tiled_layout = "dwindle",
			monitor = { role = "ultrawide" },
		}

		assert.is_false(custom_layout.request_drop(target, destination, 880, 340))

		assert.are.equal(0, #dispatched)
		assert.are.equal(0, #drop_intents)
	end)

	it("delegates resize mechanics to the plugin without a Lua command relay", function()
		local custom_layout = load_module(true)

		assert.is_true(custom_layout.start_custom_layout_resize(active_window))
		assert.are.same({ "lua:ultrawide_master", "lua:portrait_rows", "HDMI-A-2", "non-resizable" }, plugin_args)
		assert.are.same({ leaf = "windowsMove", enabled = false }, animations[1])

		assert.are.equal(0, #dispatched)

		custom_layout.stop_custom_layout_resize()
		assert.are.equal(1, plugin_stops)
		assert.are.equal(1, restored)
		assert.are.same({ { op = "event", value = "window-geometry" } }, dispatched)
	end)

	it("requires the native direct-update capability", function()
		local custom_layout = load_module(true, false)

		assert.is_true(custom_layout.start_custom_layout_resize(active_window))
		assert.is_nil(plugin_args)
		assert.are.equal(0, #dispatched)
	end)

	it("fails closed when the required plugin is unavailable", function()
		local custom_layout = load_module(false)

		assert.is_true(custom_layout.start_custom_layout_resize(active_window))
		assert.is_nil(plugin_args)
		assert.are.equal(0, #dispatched)
	end)
end)
