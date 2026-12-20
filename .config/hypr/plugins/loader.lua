local M = {}

function M.is_loaded(name)
	for _, plugin in ipairs(hl.get_loaded_plugins()) do
		if plugin.name == name then
			return true
		end
	end
	return false
end

-- Hyprland queues loads during parsing. The next parse sees the registered API and config schema.
function M.load(name, path)
	assert(path and path ~= "", "plugin path is unavailable")
	hl.plugin.load(path)
	return M.is_loaded(name)
end

return M
