local M = { enabled = false }

-- Neither installing the package nor requiring this module may load the plugin by default.
if os.getenv("HYPR_PERSISTENT_POSITION_ENABLED") ~= "1" then
	return M
end

local ok, err = pcall(function()
	if not require("plugins.loader").load("persistent-position", os.getenv("HYPR_PERSISTENT_POSITION_PLUGIN")) then
		return
	end
	local state_home = os.getenv("XDG_STATE_HOME")
	if not state_home or state_home == "" then
		state_home = assert(os.getenv("HOME"), "XDG_STATE_HOME or HOME is required") .. "/.local/state"
	end

	local state_path = state_home .. "/hyprland/persistent-position.state"
	local api = hl.plugin.persistent_position
	assert(api.state_version and api.state_version() == 2, "native state API v2 is required")
	assert(api.rule_api_version and api.rule_api_version() == 1, "native rule API v1 is required")
	local configured, config_err = api.configure(state_path)
	assert(configured, "configure: " .. tostring(config_err))
	M.enabled = true
	M.native_state = true
end)

if not ok then
	M.error = tostring(err)
	io.stderr:write("persistent-position: ", M.error, "; native persistence is unavailable\n")
end

return M
