#!/bin/zsh
# Runs /auto-apply to the end in this terminal, no Claude tokens, with live progress.
#   local/apply.sh          normal run (match floor 60)
#   local/apply.sh 50       one-off lower match floor
#   local/apply.sh scan     rescan portals first, then run
#   local/apply.sh pause    pause a running run (from another terminal)
#   local/apply.sh resume   resume it
#   local/apply.sh stop     stop everything: the run and every Workday window
#   local/apply.sh status   what's running, and whether it's paused
#
# While it runs, in this terminal:  p = pause/resume   q = stop everything
# Paused means nothing new starts and no window acts; you can still finish a paste.
# Ctrl+C or closing the terminal stops everything too.
cd "${0:A:h}/.." || exit 1
DIR="$(node --input-type=module -e "import { getCareerOpsRoot } from './path-resolver.mjs'; console.log(getCareerOpsRoot())")/data/auto-apply"
mkdir -p "$DIR"
LOG="$DIR/progress.log"
PAUSE="$DIR/PAUSED"

stop_windows() { pkill -f "local/workday-try.mjs" 2>/dev/null; }

case "$1" in
  pause)  touch "$PAUSE"; echo "Paused. Resume with: local/apply.sh resume"; exit 0 ;;
  resume) rm -f "$PAUSE"; echo "Resumed."; exit 0 ;;
  stop)
    # Every other apply.sh (not this one), then the engine and the windows.
    for pid in $(pgrep -f "local/apply.sh"); do [[ "$pid" != "$$" ]] && kill "$pid" 2>/dev/null; done
    pkill -f "local/auto-apply.mjs run" 2>/dev/null; stop_windows; rm -f "$PAUSE"; echo "Stopped everything."; exit 0 ;;
  status)
    [[ -f "$PAUSE" ]] && echo "PAUSED" || echo "not paused"
    echo "Workday windows open: $(pgrep -f local/workday-try.mjs | wc -l | tr -d ' ')"
    pgrep -f "local/auto-apply.mjs run" >/dev/null && echo "engine: running" || echo "engine: not running"
    exit 0 ;;
esac

export AUTO_APPLY_PROGRESS=1
# Start of this session: the running total counts from here.
export AUTO_APPLY_SESSION="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
rm -f "$PAUSE"
touch "$LOG"
tail -n0 -F "$LOG" 2>/dev/null &
TAIL=$!
STEP=""

finish() {
  [[ -n "$STEP" ]] && kill "$STEP" 2>/dev/null
  stop_windows
  rm -f "$PAUSE"
  sleep 0.3
  kill "$TAIL" 2>/dev/null
}
quit() { echo "\nStopping everything (the run and every Workday window)..."; finish; exit 130; }
trap quit INT TERM HUP

if [[ "$1" == scan ]]; then
  echo "Scanning portals..."
  node scan.mjs | tail -5
  shift
fi
[[ -n "$1" ]] && export AUTO_APPLY_MIN_SCORE="$1"

echo "Running. Keys: p = pause/resume, q = stop everything. Progress shows below.\n"
while true; do
  node local/auto-apply.mjs run > "$DIR/step.out" 2>&1 < /dev/null &
  STEP=$!
  while kill -0 "$STEP" 2>/dev/null; do
    if read -s -t 1 -k 1 key 2>/dev/null; then
      case "$key" in
        p|P)
          if [[ -f "$PAUSE" ]]; then rm -f "$PAUSE"; echo ">>> Resumed."
          else touch "$PAUSE"; echo ">>> Paused: nothing new starts and no window acts. Press p to resume."; fi ;;
        q|Q) quit ;;
      esac
    fi
  done
  wait "$STEP"
  STEP=""
  last="$(tail -1 "$DIR/step.out")"
  if [[ "$last" == STOP:* ]]; then cat "$DIR/step.out"; break; fi
  [[ "$last" == CONTINUE ]] || break
done

echo "\nDone."
node local/auto-apply.mjs lists | grep '^## '
rm -f "$PAUSE"
sleep 0.3
kill "$TAIL" 2>/dev/null
