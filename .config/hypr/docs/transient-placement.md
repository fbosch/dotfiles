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

## Benchmark and compare placement

Use release builds compiled for the same Hyprland revision. Set
`TEST_HYPRLAND_DIR` and `TEST_GTK_LIBRARY` as above. Set `BASELINE` and
`CANDIDATE` to the two absolute `libtransient-placement.so` paths. Run from
`~/dotfiles` with the desktop layout and load held steady:

```sh
python3 .config/hypr/benchmarks/transient_placement.py \
  --baseline "$BASELINE" --candidate "$CANDIDATE" --controls \
  --runs 4 --samples 150 --warmup 10
```

The driver starts a fresh private compositor for each build and control.
It compares first and final placement before benchmarking, then alternates
run order. Each round checks every measured opening against its counterpart.
The unloaded and disabled controls use the same early window rules as the
active builds. The benchmark excludes startup and warmup from map latency.

The printed results directory contains `summary.json` with pooled p50, p95
and p99 in microseconds. `map_us` measures GTK presentation through receipt
of Hyprland's `window.open` event, not time to the first visible frame.
`sessions.json` retains per-run percentiles, compositor CPU time per open/close
cycle, RSS snapshots, idle CPU time and reload plus setup times. The 100-window
case includes compositor work unrelated to placement. Compare repeated rounds
before attributing a change to the plugin.

For callback timing, build both revisions with `-DTP_BENCHMARK=ON` and
repeat with `--profile`. Never deploy those builds. `callback_us` covers
`openEarly`, `selection_us` covers entry through rule selection or early exit,
and `geometry_us` covers the final geometry decision and expression setup.
`to_open_us` measures the interval from callback return to the plugin's
`window.open` listener, including Hyprland's layout work. Timings are nested,
not additive. Use uninstrumented builds for end-to-end comparisons.

### Verified behavior

On Hyprland `11cbc6c`, 0.4.0 and 0.4.1 produced identical results in 36
nested regression cases and 4,200 paired openings. GTK fixtures covered all
eight relationships, padding boundaries, nested children, reloads, reserved
space and partially visible parents on a second output. With persistence
enabled, real Nemo Properties opened at 500 × 546 at (290, 157) on both
builds, centered on its 960 × 700 parent. XWayland remains unverified.
