#!/usr/bin/env bash
# T5 Code: closes the installed app and opens the version now on disk; a version that does not come
# up is replaced by the previous one. t5-linux-install.sh runs this as a systemd user unit: as a
# child of the app (an agent or terminal in T5 Code) it would end together with it.
# Usage: t5-linux-restart.sh <app process id> <version>
set -uo pipefail

old="$1" version="$2"
app="$HOME/.local/opt/t5-code"
runtime="$HOME/.t3-fork/userdata/server-runtime.json"

field() { sed -nE "s/.*\"$1\": ?\"?([^\",}]*).*/\1/p" "$runtime" 2>/dev/null | head -1; }

# Gone, or a zombie its parent has not collected yet.
gone() { [[ ! -r "/proc/$1/stat" || "$(ps -o stat= -p "$1")" == Z* ]]; }

stop() {
  kill -TERM "$1" 2>/dev/null
  for _ in $(seq 300); do gone "$1" && return; sleep 0.1; done
  echo "The app did not close within 30 s; ending it."
  kill -KILL "$1" 2>/dev/null
}

# In its own unit, so the app outlives this one and gets the session's environment, not an agent's.
start() {
  unit="t5-code-$(date +%s%N)"
  systemd-run --user --quiet --collect --unit="$unit" "$app/T5-Code.AppImage"
}

# The new server has to answer, not just the process to exist.
healthy() {
  for _ in $(seq 90); do
    if [[ "$(field serverVersion)" == "$version" ]] && kill -0 "$(field pid)" 2>/dev/null &&
      curl -fsS -m 2 -o /dev/null "$(field origin)/"; then
      return 0
    fi
    systemctl --user --quiet is-active "$unit" || return 1
    sleep 1
  done
  return 1
}

sleep 2 # The installer's last lines still reach the thread that ran it.
echo "Closing T5 Code ($old)"
stop "$old"
start
if healthy; then
  echo "T5 Code $version is running"
  exit 0
fi

echo "T5 Code $version did not start"
[[ -f "$app/T5-Code.AppImage.previous" ]] || exit 1
server="$(field pid)"
[[ "$(field serverVersion)" == "$version" && -n "$server" ]] && stop "$(ps -o ppid= -p "$server" | tr -d ' ')"
systemctl --user stop "$unit" 2>/dev/null
cp "$app/T5-Code.AppImage" "$app/T5-Code.AppImage.failed"
mv "$app/T5-Code.AppImage.previous" "$app/T5-Code.AppImage"
start
notify-send "T5 Code" "Version $version did not start. The previous version is back." 2>/dev/null
exit 1
