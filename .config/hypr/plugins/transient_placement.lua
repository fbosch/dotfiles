---@class TransientPlacementRule
---@field parent_class string
---@field child_class string
---@field child_title_prefixes? string[]
---@field child_title_suffix? string
---@field infer_focused_parent? boolean
---@field no_anim? boolean

local M = {}

---@param rules TransientPlacementRule[]
---@return boolean, string?
function M.configure(rules)
	local ok, result, config_error = pcall(function()
		if not require("plugins.loader").load("transient-placement", os.getenv("HYPR_TRANSIENT_PLACEMENT_PLUGIN")) then
			return false, "deferred"
		end
		local configured, err = hl.plugin.transient_placement.configure(rules)
		assert(configured, "configure: " .. tostring(err))
		return true
	end)

	if not ok then
		io.stderr:write("transient-placement: ", tostring(result), "; configuration was not applied\n")
		return false, tostring(result)
	end
	return result, config_error
end

return M
