#!/usr/bin/env bash

set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
test_dir="$(mktemp -d)"
bin_dir="$test_dir/bin"
home_dir="$test_dir/home"
original_path="$PATH"
real_sleep="$(command -v sleep)"

cleanup() {
  rm -rf "$test_dir"
}
trap cleanup EXIT

mkdir -p \
  "$bin_dir" \
  "$home_dir/.config/hypr/runtime/desktop" \
  "$home_dir/.config/hypr/runtime/profiles" \
  "$home_dir/.config/hypr/runtime/windows/daemons"
mkdir -p "$home_dir/.config/hypr/runtime/session"
ln -s "$repo_root/runtime/session/app.sh" "$home_dir/.config/hypr/runtime/session/app.sh"

write_stub() {
  local name="$1"
  # shellcheck disable=SC2016
  printf '%s\n' \
    '#!/bin/sh' \
    'printf "%s %s\n" "${0##*/}" "$*" >> "$FIXTURE_LOG"' \
    'if [ "${0##*/}" = "systemctl" ] && [ "$*" = "--user show-environment" ]; then printf "HYPRLAND_INSTANCE_SIGNATURE=%s\n" "${SYSTEMD_HYPRLAND_INSTANCE_SIGNATURE:-fixture}"; fi' \
    'if [ "${0##*/}" = "systemd-run" ]; then printf "scope-env %s\n" "${HYPRLAND_INSTANCE_SIGNATURE:-}" >> "$FIXTURE_LOG"; fi' \
    'case "$*" in *" -- waybar") : > "$WAYBAR_STARTED_FILE" ;; esac' \
    'exit 0' > "$bin_dir/$name"
  chmod +x "$bin_dir/$name"
}

write_stub hyprctl
write_stub systemctl
write_stub pkill
write_stub systemd-run
write_stub swaync-client
write_stub notify-send
write_stub ps
# shellcheck disable=SC2016
printf '%s\n' '#!/bin/sh' 'cat >/dev/null' 'printf "%s %s\n" "${0##*/}" "$*" >> "$FIXTURE_LOG"' 'printf "ok\n"' > "$bin_dir/nc"
# shellcheck disable=SC2016
printf '%s\n' '#!/bin/sh' 'printf "%s %s\n" "${0##*/}" "$*" >> "$FIXTURE_LOG"' 'exit 1' > "$bin_dir/pgrep"
printf '%s\n' '#!/bin/sh' 'exit 0' > "$bin_dir/sleep"
printf '%s\n' '#!/bin/sh' 'printf "%s\n" fixture-icon' > "$home_dir/.config/hypr/runtime/desktop/nerd-icon-gen.sh"
printf '%s\n' '#!/bin/sh' 'exit 0' > "$home_dir/.config/hypr/runtime/profiles/profilectl.sh"
chmod +x "$bin_dir/nc" "$bin_dir/pgrep" "$bin_dir/sleep" "$home_dir/.config/hypr/runtime/desktop/nerd-icon-gen.sh" \
  "$home_dir/.config/hypr/runtime/profiles/profilectl.sh"

write_daemon_launcher() {
  local path="$1"
  # shellcheck disable=SC2016
  printf '%s\n' \
    '#!/bin/sh' \
    'printf "%s %s\n" "${0##*/}" "$*" >> "$FIXTURE_LOG"' \
    '[ "${FAIL_DAEMON:-}" != "${0##*/}" ]' > "$path"
  chmod +x "$path"
}

write_daemon_launcher "$home_dir/.config/hypr/runtime/windows/daemons/picture-in-picture.sh"
write_daemon_launcher "$home_dir/.config/hypr/runtime/desktop/waybar-monitor.sh"

# shellcheck disable=SC2016
printf '%s\n' \
	'#!/bin/sh' \
	'printf "%s %s\n" "${0##*/}" "$*" >> "$FIXTURE_LOG"' \
	'[ "${1:-}" != "running" ] || [ -e "$WAYBAR_STARTED_FILE" ]' \
	> "$home_dir/.config/hypr/runtime/desktop/waybar-process.sh"
chmod +x "$home_dir/.config/hypr/runtime/desktop/waybar-process.sh"
assert_contains() {
  local file="$1" expected="$2"
  if ! grep -Fqx "$expected" "$file"; then
    printf 'missing log entry: %s\n' "$expected" >&2
    exit 1
  fi
}

assert_not_contains() {
  local file="$1" expected="$2"
  if grep -Fq "$expected" "$file"; then
    printf 'unexpected log entry: %s\n' "$expected" >&2
    exit 1
  fi
}

wait_for_log_count() {
  local file="$1" prefix="$2" expected="$3" attempts=0 count
  while (( attempts < 100 )); do
    count="$(grep -c "^$prefix" "$file" 2>/dev/null || true)"
    if (( count >= expected )); then
      return 0
    fi

    attempts=$((attempts + 1))
    "$real_sleep" 0.01
  done

  printf 'timed out waiting for %s %s entries in %s\n' "$expected" "$prefix" "$file" >&2
  return 1
}

export HOME="$home_dir"
export PATH="$bin_dir:$original_path"
scope="systemd-run --user --scope --quiet --collect --same-dir"
session="$scope --slice=session.slice --property=PartOf=graphical-session.target --"
background="$scope --slice=background.slice --property=PartOf=graphical-session.target --"
native_log="$test_dir/native.log"
for role in background session; do
  FIXTURE_LOG="$native_log" "$repo_root/runtime/session/app.sh" "$role" example "two words"
  grep -Fq -- "--slice=$role.slice --property=PartOf=graphical-session.target -- example two words" "$native_log"
done
waybar_started_file="$test_dir/waybar-started"
export WAYBAR_STARTED_FILE="$waybar_started_file"

targeted_log="$test_dir/targeted.log"
FIXTURE_LOG="$targeted_log" "$repo_root/runtime/desktop/restart-daemons.sh" \
  picture-in-picture picture-in-picture waybar-monitor
assert_contains "$targeted_log" 'picture-in-picture.sh restart'
assert_contains "$targeted_log" 'waybar-monitor.sh restart'
if [[ "$(grep -c '^picture-in-picture.sh restart$' "$targeted_log")" -ne 1 ]]; then
  printf 'targeted restart did not deduplicate daemon arguments\n' >&2
  exit 1
fi
assert_not_contains "$targeted_log" 'pkill'

failed_log="$test_dir/failed.log"
set +e
failed_output="$(FAIL_DAEMON=waybar-monitor.sh FIXTURE_LOG="$failed_log" \
  "$repo_root/runtime/desktop/restart-daemons.sh" picture-in-picture waybar-monitor 2>&1)"
failed_status="$?"
set -e
if [[ "$failed_status" -ne 1 || "$failed_output" != *'failed to restart waybar-monitor'* ]]; then
  printf 'targeted restart did not propagate a launcher failure\n' >&2
  exit 1
fi
assert_contains "$failed_log" 'picture-in-picture.sh restart'
assert_contains "$failed_log" 'waybar-monitor.sh restart'

invalid_log="$test_dir/invalid.log"
set +e
invalid_output="$(FIXTURE_LOG="$invalid_log" "$repo_root/runtime/desktop/restart-daemons.sh" picture-in-picture unknown 2>&1)"
invalid_status="$?"
set -e
if [[ "$invalid_status" -ne 2 ]]; then
  printf 'targeted restart accepted an invalid daemon\n' >&2
  exit 1
fi
if [[ "$invalid_output" != *'unsupported daemon argument'* ]]; then
  printf 'targeted restart did not reject the invalid daemon\n' >&2
  exit 1
fi
if [[ -s "$invalid_log" ]]; then
  printf 'targeted restart launched a daemon before validation completed\n' >&2
  exit 1
fi

restart_log="$test_dir/restart.log"
SYSTEMD_HYPRLAND_INSTANCE_SIGNATURE=current-instance HYPRLAND_INSTANCE_SIGNATURE=stale-instance \
  FIXTURE_LOG="$restart_log" "$repo_root/runtime/desktop/restart-daemons.sh"
# The recovery script intentionally launches replacements in the background.
# Wait for every launcher stub before assertions or fixture cleanup can race it.
wait_for_log_count "$restart_log" systemd-run 12
assert_contains "$restart_log" "$session bun $home_dir/.config/vicinae/extensions/local-wallpaper/src/restore-wallpaper.ts --restart"
assert_contains "$restart_log" 'pkill -f gaming-session-watchdog'
assert_contains "$restart_log" 'pgrep -f gaming-session-watchdog\.(sh|lua)'
assert_contains "$restart_log" "$background $home_dir/.config/hypr/runtime/gaming/daemons/gaming-session-watchdog/gaming-session-watchdog.sh"
assert_contains "$restart_log" 'scope-env current-instance'
assert_not_contains "$restart_log" 'scope-env stale-instance'
assert_contains "$restart_log" "$session atuin daemon start"
assert_contains "$restart_log" "$session env GDK_WAYLAND_DISABLE=ext_background_effect_manager_v1 swaync -c $home_dir/.config/swaync/config.json -s $home_dir/.config/swaync/style.css"
assert_not_contains "$restart_log" 'minimized-state-daemon'
assert_not_contains "$restart_log" 'pkill -f custom-layout-drag-resize'
assert_not_contains "$restart_log" 'pkill -f gamescope-clipboard-sync'
assert_not_contains "$restart_log" "$session waybar"

# Parallel waits keep reset below three seconds even when each probe takes a second.
# shellcheck disable=SC2016
printf '%s\n' '#!/bin/sh' "$real_sleep 1" 'printf "%s %s\n" "${0##*/}" "$*" >> "$FIXTURE_LOG"' 'if [ "$1" = "-f" ] && [ -e "$WAYBAR_STARTED_FILE" ]; then exit 0; fi' 'exit 1' > "$bin_dir/pgrep"

reset_log="$test_dir/reset.log"
rm -f "$waybar_started_file"
# Use an elapsed deadline: Bash SECONDS can round a two-second run up to three.
if ! FIXTURE_LOG="$reset_log" timeout 3s "$repo_root/runtime/desktop/reset-desktop.sh"; then
  printf 'reset-desktop failed or exceeded its parallel shutdown budget\n' >&2
  exit 1
fi
wait_for_log_count "$reset_log" systemd-run 5
wait_for_log_count "$reset_log" swaync-client 2
assert_contains "$reset_log" 'waybar-process.sh running'
assert_contains "$reset_log" 'hyprctl reload'
assert_contains "$reset_log" 'pkill -CONT -f window-capture-daemon'
assert_contains "$reset_log" "$session bun $home_dir/.config/vicinae/extensions/local-wallpaper/src/restore-wallpaper.ts --restart"
assert_not_contains "$reset_log" "$session waybar"
assert_not_contains "$reset_log" 'custom-layout-drag-resize'
assert_not_contains "$reset_log" 'pkill -f minimized-state-daemon'
assert_not_contains "$reset_log" 'pkill -f gaming-session-watchdog'

printf 'PASS lifecycle recovery uses documented daemon subsets\n'
