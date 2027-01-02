# Native transient placement

`rules/init.lua` registers `rules.transient_placement`. Automatic placement
and work-area constraints require `transient-placement` 0.3.0. The current
configuration requires 0.4.0 for title suffix matching.

## Parent selection and sizing

The plugin centers a newly floating child on its declared parent, even
without an application rule. A hidden, unmapped, or unresolved declared
parent blocks placement. The plugin never substitutes the focused window
for a declared parent. Explicit position, centering, and fullscreen rules
take precedence.

The plugin uses the part of the parent inside the destination workspace's
floating work area. This excludes reserved space and floating gaps. With
no overlap, Hyprland handles placement. Otherwise the plugin leaves 24
logical pixels on each side. A visible area of 520 × 380 fits a 472 × 332
popup. Smaller children keep their sizes. Minimum sizes take priority,
and axes of 48 pixels or less get no padding. The plugin does not restrict
later resizing.

## Configuration ownership

Add an entry to `relationships` in `rules/transient_placement.lua` only
when a window needs an early floating rule, custom effects, or focus
inference. The module generates both the Hyprland rules and the native
policy. Early rules match `class` and `title` before Hyprland predicts a
tiled size. Zen popups default to 730 × 900 because Zen accepted a
work-area-sized suggestion for Bitwarden. Other entries use native sizes.

The adapter in `plugins/transient_placement.lua` loads the path from
`HYPR_TRANSIENT_PLACEMENT_PLUGIN`. It configures the plugin only after
`hl.get_loaded_plugins()` confirms registration. Initial deferred loading
waits for the scheduled config parse. Loading or configuration errors report
that the policy was not applied; there is no late-placement fallback.

For example, this entry in `relationships` lets the plugin infer that Nemo
launched Loupe when Loupe doesn't declare a parent:

```lua
{ parent = "nemo", child = "org.gnome.Loupe" },
```

Use `titles` for exact early matches, `prefixes` for titles with variable
endings, or `suffix` for a variable item name followed by a fixed ending.
Native inference treats `titles` and `prefixes` as initial-title prefixes.
Nemo Properties uses the literal suffix ` Properties` because it does not
declare a parent. The `nemo-main` persistence rule excludes the same suffix
so it cannot restore the file manager's geometry onto the dialog.
Use `effects` for extra Hyprland window properties.
A successful registration replaces the policy. Passing `configure({})`
disables both automatic placement and inference.

The tested browser popups, Obsidian Settings, and Nemo-launched viewers did not
declare parents. Obsidian's Community plugins catalogue opens inside Settings,
not in a separate matching window. Zenity parent tracing remains unverified.

## Trace a dialog's initial size

Use a compositor with the diagnostic plugin build loaded. The probe observes
one opening without changing placement or sizing. It also works for windows
without placement rules.

1. Run `hyprctl repl` in the session you want to inspect.
2. Enter `hl.plugin.transient_placement.probe_size("limo", "Install Mod")`.
   The exact initial class and title must match. The probe returns `armed`.
3. Open the dialog.
4. Enter `hl.plugin.transient_placement.probe_size()` to read the report.
5. Enter `hl.plugin.transient_placement.probe_size(nil)` to clear it.

On Wayland, `acked` is the configure size acknowledged at map time. A zero
dimension leaves that axis to the client. `client` is the geometry the client
submitted. Neither value reveals an application author's default. Hyprland
normalizes the `min` and `max` hints and may report a large default maximum.
`parent` describes the declared parent, not a guess based on focus.

Compare `client` with `layout` after the first layout and `opened` after
fullscreen processing. `size_rule=true` means a size rule was present.
`fullscreen` and `fullscreen_client` report compositor and client modes:
0 for neither, 1 for maximized, 2 for fullscreen. The probe does not track
later resizes. It keeps one report in memory until cleared, replaced, or
unloaded.

## Activation

Register only `rules.transient_placement`; never register both placement
handlers. Install the matching plugin package and session environment before
loading it. New Lua files must also be Stow-linked into `~/.config/hypr/` before
reloading; a NixOS rebuild alone does not deploy those links.

Editing the active Stow-linked module can trigger Hyprland's config watcher,
even without an explicit reload command.

Focused unit checks run with:

```sh
busted --lua=luajit .config/hypr/tests/transient_placement_spec.lua
```

Run `devenv test` for repository validation. Runtime acceptance requires a private
nested compositor with a plugin built against that compositor. Production
activation is a separate authorized step.


The opt-in probe is `tests/runtime/transient_placement_sandbox.py`. Set
`TEST_HYPRLAND_DIR` to the matching compositor's `bin` directory, `TEST_PLUGIN`
to `libtransient-placement.so`, and `TEST_GTK_LIBRARY` to an installed GTK4
`libgtk-4.so.1`. It uses private HOME/XDG directories, checks the instance PID
and signature before mutations, and stops the compositor and fixture on exit.

Nested Hyprland `11cbc6c` passed 33 placement and lifecycle cases with
`transient-placement` 0.4.0. GTK fixtures exercised all eight relationships,
unlisted and nested children, explicit placement, reloads, a second output
with reserved space, a partially off-screen parent, and seven malformed
configurations. A separate nested run with both plugins and real Nemo
restored the main window at 960 × 700 and centered Properties at its native
500 × 546. XWayland remains unverified.
