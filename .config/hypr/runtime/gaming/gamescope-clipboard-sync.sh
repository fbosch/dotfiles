#!/usr/bin/env bash

set -euo pipefail

SCRIPT_PATH="$(realpath "${BASH_SOURCE[0]}")"

if [[ -z "${XDG_RUNTIME_DIR:-}" || -z "${HYPRLAND_INSTANCE_SIGNATURE:-}" ]]; then
  printf 'gamescope-clipboard-sync: XDG_RUNTIME_DIR and HYPRLAND_INSTANCE_SIGNATURE are required\n' >&2
  exit 1
fi

# shellcheck disable=SC1091
. "$(dirname "$SCRIPT_PATH")/../lib/hypr-ipc.sh"
# shellcheck disable=SC1091
. "$(dirname "$SCRIPT_PATH")/../lib/daemon-lifecycle.sh"
RUNTIME_DIR="$(hypr_instance_path "gamescope-clipboard-sync")"
LOG_FILE="$RUNTIME_DIR/gamescope-clipboard-sync.log"
LAST_VALUE_FILE="$RUNTIME_DIR/gamescope-wayland-last.txt"

log() {
  printf 'gamescope-clipboard-sync: %s\n' "$1" >> "$LOG_FILE"
}

list_xwayland_displays() {
  declare -A found=()
  local line

  while IFS= read -r line; do
    while [[ "$line" =~ :([0-9]+) ]]; do
      found[":${BASH_REMATCH[1]}"]=1
      line="${line#*:"${BASH_REMATCH[1]}"}"
    done
  done < <(pgrep -u "$UID" -af 'Xwayland.*-terminate.*-force-xrandr-emulation' || true)

  printf '%s\n' "${!found[@]}"
}

write_x11_clipboard() {
  local display="$1"
  local value="$2"

  printf '%s' "$value" | DISPLAY="$display" xclip -selection clipboard -in >/dev/null 2>&1 || true
  printf '%s' "$value" | DISPLAY="$display" xclip -selection primary -in >/dev/null 2>&1 || true
}

if [[ "${1:-}" == "--sync-wayland-value" ]]; then
  mkdir -p "$RUNTIME_DIR"
  value="$(cat)"
  [[ -n "$value" ]] || exit 0

  previous_value="$(cat "$LAST_VALUE_FILE" 2>/dev/null || true)"
  if [[ "$value" == "$previous_value" ]]; then
    exit 0
  fi
  last_value_tmp="$(mktemp "$RUNTIME_DIR/gamescope-wayland-last.XXXXXX")"
  printf '%s' "$value" > "$last_value_tmp"
  mv -f "$last_value_tmp" "$LAST_VALUE_FILE"

  while IFS= read -r display; do
    [[ -n "$display" ]] || continue
    write_x11_clipboard "$display" "$value"
  done < <(list_xwayland_displays)

  exit 0
fi

LOCK_FILE="$RUNTIME_DIR/gamescope-clipboard-sync.lock"
watch_pid=""
event_pid=""
# shellcheck disable=SC2034
daemon_lifecycle_name="gamescope-clipboard-sync"
# shellcheck disable=SC2034
daemon_lifecycle_file="$RUNTIME_DIR/daemon.lifecycle"
lifecycle_started=0
lifecycle_signal=""

mkdir -p "$RUNTIME_DIR"

if ! command -v flock >/dev/null 2>&1; then
  log "flock not found; exiting"
  exit 1
fi

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  exit 0
fi

cleanup() {
  if [[ -n "$event_pid" ]]; then
    kill -TERM "$event_pid" 2>/dev/null || true
    wait "$event_pid" 2>/dev/null || true
  fi
  if [[ -n "${watch_pid:-}" ]]; then
    kill -TERM "$watch_pid" 2>/dev/null || true
    wait "$watch_pid" 2>/dev/null || true
  fi
  if [[ "$lifecycle_started" -eq 0 ]]; then
    return
  fi
  if [[ -n "$lifecycle_signal" ]]; then
    daemon_lifecycle_record_exit signal 0 "${watch_pid:-}" "$lifecycle_signal"
  else
    daemon_lifecycle_record_exit clean-exit 0 "${watch_pid:-}"
  fi
}
trap cleanup EXIT
trap 'lifecycle_signal=INT; exit 0' INT
trap 'lifecycle_signal=TERM; exit 0' TERM

if command -v wl-paste >/dev/null 2>&1; then
  :
else
  log "wl-paste not found; exiting"
  exit 0
fi

if command -v xclip >/dev/null 2>&1; then
  :
else
  log "xclip not found; exiting"
  exit 0
fi

log "started pid=$$ wayland=${WAYLAND_DISPLAY:-unset} x11=${DISPLAY:-unset}"
daemon_lifecycle_record_running ""
lifecycle_started=1

# Keep the lifecycle lock in this process only. The event reader watches
# the display sockets and the wl-paste child's exit, not the clipboard.
coproc EVENTS { exec luajit "$(dirname "$SCRIPT_PATH")/gamescope-display-events.lua" 9>&-; }
event_pid=$EVENTS_PID
previous_displays=""
while IFS= read -r reason <&"${EVENTS[0]}"; do
  if [[ -n "$watch_pid" ]] && { [[ "$reason" == watcher-exit ]] || ! kill -0 "$watch_pid" 2>/dev/null; }; then
    wait "$watch_pid" 2>/dev/null || true
    watch_pid=""
    sleep 1
  fi

  displays="$(list_xwayland_displays)"
  if [[ -z "$displays" ]]; then
    if [[ -n "$watch_pid" ]]; then
      kill -TERM "$watch_pid" 2>/dev/null || true
      wait "$watch_pid" 2>/dev/null || true
      watch_pid=""
      log "paused: no xwayland displays"
    fi
  elif [[ -z "$watch_pid" || "$displays" != "$previous_displays" ]]; then
    value="$(wl-paste --no-newline --type text 2>/dev/null || true)"
    if [[ -n "$value" ]]; then
      while IFS= read -r display; do
        write_x11_clipboard "$display" "$value"
      done <<< "$displays"
    fi
    unset value
    if [[ -z "$watch_pid" ]]; then
      log "active"
      wl-paste --type text --watch bash "$SCRIPT_PATH" --sync-wayland-value 9>&- >/dev/null 2>&1 &
      watch_pid=$!
    fi
  fi
  previous_displays="$displays"
  printf '%s\n' "${watch_pid:-0}" >&"${EVENTS[1]}"
done
