# Daemon Lifecycle

## Overview

AGS runs as a single bundled process started at boot. Shell components are
initialized at startup for immediate desktop interaction. Task-oriented system
windows load on demand through the utility manager.

## Boot process

1. Hyprland's start callback launches `~/.config/ags/start-daemons.sh`.
2. The script takes the startup lock and checks whether `ags-bundled` is running.
3. It prepares a private session generation and starts the bundled host.
4. Shell components initialize in one process.
5. `services/utility-manager.ts` imports a utility component when it is first
   requested

## Startup script (`start-daemons.sh`)

Purpose: manage the bundled AGS process lifecycle.

Features:

- Starts on the compositor callback without waiting for another socket event
- Checks if bundled process is already running
- Provides colored console output and logging
- Logs to `$XDG_RUNTIME_DIR/ags-daemons.log` for debugging

Usage:

```bash
~/.config/hypr/runtime/session/app.sh session ~/.config/ags/start-daemons.sh
cat "$XDG_RUNTIME_DIR/ags-daemons.log"
ags list
```

## Communication Pattern

Components communicate via the `globalThis` namespace inside the bundled
process. Shell components do not call utility globals: they request stable
utility IDs through `services/utility-manager.ts`.

Component side (TypeScript in `lib/` files):

```tsx
globalThis.myComponent = {
  show: () => myWindow.show(),
  hide: () => myWindow.hide(),
  toggle: () => (myWindow.visible ? myWindow.hide() : myWindow.show()),
};

const myWindow = (
  <window name="my-window" namespace="ags-myapp" visible={false}>
    {/* content */}
  </window>
);
```

Main config (`config-bundled.tsx`):

```tsx
import "gi://Astal?version=4.0";
import app from "ags/gtk4/app";

import "./components/confirm-dialog/index.tsx";
import "./components/keyboard-switcher/index.tsx";
import "./components/volume-indicator/index.tsx";
import "./components/start-menu/index.tsx";
import "./components/window-switcher/index.tsx";

app.start({
  instanceName: "ags-bundled",
  requestHandler(argv: string[], res: (response: string) => void) {
    try {
      const data = JSON.parse(argv.join(" "));
      const component = globalThis[data.window];

      if (component && typeof component[data.action] === "function") {
        component[data.action]();
        res("success");
      } else {
        res("unknown window or action");
      }
    } catch (e) {
      res(`error: ${e}`);
    }
  },
});
```

Client side (shell):

```bash
ags request -i ags-bundled '{"window":"start-menu","action":"toggle"}'
bind = $mainMod, X, exec, ags request -i ags-bundled '{"window":"start-menu","action":"toggle"}'
```
