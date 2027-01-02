local plugin = require("plugins.transient_placement")
local popup_tag = "+" .. require("lib.window_tags").popup

local M = {}

-- Only these relationships may infer a parent from focus. Declared parents need no entry.
local relationships = {
	{
		parent = "app.zen_browser.zen",
		child = "app.zen_browser.zen-popup",
		-- Zen can accept the full tiled work area before reporting its popup class.
		effects = { size = "730 900", tag = popup_tag },
	},
	{ parent = "helium", child = "helium-popup", effects = { tag = popup_tag } },
	{
		parent = "nemo",
		child = "zenity",
		effects = {
			no_blur = true,
			border_size = 0,
			rounding = 0,
			no_shadow = true,
			opacity = "1.0 override 1.0 override",
		},
	},
	{ parent = "nemo", child = "org.gnome.FileRoller", effects = { no_anim = true } },
	{ parent = "nemo", child = "org.gnome.Loupe" },
	{
		parent = "md.obsidian.Obsidian",
		child = "md.obsidian.Obsidian",
		prefixes = { "Settings - ", "Community plugins - " },
		effects = { no_anim = true },
	},
	{
		parent = "limo",
		child = "limo",
		titles = { "Install Mod", "Edit Prefix" },
		effects = { suppress_event = "fullscreen maximize" },
	},
	{ parent = "nemo", child = "nemo", suffix = " Properties" },
}

local function escape_regex(value)
	return (value:gsub("([\\.^$|?*+()%[%]{}])", "\\%1"))
end

local function register_float(entry)
	-- Match before Hyprland predicts a tiled size, when initial_class and initial_title are still empty.
	local match = { class = "^" .. escape_regex(entry.child) .. "$" }
	local titles = entry.titles or entry.prefixes
	if entry.suffix then
		match.title = "^.*" .. escape_regex(entry.suffix) .. "$"
	end
	if titles then
		local alternatives = {}
		for i, title in ipairs(titles) do
			alternatives[i] = escape_regex(title)
		end
		match.title = "^(" .. table.concat(alternatives, "|") .. ")" .. (entry.prefixes and ".*$" or "$")
	end
	local rule = { match = match, float = true }
	for key, value in pairs(entry.effects or {}) do
		rule[key] = value
	end
	hl.window_rule(rule)
end

function M.register()
	local rules = {}
	for i, entry in ipairs(relationships) do
		register_float(entry)
		rules[i] = {
			parent_class = entry.parent,
			child_class = entry.child,
			child_title_prefixes = entry.prefixes or entry.titles,
			child_title_suffix = entry.suffix,
			infer_focused_parent = true,
			no_anim = true,
		}
	end
	return plugin.configure(rules)
end

return M
