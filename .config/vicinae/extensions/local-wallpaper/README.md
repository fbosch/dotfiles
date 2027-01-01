# Local Wallpaper

Vicinae extension for browsing local wallpapers and applying them through swaybg or Hyprpaper.

## Command

`Change Wallpaper` scans the configured wallpaper directory, shows a searchable grid, and applies selected images to Hyprland monitors.

## Requirements

- Hyprland.
- `swaybg` or `hyprpaper` on `PATH`, plus Bun for the Hyprland startup helper.
- A local wallpaper directory with supported image files.

Per-monitor fit modes require hyprpaper v0.8+. Older hyprpaper versions can still set per-monitor wallpapers, but individual monitor fit modes fall back to the default behavior.

## Preferences

- Wallpapers directory, default `~/Pictures/Wallpapers`.
- Wallpaper Renderer: Automatic keeps the active renderer, then prefers swaybg over Hyprpaper. An explicit choice requires that renderer. Apply a wallpaper or collection to save the choice for future logins.
- Hyprpaper config path, default `~/.config/hypr/hyprpaper.conf`. Used for initial import and Hyprpaper output.
- File extensions, default `png,jpg,jpeg,webp,jxl`.
- Default sort order.

## Actions

- `Enter` opens the wallpaper preview.
- `Cmd+S` applies the wallpaper.
- `Cmd+O` opens the image in the default viewer.
- `Cmd+C` copies the file path.
- `Cmd+P` toggles favorite state.
- `Cmd+R` refreshes the list.
- `Ctrl+X` moves the file to trash.

The action panel also exposes monitor and fill-mode choices for applying to all monitors or one monitor.

## How It Applies Wallpapers

- Monitors are read from `hyprctl monitors -j`.
- The first launch reads existing assignments from `~/.config/hypr/hyprpaper.conf` if no layout has been saved.
- Applying a wallpaper saves the selection, cached image paths, monitor assignments and fill modes in `$XDG_STATE_HOME/vicinae/local-wallpaper/layout.json` (default state directory: `~/.local/state`).
- For swaybg, applying an eligible image also caches a BMP sized to each connected monitor and fill mode. Login reuses matching files without resizing. A missing or invalid size variant falls back to the full-resolution image. Reapply the wallpaper after changing resolution to prepare new sizes. Tiled images retain their original dimensions.
- On rvn-pc, Vicinae saves swaybg arguments alongside the layout. Hyprland uses them directly at login when the outputs and cached files match. Other layouts and desktop recovery use `bun ~/.config/vicinae/extensions/local-wallpaper/src/restore-wallpaper.ts`. Stow the extension sources alongside the Hyprland configuration.
- Wallhaven’s Download and Apply uses the last saved renderer preference.

## Troubleshooting

- Wallpapers not listed: check the directory path, file extensions, and Vicinae filesystem access.
- Wallpaper not applied: check the selected renderer is installed and the cached image files are readable.
- Monitor mismatch: compare the selected monitor names with `hyprctl monitors -j`.
- Fit mode ignored: check `hyprpaper --version`; per-monitor `fit_mode` needs v0.8+.

## Development

```bash
pnpm install
pnpm run dev
pnpm run lint
pnpm run test
pnpm run build
```
