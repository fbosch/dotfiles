local script_path = debug.getinfo(1, "S").source:sub(2)
local config_dir = script_path:match("^(.*)/tests/gaming_rules_spec%.lua$") or ".config/hypr"

package.path = config_dir .. "/?.lua;" .. config_dir .. "/?/init.lua;" .. package.path

local function find_rule(rules, selector)
	for _, rule in ipairs(rules) do
		if selector(rule.match) then
			return rule
		end
	end
end

describe("gaming rules", function()
	local original_hl
	local registered_rules

	before_each(function()
		original_hl = _G.hl
		registered_rules = {}
		_G.hl = {
			window_rule = function(rule)
				table.insert(registered_rules, rule)
			end,
		}
		package.loaded["gaming.rules"] = nil
		require("gaming.rules").register()
	end)

	after_each(function()
		_G.hl = original_hl
		package.loaded["gaming.rules"] = nil
	end)

	it("floats Limo dialogs before size prediction and lets Limo choose their size", function()
		local dialog = find_rule(registered_rules, function(match)
			return match.class == "^limo$" and match.title == "^(Install Mod|Edit Prefix)$"
		end)
		assert.is_true(dialog.float)
		assert.is_nil(dialog.size)
		assert.are.equal("fullscreen maximize", dialog.suppress_event)
		assert.is_nil(dialog.workspace)
	end)

	it("routes generic games without forcing fullscreen", function()
		local gamescope = find_rule(registered_rules, function(match)
			return match.class == "^(gamescope)$"
		end)
		local steam_app = find_rule(registered_rules, function(match)
			return match.class == "^(steam_app_[0-9]+)$"
		end)

		assert.are.equal("10 silent", gamescope.workspace)
		assert.is_nil(gamescope.fullscreen_state)
		assert.are.equal("10 silent", steam_app.workspace)
		assert.is_nil(steam_app.fullscreen_state)
	end)

	it("keeps explicit fullscreen policies", function()
		local bg3 = find_rule(registered_rules, function(match)
			return match.class == "^bg3$"
		end)
		local world_of_warcraft = find_rule(registered_rules, function(match)
			return match.initial_title == "^World of Warcraft$"
		end)
		local world_of_warcraft_title = find_rule(registered_rules, function(match)
			return match.title == "^World of Warcraft$"
		end)
		local warcraft_iii = find_rule(registered_rules, function(match)
			return match.initial_title == "^Warcraft III$"
		end)
		local warcraft_iii_gamescope = find_rule(registered_rules, function(match)
			return match.class == "^(gamescope)$" and match.title == "^Warcraft III$"
		end)
		local world_of_warcraft_gamescope = find_rule(registered_rules, function(match)
			return match.class == "^(gamescope)$" and match.title == "^World of Warcraft$"
		end)

		assert.are.equal("2 0", bg3.fullscreen_state)
		assert.are.equal("2 0", world_of_warcraft.fullscreen_state)
		assert.are.equal("2 0", world_of_warcraft_title.fullscreen_state)
		assert.is_nil(world_of_warcraft_gamescope)
		assert.are.equal("2 0", warcraft_iii.fullscreen_state)
		assert.are.equal("2 0", warcraft_iii_gamescope.fullscreen_state)
		assert.are.equal("10 silent", warcraft_iii.workspace)
	end)

	it("enables hidden rendering only for World of Warcraft", function()
		local rendering_rules = 0
		for _, rule in ipairs(registered_rules) do
			if rule.render_unfocused ~= nil then
				assert.is_true(rule.render_unfocused)
				assert.is_true(
					rule.match.initial_title == "^World of Warcraft$" or rule.match.title == "^World of Warcraft$"
				)
				rendering_rules = rendering_rules + 1
			end
		end
		assert.are.equal(2, rendering_rules)
	end)

	it("keeps Battle.net launchers floating on their launch workspace", function()
		local battle_net = find_rule(registered_rules, function(match)
			return match.initial_title == "^Battle\\.net"
		end)

		assert.are.equal("unset", battle_net.workspace)
		assert.is_true(battle_net.float)
		assert.is_true(battle_net.persistent_size)
		assert.is_false(battle_net.no_shadow)
		assert.is_nil(battle_net.match.class)

		local battle_net_settings = find_rule(registered_rules, function(match)
			return match.initial_title == "^Battle\\.net Settings$"
		end)
		assert.are.equal("unset", battle_net_settings.workspace)
		assert.is_true(battle_net_settings.float)
		assert.is_true(battle_net_settings.pin)
		assert.is_nil(battle_net_settings.match.class)

		for _, rule in ipairs(registered_rules) do
			if rule.match.title == "^Battle\\.net" or rule.match.initial_title == "^Battle\\.net" then
				assert.is_nil(rule.match.class)
				assert.is_nil(rule.fullscreen_state)
				assert.is_nil(rule.content)
			end
		end
		assert.is_nil(find_rule(registered_rules, function(match)
			return match.class == "^(gamescope)$"
				and (match.initial_title == "^Battle\\.net" or match.title == "^Battle\\.net")
		end))
	end)
end)
