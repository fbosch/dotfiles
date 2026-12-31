local M = { ready = false }
local plugin_path = os.getenv("HYPR_FOCUS_ANIMATION_PLUGIN")

if not plugin_path or plugin_path == "" then
	function M.configure()
		return false
	end
	return M
end

local loader = require("plugins.loader")

local focus_animation_config = {
	leaf = "windowsFocus",
	enabled = true,
	speed = 1.5,
	bezier = "windowFocus",
	style = "popin 99.77%",
}

function M.configure()
	if not loader.is_loaded("focus-animation") then
		return false
	end

	hl.plugin.focus_animation.prepare()
	hl.animation(focus_animation_config)
	M.ready = true
	return true
end

hl.plugin.load(plugin_path)
-- Plugin loading completes after config parsing; apply once the plugin is available.

hl.on("config.reloaded", function()
	if not M.ready then
		M.configure()
	end
end)

return M
