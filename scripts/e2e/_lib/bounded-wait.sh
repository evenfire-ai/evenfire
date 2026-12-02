#!/usr/bin/env bash
# bounded_wait <deadline order> <bound seconds> <interval seconds> <settle seconds> <pass> [args...]
#
# Runs "<pass> [args...]" until the pass sets BOUNDED_WAIT_DONE=true or <bound>
# seconds have passed, sleeping <interval> seconds after a pass that is not done.
# Time is measured with SECONDS, so slow passes cannot extend the bound.
#   before-pass  the deadline is checked before each pass: no pass of the loop
#                starts at or after it, and a pass that starts before it runs
#                to its end.
#   after-pass   the deadline is checked after each pass: there is always one
#                pass, and the wait ends without a sleep once a pass ends at or
#                after the deadline.
# When the wait ends, for either reason, and <settle seconds> is greater than 0,
# it sleeps that long and runs the pass once more, after the deadline in either
# order.
#
# The pass runs as a plain command of the calling shell, never in a subshell or
# a condition. Under `set -e` a command that fails inside the pass therefore
# ends the shell, as it would inline, and the pass must return 0 unless it means
# to end the shell. Call bounded_wait as a plain command too: inside `if`,
# `while`, `&&`, `||` or `!` the shell ignores `set -e` in the pass.
# It returns 0 when the wait ends; the caller reads its own state, or
# BOUNDED_WAIT_DONE (the value the last pass left), to know why.
bounded_wait() {
  local order=$1 bound=$2 interval=$3 settle=$4 end
  shift 4
  case "$order" in
    before-pass | after-pass) ;;
    *)
      echo "bounded_wait: unknown deadline order '$order'" >&2
      return 2
      ;;
  esac
  BOUNDED_WAIT_DONE=false
  end=$((SECONDS + bound))
  while :; do
    if [ "$order" = before-pass ] && [ "$SECONDS" -ge "$end" ]; then
      break
    fi
    "$@"
    if [ "$BOUNDED_WAIT_DONE" = true ]; then
      break
    fi
    if [ "$order" = after-pass ] && [ "$SECONDS" -ge "$end" ]; then
      break
    fi
    sleep "$interval"
  done
  if [ "$settle" -gt 0 ]; then
    sleep "$settle"
    "$@"
  fi
}
