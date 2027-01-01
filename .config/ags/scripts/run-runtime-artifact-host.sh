#!/usr/bin/env bash

set -euo pipefail

generation="$1"
working_directory="$2"
shift 2
stop_grace_attempts=10
stop_grace_seconds=0.1
host_pid=""

# shellcheck source=.config/ags/scripts/runtime-artifacts.sh
source "$(dirname "$(realpath "${BASH_SOURCE[0]}")")/runtime-artifacts.sh"
require_private_runtime_directory
# Sourcing the publisher resets its selection. Pass this host's generation to the recorder.
export AGS_RUNTIME_ARTIFACT_GENERATION_DIR="$generation"
cd -- "$working_directory"

stop_host() {
	if [[ -z "$host_pid" ]]; then
		return
	fi
	if ! kill -0 -- "-$host_pid" >/dev/null 2>&1; then
		return
	fi
	kill -TERM -- "-$host_pid" >/dev/null 2>&1 || true
	for ((attempt = 0; attempt < stop_grace_attempts; attempt++)); do
		if ! kill -0 -- "-$host_pid" >/dev/null 2>&1; then
			return
		fi
		sleep "$stop_grace_seconds" || true
	done
	kill -KILL -- "-$host_pid" >/dev/null 2>&1 || true
}

trap 'stop_host; exit 1' INT TERM
ags_benchmark_stamp HOST_EXEC
if [[ "$1" == --parallel ]]; then
	# Keep the owner between the publisher and GTK so a failed publication
	# never transfers generation ownership, even if the child dies early.
	exec {gate}> >(exec setsid ags-session-bootstrap "$working_directory/scripts/session-bootstrap.js")
	host_pid=$!
	if ! read -r action bun_start bun_end artifact_end || [[ "$action" != ready ]]; then
		exec {gate}>&-
		stop_host
		wait "$host_pid" || true
		exit 1
	fi
	trap 'cleanup_runtime_artifact_generation "$generation"' EXIT
	if [[ -n "${HYPR_STARTUP_BENCHMARK_SESSION:-}" ]]; then
		printf 'boundary.bun-start=%s\nboundary.bun-end=%s\nartifact-end=%s\n' \
			"$bun_start" "$bun_end" "$artifact_end" >>"$generation/cache-timing" || true
	fi
	bundle="$generation/ags-bundled-executable"
	IFS= read -r header <"$bundle"
	if [[ "$header" == '#!/usr/bin/env -S LD_PRELOAD='*' -m' ]]; then
		# A bootstrap crash must not bypass the owner's EXIT cleanup on SIGPIPE.
		trap '' PIPE
		printf 'ready\n' >&"$gate"
		trap - PIPE
		exec {gate}>&-
	else
		# A fresh build may still be AGS's shell wrapper, not an ES module.
		exec {gate}>&-
		wait "$host_pid" || true
		setsid ags-bundle-runtime "$bundle" &
		host_pid=$!
	fi
else
	trap 'cleanup_runtime_artifact_generation "$generation"' EXIT
	setsid "$@" &
	host_pid=$!
fi
status=0
wait "$host_pid" || status=$?
stop_host
exit "$status"
