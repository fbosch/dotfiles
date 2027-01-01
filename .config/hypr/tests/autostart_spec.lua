local script_path = debug.getinfo(1, "S").source:sub(2)
local config_dir = script_path:match("^(.*)/tests/autostart_spec%.lua$") or ".config/hypr"

describe("session autostart", function()
	it("starts the wallpaper first and scopes desktop workers to the session", function()
		local modules = {
			["lib.wallpaper"] = { startup = function() end },
			["lib.startup_routing"] = function()
				-- The ultrawide has not appeared, so routing never calls back.
				return function() end
			end,
			["lib.command"] = {
				line = function(value)
					return value
				end,
			},
			["lib.paths"] = {
				runtime_script = function(value)
					return value
				end,
			},
			["lib.system"] = {
				hostname = function()
					return "rvn-pc"
				end,
			},
			["benchmarks.startup-recorder"] = {
				armed = function()
					return false
				end,
			},
		}
		local events, commands = {}, {}
		local env = setmetatable({
			require = function(name)
				return assert(modules[name], "unexpected module: " .. name)
			end,
			os = {
				getenv = function()
					return nil
				end,
			},
			hl = {
				on = function(name, callback)
					events[name] = callback
				end,
				exec_cmd = function(command)
					commands[#commands + 1] = command
				end,
			},
		}, { __index = _G })
		assert(loadfile(config_dir .. "/autostart.lua", "t", env))()
		events["hyprland.start"]()
		local wallpaper = commands[1]
		assert.is_truthy(table.concat(commands, "\n"):find("startup/startup-desktop-ready.sh", 1, true))
		assert.matches("^systemd%-run %-%-user %-%-scope ", wallpaper)
		assert.is_truthy(wallpaper:find("--slice=session.slice", 1, true))
		assert.is_nil(wallpaper:find("--property=After=graphical-session.target", 1, true))
		assert.is_truthy(wallpaper:find("--property=PartOf=graphical-session.target", 1, true))
		assert.matches(" %-%- bun .*/restore%-wallpaper%.ts$", wallpaper)
		for i = 2, #commands do
			assert.is_nil(commands[i]:find("restore-wallpaper.ts", 1, true))
		end
		local swaync_launcher = "app.sh session env GDK_WAYLAND_DISABLE=ext_background_effect_manager_v1 swaync "
		assert(table.concat(commands, "\n"):find(swaync_launcher, 1, true), "missing SwayNC blur workaround")

		modules["lib.wallpaper"].startup = function()
			return "/run/current-system/sw/bin/swaybg -o DP-2"
		end
		commands = {}
		events["hyprland.start"]()
		assert.matches(" %-%- /run/current%-system/sw/bin/swaybg %-o DP%-2$", commands[1])
		assert.is_truthy(table.concat(commands, "\n"):find("app.sh session ~/.config/ags/start-daemons.sh", 1, true))
	end)
end)
