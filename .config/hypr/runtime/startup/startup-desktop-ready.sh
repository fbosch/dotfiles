#!/usr/bin/env bash

set -euo pipefail

readonly BOOT_SOUND_FILE="$HOME/.config/hypr/assets/bootup.ogg"
readonly BOOT_SOUND_DELAY_SECONDS=1.2
readonly STARTUP_LOG_FILE="${XDG_RUNTIME_DIR:-/tmp}/hypr-startup-desktop-ready.log"

log_startup() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" >>"$STARTUP_LOG_FILE" 2>/dev/null || true
}

play_bootup_sound() {
  if [[ -f "$BOOT_SOUND_FILE" ]]; then
    :
  else
    log_startup "boot_sound:missing_file"
    return 0
  fi

  if command -v pw-play >/dev/null 2>&1; then
    :
  else
    log_startup "boot_sound:pw_play_missing"
    return 0
  fi

  sleep "$BOOT_SOUND_DELAY_SECONDS"

  if pw-play "$BOOT_SOUND_FILE" >/dev/null 2>&1; then
    log_startup "boot_sound:played"
    return 0
  fi

  sleep 0.6
  if pw-play "$BOOT_SOUND_FILE" >/dev/null 2>&1; then
    log_startup "boot_sound:played_retry"
    return 0
  fi

  log_startup "boot_sound:play_failed"
}

run_startup_ready_actions() {
  local session="${HYPR_STARTUP_BENCHMARK_SESSION:-}" stamp
  local recorder="$HOME/.config/hypr/benchmarks/startup-recorder.sh"
  log_startup "startup_actions_begin"
  play_bootup_sound
  if [[ -n "$session" ]]; then
    read -r stamp _ </proc/uptime
    "$recorder" mark "$session" startup-actions-done "${stamp}0000000" >/dev/null 2>&1 || true
  fi
  log_startup "startup_actions_done"
}

run_startup_ready_actions
