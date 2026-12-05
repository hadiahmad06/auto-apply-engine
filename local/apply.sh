#!/bin/zsh
# Runs /auto-apply to the end in this terminal, no Claude tokens.
#   local/apply.sh          normal run (match floor 60)
#   local/apply.sh 50       one-off lower match floor
#   local/apply.sh scan     rescan portals first, then run
cd "${0:A:h}/.." || exit 1
if [[ "$1" == scan ]]; then node scan.mjs | tail -5; shift; fi
[[ -n "$1" ]] && export AUTO_APPLY_MIN_SCORE="$1"
while out=$(node local/auto-apply.mjs run 2>&1); echo "$out"; [[ "$out" == *CONTINUE ]]; do :; done
node local/auto-apply.mjs lists | grep '^## '
