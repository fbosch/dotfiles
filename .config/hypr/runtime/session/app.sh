#!/usr/bin/env dash
set -eu

case "$1" in
  session|background) slice="$1.slice" ;;
  *) echo "Invalid session app role: $1" >&2; exit 2 ;;
esac
shift

# Keep the caller's display environment and stop the worker on logout.
exec systemd-run --user --scope --quiet --collect --same-dir \
  --slice="$slice" --property=PartOf=graphical-session.target -- "$@"
