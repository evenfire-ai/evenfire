#!/usr/bin/env bash
# Pins the reusable workflow that reports a failed push run on dev or main to the deploy channel
# (.github/workflows/notify-push-failure.yml). Build & Publish and the three side workflows call it
# from their notify-failure job; test-build-publish-run-guards.sh and test-ci-side-workflows.sh pin
# those calls. The check fails when:
#   1. the workflow can start any other way than workflow_call, its call declares anything but
#      the two Telegram secrets (both optional), or it reads a secret it does not declare, by
#      index, or all of them at once;
#   2. its token gets anything but actions: read: the step lists the run's jobs and checks out
#      nothing;
#   3. it has another job or step, its job loses the 5-minute timeout or its if: always(), or
#      gains a key, its step runs an action (such as a checkout), its env changes, or its script
#      holds ${{ }} text, where a commit message or job name would run as shell;
#   4. its step, run against stub gh and curl commands, does not send exactly one message that
#      names the workflow, branch, short commit and subject, every failed, cancelled and timed-out
#      job of the run (at most 30, HTML-escaped) and the run URL, with every form value sent by
#      --data-urlencode; does not send it without the job names when the jobs API fails, or
#      without them when they are too long; does not end green with a warning and no request when
#      a Telegram secret is missing; or ends green when Telegram refuses the message with an HTTP
#      400, on which the stub curl, like curl, exits 0 unless the step asks it to fail;
#   5. the required Repo hygiene job stops running this test as a plain step.
#
# Usage: test-notify-push-failure.sh [notify-push-failure.yml ci-public.yml]
# With paths it checks only those files. Without them it checks the repository's files, then
# applies mutations to copies and requires the check to fail on each one with its own message.
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

if [ "$#" -ne 0 ] && [ "$#" -ne 2 ]; then
  echo "usage: $0 [notify-push-failure.yml ci-public.yml]" >&2
  exit 2
fi
WORKFLOW="${1:-$REPO_ROOT/.github/workflows/notify-push-failure.yml}"
CI_PUBLIC="${2:-$REPO_ROOT/.github/workflows/ci-public.yml}"
for f in "$WORKFLOW" "$CI_PUBLIC"; do
  [ -f "$f" ] || { echo "FAIL - file not found: $f" >&2; exit 1; }
done

# The static check. Prints `ok   - <group>` per passing group and `FAIL - <group>: <message>` per
# violation.
cat >"$WORK/check.rb" <<'RUBY'
require "yaml"

SECRETS = %w[TELEGRAM_DEPLOY_BOT_TOKEN TELEGRAM_DEPLOY_CHAT_ID].freeze
TRIGGERS = { "workflow_call" => { "secrets" => SECRETS.map { |s| [s, { "required" => false }] }.to_h } }.freeze
PERMISSIONS = { "actions" => "read" }.freeze
JOB_ID = "notify".freeze
JOB_KEYS = %w[if name runs-on steps timeout-minutes].freeze
TIMEOUT = 5
# The caller's if decides whether the job runs. Without an if of its own the job gets an implicit
# success(), which GitHub may judge against the caller's needs, failed whenever it runs.
JOB_IF = "${{ always() }}".freeze
STEP_KEYS = %w[env name run].freeze
STEP_ENV = {
  "GH_TOKEN" => "${{ github.token }}",
  "TELEGRAM_BOT_TOKEN" => "${{ secrets.TELEGRAM_DEPLOY_BOT_TOKEN }}",
  "TELEGRAM_CHAT_ID" => "${{ secrets.TELEGRAM_DEPLOY_CHAT_ID }}",
  "WORKFLOW_NAME" => "${{ github.workflow }}",
  "BRANCH" => "${{ github.ref_name }}",
  "COMMIT_MESSAGE" => "${{ github.event.head_commit.message }}"
}.freeze
SELF_COMMAND = "bash scripts/tests/test-notify-push-failure.sh".freeze

$failed = false
def group(label)
  errors = []
  yield errors
  if errors.empty?
    puts "ok   - #{label}"
  else
    $failed = true
    errors.each { |e| puts "FAIL - #{label}: #{e}" }
  end
end

# Every string value in the document, keys excluded.
def scalars(value, out = [])
  case value
  when Hash then value.each_value { |v| scalars(v, out) }
  when Array then value.each { |v| scalars(v, out) }
  when String then out << value
  end
  out
end

workflow_path, ci_path = ARGV
doc = YAML.load_file(workflow_path)
doc = {} unless doc.is_a?(Hash)
jobs = doc["jobs"].is_a?(Hash) ? doc["jobs"] : {}

group("runs only when called, with the two Telegram secrets") do |errors|
  # YAML 1.1 reads the key `on` as the boolean true.
  triggers = doc.key?("on") ? doc["on"] : doc[true]
  errors << "the triggers are #{triggers.inspect}, want #{TRIGGERS.inspect}" unless triggers == TRIGGERS
  scalars(doc).each do |text|
    text.scan(/\$\{\{(.*?)\}\}/m).each do |(expr)|
      expr.scan(/\bsecrets\b(?:\.([A-Za-z_][A-Za-z0-9_-]*))?/).each do |(name)|
        if name.nil?
          errors << "reads secrets as a whole or by index in ${{#{expr}}}; read each declared secret as secrets.<name>"
        elsif !SECRETS.include?(name)
          errors << "reads secrets.#{name}, which its workflow_call does not declare"
        end
      end
    end
  end
end

group("the token is read-only") do |errors|
  errors << "the permissions are #{doc["permissions"].inspect}, want #{PERMISSIONS.inspect}" unless doc["permissions"] == PERMISSIONS
end

group("one job, one step, values through env") do |errors|
  errors << "the jobs are #{jobs.keys.inspect}, want only [#{JOB_ID.inspect}]" unless jobs.keys == [JOB_ID]
  job = jobs[JOB_ID]
  next unless job.is_a?(Hash)
  # A job-level permissions block, continue-on-error or concurrency is a change this test has not
  # reviewed.
  errors << "job #{JOB_ID} has the keys #{job.keys.map(&:to_s).sort.inspect}, want #{JOB_KEYS.inspect}" unless job.keys.map(&:to_s).sort == JOB_KEYS
  # Build & Publish runs wait for each other: a hung message would hold the next dev build.
  errors << "job #{JOB_ID} timeout-minutes is #{job["timeout-minutes"].inspect}, want #{TIMEOUT}" unless job["timeout-minutes"] == TIMEOUT
  errors << "job #{JOB_ID} if is #{job["if"].inspect}, want #{JOB_IF.inspect}" unless job["if"] == JOB_IF
  steps = job["steps"].is_a?(Array) ? job["steps"] : []
  if steps.length != 1
    errors << "job #{JOB_ID} has #{steps.length} steps, want one step that runs the script and no action"
    next
  end
  step = steps.first
  unless step.is_a?(Hash)
    errors << "the step is #{step.inspect}, want a mapping"
    next
  end
  errors << "the step has the keys #{step.keys.map(&:to_s).sort.inspect}, want #{STEP_KEYS.inspect}" unless step.keys.map(&:to_s).sort == STEP_KEYS
  errors << "the step env is #{step["env"].inspect}, want #{STEP_ENV.inspect}" unless step["env"] == STEP_ENV
  run = step["run"].to_s
  errors << "the step's script holds ${{ }} text; pass the value through env instead" if run.include?("${{")
  first = run.lines.map(&:strip).reject { |l| l.empty? || l.start_with?("#") }.first
  errors << "the step's script starts with #{first.inspect}, want \"set -euo pipefail\"" unless first == "set -euo pipefail"
end

group("Repo hygiene runs this test") do |errors|
  ci_jobs = YAML.load_file(ci_path).fetch("jobs")
  holders = ci_jobs.select { |_, job| (job["steps"] || []).any? { |s| s["run"] == SELF_COMMAND } }.keys
  errors << "#{SELF_COMMAND.inspect} runs in #{holders}, want only [\"repo-hygiene\"]" unless holders == ["repo-hygiene"]
  hygiene = ci_jobs["repo-hygiene"] || {}
  soft = hygiene.keys.map(&:to_s) & %w[if continue-on-error]
  errors << "job repo-hygiene has #{soft.inspect}, which could skip or soften this test" unless soft.empty?
  mine = (hygiene["steps"] || []).select { |s| s["run"] == SELF_COMMAND }
  errors << "repo-hygiene runs #{SELF_COMMAND.inspect} in #{mine.length} steps, want 1" unless mine.length == 1
  mine.each do |s|
    errors << "the repo-hygiene step #{s["name"].inspect} has the keys #{s.keys.sort}, want [\"name\", \"run\"]" unless s.keys.sort == %w[name run]
  end
end

exit($failed ? 1 : 0)
RUBY

# The behaviour check: run the step's script the way the runner does, with stub gh and curl
# commands on PATH and only the env the script reads. The script runs under the bash that runs
# this test, so a run under /bin/bash checks it under bash 3.2 too.
FAKE_SHA=0123456789abcdef0123456789abcdef01234567
RUN_URL=https://github.com/evenfire-ai/evenfire/actions/runs/4242
GH_ARGV='gh api --paginate repos/evenfire-ai/evenfire/actions/runs/4242/jobs?filter=latest&per_page=100'
TELEGRAM_URL=https://api.telegram.org/botfake-bot-token/sendMessage
COMMIT_MESSAGE=$'Merge pull request #1 from evenfire-ai/<b>x\n\nThe body & more'
mkdir -p "$WORK/stubs" "$WORK/tmp"
# One `gh <args>` line per call; prints the pages the case wrote, or fails like a 403.
cat >"$WORK/stubs/gh" <<'SH'
#!/bin/sh
printf 'gh' >>"$STUB_LOG"
for arg in "$@"; do printf ' %s' "$arg" >>"$STUB_LOG"; done
printf '\n' >>"$STUB_LOG"
case "$STUB_GH_MODE" in
  fail) echo 'HTTP 403: Resource not accessible by integration' >&2; exit 1 ;;
  *) cat "$STUB_GH_PAGES" ;;
esac
SH
# One `curl` line per call, then one line per argument: `data <flag> <value>` for a form value
# and the flag before it, `arg <value>` for anything else. The message text goes to its own file
# because it spans lines, and its line reads `data <flag> text`. Like curl, the stub exits 0 on
# Telegram's HTTP 400 and prints the body; it exits 22 only with --fail, --fail-with-body or -f.
# Runners run it with dash, so it stays POSIX sh.
cat >"$WORK/stubs/curl" <<'SH'
#!/bin/sh
echo curl >>"$STUB_LOG"
fail=false
flag=""
for arg in "$@"; do
  if [ -n "$flag" ]; then
    case "$arg" in
      text=*) printf '%s' "${arg#text=}" >"$STUB_TEXT"; printf 'data %s text\n' "$flag" >>"$STUB_LOG" ;;
      *) printf 'data %s %s\n' "$flag" "$arg" >>"$STUB_LOG" ;;
    esac
    flag=""
    continue
  fi
  case "$arg" in
    -d | --data | --data-ascii | --data-binary | --data-raw | --data-urlencode | -F | --form | --form-string) flag="$arg" ;;
    --fail | --fail-with-body) fail=true; printf 'arg %s\n' "$arg" >>"$STUB_LOG" ;;
    --*) printf 'arg %s\n' "$arg" >>"$STUB_LOG" ;;
    -*f*) fail=true; printf 'arg %s\n' "$arg" >>"$STUB_LOG" ;;
    *) printf 'arg %s\n' "$arg" >>"$STUB_LOG" ;;
  esac
done
case "$STUB_CURL_MODE" in
  refuse)
    echo '{"ok":false,"error_code":400,"description":"Bad Request: cannot parse entities"}'
    if [ "$fail" = true ]; then
      echo 'curl: (22) The requested URL returned error: 400' >&2
      exit 22
    fi
    ;;
  *) echo '{"ok":true}' ;;
esac
SH
chmod +x "$WORK/stubs/gh" "$WORK/stubs/curl"

# Two pages, as gh api --paginate prints them: every conclusion the jobs API returns, the notify
# job itself still running (no conclusion), and names that need escaping.
cat >"$WORK/pages.json" <<'JSON'
{"total_count":7,"jobs":[{"name":"Detect changed images","conclusion":"success"},{"name":"Build & push (control-api-amd64)","conclusion":"failure"},{"name":"Build & push (control-api-arm64)","conclusion":"cancelled"},{"name":"Merge manifest (control-api)","conclusion":"skipped"},{"name":"Notify push failure / Telegram message","conclusion":null}]}
{"total_count":7,"jobs":[{"name":"Dispatch <images>","conclusion":"timed_out"},{"name":"Neutral job","conclusion":"neutral"}]}
JSON
HEADER="$(printf '%s\n%s' '❌ <b>Build &amp; Publish</b> failed on <code>dev</code>' '<code>0123456</code> Merge pull request #1 from evenfire-ai/&lt;b&gt;x')"
printf '%s\n%s\n%s\n%s\n%s\n%s' "$HEADER" 'Failed jobs (3):' \
  '• Build &amp; push (control-api-amd64) (failure)' \
  '• Build &amp; push (control-api-arm64) (cancelled)' \
  '• Dispatch &lt;images&gt; (timed_out)' "$RUN_URL" >"$WORK/want-full.txt"
printf '%s\n%s\n%s' "$HEADER" 'Failed jobs: could not be listed, see the run.' "$RUN_URL" >"$WORK/want-unlisted.txt"
printf '%s\n%s\n%s' "$HEADER" 'Failed jobs (30): too long to list, see the run.' "$RUN_URL" >"$WORK/want-too-long.txt"
# 35 failed jobs; then 30 whose names fill Telegram's limit once escaped.
RUBYOPT=--disable=gems ruby -rjson -e '
  File.write(ARGV[0], JSON.generate("jobs" => (1..35).map { |i| { "name" => "Leg #{i}", "conclusion" => "failure" } }) + "\n")
  File.write(ARGV[1], JSON.generate("jobs" => (1..30).map { |i| { "name" => "&" * 120, "conclusion" => "failure" } }) + "\n")
' "$WORK/pages-many.json" "$WORK/pages-long.json"

extract_run() { # <notify-push-failure.yml> <out file>
  RUBYOPT=--disable=gems ruby -ryaml -e '
    step = (((YAML.load_file(ARGV[0])["jobs"] || {})["notify"] || {})["steps"] || []).first
    abort("no notify step with a run body") unless step.is_a?(Hash) && step["run"].is_a?(String)
    File.write(ARGV[1], step["run"])
  ' "$1" "$2" 2>"$WORK/extract.err"
}

run_send() { # <body file> <gh mode> <pages file> <curl mode> <bot token> <chat id>
  : >"$WORK/stub.log"
  rm -f "$WORK/text"
  env -i PATH="$WORK/stubs:/usr/bin:/bin" HOME="$WORK" TMPDIR="$WORK/tmp" \
    GITHUB_REPOSITORY=evenfire-ai/evenfire GITHUB_RUN_ID=4242 GITHUB_SERVER_URL=https://github.com \
    GITHUB_SHA="$FAKE_SHA" GH_TOKEN=fake-gh-token \
    WORKFLOW_NAME='Build & Publish' BRANCH=dev COMMIT_MESSAGE="$COMMIT_MESSAGE" \
    TELEGRAM_BOT_TOKEN="$5" TELEGRAM_CHAT_ID="$6" \
    STUB_GH_MODE="$2" STUB_GH_PAGES="$3" STUB_CURL_MODE="$4" \
    STUB_LOG="$WORK/stub.log" STUB_TEXT="$WORK/text" \
    "$BASH" --noprofile --norc -eo pipefail "$1" >"$WORK/out" 2>&1
}

check_behaviour() { # <notify-push-failure.yml>
  local body="$WORK/send.sh" failed=0 rc calls lines request_arg
  if ! extract_run "$1" "$body"; then
    echo "FAIL - behaviour: $(cat "$WORK/extract.err")"
    return 1
  fi
  bfail() { echo "FAIL - behaviour: $*"; failed=1; }
  curl_calls() { awk '$0 == "curl" { n++ } END { print n + 0 }' "$WORK/stub.log"; }

  rc=0; run_send "$body" ok "$WORK/pages.json" ok fake-bot-token fake-chat-id || rc=$?
  [ "$rc" -eq 0 ] || bfail "a run with failed, cancelled and timed-out jobs must end the step green, it exited $rc: $(head -3 "$WORK/out")"
  [ "$(grep '^gh ' "$WORK/stub.log")" = "$GH_ARGV" ] ||
    bfail "the step must list the jobs once as '$GH_ARGV', the calls were '$(grep '^gh ' "$WORK/stub.log" | tr '\n' ' ')'"
  calls="$(curl_calls)"
  [ "$calls" -eq 1 ] || bfail "a run with failed jobs must send one message, it called curl $calls times"
  grep -qxF -- "arg $TELEGRAM_URL" "$WORK/stub.log" || bfail "the request must go to '$TELEGRAM_URL'"
  # -d sends a value as it is: the & of every &amp; and &lt;, and any & or + in a commit subject,
  # would split or garble the form body.
  for request_arg in 'chat_id=fake-chat-id' 'text' 'parse_mode=HTML' 'disable_web_page_preview=true'; do
    grep -qxF -- "data --data-urlencode $request_arg" "$WORK/stub.log" ||
      bfail "the request must send '$request_arg' with --data-urlencode, it sent: $(grep '^data ' "$WORK/stub.log" | tr '\n' ' ')"
  done
  cmp -s "$WORK/text" "$WORK/want-full.txt" ||
    bfail "a run with failed, cancelled and timed-out jobs must send:
$(cat "$WORK/want-full.txt")
it sent:
$(cat "$WORK/text" 2>/dev/null)"
  ! grep -q '::warning::' "$WORK/out" || bfail "a sent message printed a warning: $(grep '::warning::' "$WORK/out")"

  local token chat label
  for label in 'no bot token' 'no chat id'; do
    token=fake-bot-token; chat=fake-chat-id
    case "$label" in 'no bot token') token= ;; *) chat= ;; esac
    rc=0; run_send "$body" ok "$WORK/pages.json" ok "$token" "$chat" || rc=$?
    [ "$rc" -eq 0 ] || bfail "with no Telegram secrets ($label) the step must end green, it exited $rc: $(head -3 "$WORK/out")"
    [ "$(curl_calls)" -eq 0 ] || bfail "with no Telegram secrets ($label) the step must not call Telegram"
    grep -qF '::warning::Telegram secrets unavailable' "$WORK/out" || bfail "with no Telegram secrets ($label) the step must print a ::warning::"
    grep -qF 'Failed jobs (3):' "$WORK/out" || bfail "with no Telegram secrets ($label) the step must print the message"
  done

  rc=0; run_send "$body" fail "$WORK/pages.json" ok fake-bot-token fake-chat-id || rc=$?
  [ "$rc" -eq 0 ] || bfail "when the jobs API fails the step must still send the message and end green, it exited $rc: $(head -3 "$WORK/out")"
  grep -qF '::warning::Could not list the jobs of this run' "$WORK/out" || bfail "when the jobs API fails the step must print a ::warning::"
  { [ "$(curl_calls)" -eq 1 ] && cmp -s "$WORK/text" "$WORK/want-unlisted.txt"; } ||
    bfail "when the jobs API fails the step must still send the message without job names, it sent: $(cat "$WORK/text" 2>/dev/null)"

  rc=0; run_send "$body" ok "$WORK/pages.json" refuse fake-bot-token fake-chat-id || rc=$?
  [ "$rc" -ne 0 ] || bfail "a message Telegram refuses must fail the step, it ended green"
  grep -qF '::error::Telegram did not take the failure message' "$WORK/out" || bfail "a message Telegram refuses must print an ::error::"

  rc=0; run_send "$body" ok "$WORK/pages-many.json" ok fake-bot-token fake-chat-id || rc=$?
  lines="$(grep -c '^• Leg ' "$WORK/text" 2>/dev/null || true)"
  { [ "$rc" -eq 0 ] && grep -qxF 'Failed jobs (35):' "$WORK/text" && [ "$lines" = 30 ] && grep -qxF '… and 5 more' "$WORK/text"; } ||
    bfail "with 35 failed jobs the message must count 35, name the first 30 and say '… and 5 more', it exited $rc and named $lines: $(head -3 "$WORK/text" 2>/dev/null)"

  rc=0; run_send "$body" ok "$WORK/pages-long.json" ok fake-bot-token fake-chat-id || rc=$?
  { [ "$rc" -eq 0 ] && cmp -s "$WORK/text" "$WORK/want-too-long.txt"; } ||
    bfail "job names past Telegram's 4096-character limit must be left out ('too long to list'), it exited $rc and sent $(wc -c <"$WORK/text" 2>/dev/null) bytes"

  [ "$failed" -eq 0 ] && echo "ok   - behaviour: one escaped message per failed run, a warning without secrets, a red step when Telegram refuses"
  return "$failed"
}

run_check() { # <notify-push-failure.yml> <ci-public.yml>
  local rc=0
  RUBYOPT=--disable=gems ruby -ryaml "$WORK/check.rb" "$1" "$2" || rc=1
  check_behaviour "$1" || rc=1
  return "$rc"
}

if ! run_check "$WORKFLOW" "$CI_PUBLIC"; then
  echo "FAIL - the files above break the push failure notification rules" >&2
  exit 1
fi

if [ "$#" -eq 2 ]; then
  echo "ok   - explicit paths: mutation cases skipped"
  exit 0
fi

# Mutations: each replaces the first occurrence of a text in a copy of one file, and the check must
# fail on it with its own message. A mutation whose old text is missing is itself a failure, so the
# cases cannot silently stop applying when the files change.
cat >"$WORK/mutate.rb" <<'RUBY'
src, dst, old, new = ARGV
text = File.read(src)
abort("old text not found: #{old.inspect}") unless text.include?(old)
# Block form: a String replacement would read the backslashes in shell text as back-references.
File.write(dst, text.sub(old) { new })
RUBY

MUTATIONS_FAILED=0
mutation() { # <name> <expected violation substring> <workflow|ci> <old> <new>
  local name="$1" want="$2" target="$3" old="$4" new="$5" src dst out
  local wf="$WORKFLOW" ci="$CI_PUBLIC"
  case "$target" in
    workflow) src="$WORKFLOW"; dst="$WORK/mutated-notify-push-failure.yml"; wf="$dst" ;;
    ci) src="$CI_PUBLIC"; dst="$WORK/mutated-ci-public.yml"; ci="$dst" ;;
    *) echo "FAIL - mutation '$name' names an unknown target $target" >&2; MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1)); return ;;
  esac
  if ! out="$(RUBYOPT=--disable=gems ruby "$WORK/mutate.rb" "$src" "$dst" "$old" "$new" 2>&1)"; then
    echo "FAIL - mutation '$name' did not apply: $out" >&2
    MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1))
    return
  fi
  if run_check "$wf" "$ci" >"$WORK/mutated.out" 2>&1; then
    echo "FAIL - mutation '$name' passed the check" >&2
    MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1))
  elif ! grep -qF -- "$want" "$WORK/mutated.out"; then
    echo "FAIL - mutation '$name' was rejected for another reason, want '$want': $(grep '^FAIL' "$WORK/mutated.out" | head -3)" >&2
    MUTATIONS_FAILED=$((MUTATIONS_FAILED + 1))
  else
    echo "ok   - mutation '$name' is rejected with '$want'"
  fi
}

# shellcheck disable=SC2016 # the workflow and the expected messages hold literal ${{ }} and shell text.
{
  # 1. Started only by a call, with the two optional Telegram secrets.
  mutation 'a push trigger' 'the triggers are' workflow $'on:\n  workflow_call:\n' $'on:\n  push:\n    branches: [dev]\n  workflow_call:\n'
  mutation 'a workflow_dispatch trigger' 'the triggers are' workflow $'on:\n  workflow_call:\n' $'on:\n  workflow_dispatch:\n  workflow_call:\n'
  mutation 'a required secret' 'the triggers are' workflow 'required: false' 'required: true'
  mutation 'an input declared' 'the triggers are' workflow $'  workflow_call:\n' $'  workflow_call:\n    inputs:\n      chat:\n        type: string\n'
  mutation 'an undeclared secret read' 'reads secrets.INFRA_DISPATCH_TOKEN, which its workflow_call does not declare' workflow $'          COMMIT_MESSAGE: ${{ github.event.head_commit.message }}\n' $'          COMMIT_MESSAGE: ${{ github.event.head_commit.message }}\n          EXTRA: ${{ secrets.INFRA_DISPATCH_TOKEN }}\n'
  mutation 'the API token read from secrets' 'reads secrets.GITHUB_TOKEN, which its workflow_call does not declare' workflow 'GH_TOKEN: ${{ github.token }}' 'GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}'
  mutation 'a secret read by index' 'reads secrets as a whole or by index' workflow '${{ secrets.TELEGRAM_DEPLOY_CHAT_ID }}' "\${{ secrets['TELEGRAM_DEPLOY_CHAT_ID'] }}"

  # 2. A read-only token.
  mutation 'contents: write' 'the permissions are' workflow $'permissions:\n  actions: read\n' $'permissions:\n  actions: read\n  contents: write\n'
  mutation 'contents: read granted again' 'the permissions are' workflow $'permissions:\n  actions: read\n' $'permissions:\n  actions: read\n  contents: read\n'
  mutation 'no permissions block' 'the permissions are nil' workflow $'permissions:\n  actions: read\n' ''

  # 3. One job with a timeout, one step, values through env.
  mutation 'a job-level permissions block' 'job notify has the keys ["if", "name", "permissions", "runs-on", "steps", "timeout-minutes"]' workflow $'    timeout-minutes: 5\n' $'    timeout-minutes: 5\n    permissions:\n      actions: write\n'
  mutation 'the timeout removed' 'job notify timeout-minutes is nil, want 5' workflow $'    timeout-minutes: 5\n' ''
  mutation 'the job if removed' 'job notify if is nil, want "${{ always() }}"' workflow $'    if: ${{ always() }}\n' ''
  mutation 'the job only after success' 'job notify if is "${{ success() }}", want "${{ always() }}"' workflow 'if: ${{ always() }}' 'if: ${{ success() }}'
  mutation 'the timeout raised' 'job notify timeout-minutes is 60, want 5' workflow 'timeout-minutes: 5' 'timeout-minutes: 60'
  mutation 'a checkout step' 'job notify has 2 steps' workflow $'      - name: Send the failure message\n' $'      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4\n      - name: Send the failure message\n'
  mutation 'a second job' 'the jobs are ["notify", "extra"]' workflow $'          echo "Sent the failure message to Telegram."\n' $'          echo "Sent the failure message to Telegram."\n\n  extra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n'
  mutation 'the step may fail' 'the step has the keys ["continue-on-error", "env", "name", "run"]' workflow $'      - name: Send the failure message\n' $'      - name: Send the failure message\n        continue-on-error: true\n'
  mutation 'the commit message read in the script' 'the step'"'"'s script holds ${{ }} text' workflow 'subject="${COMMIT_MESSAGE%%' 'subject="${{ github.event.head_commit.message }}${COMMIT_MESSAGE%%'
  mutation 'the branch from another value' 'the step env is' workflow 'BRANCH: ${{ github.ref_name }}' 'BRANCH: ${{ github.head_ref }}'

  # 4. The step's behaviour.
  mutation 'missing secrets fail the step' 'with no Telegram secrets (no bot token) the step must end green' workflow $'            printf \'%s\\n\' "$MSG"\n            exit 0\n' $'            printf \'%s\\n\' "$MSG"\n            exit 1\n'
  mutation 'missing secrets still call Telegram' 'with no Telegram secrets (no chat id) the step must not call Telegram' workflow '[[ -z "${TELEGRAM_BOT_TOKEN}" || -z "${TELEGRAM_CHAT_ID}" ]]' '[[ -z "${TELEGRAM_BOT_TOKEN}" ]]'
  mutation 'cancelled jobs left out' 'a run with failed, cancelled and timed-out jobs must send:' workflow ' or .conclusion == "cancelled"' ''
  mutation 'timed-out jobs left out' 'a run with failed, cancelled and timed-out jobs must send:' workflow ' or .conclusion == "timed_out"' ''
  mutation 'the workflow name not escaped' 'a run with failed, cancelled and timed-out jobs must send:' workflow $'W=$(printf \'%s\' "$WORKFLOW_NAME" | html_escape)' 'W="$WORKFLOW_NAME"'
  mutation 'the subject not escaped' 'a run with failed, cancelled and timed-out jobs must send:' workflow $'S=$(printf \'%s\' "${subject:0:200}" | html_escape)' 'S="${subject:0:200}"'
  mutation 'the whole commit message as subject' 'a run with failed, cancelled and timed-out jobs must send:' workflow 'subject="${COMMIT_MESSAGE%%$'"'"'\n'"'"'*}"' 'subject="${COMMIT_MESSAGE}"'
  mutation 'only the first page of jobs' "the step must list the jobs once as '$GH_ARGV'" workflow 'gh api --paginate ' 'gh api '
  mutation 'the first attempt only' "the step must list the jobs once as '$GH_ARGV'" workflow 'jobs?filter=latest&per_page=100' 'jobs?filter=all&per_page=100'
  mutation 'a jobs API error fails the step' 'when the jobs API fails the step must still send the message and end green' workflow $'            listed=false\n' $'            exit 1\n'
  mutation 'a refused message ends green' 'a message Telegram refuses must fail the step, it ended green' workflow $'            printf \'%s\\n\' "$MSG"\n            exit 1\n' $'            printf \'%s\\n\' "$MSG"\n            exit 0\n'
  mutation 'a refused message is not detected' 'a message Telegram refuses must fail the step, it ended green' workflow 'curl --fail-with-body -sS ' 'curl -sS '
  mutation 'the text is sent with -d' "the request must send 'text' with --data-urlencode" workflow '--data-urlencode "text=${MSG}"' '-d "text=${MSG}"'
  mutation 'the job list not capped' 'with 35 failed jobs the message must count 35, name the first 30' workflow 'MAX_JOBS=30' 'MAX_JOBS=100'
  mutation 'no length guard' "job names past Telegram's 4096-character limit must be left out" workflow '-gt 4000' '-gt 400000'

  # 5. Repo hygiene runs this test.
  mutation 'this test removed from Repo hygiene' 'repo-hygiene runs "bash scripts/tests/test-notify-push-failure.sh" in 0 steps, want 1' ci $'      - name: Test the push failure notification\n        run: bash scripts/tests/test-notify-push-failure.sh\n' ''
  mutation 'this test may fail in Repo hygiene' 'has the keys ["continue-on-error", "name", "run"]' ci $'      - name: Test the push failure notification\n' $'      - name: Test the push failure notification\n        continue-on-error: true\n'
}

if [ "$MUTATIONS_FAILED" -ne 0 ]; then
  echo "FAIL - $MUTATIONS_FAILED mutation case(s) did not behave" >&2
  exit 1
fi
