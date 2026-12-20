-- Keep config reloads working when the compositor lacks NixOS session variables.
local plugin_path = os.getenv("HYPR_INSET_BORDER_PLUGIN")
if not plugin_path or plugin_path == "" then
	plugin_path = "/run/current-system/sw/lib/libinset-border.so"
end

if not require("plugins.loader").load("inset-border", plugin_path) then
	return
end

---@type InsetBorderConfig
local inset_border_config = {
	enabled = true,
	thickness = 1,
	inset = 0,
	active_color = "rgba(ffffff73)",
	inactive_color = "rgba(ffffff40)",
	blend_mode = "soft-light",
}

hl.config({
	plugin = {
		inset_border = inset_border_config,
	},
})
