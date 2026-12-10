# Commands and Setup

## Start bundled AGS

```bash
./start-daemons.sh
```

Manual start:

```bash
cd ~/.config/ags && ags run config-bundled.tsx
```

## IPC communication

```bash
ags msg ags-bundled '{"window":"start-menu","action":"toggle"}'
ags msg ags-bundled '{"window":"window-switcher","action":"next"}'
```

## TypeScript type definitions

Type definitions for GObject Introspection libraries are auto-generated in `.config/ags/@girs/` (git-ignored). `bun install` generates them only when the core typings are missing.

Regenerate explicitly after updating AGS or system GTK libraries:

```bash
cd ~/.config/ags
bun run types
```

Regenerate when:

- After updating AGS or system GTK libraries
- TypeScript shows "Cannot find module" errors for GI imports


Feature-specific benchmark drivers are colocated under `components/<feature>/__benchmarks__/`. Service-wide drivers live under `services/__benchmarks__/`, while shared process orchestration and result analysis remain under `scripts/benchmark/`.

## AGS command reference

```bash
ags run <file.tsx>
ags list
ags request -i <instance-name> '<json-payload>'
ags quit <instance-name>
ags toggle <window-name>
ags types
ags bundle <file.tsx>
ags inspect
~/.config/ags/start-daemons.sh
```
