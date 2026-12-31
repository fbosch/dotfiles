local recorder = package.loaded["benchmarks.startup-recorder"]
local load_plugin = (recorder and recorder.load_plugin) or require

load_plugin("plugins.adaptive_soft_shadow")
load_plugin("plugins.anr_tag_ignore")
load_plugin("plugins.custom_layout_resize")
load_plugin("plugins.cursor_outline")
load_plugin("plugins.focus_animation")
load_plugin("plugins.inset_border")
load_plugin("plugins.pointer_edge_hooks")
load_plugin("plugins.window_interaction_hooks")
if os.getenv("HYPR_PERSISTENT_POSITION_ENABLED") == "1" then
	load_plugin("plugins.persistent_position")
end
