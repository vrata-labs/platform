#!/bin/sh
set -eu

runtime_dir="${XDG_RUNTIME_DIR:-/tmp/vrata-runtime}"
mkdir -p "$runtime_dir"
chmod 700 "$runtime_dir"
export XDG_RUNTIME_DIR="$runtime_dir"

xvfb_log="${REMOTE_BROWSER_XVFB_LOG:-/tmp/vrata-xvfb.log}"
wait_attempts="${REMOTE_BROWSER_DISPLAY_WAIT_ATTEMPTS:-100}"
wait_interval="${REMOTE_BROWSER_DISPLAY_WAIT_INTERVAL_SECONDS:-0.1}"
xdpyinfo_timeout="${REMOTE_BROWSER_XDPYINFO_TIMEOUT_SECONDS:-2}"

case "$wait_attempts" in
  ''|*[!0-9]*)
    wait_attempts=100
    ;;
esac
if [ "$wait_attempts" -lt 1 ]; then
  wait_attempts=1
fi

case "$xdpyinfo_timeout" in
  ''|*[!0-9]*)
    xdpyinfo_timeout=2
    ;;
esac
if [ "$xdpyinfo_timeout" -lt 1 ]; then
  xdpyinfo_timeout=1
fi

display_file=$(mktemp "$runtime_dir/xvfb-display.XXXXXX")
: > "$display_file"
xvfb_pid=""

cleanup_on_failure() {
  rm -f "$display_file"
  if [ -n "$xvfb_pid" ]; then
    kill "$xvfb_pid" 2>/dev/null || true
    wait "$xvfb_pid" 2>/dev/null || true
  fi
}

fail_display() {
  echo "remote-browser start.sh: $1" >&2
  cleanup_on_failure
  exit 1
}

check_display_ready() {
  if command -v timeout >/dev/null 2>&1; then
    timeout "$xdpyinfo_timeout" xdpyinfo -display "$DISPLAY" >/dev/null 2>&1
  else
    xdpyinfo -display "$DISPLAY" >/dev/null 2>&1
  fi
}

trap 'cleanup_on_failure; exit 1' INT TERM HUP

Xvfb -displayfd 3 -nolisten tcp -screen 0 "${REMOTE_BROWSER_VIEWPORT_WIDTH:-1280}x${REMOTE_BROWSER_VIEWPORT_HEIGHT:-720}x24" \
  3>"$display_file" >"$xvfb_log" 2>&1 &
xvfb_pid=$!

display_num=""
got_display_line=0
attempt=0
while [ "$attempt" -lt "$wait_attempts" ]; do
  if IFS= read -r display_num < "$display_file"; then
    got_display_line=1
    break
  fi
  if ! kill -0 "$xvfb_pid" 2>/dev/null; then
    fail_display "Xvfb exited before reporting a display (see $xvfb_log)"
  fi
  sleep "$wait_interval"
  attempt=$((attempt + 1))
done

if [ "$got_display_line" -ne 1 ]; then
  fail_display "timed out waiting for Xvfb to report a display (see $xvfb_log)"
fi

case "$display_num" in
  ''|*[!0-9]*)
    fail_display "Xvfb reported invalid display number: '$display_num' (see $xvfb_log)"
    ;;
esac

export DISPLAY=":${display_num}"

ready=0
attempt=0
while [ "$attempt" -lt "$wait_attempts" ]; do
  if ! kill -0 "$xvfb_pid" 2>/dev/null; then
    fail_display "Xvfb exited while verifying DISPLAY=$DISPLAY (see $xvfb_log)"
  fi
  if check_display_ready; then
    ready=1
    break
  fi
  sleep "$wait_interval"
  attempt=$((attempt + 1))
done

if [ "$ready" -ne 1 ]; then
  fail_display "timed out verifying DISPLAY=$DISPLAY with xdpyinfo (see $xvfb_log)"
fi

if ! kill -0 "$xvfb_pid" 2>/dev/null; then
  fail_display "Xvfb exited after verifying DISPLAY=$DISPLAY (see $xvfb_log)"
fi

rm -f "$display_file"
trap - INT TERM HUP

pulseaudio --start --exit-idle-time=-1 --log-target=file:/tmp/vrata-pulseaudio.log >/tmp/vrata-pulseaudio-start.log 2>&1 || true
for attempt in 1 2 3 4 5; do
  if pactl info >/tmp/vrata-pactl.log 2>&1; then
    break
  fi
  sleep 1
done

pactl load-module module-null-sink sink_name=vrata_browser_audio sink_properties=device.description=VrataBrowserAudio >/tmp/vrata-pulse-sink.log 2>&1 || true
# Chromium does not expose PulseAudio monitor sources as microphone devices directly.
pactl load-module module-remap-source master=vrata_browser_audio.monitor source_name=vrata_browser_audio_input source_properties=device.description=VrataBrowserAudioInput >/tmp/vrata-pulse-source.log 2>&1 || true
pactl set-default-sink vrata_browser_audio >/tmp/vrata-pulse-default-sink.log 2>&1 || true
pactl set-default-source vrata_browser_audio_input >/tmp/vrata-pulse-default-source.log 2>&1 || true
export PULSE_SINK=vrata_browser_audio
export PULSE_SOURCE=vrata_browser_audio_input

exec node apps/remote-browser/dist/index.js
