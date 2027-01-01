local script = debug.getinfo(1, "S").source:sub(2)
local root = assert(script:match("^(.*)/tests/wallpaper_ready_spec%.lua$"))

describe("wallpaper startup ordering", function()
	local original_ipc, original_stderr, original_path
	local original_socket
	local events, snapshot, messages, reads

	before_each(function()
		original_ipc = package.loaded["runtime.lib.hypr-ipc"]
		original_socket = package.loaded.socket
		package.loaded.socket = { gettime = os.clock }
		original_stderr, original_path = io.stderr, package.path
		package.path = root .. "/?.lua;" .. package.path
		messages, reads, events, snapshot = {}, 0, {}, "{}"
		io.stderr = {
			write = function(_, message)
				table.insert(messages, message)
			end,
		}
		local subscribed = false
		package.loaded["runtime.lib.hypr-ipc"] = {
			connect_event_socket = function()
				subscribed = true
				return {
					settimeout = function(_, timeout)
						assert.is_true(timeout > 0 and timeout <= 2)
					end,
					receive = function()
						reads = reads + 1
						return table.remove(events, 1)
					end,
				}
			end,
			request = function(request)
				assert.is_true(subscribed)
				assert.are.equal("j/layers", request)
				return snapshot
			end,
		}
	end)

	after_each(function()
		package.loaded["runtime.lib.hypr-ipc"] = original_ipc
		package.loaded.socket = original_socket
		io.stderr, package.path = original_stderr, original_path
	end)

	local function run()
		assert(loadfile(root .. "/runtime/startup/wait-for-wallpaper.lua"))()
	end

	it("accepts a background already visible on one output", function()
		snapshot = '{"DP-2":{"levels":{"0":[{"namespace":"wallpaper"}]}}}'
		run()
		assert.are.equal(0, reads)
		assert.are.same({}, messages)
	end)

	for _, namespace in ipairs({ "wallpaper", "hyprpaper" }) do
		it("releases on the first " .. namespace .. " layer after unrelated events", function()
			events = { "openlayer>>waybar", "closelayer>>wallpaper", "openlayer>>" .. namespace }
			run()
			assert.are.equal(3, reads)
			assert.are.same({}, messages)
		end)
	end

	it("lets apps proceed if the socket closes or times out", function()
		run()
		assert.are.equal(1, reads)
		assert.matches("starting optional apps", messages[1])
	end)
end)
