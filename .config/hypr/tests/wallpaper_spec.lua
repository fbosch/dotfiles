local script = debug.getinfo(1, "S").source:sub(2)
local root = assert(script:match("^(.*)/tests/wallpaper_spec%.lua$"))
local original_path = package.path
package.path = root .. "/?.lua;" .. package.path
local wallpaper = require("lib.wallpaper")
local lfs = require("lfs")
package.path = original_path

describe("prepared swaybg launch", function()
	local output = { name = "DP-2", width = 2560, height = 1440, scale = 1, transform = 3 }
	local directory, path, state

	before_each(function()
		directory = os.tmpname()
		assert(os.remove(directory))
		assert(lfs.mkdir(directory))
		directory = directory .. "/"
		path = directory .. string.rep("a", 64) .. ".png.bmp.1440x2560.fill.bmp"
		local f = assert(io.open(path, "wb"))
		f:write("image")
		f:close()
		state = {
			renderer = "auto",
			swaybg = {
				monitors = { output },
				args = { "-o", "DP-2", "-i", path, "-m", "stretch" },
				sizes = { [path] = 5 },
			},
		}
	end)

	after_each(function()
		os.remove(path)
		lfs.rmdir(directory)
	end)

	it("uses literal renderer arguments for a matching rotated display", function()
		local launch = wallpaper.prepare(state, { output }, {}, directory)
		assert.are.equal("/run/current-system/sw/bin/swaybg '-o' 'DP-2' '-i' '" .. path .. "' '-m' 'stretch'", launch)
	end)

	it("passes every saved output to swaybg before all displays have appeared", function()
		local second = { name = "HDMI-A-2", width = 1920, height = 1080, scale = 1, transform = 0 }
		state.swaybg.monitors[2] = second
		for _, arg in ipairs({ "-o", second.name, "-i", path, "-m", "fit" }) do
			table.insert(state.swaybg.args, arg)
		end
		local expected, reason = wallpaper.prepare(state, { second, output }, {}, directory)
		if not expected then
			error("Expected a prepared command: " .. tostring(reason))
		end
		assert.is_truthy(expected:find("HDMI-A-2", 1, true))
		for _, monitors in ipairs({
			{},
			{ output },
			{ { name = "FALLBACK", width = 1920, height = 1080 } },
			{ output, { name = second.name, width = 0, height = 0 } },
		}) do
			assert.are.equal(expected, (wallpaper.prepare(state, monitors, {}, directory)))
		end
	end)

	it("reports why a visible display or missing file requires the fallback", function()
		local other = { name = "DP-1", width = 1920, height = 1080, scale = 1, transform = 0 }
		local launch, reason = wallpaper.prepare(state, { other }, {}, directory)
		assert.is_nil(launch)
		assert.are.equal("display-mismatch", reason)
		os.remove(path)
		launch, reason = wallpaper.prepare(state, {}, {}, directory)
		assert.is_nil(launch)
		assert.are.equal("missing-image", reason)
	end)

	it("leaves renderer selection and changed displays to the regular launcher", function()
		assert.is_nil(wallpaper.prepare(state, { output }, { { namespace = "hyprpaper" } }, directory))
		assert.is_nil(wallpaper.prepare(state, { output, output }, {}, directory))
		local rotated = { name = "DP-2", width = 2560, height = 1440, scale = 1, transform = 0 }
		assert.is_nil(wallpaper.prepare(state, { rotated }, {}, directory))
		state.renderer = "hyprpaper"
		assert.is_nil(wallpaper.prepare(state, { output }, {}, directory))
	end)

	it("rejects altered arguments, truncated and missing images", function()
		state.swaybg.args[2] = "DP-2; echo unsafe"
		assert.is_nil(wallpaper.prepare(state, { output }, {}, directory))
		state.swaybg.args[2] = "DP-2"
		state.swaybg.sizes[path] = 10
		assert.is_nil(wallpaper.prepare(state, { output }, {}, directory))
		os.remove(path)
		assert.is_nil(wallpaper.prepare(state, { output }, {}, directory))
	end)
end)
