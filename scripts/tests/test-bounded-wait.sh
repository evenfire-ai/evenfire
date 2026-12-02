#!/usr/bin/env bash
# Checks bounded_wait (scripts/e2e/_lib/bounded-wait.sh) under /bin/bash and
# under the first bash on PATH. Each case runs a driver script under
# set -euo pipefail that sources the function, replaces sleep with a recording
# function (it still sleeps in real time) and passes a recording pass. The
# driver writes "entry <SECONDS>" before each call and
# "returned <SECONDS> <BOUNDED_WAIT_DONE>" after it, so the lower edge of a wait
# is measured from the call, never from its first pass. The upper edge is
# checked by pass count: sleep never returns early, so a pass starts at least
# one interval after the one before it, and only while SECONDS is below the
# deadline. No case asserts an upper bound on elapsed time, so load can only
# lower the counts.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
LIB="$ROOT/scripts/e2e/_lib/bounded-wait.sh"
# Checks per shell: U1 4, U2 4, U3 4, U4 4, U5 4, U6 3, U7 6, U8a 4, U8b 4,
# U9 4, U10 4.
CHECKS_PER_SHELL=45

passed=0
failed=0
pass() { passed=$((passed + 1)); echo "PASS: $*"; }
fail() { failed=$((failed + 1)); echo "FAIL: $*" >&2; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/bounded-wait-test.XXXXXX")"
# Under set -euo pipefail, /bin/bash 3.2 can exit 0 when set -u stops the script
# on an unset variable in a function argument inside a loop and an EXIT trap
# runs, so the trap fails the run unless the script reached its summary.
finished=0
trap 'rm -rf "$WORK"; if [ "$finished" -ne 1 ]; then echo "FAIL: the test stopped before its summary" >&2; exit 1; fi' EXIT

DRIVER="$WORK/driver.sh"
cat >"$DRIVER" <<'DRIVER'
#!/usr/bin/env bash
# driver.sh <events file> <bounded-wait.sh> <case>
set -euo pipefail
EVENTS="$1"
# shellcheck source=/dev/null
source "$2"
case_name="$3"

sleep() {
  printf 'sleep %s %s\n' "$1" "$SECONDS" >>"$EVENTS"
  command sleep "$1"
}

n=0
limit=12
done_at=0
pass_sleep=0
# Records "pass <n> <SECONDS>", exits 97 at the pass limit, and reports done
# at pass done_at. With pass_sleep set it then lasts that long.
recording_pass() {
  n=$((n + 1))
  printf 'pass %s %s\n' "$n" "$SECONDS" >>"$EVENTS"
  if [ "$n" -ge "$limit" ]; then
    echo "driver: pass limit $limit reached" >&2
    exit 97
  fi
  if [ "$n" -eq "$done_at" ]; then
    BOUNDED_WAIT_DONE=true
  fi
  if [ "$pass_sleep" -gt 0 ]; then
    command sleep "$pass_sleep"
  fi
}
# A command in the pass fails with status 7.
failing_pass() {
  printf 'entered\n' >>"$EVENTS"
  v="$(sh -c 'exit 7')"
  printf 'unreachable %s\n' "$v" >>"$EVENTS"
}
# Done at its first call; a command fails with status 7 at its second call.
second_call_fails() {
  n=$((n + 1))
  if [ "$n" -eq 1 ]; then
    printf 'pass %s %s\n' "$n" "$SECONDS" >>"$EVENTS"
    BOUNDED_WAIT_DONE=true
  else
    printf 'entered-second\n' >>"$EVENTS"
    v="$(sh -c 'exit 7')"
    printf 'unreachable %s\n' "$v" >>"$EVENTS"
  fi
}
waited() {
  printf 'entry %s\n' "$SECONDS" >>"$EVENTS"
  bounded_wait "$@"
  printf 'returned %s %s\n' "$SECONDS" "$BOUNDED_WAIT_DONE" >>"$EVENTS"
}
record_exit='rc=$?; printf "trap %s\n" "$rc" >>"$EVENTS"; exit "$rc"'

case "$case_name" in
  U1) waited before-pass 3 1 0 recording_pass ;;
  U2)
    done_at=2
    waited before-pass 30 1 0 recording_pass
    ;;
  U3) waited before-pass 0 1 0 recording_pass ;;
  U4) waited after-pass 3 1 2 recording_pass ;;
  U5)
    done_at=1
    waited after-pass 30 1 2 recording_pass
    ;;
  U6) waited after-pass 0 1 0 recording_pass ;;
  U7)
    done_at=1
    waited after-pass 30 1 0 recording_pass
    done_at=0
    waited before-pass 2 1 0 recording_pass
    ;;
  U8a)
    # shellcheck disable=SC2064 # Expanded now on purpose: a fixed trap text.
    trap "$record_exit" EXIT
    waited before-pass 30 1 0 failing_pass
    ;;
  U8b)
    # shellcheck disable=SC2064 # Expanded now on purpose: a fixed trap text.
    trap "$record_exit" EXIT
    waited after-pass 30 1 1 second_call_fails
    ;;
  U9) waited sometimes 3 1 0 recording_pass ;;
  U10)
    pass_sleep=2
    waited before-pass 3 1 0 recording_pass
    ;;
  *)
    echo "driver: unknown case $case_name" >&2
    exit 64
    ;;
esac
DRIVER

shells='/bin/bash'
path_bash="$(command -v bash)"
if [ "$(cd "$(dirname "$path_bash")" && pwd -P)/$(basename "$path_bash")" != /bin/bash ]; then
  shells="$shells $path_bash"
fi

# run_driver <shell> <case>: sets EV (events), OUT (driver output), RC and LABEL.
run_driver() {
  EV="$WORK/$(printf '%s' "$1" | tr / _)-$2.events"
  OUT="$WORK/$(printf '%s' "$1" | tr / _)-$2.out"
  : >"$EV"
  RC=0
  env -i HOME="$HOME" PATH="$PATH" "$1" "$DRIVER" "$EV" "$LIB" "$2" </dev/null >"$OUT" 2>&1 || RC=$?
  LABEL="$1 $2"
  CASE_FAILED=0
}

check() {
  local what="$1"
  shift
  if "$@"; then
    pass "$LABEL: $what"
  else
    fail "$LABEL: $what"
    CASE_FAILED=1
  fi
}

# Shows the case's events and output when one of its checks failed.
case_end() {
  if [ "$CASE_FAILED" -ne 0 ]; then
    {
      echo "    --- $LABEL: exit $RC; events:"
      sed 's/^/    /' "$EV"
      echo '    --- driver output:'
      sed 's/^/    /' "$OUT"
    } >&2
  fi
}

exit_is() { [ "$RC" -eq "$1" ]; }
# kinds_of <call>: the events of the call-th wait, space separated: "pass",
# "sleep:<seconds>", and the failing passes' own lines.
kinds_of() {
  awk -v want="$1" '
    $1 == "entry" { e++; next }
    e != want || $1 == "returned" || $1 == "trap" { next }
    { k = ($1 == "sleep") ? "sleep:" $2 : $1; out = out (out == "" ? "" : " ") k }
    END { print out }' "$EV"
}
kinds_are() { [ "$(kinds_of "$1")" = "$2" ]; }
# kinds_match <call> <extended regex, anchored by the caller>
kinds_match() {
  local k
  k="$(kinds_of "$1")"
  [[ $k =~ $2 ]]
}
# elapsed_at_least <call> <seconds>: returned minus entry, in SECONDS.
elapsed_at_least() {
  awk -v want="$1" -v min="$2" '
    $1 == "entry" { e++; if (e == want) s = $2 }
    $1 == "returned" { r++; if (r == want) t = $2 }
    END { if (s == "" || t == "") exit 1; exit !(t - s >= min) }' "$EV"
}
# flag_is <call> <true|false>: BOUNDED_WAIT_DONE after the call returned.
flag_is() {
  awk -v want="$1" -v v="$2" '
    $1 == "returned" { r++; if (r == want) f = $3 }
    END { exit !(f == v) }' "$EV"
}
returned_count_is() { [ "$(awk '$1 == "returned" { n++ } END { print n + 0 }' "$EV")" -eq "$1" ]; }
# last_pass_gap_at_least <seconds>: SECONDS between the last two passes.
last_pass_gap_at_least() {
  awk -v min="$1" '
    $1 == "pass" { p2 = p1; p1 = $3; c++ }
    END { if (c < 2) exit 1; exit !(p1 - p2 >= min) }' "$EV"
}
trap_recorded() { grep -Fxq -- "trap $1" "$EV"; }
output_has() { grep -Fq -- "$1" "$OUT"; }

for shell in $shells; do
  # U1: before-pass, never done. Passes start only while SECONDS is below the
  # deadline, so at most 3 with a 3 s bound; the wait lasts the bound.
  run_driver "$shell" U1
  check 'exit 0' exit_is 0
  check 'at most 3 passes, each followed by a 1 s sleep (the passes are in the log)' \
    kinds_match 1 '^pass sleep:1( pass sleep:1){0,2}$'
  check 'returned at least 3 s after the call' elapsed_at_least 1 3
  check 'BOUNDED_WAIT_DONE is false' flag_is 1 false
  case_end

  # U2: before-pass, done at pass 2: no sleep after the done pass.
  run_driver "$shell" U2
  check 'exit 0' exit_is 0
  check 'events are pass, sleep 1, pass' kinds_are 1 'pass sleep:1 pass'
  check 'BOUNDED_WAIT_DONE is true' flag_is 1 true
  check 'witness: the call returned' returned_count_is 1
  case_end

  # U3: before-pass with a 0 s bound runs no pass.
  run_driver "$shell" U3
  check 'exit 0' exit_is 0
  check 'no pass and no sleep (U6 shows the same driver records a pass)' kinds_are 1 ''
  check 'BOUNDED_WAIT_DONE is false' flag_is 1 false
  check 'witness: the call returned' returned_count_is 1
  case_end

  # U4: after-pass, never done, settle 2 s: at most 4 passes in the loop, no
  # sleep after the last of them, then the settle sleep and one more pass.
  run_driver "$shell" U4
  check 'exit 0' exit_is 0
  check 'at most 4 passes in the loop, then sleep 2 and one pass (the passes are in the log)' \
    kinds_match 1 '^pass( sleep:1 pass){0,3} sleep:2 pass$'
  check 'the settle pass starts at least 2 s after the pass before it' last_pass_gap_at_least 2
  check 'returned at least 5 s after the call' elapsed_at_least 1 5
  case_end

  # U5: after-pass, done at pass 1, settle 2 s: the settle runs after a done pass too.
  run_driver "$shell" U5
  check 'exit 0' exit_is 0
  check 'events are pass, sleep 2, pass' kinds_are 1 'pass sleep:2 pass'
  check 'the settle pass starts at least 2 s after the first' last_pass_gap_at_least 2
  check 'witness: the call returned' returned_count_is 1
  case_end

  # U6: after-pass with a 0 s bound runs one pass; settle 0 adds nothing.
  run_driver "$shell" U6
  check 'exit 0' exit_is 0
  check 'events are one pass' kinds_are 1 'pass'
  check 'witness: the call returned' returned_count_is 1
  case_end

  # U7: a done wait, then a wait that is never done: the second starts not done.
  run_driver "$shell" U7
  check 'exit 0' exit_is 0
  check 'witness: the first wait ran one pass' kinds_are 1 'pass'
  check 'witness: the first wait returned done' flag_is 1 true
  check 'the second wait sleeps after its passes' kinds_match 2 '^pass sleep:1( pass sleep:1)*$'
  check 'the second wait returned at least 2 s after its call' elapsed_at_least 2 2
  check 'the second wait returned not done' flag_is 2 false
  case_end

  # U8a: under set -e a failed command in the pass ends the shell with its status.
  run_driver "$shell" U8a
  check 'exit 7' exit_is 7
  check 'the EXIT trap recorded 7' trap_recorded 7
  check 'events are the pass entry only (the entry is the witness)' kinds_are 1 'entered'
  check 'the wait did not return' returned_count_is 0
  case_end

  # U8b: the same for the pass bounded_wait runs after the settle sleep.
  run_driver "$shell" U8b
  check 'exit 7' exit_is 7
  check 'the EXIT trap recorded 7' trap_recorded 7
  check 'events are pass, sleep 1, the second entry (the first pass is the witness)' \
    kinds_are 1 'pass sleep:1 entered-second'
  check 'the wait did not return' returned_count_is 0
  case_end

  # U9: an unknown deadline order is refused before any pass.
  run_driver "$shell" U9
  check 'exit 2' exit_is 2
  check 'the refusal message' output_has "bounded_wait: unknown deadline order 'sometimes'"
  check 'no pass' kinds_are 1 ''
  check 'the wait did not return' returned_count_is 0
  case_end

  # U10: before-pass, never done, each pass lasts 2 s: the bound is read from
  # SECONDS, so at most 2 passes start in 3 s; a wait that counted its
  # intervals would start 3.
  run_driver "$shell" U10
  check 'exit 0' exit_is 0
  check 'at most 2 passes, each followed by a 1 s sleep (the passes are in the log)' \
    kinds_match 1 '^pass sleep:1( pass sleep:1)?$'
  check 'returned at least 3 s after the call' elapsed_at_least 1 3
  check 'BOUNDED_WAIT_DONE is false' flag_is 1 false
  case_end
done

shell_count=0
for shell in $shells; do
  shell_count=$((shell_count + 1))
done
expected=$((CHECKS_PER_SHELL * shell_count))
total=$((passed + failed))
finished=1
echo "bounded_wait test: $passed passed, $failed failed, $total total"
[ "$total" -gt 0 ] || { echo 'FAIL: no case ran' >&2; exit 1; }
[ "$total" -ge "$expected" ] || { echo "FAIL: $total checks ran, expected $expected" >&2; exit 1; }
[ "$failed" -eq 0 ] || exit 1
