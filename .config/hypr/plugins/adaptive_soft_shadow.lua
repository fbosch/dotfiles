local plugin_path = os.getenv("HYPR_ADAPTIVE_SOFT_SHADOW_PLUGIN")

if not plugin_path or plugin_path == "" then
	return
end

if not require("plugins.loader").load("adaptive-soft-shadow", plugin_path) then
	return
end

---@type AdaptiveSoftShadowConfig
local adaptive_soft_shadow_config = {
	blend_mode = "soft-light",
	color = "rgba(00000033)",
	enabled = true,
	range = 40,
	render_power = 4,
	offset = "0 2",
	-- strength = 0.3,
	active_strength = 0.8,
	inactive_strength = 0.3,
}

hl.config({
	plugin = {
		adaptive_soft_shadow = adaptive_soft_shadow_config,
	},
})
