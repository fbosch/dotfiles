local script_path = debug.getinfo(1, "S").source:sub(2)
local config_dir = script_path:match("^(.*)/tests/autostart_spec%.lua$") or ".config/hypr"

describe("session autostart", function()
	it("finalizes UWSM before launching session applications", function()
		local modules = {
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
		local saved = {}
		for name, value in pairs(modules) do
			saved[name] = package.loaded[name]
			package.loaded[name] = value
		end
		local original_hl, original_getenv = _G.hl, os.getenv
		local events, commands = {}, {}
		-- The fixture implements only the Hyprland API that autostart calls.
		rawset(_G, "hl", {
			on = function(name, callback)
				events[name] = callback
			end,
			exec_cmd = function(command)
				commands[#commands + 1] = command
			end,
		})
		rawset(os, "getenv", function()
			return nil
		end)
		local ok, err = pcall(function()
			assert(loadfile(config_dir .. "/autostart.lua"))()
			events["hyprland.start"]()
			assert.are.equal("uwsm finalize", commands[1])
			local wallpaper = commands[2]
			assert.matches("^systemd%-run %-%-user %-%-scope ", wallpaper)
			assert.is_truthy(wallpaper:find("--slice=session-graphical.slice", 1, true))
			assert.is_truthy(wallpaper:find("--property=After=graphical-session.target", 1, true))
			assert.is_truthy(wallpaper:find("--property=PartOf=graphical-session.target", 1, true))
			assert.matches(" %-%- hyprpaper$", wallpaper)
			for i = 3, #commands do
				assert.is_nil(commands[i]:find("hyprpaper", 1, true))
			end
			local swaync_launcher =
				"uwsm-app -s s -a swaync -- env GDK_WAYLAND_DISABLE=ext_background_effect_manager_v1 swaync "
			assert(table.concat(commands, "\n"):find(swaync_launcher, 1, true), "missing SwayNC blur workaround")
		end)
		rawset(_G, "hl", original_hl)
		rawset(os, "getenv", original_getenv)
		for name in pairs(modules) do
			package.loaded[name] = saved[name]
		end
		assert(ok, err)
	end)
end)
