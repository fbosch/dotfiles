return {
	{
		name = "todo-comments.nvim",
		src = "https://github.com/folke/todo-comments.nvim.git",
		dependencies = { "plenary.nvim" },
		module = "todo-comments",
		opts = {
			excluded_buftypes = { "terminal", "prompt" },
		},
	},
	{
		name = "live-command.nvim",
		src = "https://github.com/smjonas/live-command.nvim.git",
		events = { "CmdlineEnter" },
		module = "live-command",
		opts = {
			commands = {
				Norm = { cmd = "norm" },
			},
			enable_highlighting = true,
			inline_highlighting = true,
			hl_groups = {
				insertion = "DiffAdd",
				deletion = "DiffDelete",
				change = "DiffChange",
			},
		},
	},
	{
		name = "tint.nvim",
		src = "https://github.com/fbosch/tint.nvim.git",
		events = { "BufWinEnter" },
		setup = function()
			vim.schedule(function()
				local tint = require("tint")
				local transforms = require("tint.transforms")
				local colors = require("config.colors")

				tint.setup({
					tint_background_colors = true,
					transforms = {
						transforms.tint_with_threshold(-30, colors.background, 100),
						transforms.saturate(0.4),
					},
					highlight_ignore_patterns = {
						"NvimTree*",
						"IndentBlankline*",
						"Ibl*",
						"Whitespace",
						"NonText",
						"Ccc*",
						"Leap*",
					},
				})
			end)
		end,
	},
	{
		name = "local-highlight.nvim",
		src = "https://github.com/tzachar/local-highlight.nvim.git",
		events = { "CursorMoved" },
		setup = function(context)
			local local_highlight = require("local-highlight")
			local_highlight.setup({
				hlgroup = "LocalHighlight",
			})
			local_highlight.attach(context.buf)
		end,
	},
	{
		name = "nvim-scrollbar",
		src = "https://github.com/petertriho/nvim-scrollbar.git",
		init = function()
			vim.g.scrollbar_v2_notice = false
		end,
		setup = function()
			require("scrollbar").setup({
				exclude = {
					buftypes = { "terminal", "prompt" },
				},
				handle = {
					text = "▕",
					color = "#222222",
					blend = 0,
				},
			})

			-- The plugin styles the handle background; a thin glyph needs a foreground instead.
			local function style_handle()
				vim.api.nvim_set_hl(0, "ScrollbarHandle", { fg = "#404040", bg = "NONE" })
			end

			style_handle()
			vim.api.nvim_create_autocmd("ColorScheme", {
				group = vim.api.nvim_create_augroup("ScrollbarStyle", { clear = true }),
				callback = style_handle,
			})
		end,
	},
	{
		name = "indent-blankline.nvim",
		src = "https://github.com/lukas-reineke/indent-blankline.nvim.git",
		events = { "BufReadPost", "BufNewFile" },
		setup = function()
			local terminal = require("utils.terminal")
			local is_tty = terminal.is_plain_tty()
			local indent_char = is_tty and "|" or "▏"
			local scope_char = is_tty and "|" or "▏"

			-- Set highlights before setup to ensure colors are applied
			local colors = require("config.colors")
			vim.api.nvim_set_hl(0, "IblIndent", { fg = colors.dark_gray })
			vim.api.nvim_set_hl(0, "IblScope", { fg = colors.match_blue })

			require("ibl").setup({
				indent = { char = indent_char },
				scope = {
					char = scope_char,
					enabled = true,
				},
			})
		end,
	},
	{
		name = "tiny-devicons-auto-colors.nvim",
		src = "https://github.com/rachartier/tiny-devicons-auto-colors.nvim.git",
		root = false,
	},
	{
		name = "nvim-web-devicons",
		src = "https://github.com/nvim-tree/nvim-web-devicons.git",
		dependencies = { "tiny-devicons-auto-colors.nvim" },
		setup = function()
			local colors = require("config.colors")
			require("nvim-web-devicons").setup({
				override_by_filename = {
					["Brewfile"] = {
						icon = "󱄖",
						color = colors.yellow,
						name = "Brewfile",
					},
					["Brewfile.lock.json"] = {
						icon = "",
						color = colors.yellow,
						name = "Brewfile",
					},
					[".prettierignore"] = {
						icon = "",
						color = colors.orange,
						name = "prettierignore",
					},
					["vite.config.js"] = {
						icon = "",
						color = colors.purple,
						name = "vite",
					},
					["vite.config.ts"] = {
						icon = "",
						color = colors.purple,
						name = "vite",
					},
				},
				override_by_extension = {
					["fish"] = {
						icon = "",
						color = colors.blue,
						name = "fish",
					},
					["css"] = {
						icon = "",
						color = colors.purple,
						name = "css",
					},
				},
			})

			local colorValues = vim.list_extend({
				colors.red,
				colors.orange,
				colors.blue,
				colors.dark_blue,
				colors.purple,
				colors.yellow,
				colors.green,
				colors.cyan,
			}, colors.highlight_args)

			require("tiny-devicons-auto-colors").setup({
				colors = colorValues,
				cache = {
					enabled = false,
				},
			})
		end,
	},
	{
		name = "snacks.nvim",
		src = "https://github.com/folke/snacks.nvim.git",
		init = function()
			local function activate(source)
				require("config.pack.loader").activate("snacks.nvim", {
					buf = vim.api.nvim_get_current_buf(),
					source = source,
				})
				return require("snacks")
			end

			vim.ui.input = function(opts, on_confirm)
				return activate("vim.ui.input").input.input(opts or {}, on_confirm)
			end

			vim.ui.select = function(items, opts, on_choice)
				return activate("vim.ui.select").picker.select(items, opts, on_choice)
			end
		end,
		setup = function()
			require("snacks").setup({
				animate = {},
				util = {},
				input = {
					enabled = true,
				},
				picker = {
					enabled = true,
				},
			})
		end,
	},
}
