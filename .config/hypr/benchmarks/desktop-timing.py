"""Collect session metadata off the startup path and summarize the three logins."""

import os
import statistics
import subprocess
import sys
import time
from pathlib import Path


def number(path):
    try:
        return float(path.read_text().strip())
    except (OSError, ValueError):
        return None


def collect(run):
    # systemd uses CLOCK_MONOTONIC; /proc/uptime uses CLOCK_BOOTTIME.
    offset = time.clock_gettime(time.CLOCK_BOOTTIME) - time.monotonic()
    start = number(run / 'compositor-start')
    boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    if start is None or (run / 'boot-id').read_text().strip() != boot:
        return
    session = (run / 'session').read_text().strip()

    def unit(name, field='ExecMainStart'):
        return ['systemctl', '--user', 'show', name, '-p', field + 'TimestampMonotonic']

    units = {
        'login': ['loginctl', 'show-session', os.getenv('XDG_SESSION_ID') or 'auto', '-p', 'TimestampMonotonic'],
        'uwsm': unit('wayland-wm-env@hyprland.desktop.service'),
        'hyprland': unit('wayland-wm@hyprland.desktop.service'),
        'graphical': unit('graphical-session.target', 'ActiveEnter'),
        'zen-start': unit('zen-prewarm.service'),
        'zen-end': unit('zen-prewarm.service', 'ExecMainExit'),
        'waybar-start': unit(f'app-Hyprland-waybar-demand-{session}.service'),
    }
    for key, command in units.items():
        try:
            raw = subprocess.check_output([*command, '--value'], text=True, timeout=2)
            micros = int(raw)
            value = micros / 1e6 + offset
            if micros > 0 and abs(value - start) < 120:
                (run / key).write_text(f'{value:.6f}\n')
        except (OSError, ValueError, subprocess.SubprocessError):
            continue


def report(campaign, timeout):
    totals = {}
    for run in sorted(campaign.glob('run-*')):
        values = {p.name: number(p) for p in run.iterdir() if p.is_file()}
        start = values.get('compositor-start')
        routed = values.get('workspace-routed')
        ags = values.get('ags-component-host-main-complete')
        failures = {'boot-mismatch', 'ags-init-failed', 'routing-failed', 'timed-out'} & values.keys()
        if failures:
            print(f'{run.name}: excluded: {", ".join(sorted(failures))}')
            continue
        if start is None or routed is None or ags is None:
            print(f'{run.name}: incomplete; waiting for compositor, workspace routing and AGS')
            continue
        ready = max(ags, routed)
        if min(ags, routed) < start or ready - start > timeout:
            print(f'{run.name}: invalid order or timeout; excluded')
            continue
        print(f'{run.name}: desktop ready {(ready - start) * 1000:.0f} ms after hyprland.start')
        values['ready'] = ready
        for label, first, last in [
            ('Login to desktop ready', 'login', 'ready'),
            ('Login to UWSM environment', 'login', 'uwsm'),
            ('UWSM environment to launch', 'uwsm', 'hyprland'),
            ('Hyprland launch to start callback', 'hyprland', 'compositor-start'),
            ('Lua entrypoint wall time', 'config-begin', 'config-end'),
            ('Launch to graphical target', 'hyprland', 'graphical'),
            ('Callback to desktop ready', 'compositor-start', 'ready'),
            ('Callback to workspace routing', 'compositor-start', 'workspace-routed'),
            ('Workspace routing', 'routing-start', 'workspace-routed'),
            ('Callback to wallpaper layer', 'compositor-start', 'wallpaper-mapped'),
            ('Callback to AGS launcher', 'compositor-start', 'ags-start'),
            ('AGS checks and startup lock', 'ags-start', 'ags-artifact-start'),
            ('AGS artifact preparation', 'ags-artifact-start', 'ags-artifact-end'),
            ('AGS launch through component init', 'ags-artifact-end', 'ags-component-host-main-complete'),
            ('Callback to AGS ready', 'compositor-start', 'ags-component-host-main-complete'),
            ('Callback to Waybar mapped', 'compositor-start', 'waybar-layer-mapped'),
            ('Waybar request to layer', 'waybar-request', 'waybar-layer-mapped'),
            ('Waybar process to layer', 'waybar-start', 'waybar-layer-mapped'),
            ('Zen prewarm (parallel)', 'zen-start', 'zen-end'),
            ('Routing to sound script end', 'workspace-routed', 'startup-actions-done'),
        ]:
            a, b = values.get(first), values.get(last)
            if a is not None and b is not None and 0 <= b - a <= timeout:
                totals.setdefault(label, []).append((b - a) * 1000)
        for name, value in sorted(values.items()):
            if value is None:
                continue
            if name.startswith('ags-component.'):
                totals.setdefault('AGS init: ' + name[14:], []).append(value / 1000)
            elif name.startswith('config-') and name not in ('config-begin', 'config-end'):
                label = 'Lua wall: ' + name[12:] if name.startswith('config-wall.') else 'Lua CPU: ' + name[7:]
                totals.setdefault(label, []).append(value)
    if totals:
        print('Median [min, max] in ms. Phases overlap; Lua plugin times are included in plugins.')
        for label, times in totals.items():
            print(f'{label}: {statistics.median(times):.2f} [{min(times):.2f}, {max(times):.2f}] (n={len(times)})')


if __name__ == '__main__':
    if sys.argv[1] == 'collect':
        collect(Path(sys.argv[2]))
    elif sys.argv[1] == 'report':
        report(Path(sys.argv[2]), int(sys.argv[3]))
