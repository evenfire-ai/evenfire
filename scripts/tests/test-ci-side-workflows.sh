#!/usr/bin/env bash
# Pins the three side workflows: Node image runtime, Next.js supply chain and Egress proxy TLS.
# Each runs on a pull request only when the pull request changes one of its inputs (its
# `pull_request.paths` list), and in full on every push to dev and main. A required check in a
# path-filtered workflow reports no check at all when the workflow does not run, and a missing
# input skips a side job on the pull request that breaks it. The check fails when:
#   1. ci-public.yml defines a side job again, by id or by name, or its Repo hygiene job stops
#      running this test as a plain step (once, with no if or continue-on-error);
#   2. a side workflow has a job other than the moved job and notify-failure, a required check
#      name, triggers other than pull_request/push/workflow_dispatch, a branches filter on
#      pull_request, a path filter on push, push branches other than [dev, main], a concurrency
#      block other than ci-public.yml's, a job key other than the moved job's keys, permissions
#      and a defaults block that sets only run.working-directory (such as a job-level if,
#      concurrency or continue-on-error), or a step condition that reads the event or ref; or
#      its notify-failure job is missing or differs in any key or value from the pinned call of
#      notify-push-failure.yml (which posts one Telegram message for a push run on dev or main
#      with a failed or cancelled job, and never runs on pull_request or workflow_dispatch);
#   3. a `paths:` pattern is neither an exact repository path nor `<dir>/**`;
#   4. an input derived from the job is not covered by its workflow's patterns. The inputs are
#      the COPY/ADD sources (and RUN --mount bind sources) of each Dockerfile it builds with
#      `docker build`, `docker buildx build` or `docker/build-push-action` (a Dockerfile the job
#      names that none of these reads fails the check, since its sources cannot be derived),
#      both ignore-file candidates of each build (`<Dockerfile>.dockerignore` and
#      `<context>/.dockerignore`, listed as exact paths whether or not they exist), the
#      repository paths its steps and matrix name (with `$GITHUB_WORKSPACE` and
#      `${{ github.workspace }}` read as the repository root, `$PWD`, `${PWD}` and `$(pwd)` as
#      the directory the command runs in, and `bash -c` scripts parsed again, each with a
#      working directory of its own), the host side of each docker `-v`/`--volume`/`--mount`
#      mount, the files those scripts source, the transitive `file:`
#      dependencies (and `file:` overrides) of each npm install (`npm ci` and its aliases;
#      workspaces in the installed package, and an npm command the check cannot read, fail it;
#      npm ignores a dependency's workspaces), the workflow file itself, the reusable workflow
#      the notify-failure job calls (GitHub loads it whenever the side workflow runs; its one
#      step reads no repository file, as test-notify-push-failure.sh pins) and the setup-node
#      version file. Each job's minimum inputs, as the spec lists them, are pinned in
#      MINIMUM_INPUTS: that covers what a script reads at runtime but the spec names, such as
#      nginx-egress-proxy/ and the bundled-React advisory table.
# Other files a script reads at runtime are not derived: the unfiltered push run on dev covers
# them.
# This runs in the required repo-hygiene job, so a red pin blocks the merge.
#
# Usage: test-ci-side-workflows.sh [--root <dir>]
# With --root it checks only that tree. Without it, it checks this repository, then copies the
# repository files into a temporary root, applies each mutation there and requires the check to
# fail with that mutation's own message. The real files are never edited.
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

usage() { echo "usage: $0 [--root <dir>]" >&2; exit 2; }

ROOT="$REPO_ROOT"
EXPLICIT_ROOT=0
if [ "$#" -eq 2 ] && [ "$1" = "--root" ]; then
  [ -d "$2" ] || { echo "FAIL - root not found: $2" >&2; exit 1; }
  ROOT="$(cd -- "$2" && pwd -P)"
  EXPLICIT_ROOT=1
elif [ "$#" -ne 0 ]; then
  usage
fi

# The check. Prints `ok   - <group>` per passing group and `FAIL - <message>` per violation.
cat >"$WORK/check.rb" <<'RUBY'
require "yaml"
require "json"

ROOT = File.expand_path(ARGV.fetch(0))
CI_PUBLIC = ".github/workflows/ci-public.yml".freeze
# [workflow file, job id, job name prefix]
SIDE = [
  [".github/workflows/side-node-image-runtime.yml", "node-runtime-images", "Node image runtime ("],
  [".github/workflows/side-next-app-supply-chain.yml", "next-app-supply-chain", "Next.js supply chain ("],
  [".github/workflows/side-egress-proxy-tls.yml", "nginx-egress-proxy-tls", "Egress proxy TLS ("]
].freeze
SIDE_NAMES = ["Node image runtime", "Next.js supply chain", "Egress proxy TLS"].freeze
# The spec's per-job minimum inputs, as [pattern, why]. Most are also derived below. These are
# pinned because a script reads some of them at runtime, out of the check's sight: the egress
# test builds nginx-egress-proxy/ and check-next-bundled-react.mjs reads the advisory table.
# Each must name an existing repository path and stay covered by the workflow's patterns.
SPEC_MINIMUM = "a minimum input the spec names for this job".freeze
MINIMUM_INPUTS = {
  ".github/workflows/side-node-image-runtime.yml" => [
    ["mcp-host/**", SPEC_MINIMUM],
    ["scripts/tests/http-fixture-image-smoke.cjs", SPEC_MINIMUM]
  ],
  ".github/workflows/side-next-app-supply-chain.yml" => [
    ["control-ui/**", SPEC_MINIMUM],
    ["profile-ui/**", SPEC_MINIMUM],
    ["scripts/qa-recorder/**", SPEC_MINIMUM],
    ["scripts/ci/check-next-bundled-react.mjs", SPEC_MINIMUM],
    ["scripts/ci/next-bundled-react-advisories.json", "read at runtime by scripts/ci/check-next-bundled-react.mjs"],
    ["scripts/ci/next-app-image.trivyignore.yaml", SPEC_MINIMUM],
    [".dockerignore", SPEC_MINIMUM]
  ],
  ".github/workflows/side-egress-proxy-tls.yml" => [
    ["nginx-egress-proxy/**", "built at runtime by scripts/tests/test-nginx-egress-proxy-tls.sh"],
    ["host-context-controller/**", SPEC_MINIMUM],
    ["packages/codex-catalog-projection/**", SPEC_MINIMUM],
    ["packages/image-policy/**", SPEC_MINIMUM],
    ["packages/llm-providers/**", SPEC_MINIMUM],
    ["packages/network-policy-core/**", SPEC_MINIMUM],
    ["packages/workflow-recipe-capability-policy/**", SPEC_MINIMUM],
    ["scripts/tests/test-nginx-egress-proxy-tls.sh", SPEC_MINIMUM]
  ]
}.freeze
REQUIRED_PREFIXES = ["Build / test / typecheck (", "Repo hygiene"].freeze
TRIGGERS = %w[pull_request push workflow_dispatch].freeze
# The keys the three moved jobs use, plus two that cannot skip, cancel or soften the job:
# permissions (a missing permission fails a step, loudly) and defaults, when it sets only
# run.working-directory, which the derivation reads (a default shell is not: the check parses
# every run: as bash, and a shell without -e would let a failing command pass). Anything else
# (if, concurrency, continue-on-error, needs) is a change to the job this test has not
# reviewed.
JOB_KEYS = %w[name runs-on timeout-minutes strategy env steps permissions defaults].freeze
EVENT_OR_REF = /\bgithub\.(event_name|event\b|ref\b|ref_name|ref_type|base_ref|head_ref)/.freeze
PUSH_BRANCHES = %w[dev main].freeze
# ci-public.yml's block (#1767): a newer push to a pull request cancels the older run; push runs
# get a group of their own and are never cancelled.
CONCURRENCY = {
  "group" => "${{ github.event_name == 'pull_request' && format('{0}-pr-{1}', github.workflow, github.event.pull_request.number) || format('{0}-{1}', github.workflow, github.run_id) }}",
  "cancel-in-progress" => "${{ github.event_name == 'pull_request' }}"
}.freeze
# The second and last job of every side workflow. It needs the moved job and calls
# notify-push-failure.yml, which posts one Telegram message to the deploy channel. It runs only
# for a push to dev or main, never on pull_request or workflow_dispatch, and only when the moved
# job failed or was cancelled: GitHub reports a job that reached its timeout-minutes as
# cancelled, so failure() alone would miss it. always() keeps GitHub from adding success(). It
# gets a read-only token and the two Telegram secrets by name, not secrets: inherit. Every key
# and value is pinned; build-publish.yml's notify-failure job, pinned by
# test-build-publish-run-guards.sh, is the same call.
NOTIFY_ID = "notify-failure".freeze
NOTIFY_WORKFLOW = ".github/workflows/notify-push-failure.yml".freeze
NOTIFY_IF = "${{ always() && github.event_name == 'push' && (github.ref == 'refs/heads/dev' || github.ref == 'refs/heads/main') " \
  "&& (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')) }}".freeze
def notify_job(side_job_id)
  {
    "name" => "Notify push failure",
    "needs" => [side_job_id],
    "if" => NOTIFY_IF,
    "permissions" => { "actions" => "read" },
    "uses" => "./#{NOTIFY_WORKFLOW}",
    "secrets" => {
      "TELEGRAM_DEPLOY_BOT_TOKEN" => "${{ secrets.TELEGRAM_DEPLOY_BOT_TOKEN }}",
      "TELEGRAM_DEPLOY_CHAT_ID" => "${{ secrets.TELEGRAM_DEPLOY_CHAT_ID }}"
    }
  }
end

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

# Returns [doc, nil] or [nil, message]. A missing or broken file is a failure, never a skip.
def load_workflow(rel)
  path = File.join(ROOT, rel)
  return [nil, "the workflow file #{rel} does not exist"] unless File.file?(path)
  doc = YAML.load_file(path)
  return [nil, "#{rel} is not a YAML mapping"] unless doc.is_a?(Hash)
  [doc, nil]
rescue Psych::Exception => e
  [nil, "#{rel} does not parse: #{e.message}"]
end

# YAML 1.1 reads the key `on` as the boolean true.
def triggers_of(doc)
  doc.key?("on") ? doc["on"] : doc[true]
end

# ─── Paths ──────────────────────────────────────────────────────────────────────────────────────
GLOB_CHARS = /[*?\[]/.freeze

# $GITHUB_WORKSPACE and ${{ github.workspace }} expand to this marker: the checkout is the
# repository root, so a path under it resolves against the root whatever directory a command
# runs in.
WS_MARK = "__GITHUB_WORKSPACE__".freeze
# $PWD, ${PWD} and $(pwd) expand to this marker, which each command replaces with the directory
# it runs in (the step's working directory, then each cd), as a path under WS_MARK.
PWD_MARK = "__PWD__".freeze

# Resolves rel against base (both repository-relative) without touching the file system.
# Returns "." for the root, or nil for an absolute path or one that leaves the repository.
def lexical(rel, base = ".")
  return nil if rel.nil? || rel.empty? || rel.start_with?("/")
  if rel == WS_MARK || rel.start_with?("#{WS_MARK}/")
    rel = rel[WS_MARK.length..-1]
    base = "."
  end
  parts = base.nil? || base == "." ? [] : base.split("/")
  rel.split("/").each do |seg|
    next if seg.empty? || seg == "."
    if seg == ".."
      return nil if parts.empty?
      parts.pop
    else
      parts << seg
    end
  end
  parts.empty? ? "." : parts.join("/")
end

def exists?(rel)
  !rel.nil? && rel != "." && File.exist?(File.join(ROOT, rel))
end

def dir?(rel)
  File.directory?(File.join(ROOT, rel))
end

def exact_path?(s)
  return false if s.empty? || s.start_with?("/") || s.end_with?("/")
  return false if s =~ /[*?+\[\]!{}\\]/ || s =~ /\s/
  s.split("/", -1).none? { |seg| seg.empty? || seg == "." || seg == ".." }
end

# [:exact, path], [:dir, dir] for `<dir>/**`, or nil when the pattern is neither.
def pattern_kind(p)
  return nil unless p.is_a?(String)
  if p.end_with?("/**")
    d = p[0...-3]
    return exact_path?(d) ? [:dir, d] : nil
  end
  exact_path?(p) ? [:exact, p] : nil
end

# ─── Shell text ─────────────────────────────────────────────────────────────────────────────────
def matching_paren(text, k)
  depth = 0
  while k < text.length
    ch = text[k]
    if ch == "'"
      k = text.index("'", k + 1) || text.length
    elsif ch == "\\"
      k += 1
    elsif ch == "("
      depth += 1
    elsif ch == ")"
      depth -= 1
      return k if depth.zero?
    end
    k += 1
  end
  text.length
end

# Expands the `$` at text[i]. Returns [value, next index, commands of a command substitution].
# Unknown variables stay literal, so a word that holds one never counts as a repository path.
def dollar(text, i, vars)
  nxt = text[i + 1]
  if nxt == "{"
    j = text.index("}", i + 2)
    return ["$", i + 1, []] unless j
    name = text[(i + 2)...j]
    value = name =~ /\A[A-Za-z_][A-Za-z0-9_]*\z/ && vars.key?(name) ? vars[name].to_s : text[i..j]
    [value, j + 1, []]
  elsif nxt == "("
    j = matching_paren(text, i + 1)
    inner = text[(i + 2)...j].to_s
    return [PWD_MARK, j + 1, []] if inner.strip =~ /\Apwd(\s+-[LP]+)?\z/
    ["$(...)", j + 1, shell_commands(inner, vars)]
  elsif nxt.to_s =~ /[A-Za-z_]/
    name = text[(i + 1)..-1][/\A[A-Za-z_][A-Za-z0-9_]*/]
    [vars.key?(name) ? vars[name].to_s : "$#{name}", i + 1 + name.length, []]
  else
    ["$", i + 1, []]
  end
end

# Splits shell text into commands (arrays of words). Quotes are removed, $VAR and ${VAR} are
# expanded from vars, a command substitution becomes a command of its own, and a redirection is
# the word "<" or ">" followed by its target.
def shell_commands(text, vars)
  cmds = [[]]
  extra = []
  word = nil
  i = 0
  n = text.length
  flush = lambda do
    cmds.last << word if word
    word = nil
  end
  while i < n
    c = text[i]
    if c == "\\"
      word = (word || "") + text[i + 1].to_s unless text[i + 1] == "\n"
      i += 2
    elsif c == "'"
      j = text.index("'", i + 1) || n
      word = (word || "") + text[(i + 1)...j].to_s
      i = j + 1
    elsif c == '"'
      j = i + 1
      buf = +""
      while j < n && text[j] != '"'
        if text[j] == "\\" && j + 1 < n
          buf << text[j + 1]
          j += 2
        elsif text[j] == "$"
          value, j, subs = dollar(text, j, vars)
          buf << value
          extra.concat(subs)
        else
          buf << text[j]
          j += 1
        end
      end
      word = (word || "") + buf
      i = j + 1
    elsif c == "$"
      value, i, subs = dollar(text, i, vars)
      word = (word || "") + value
      extra.concat(subs)
    elsif c == " " || c == "\t" || c == "\r"
      flush.call
      i += 1
    elsif c == "<" || c == ">"
      word = nil if word && word =~ /\A\d+\z/ # the descriptor in 2>
      flush.call
      cmds.last << c
      i += 1
      i += 1 while i < n && (text[i] == "<" || text[i] == ">")
      if text[i] == "&"
        i += 1
        i += 1 while i < n && text[i] =~ /[0-9-]/
      end
    elsif "\n;&|()`".include?(c)
      flush.call
      cmds << [] unless cmds.last.empty?
      i += 1
    elsif c == "#" && word.nil?
      i += 1 while i < n && text[i] != "\n"
    else
      word = (word || "") + c
      i += 1
    end
  end
  flush.call
  (cmds + extra).reject(&:empty?)
end

# ─── Matrix ─────────────────────────────────────────────────────────────────────────────────────
MATRIX_REF = /\$\{\{\s*matrix\.([A-Za-z0-9_.-]+)\s*\}\}/.freeze
WORKSPACE_REF = /\$\{\{\s*github\.workspace\s*\}\}/.freeze

def combos_of(job, errors)
  matrix = (job["strategy"] || {})["matrix"]
  return [{}] if matrix.nil?
  unless matrix.is_a?(Hash)
    errors << "the matrix is #{matrix.inspect}, not a mapping: its values cannot be derived"
    return [{}]
  end
  keys = matrix.keys - %w[include exclude]
  combos = [{}]
  keys.each do |k|
    values = matrix[k].is_a?(Array) ? matrix[k] : [matrix[k]]
    combos = combos.flat_map { |c| values.map { |v| c.merge(k => v) } }
  end
  Array(matrix["exclude"]).each do |ex|
    combos.reject! { |c| ex.all? { |k, v| c[k] == v || (v.is_a?(Hash) && c[k].is_a?(Hash) && v.all? { |kk, vv| c[k][kk] == vv }) } }
  end
  # GitHub's include: extend every combination whose original values the entry does not
  # overwrite; an entry that extends none becomes a combination of its own.
  Array(matrix["include"]).each do |inc|
    matched = false
    combos.each do |c|
      next unless inc.all? { |k, v| !keys.include?(k) || c[k] == v }
      c.merge!(inc)
      matched = true
    end
    combos << inc.dup unless matched
  end
  combos.empty? ? [{}] : combos
end

# A key the combination lacks expands to the empty string, as GitHub evaluates it.
def expand_matrix(text, combo)
  text.to_s.gsub(MATRIX_REF) do
    value = Regexp.last_match(1).split(".").reduce(combo) { |acc, k| acc.is_a?(Hash) ? acc[k] : nil }
    value.is_a?(Hash) || value.is_a?(Array) ? JSON.generate(value) : value.to_s
  end
end

def scalars(value, out = [])
  case value
  when Hash then value.each_value { |v| scalars(v, out) }
  when Array then value.each { |v| scalars(v, out) }
  when nil then nil
  else out << value.to_s
  end
  out
end

# ─── Dockerfiles ────────────────────────────────────────────────────────────────────────────────
# Logical instructions: continuations joined, comments and here-document bodies dropped.
def dockerfile_instructions(text, df_rel, errors)
  lines = text.split("\n", -1)
  escape = "\\"
  lines.each do |l|
    m = l.match(/\A#\s*([A-Za-z]+)\s*=\s*(\S+)\s*\z/)
    break unless m
    escape = m[2] if m[1].downcase == "escape"
  end
  out = []
  cur = nil
  heredocs = []
  lines.each do |line|
    unless heredocs.empty?
      strip_tabs, delim = heredocs.first
      heredocs.shift if (strip_tabs ? line.sub(/\A\t+/, "") : line) == delim
      next
    end
    stripped = line.strip
    next if stripped.start_with?("#")
    next if stripped.empty?
    cur = cur.nil? ? +"" : cur
    if line.rstrip.end_with?(escape)
      cur << line.rstrip[0...-escape.length] << " "
      next
    end
    cur << line
    # A here-document marker; `<<<` is a here-string, not a marker.
    cur.scan(/(?<!<)<<(-?)(["']?)([A-Za-z_][A-Za-z0-9_]*)\2/) { heredocs << [Regexp.last_match(1) == "-", Regexp.last_match(3)] }
    out << cur
    cur = nil
  end
  out << cur if cur
  errors << "#{df_rel}: the here-document #{heredocs.first[1]} never ends; the instructions after it cannot be read" unless heredocs.empty?
  out
end

# The sources a Dockerfile takes from its build context, as [source, kind]: COPY/ADD sources,
# and the source of each RUN --mount bind mount without from=.
def copy_sources(df_rel, errors)
  text = File.read(File.join(ROOT, df_rel))
  defaults = {}
  sources = []
  dockerfile_instructions(text, df_rel, errors).each do |ins|
    m = ins.match(/\A\s*([A-Za-z]+)\s+(.*)\z/m)
    next unless m
    op = m[1].upcase
    rest = m[2].strip
    if op == "ARG"
      rest.split(/\s+/).each do |a|
        k, v = a.split("=", 2)
        defaults[k] = v.delete("\"'") unless v.nil?
      end
      next
    end
    next unless %w[COPY ADD RUN].include?(op)
    flags = []
    while rest.start_with?("--")
      flag, rest = rest.split(/\s+/, 2)
      flags << flag
      rest = rest.to_s.strip
    end
    candidates = []
    if op == "RUN"
      # A bind mount (the default --mount type) without from= reads the build context; its
      # source defaults to the context root.
      flags.each do |f|
        next unless f.start_with?("--mount=")
        opts = f.sub("--mount=", "").split(",").map { |kv| a = kv.split("=", 2); [a[0], a[1]] }.to_h
        next unless opts.fetch("type", "bind") == "bind" && !opts.key?("from")
        candidates << [opts["source"] || opts["src"] || ".", "RUN --mount"]
      end
    else
      # --from= copies from a stage or an image, not from the build context.
      next if flags.any? { |f| f.start_with?("--from") }
      parts = nil
      if rest.start_with?("[")
        begin
          parts = JSON.parse(rest)
        rescue JSON::ParserError
          parts = nil # Docker reads text that is not a JSON array as the shell form.
        end
      end
      parts = rest.split(/\s+/) unless parts.is_a?(Array)
      if parts.length < 2
        errors << "#{df_rel}: #{op} #{rest} has no source and destination"
        next
      end
      candidates = parts[0...-1].map { |src| [src.to_s, op] }
    end
    candidates.each do |src, kind|
      next if src.start_with?("<<") # a here-document
      next if kind == "ADD" && src =~ %r{\A(https?://|git://|git@)}
      expanded = src.gsub(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/) do
        name = Regexp.last_match(1) || Regexp.last_match(2)
        defaults.fetch(name, "$#{name}")
      end
      if expanded.include?("$")
        errors << "#{df_rel}: #{kind} source #{src} holds a variable with no default; its input cannot be derived"
        next
      end
      sources << [expanded, kind]
    end
  end
  sources
end

DOCKER_VALUE_FLAGS = %w[
  -f --file -t --tag --build-arg --build-context --cache-from --cache-to --label --target
  --platform --progress --secret --ssh --network --output -o --iidfile --metadata-file
  --add-host --cgroup-parent --cpu-period --cpu-quota --cpu-shares -c --cpuset-cpus
  --cpuset-mems --isolation --memory -m --memory-swap --shm-size --ulimit --annotation --attest
  --sbom --provenance --builder --allow --call --no-cache-filter
].freeze

# The arguments after `docker build` (or `docker buildx build`, `docker image build`), or nil.
def docker_build_args(cmd)
  at = cmd.index("docker")
  return nil unless at
  rest = cmd[(at + 1)..-1]
  return rest[1..-1] if rest[0] == "build"
  return rest[2..-1] if %w[buildx image builder].include?(rest[0]) && rest[1] == "build"
  nil
end

# ─── Inputs ─────────────────────────────────────────────────────────────────────────────────────
class Inputs
  attr_reader :list, :errors

  def initialize
    @list = []
    @seen = {}
    @errors = []
  end

  # kind: :file, :dir, :glob or :ignore. A path that is a directory is always a :dir.
  def add(kind, path, reason, extra = {})
    kind = :dir if kind == :file && dir?(path)
    key = [kind, path, reason]
    return if @seen[key]
    @seen[key] = true
    @list << { kind: kind, path: path, reason: reason }.merge(extra)
  end
end

# Words that name repository paths, resolved against each base (the repository root and the
# directory the command runs in). `KEY=value` and `--flag=value` words are also read as value.
def word_paths(word, bases)
  candidates = [word]
  candidates << word.split("=", 2)[1] if word.include?("=")
  found = []
  candidates.each do |c|
    next if c.nil? || c.empty? || c.include?("$") || c =~ GLOB_CHARS
    bases.uniq.each do |b|
      next if b.nil?
      p = lexical(c, b)
      found << p if exists?(p)
    end
  end
  found.uniq
end

# The script argument of `bash -c <script>` (or sh, dash, zsh, ksh, with -c in a flag cluster
# such as -ec), or nil.
def shell_c_script(cmd)
  at = cmd.index { |w| %w[bash sh dash zsh ksh].include?(File.basename(w)) }
  return nil unless at
  k = at + 1
  has_c = false
  while k < cmd.length && cmd[k] =~ /\A[-+]/
    has_c ||= cmd[k] =~ /\A-[A-Za-z]*c[A-Za-z]*\z/
    # -o (alone or ending a cluster such as -euo) takes the option name as its value.
    k += cmd[k] =~ /\A[-+][A-Za-z]*o\z/ ? 2 : 1
  end
  has_c && k < cmd.length ? cmd[k] : nil
end

# The host side of each mount in a docker command: the part of a -v/--volume value before its
# first colon, and the source= (or src=) of a --mount value. An absolute host path or a named
# volume resolves to no repository path and is dropped by word_paths.
def mount_sources(cmd)
  out = []
  cmd.each_with_index do |w, k|
    if %w[-v --volume].include?(w)
      out << cmd[k + 1].to_s.split(":", 2)[0]
    elsif w.start_with?("--volume=")
      out << w.split("=", 2)[1].split(":", 2)[0]
    elsif w == "--mount" || w.start_with?("--mount=")
      value = w == "--mount" ? cmd[k + 1].to_s : w.split("=", 2)[1]
      value.split(",").each do |kv|
        key, v = kv.split("=", 2)
        out << v if %w[source src].include?(key) && v
      end
    end
  end
  out.compact.reject(&:empty?)
end

def scan_words(inputs, text, reason)
  text.to_s.split(/\s+/).each do |w|
    word_paths(w.delete("\"'"), ["."]).each { |p| inputs.add(:file, p, reason, scan: true) }
  end
end

def shell_script?(rel)
  return true if rel =~ /\.(sh|bash)\z/
  first = File.open(File.join(ROOT, rel), &:gets).to_s
  first.start_with?("#!") && first =~ /\b(ba|da|k|z)?sh\b/
end

SOURCE_LINE = /(?:\A|[;&|({]|\bthen|\bdo|\belse)\s*(?:source|\.)\s+("[^"]*"|'[^']*'|[^\s;&|)]+)/.freeze

# Files a shell script sources, resolved against the repository root and the script's directory.
def sourced_files(script, errors)
  found = []
  File.read(File.join(ROOT, script)).each_line.with_index(1) do |line, n|
    next if line.lstrip.start_with?("#")
    line.scan(SOURCE_LINE) do |m|
      raw = m[0].delete("\"'")
      rest = raw.dup
      prefixed = false
      while (cut = rest[%r{\A(\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\$\([^)]*\))/}])
        rest = rest[cut.length..-1]
        prefixed = true
      end
      hits = []
      unless rest.empty? || rest.include?("$") || rest.start_with?("/")
        bases = prefixed ? [File.dirname(script), "."] : [".", File.dirname(script)]
        hits = bases.map { |b| lexical(rest, b) }.compact.uniq.select { |p| File.file?(File.join(ROOT, p)) }
      end
      if hits.empty?
        errors << "#{script}:#{n} sources #{raw}, which resolves to no repository file; its input cannot be derived"
      else
        found.concat(hits)
      end
    end
  end
  found.uniq
end

# npm subcommands that install a package's dependencies (with their aliases), and others that a
# CI step runs without installing.
NPM_INSTALL = %w[
  ci clean-install ic install-clean isntall-clean install i add in ins inst insta instal isnt
  isnta isntal isntall install-ci-test cit clean-install-test sit install-test it
].freeze
NPM_OTHER = %w[
  run run-script rum urn test t tst exec x pack publish version view info show audit ls list
  config c cache prune rebuild rb explain query help start stop restart
].freeze
# Global options that take a value, so the word after them is not the subcommand.
NPM_VALUE_OPTIONS = %w[--prefix -C --workspace -w --loglevel --registry --cache --userconfig --globalconfig].freeze

# [subcommand, --prefix value] of the npm command whose `npm` word is cmd[at]. Options before the
# subcommand are skipped; --prefix (or -C) may come before or after it.
def npm_command(cmd, at)
  k = at + 1
  k += NPM_VALUE_OPTIONS.include?(cmd[k]) ? 2 : 1 while k < cmd.length && cmd[k].start_with?("-")
  prefix = nil
  cmd[(at + 1)..-1].each_with_index do |w, j|
    prefix ||= cmd[at + 2 + j] if w == "--prefix" || w == "-C"
    prefix ||= w.split("=", 2)[1] if w.start_with?("--prefix=")
  end
  [cmd[k], prefix]
end

# The inputs of one image build: the Dockerfile, both ignore-file candidates, and its COPY/ADD
# sources resolved against the context.
def add_build(inputs, errors, df, context, label)
  inputs.add(:file, df, "Dockerfile built by step '#{label}'")
  inputs.add(:ignore, "#{df}.dockerignore", "ignore-file candidate for #{df}, context #{context}")
  inputs.add(:ignore, context == "." ? ".dockerignore" : "#{context}/.dockerignore", "ignore-file candidate for #{df}, context #{context}")
  copy_sources(df, errors).each do |src, op|
    reason = "#{op} source in #{df}, context #{context}"
    path = lexical(src.sub(%r{\A/+}, ""), context) || (src.sub(%r{\A/+}, "").empty? ? context : nil)
    if path.nil?
      errors << "#{df}: #{op} source #{src} leaves the build context #{context}"
    elsif path =~ GLOB_CHARS
      segs = path.split("/")
      fixed = segs.take_while { |s| s !~ GLOB_CHARS }
      matches = Dir.glob(path, File::FNM_DOTMATCH, base: ROOT)
                   .reject { |f| f.end_with?("/.") || f.end_with?("/..") }
                   .sort
      inputs.add(:glob, path, reason, dir: fixed.empty? ? "." : fixed.join("/"), matches: matches)
    else
      inputs.add(path == "." ? :dir : :file, path, reason)
    end
  end
end

def derive_inputs(rel, doc, job)
  inputs = Inputs.new
  errors = inputs.errors
  inputs.add(:file, rel, "the workflow file itself")
  # GitHub loads a called workflow whenever its caller runs, so a pull request that breaks it
  # must run the side workflow. Its one step reads no repository file (test-notify-push-failure.sh
  # pins that), so the file is its only input.
  notify = doc["jobs"].is_a?(Hash) ? doc["jobs"][NOTIFY_ID] : nil
  if notify.is_a?(Hash) && notify["uses"].to_s.start_with?("./")
    called = lexical(notify["uses"].to_s, ".")
    inputs.add(:file, called, "the reusable workflow job #{NOTIFY_ID} calls") if called
  end
  MINIMUM_INPUTS.fetch(rel, []).each do |pattern, why|
    kind, path = pattern_kind(pattern)
    if kind.nil?
      errors << "the minimum input #{pattern} is neither an exact path nor <dir>/**"
    elsif kind == :dir ? !dir?(path) : !File.file?(File.join(ROOT, path))
      errors << "the minimum input #{pattern} (#{why}) names no repository #{kind == :dir ? "directory" : "file"}; update MINIMUM_INPUTS and the paths"
    else
      inputs.add(kind == :dir ? :dir : :file, path, why)
    end
  end
  combos = combos_of(job, errors)
  matrix = (job["strategy"] || {})["matrix"]
  scalars(matrix).each { |v| scan_words(inputs, v, "named in the matrix") }
  steps = job["steps"] || []
  wf_env = doc["env"].is_a?(Hash) ? doc["env"] : {}
  job_env = job["env"].is_a?(Hash) ? job["env"] : {}
  # A step's working-directory, else the job's default, else the workflow's. Rule 2 allows a
  # job-level defaults block only when it sets nothing but this.
  default_wd = [job, doc].map do |holder|
    d = holder["defaults"]
    d.is_a?(Hash) && d["run"].is_a?(Hash) ? d["run"]["working-directory"] : nil
  end.compact.first
  npm_dirs = []
  built = {}
  combos.each do |combo|
    expand = lambda do |text, where|
      out = expand_matrix(text, combo).gsub(WORKSPACE_REF, WS_MARK)
      errors << "#{where} holds a matrix expression the check cannot expand: #{out}" if out =~ /\$\{\{[^}]*\bmatrix\b/
      out
    end
    env = { "GITHUB_WORKSPACE" => WS_MARK, "PWD" => PWD_MARK }
    wf_env.each do |k, v|
      env[k.to_s] = expand.call(v, "env.#{k} of the workflow")
      scan_words(inputs, env[k.to_s], "named in env.#{k} of the workflow")
    end
    job_env.each do |k, v|
      env[k.to_s] = expand.call(v, "env.#{k} of the job")
      scan_words(inputs, env[k.to_s], "named in env.#{k} of the job")
    end
    steps.each_with_index do |step, idx|
      label = step["name"] || step["uses"] || "step #{idx + 1}"
      senv = env.dup
      (step["env"] || {}).each do |k, v|
        senv[k.to_s] = expand.call(v, "env.#{k} of step '#{label}'")
        scan_words(inputs, senv[k.to_s], "named in env.#{k} of step '#{label}'")
      end
      wd_raw = step["working-directory"] || default_wd
      wd = "."
      if wd_raw
        wd_text = expand.call(wd_raw, "working-directory of step '#{label}'")
        scan_words(inputs, wd_text, "named in working-directory of step '#{label}'")
        wd = lexical(wd_text.strip, ".")
      end
      with = step["with"].is_a?(Hash) ? step["with"] : {}
      with.each do |k, v|
        next if v.is_a?(Hash) || v.is_a?(Array)
        scan_words(inputs, expand.call(v, "with.#{k} of step '#{label}'"), "named in with.#{k} of step '#{label}'")
      end
      uses = step["uses"].to_s
      if uses.start_with?("./")
        action = lexical(uses, ".")
        inputs.add(:file, action, "local action used by step '#{label}'") if action
      end
      if uses.start_with?("actions/setup-node@") && with["node-version-file"].is_a?(String)
        nvf = lexical(expand.call(with["node-version-file"], "with.node-version-file of step '#{label}'"), ".")
        inputs.add(:file, nvf, "node-version-file of step '#{label}'") if nvf
      end
      if uses =~ %r{\Adocker/build-push-action@}
        # Paths are relative to the workspace. With no context the action builds the Git
        # context of the checked-out commit, which is the repository root.
        ctx_raw = with.key?("context") ? expand.call(with["context"], "with.context of step '#{label}'").strip : "."
        df_raw = with.key?("file") ? expand.call(with["file"], "with.file of step '#{label}'").strip : nil
        context = ctx_raw =~ %r{://|\{\{} ? nil : lexical(ctx_raw, ".")
        df = df_raw ? lexical(df_raw, ".") : (context && lexical("Dockerfile", context))
        if context.nil? || df.nil? || !File.file?(File.join(ROOT, df))
          errors << "the build in step '#{label}' builds #{(df_raw || "Dockerfile").inspect} from #{ctx_raw.inspect}, which is not a repository Dockerfile and context"
        else
          add_build(inputs, errors, df, context, label)
          built[df] = true
        end
        expand.call(with["build-contexts"].to_s, "with.build-contexts of step '#{label}'").split(/[\n,]/).each do |entry|
          local = entry.split("=", 2)[1].to_s.strip
          ctx = local.empty? || local =~ %r{\A[a-z-]+://} ? nil : lexical(local, ".")
          inputs.add(:file, ctx, "build context #{entry.strip} of step '#{label}'") if ctx && ctx != "."
        end
      end
      next unless step["run"]
      text = expand.call(step["run"], "the run: of step '#{label}'")
      # Each command carries the scope it runs in: the step's shell, or the shell of a
      # `bash -c '<script>'` (or sh, dash, zsh, ksh). That script is shell text of its own, run
      # in a shell of its own: it starts in the directory of the command that runs it, and a
      # `cd` inside it moves only the script's later commands, never the step's.
      top = { cwd: wd }
      cmds = shell_commands(text, senv).map { |c| [c, top] }
      ci = 0
      while ci < cmds.length
        cmd, scope = cmds[ci]
        ci += 1
        cwd = scope[:cwd]
        # $PWD is the directory this command runs in; after a cd the check cannot resolve, it
        # stays a variable, so the words that hold it name no repository path.
        here = cwd.nil? ? "$PWD" : (cwd == "." ? WS_MARK : "#{WS_MARK}/#{cwd}")
        cmd = cmd.map { |w| w.gsub(PWD_MARK, here) }
        script = shell_c_script(cmd)
        if script
          inner = { cwd: cwd }
          cmds.insert(ci, *shell_commands(script, senv).map { |c| [c, inner] })
        end
        cmd.each do |w|
          next if w == "<" || w == ">"
          word_paths(w, [".", cwd]).each { |p| inputs.add(:file, p, "named in the run: of step '#{label}'", scan: true) }
        end
        if cmd.include?("docker")
          mount_sources(cmd).each do |src|
            # A mount of the checkout itself makes every repository file an input.
            if !src.include?("$") && lexical(src, cwd || ".") == "."
              inputs.add(:dir, ".", "mounted by the run: of step '#{label}'")
              next
            end
            word_paths(src, [".", cwd]).each { |p| inputs.add(:file, p, "mounted by the run: of step '#{label}'", scan: true) }
          end
        end
        if cmd[0] == "cd"
          target = cmd[1].to_s
          # A directory the check cannot resolve is outside the repository or built at runtime;
          # later commands then resolve their words against the root only.
          scope[:cwd] = target.empty? || target.include?("$") ? nil : lexical(target, cwd || ".")
          next
        end
        npm = cmd.index("npm")
        if npm
          sub, prefix = npm_command(cmd, npm)
          if NPM_INSTALL.include?(sub)
            dir = prefix ? lexical(prefix, cwd || ".") : cwd
            npm_dirs << [dir, label] if dir
          elsif !NPM_OTHER.include?(sub) && cmd[(npm + 1)..-1].any? { |w| NPM_INSTALL.include?(w) }
            errors << "the npm command #{cmd[npm..-1].join(" ").inspect} in step '#{label}' has the subcommand #{sub.inspect}, which the check does not know; it cannot tell whether it installs"
          end
        end
        args = docker_build_args(cmd)
        next unless args
        dockerfile = nil
        positional = []
        k = 0
        while k < args.length
          a = args[k]
          break if a == "<" || a == ">"
          if a.start_with?("--") && a.include?("=")
            key, value = a.split("=", 2)
            dockerfile = value if key == "--file"
            if key == "--build-context"
              local = value.split("=", 2)[1].to_s
              ctx = local =~ %r{\A[a-z-]+://} ? nil : lexical(local, cwd || ".")
              inputs.add(:file, ctx, "build context #{value} of step '#{label}'") if ctx && ctx != "."
            end
            k += 1
          elsif DOCKER_VALUE_FLAGS.include?(a)
            dockerfile = args[k + 1] if a == "-f" || a == "--file"
            if a == "--build-context"
              local = args[k + 1].to_s.split("=", 2)[1].to_s
              ctx = local =~ %r{\A[a-z-]+://} ? nil : lexical(local, cwd || ".")
              inputs.add(:file, ctx, "build context #{args[k + 1]} of step '#{label}'") if ctx && ctx != "."
            end
            k += 2
          elsif a.start_with?("-") && a != "-"
            k += 1
          else
            positional << a
            k += 1
          end
        end
        if positional.length != 1 || positional.first == "-"
          errors << "the docker build in step '#{label}' has the context arguments #{positional.inspect}, want one directory"
          next
        end
        context = lexical(positional.first, cwd || ".")
        df = dockerfile ? lexical(dockerfile, cwd || ".") : lexical("Dockerfile", context)
        if context.nil? || df.nil? || !File.file?(File.join(ROOT, df))
          errors << "the docker build in step '#{label}' builds #{(dockerfile || "Dockerfile").inspect} from #{positional.first.inspect}, which is not a repository Dockerfile and context"
          next
        end
        add_build(inputs, errors, df, context, label)
        built[df] = true
      end
    end
  end
  # A Dockerfile the job names but no recognised build reads: its COPY sources would go
  # underived, so the check fails instead of trusting the paths.
  reported = {}
  inputs.list.each do |i|
    p = i[:path]
    next unless i[:kind] == :file && i[:reason].start_with?("named in") && !built[p] && !reported[p]
    next unless File.basename(p) =~ /\ADockerfile(\.[^.]+)*\z/ && !p.end_with?(".dockerignore") && File.file?(File.join(ROOT, p))
    reported[p] = true
    errors << "#{p} (#{i[:reason]}) is a Dockerfile that no recognised build in this job reads (docker build, docker buildx build, docker/build-push-action); its COPY sources cannot be derived"
  end
  # Transitive file: dependencies of each directory a step installs.
  installed = npm_dirs.map(&:first)
  seen = {}
  queue = npm_dirs.uniq
  until queue.empty?
    dir, origin = queue.shift
    next if seen[dir]
    seen[dir] = true
    manifest = dir == "." ? "package.json" : "#{dir}/package.json"
    unless File.file?(File.join(ROOT, manifest))
      errors << "npm installs in #{dir} (step '#{origin}'), which has no package.json"
      next
    end
    begin
      pkg = JSON.parse(File.read(File.join(ROOT, manifest)))
    rescue JSON::ParserError => e
      errors << "#{manifest} does not parse: #{e.message}"
      next
    end
    # npm reads workspaces only from the package it installs, never from a dependency's
    # package.json, so a file: dependency's workspaces are not inputs.
    if pkg.key?("workspaces") && installed.include?(dir)
      errors << "#{manifest} declares npm workspaces, which the check cannot derive"
    end
    specs = []
    %w[dependencies devDependencies optionalDependencies peerDependencies].each do |field|
      (pkg[field] || {}).each { |name, spec| specs << [name, spec] }
    end
    # overrides nest: a value is a spec or a mapping of further overrides.
    walk = lambda do |h|
      h.each { |name, spec| spec.is_a?(Hash) ? walk.call(spec) : specs << [name, spec] }
    end
    walk.call(pkg["overrides"]) if pkg["overrides"].is_a?(Hash)
    specs.each do |name, spec|
      next unless spec.to_s.start_with?("file:")
      target = lexical(spec.to_s.sub(/\Afile:/, ""), dir)
      if target.nil? || target == "."
        errors << "#{manifest}: #{name} is #{spec}, which is not a repository path below the root"
        next
      end
      inputs.add(:file, target, "file: dependency of #{dir}")
      queue << [target, origin] if dir?(target)
    end
  end
  # Files sourced by any script named above, and by the files they source.
  scanned = {}
  k = 0
  while k < inputs.list.length
    entry = inputs.list[k]
    k += 1
    next unless entry[:scan] && entry[:kind] == :file && !scanned[entry[:path]]
    scanned[entry[:path]] = true
    next unless shell_script?(entry[:path])
    sourced_files(entry[:path], errors).each do |p|
      inputs.add(:file, p, "sourced by #{entry[:path]}", scan: true)
    end
  end
  inputs
end

def covered_file?(p, exact, dirs)
  exact.include?(p) || dirs.any? { |d| p.start_with?("#{d}/") }
end

def covered_dir?(p, dirs)
  dirs.any? { |d| p == d || p.start_with?("#{d}/") }
end

# ─── Rule 1: ci-public.yml holds no side job ────────────────────────────────────────────────────
group("rule 1: ci-public.yml holds no side job") do |errors|
  doc, problem = load_workflow(CI_PUBLIC)
  if doc.nil?
    errors << problem
    next
  end
  side_ids = SIDE.map { |s| s[1] }
  (doc["jobs"] || {}).each do |id, job|
    name = job.is_a?(Hash) ? job["name"].to_s : ""
    if side_ids.include?(id)
      errors << "ci-public.yml defines the side job #{id}; it belongs in its own workflow"
    elsif (prefix = SIDE_NAMES.find { |p| name.start_with?(p) })
      errors << "ci-public.yml job #{id} is named #{name.inspect}, a side job name (#{prefix})"
    end
  end
end

# The required Repo hygiene job runs this test as a plain step: once, in that job only, with no
# key (if, continue-on-error, shell, env, working-directory) that could skip or soften it, in a
# job with no if or continue-on-error. Without that step no pull request enforces these rules.
SELF_COMMAND = "bash scripts/tests/test-ci-side-workflows.sh".freeze
group("rule 1: the Repo hygiene job runs this test") do |errors|
  doc, problem = load_workflow(CI_PUBLIC)
  if doc.nil?
    errors << problem
    next
  end
  jobs = doc["jobs"].is_a?(Hash) ? doc["jobs"] : {}
  steps_of = ->(job) { job.is_a?(Hash) && job["steps"].is_a?(Array) ? job["steps"].select { |s| s.is_a?(Hash) } : [] }
  holders = jobs.select { |_, job| steps_of.call(job).any? { |s| s["run"].to_s.include?("test-ci-side-workflows.sh") } }.keys
  errors << "test-ci-side-workflows.sh runs in the jobs #{holders.inspect}, want only [\"repo-hygiene\"]" unless holders == ["repo-hygiene"]
  hygiene = jobs["repo-hygiene"]
  if !hygiene.is_a?(Hash)
    errors << "ci-public.yml has no repo-hygiene job"
    next
  end
  errors << "job repo-hygiene is named #{hygiene["name"].inspect}, want a name starting with \"Repo hygiene\"" unless hygiene["name"].to_s.start_with?("Repo hygiene")
  soft = hygiene.keys.map(&:to_s) & %w[if continue-on-error]
  errors << "job repo-hygiene has #{soft.inspect}, which could skip or soften this test" unless soft.empty?
  mine = steps_of.call(hygiene).select { |s| s["run"] == SELF_COMMAND }
  errors << "repo-hygiene runs #{SELF_COMMAND.inspect} in #{mine.size} steps, want 1" unless mine.size == 1
  mine.each do |s|
    errors << "the repo-hygiene step that runs this test has the keys #{s.keys.map(&:to_s).sort.inspect}, want [\"name\", \"run\"]" unless s.keys.map(&:to_s).sort == %w[name run]
  end
end

# ─── Rules 2 to 4, per side workflow ────────────────────────────────────────────────────────────
SIDE.each do |rel, job_id, name_prefix|
  file = File.basename(rel)
  doc = nil
  group("rule 2: #{file} shape") do |errors|
    doc, problem = load_workflow(rel)
    if doc.nil?
      errors << problem
      next
    end
    on = triggers_of(doc)
    if !on.is_a?(Hash)
      errors << "the triggers are #{on.inspect}, want a mapping of #{TRIGGERS.inspect}"
    else
      keys = on.keys.map(&:to_s).sort
      errors << "the triggers are #{keys.inspect}, want #{TRIGGERS.inspect}" unless keys == TRIGGERS
      pr = on["pull_request"]
      if !pr.is_a?(Hash)
        errors << "pull_request is #{pr.inspect}, want a paths list"
      else
        %w[branches branches-ignore].each do |k|
          errors << "pull_request has a branches filter (#{k}: #{pr[k].inspect}); pull requests into every base must be scoped alike" if pr.key?(k)
        end
        other = pr.keys.map(&:to_s) - %w[paths branches branches-ignore]
        errors << "pull_request has #{other.inspect}, want only paths" unless other.empty?
        errors << "pull_request.paths is #{pr["paths"].inspect}, want a non-empty list" unless pr["paths"].is_a?(Array) && !pr["paths"].empty?
      end
      push = on["push"]
      if !push.is_a?(Hash)
        errors << "push is #{push.inspect}, want branches #{PUSH_BRANCHES.inspect}"
      else
        %w[paths paths-ignore].each do |k|
          errors << "push has a path filter (#{k}: #{push[k].inspect}); every push to dev and main must run the job in full" if push.key?(k)
        end
        other = push.keys.map(&:to_s) - %w[branches paths paths-ignore]
        errors << "push has #{other.inspect}, want only branches" unless other.empty?
        branches = push["branches"]
        errors << "push branches are #{branches.inspect}, want #{PUSH_BRANCHES.inspect}" unless branches.is_a?(Array) && branches.map(&:to_s).sort == PUSH_BRANCHES
      end
      dispatch = on["workflow_dispatch"]
      errors << "workflow_dispatch is #{dispatch.inspect}, want no settings" unless dispatch.nil? || dispatch == {}
    end
    concurrency = doc["concurrency"]
    if !concurrency.is_a?(Hash)
      errors << "no workflow-level concurrency block"
    else
      errors << "concurrency group is #{concurrency["group"].inspect}, want #{CONCURRENCY["group"].inspect}" unless concurrency["group"] == CONCURRENCY["group"]
      errors << "concurrency cancel-in-progress is #{concurrency["cancel-in-progress"].inspect}, want #{CONCURRENCY["cancel-in-progress"].inspect}" unless concurrency["cancel-in-progress"] == CONCURRENCY["cancel-in-progress"]
      other = concurrency.keys - CONCURRENCY.keys
      errors << "concurrency has #{other.inspect}, want only group and cancel-in-progress" unless other.empty?
    end
    jobs = doc["jobs"].is_a?(Hash) ? doc["jobs"] : {}
    want_jobs = [job_id, NOTIFY_ID]
    errors << "the jobs are #{jobs.keys.inspect}, want only #{want_jobs.inspect}" unless jobs.keys.sort == want_jobs.sort
    notify = jobs[NOTIFY_ID]
    if notify.is_a?(Hash)
      want = notify_job(job_id)
      keys = notify.keys.map(&:to_s).sort
      errors << "job #{NOTIFY_ID} has the keys #{keys.inspect}, want #{want.keys.sort.inspect}" unless keys == want.keys.sort
      want.each do |k, v|
        next unless notify.key?(k)
        errors << "job #{NOTIFY_ID} #{k} is #{notify[k].inspect}, want #{v.inspect}" unless notify[k] == v
      end
    elsif jobs.key?(NOTIFY_ID)
      errors << "job #{NOTIFY_ID} is #{notify.inspect}, want the call of #{NOTIFY_WORKFLOW}"
    end
    jobs.each do |id, job|
      name = job.is_a?(Hash) ? job["name"].to_s : ""
      REQUIRED_PREFIXES.each do |p|
        errors << "job #{id} is named #{name.inspect}, which starts with the required check prefix #{p.inspect}" if name.start_with?(p)
      end
    end
    job = jobs[job_id]
    if job.is_a?(Hash) && !job["name"].to_s.start_with?(name_prefix)
      errors << "job #{job_id} is named #{job["name"].inspect}, want a name starting with #{name_prefix.inspect}"
    end
    if job.is_a?(Hash)
      # A job-level if, concurrency or continue-on-error could skip, cancel or soften the push
      # run on dev and main, the net for every input this check cannot derive.
      extra = job.keys.map(&:to_s) - JOB_KEYS
      errors << "job #{job_id} has #{extra.inspect}, want only keys from #{JOB_KEYS.inspect}" unless extra.empty?
      if job.key?("defaults")
        d = job["defaults"]
        run = d.is_a?(Hash) ? d["run"] : nil
        unless d.is_a?(Hash) && d.keys == ["run"] && run.is_a?(Hash) && run.keys == ["working-directory"] && run["working-directory"].is_a?(String)
          errors << "job #{job_id} has defaults #{d.inspect}, want only run.working-directory, the one default the check derives"
        end
      end
      Array(job["steps"]).each_with_index do |step, idx|
        cond = step.is_a?(Hash) ? step["if"].to_s : ""
        next unless cond =~ EVENT_OR_REF
        label = step["name"] || step["uses"] || "step #{idx + 1}"
        errors << "step '#{label}' runs only when #{cond.inspect}; a step condition may read the matrix, not the event or ref, so every push run on dev and main runs every step"
      end
    end
  end
  next if doc.nil?

  patterns = Array((triggers_of(doc).is_a?(Hash) && triggers_of(doc)["pull_request"].is_a?(Hash)) ? triggers_of(doc)["pull_request"]["paths"] : nil)
  exact = []
  dirs = []
  group("rule 3: #{file} path patterns") do |errors|
    patterns.each do |p|
      kind = pattern_kind(p)
      if kind.nil?
        errors << "pattern #{p.inspect} is neither an exact path nor <dir>/**"
      elsif kind[0] == :exact
        exact << kind[1]
      else
        dirs << kind[1]
      end
    end
  end

  job = (doc["jobs"] || {})[job_id]
  next unless job.is_a?(Hash)
  group("rule 4: #{file} inputs") do |errors|
    inputs = derive_inputs(rel, doc, job)
    errors.concat(inputs.errors.uniq)
    inputs.list.each do |i|
      p = i[:path]
      case i[:kind]
      when :ignore
        errors << "#{p} (#{i[:reason]}) is not listed; an ignore-file candidate must be listed as this exact path" unless exact.include?(p)
      when :file
        errors << "#{p} (#{i[:reason]}) is not covered; want #{p}, or <dir>/** for one of its directories" unless covered_file?(p, exact, dirs)
      when :dir
        if p == "."
          errors << "the whole repository (#{i[:reason]}) is an input, which no pattern can scope"
        elsif !covered_dir?(p, dirs)
          errors << "#{p} (#{i[:reason]}) is not covered; want #{p}/** or an ancestor's"
        end
      when :glob
        next if covered_dir?(i[:dir], dirs) && i[:dir] != "."
        uncovered = i[:matches].reject { |m| dir?(m) ? covered_dir?(m, dirs) : covered_file?(m, exact, dirs) }
        next if !i[:matches].empty? && uncovered.empty?
        errors << "#{p} (#{i[:reason]}) is not covered; want #{i[:dir]}/** or an ancestor's, or each current match (uncovered: #{(i[:matches].empty? ? ["no current match"] : uncovered).join(", ")})"
      end
    end
  end
end

exit($failed ? 1 : 0)
RUBY

run_check() { RUBYOPT=--disable=gems ruby "$WORK/check.rb" "$1"; }

if ! run_check "$ROOT"; then
  echo "FAIL - $ROOT breaks the side-workflow rules above" >&2
  exit 1
fi

if [ "$EXPLICIT_ROOT" -eq 1 ]; then
  echo "ok   - explicit root: mutation cases skipped"
  exit 0
fi

# The mutation root: a copy of the files git sees in the working tree (tracked, plus untracked
# files that are not ignored), so a change that is not committed yet is checked as it stands.
cat >"$WORK/copy.rb" <<'RUBY'
require "fileutils"
src, dst = ARGV.map { |p| File.expand_path(p) }
list = IO.popen(["git", "-C", src, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], &:read)
abort("git ls-files failed in #{src}") unless $?.success?
made = {}
list.split("\0").uniq.each do |rel|
  s = File.join(src, rel)
  # A path deleted in the working tree, or a submodule, is not part of the tree being checked.
  next unless File.file?(s)
  d = File.join(dst, rel)
  dir = File.dirname(d)
  FileUtils.mkdir_p(dir) unless made[dir]
  made[dir] = true
  FileUtils.cp(s, d)
end
RUBY

# Mutations. Each case edits the copy, runs the check and restores the copy from backups the
# edit recorded. An edit whose target is missing (a pattern that is not listed, an anchor line
# that is gone) is itself a failure, so a case cannot silently stop applying.
cat >"$WORK/mutate.rb" <<'RUBY'
require "yaml"
require "json"
require "fileutils"
root, state, op, *args = ARGV
ROOT = File.expand_path(root)
STATE = File.expand_path(state)
MANIFEST = File.join(STATE, "manifest")
FileUtils.mkdir_p(File.join(STATE, "backup"))

def record(line)
  File.open(MANIFEST, "a") { |f| f.puts(line) }
end

# The absolute path of rel inside the copy, recorded (and backed up) before its first change.
def writable(rel)
  abort("bad path #{rel}") if rel.start_with?("/") || rel.split("/").include?("..")
  parts = rel.split("/")
  (1...parts.length).each do |k|
    d = parts[0...k].join("/")
    next if File.directory?(File.join(ROOT, d))
    Dir.mkdir(File.join(ROOT, d))
    record("dir\t#{d}")
  end
  path = File.join(ROOT, rel)
  abort("#{path} leaves the copy") unless File.realpath(File.dirname(path)).start_with?(File.realpath(ROOT) + "/") || File.realpath(File.dirname(path)) == File.realpath(ROOT)
  done = File.exist?(MANIFEST) && File.readlines(MANIFEST).any? { |l| l.split("\t")[1] == rel && l.start_with?("file\t") }
  unless done
    if File.exist?(path)
      backup = File.join(STATE, "backup", rel.gsub("/", "%"))
      FileUtils.cp(path, backup)
      record("file\t#{rel}\t#{backup}")
    else
      record("file\t#{rel}\t-")
    end
  end
  path
end

def load_wf(rel)
  path = File.join(ROOT, rel)
  abort("#{rel} does not exist in the copy") unless File.file?(path)
  [YAML.load_file(path), path]
end

def on_key(doc)
  doc.key?("on") ? "on" : true
end

def dig_parent(doc, dotted)
  keys = dotted.split(".")
  keys[0] = on_key(doc) if keys[0] == "on"
  parent = keys[0...-1].reduce(doc) do |acc, k|
    abort("#{dotted}: #{k} is missing") unless acc.is_a?(Hash) && acc[k].is_a?(Hash)
    acc[k]
  end
  [parent, keys.last]
end

def paths_of(doc, rel)
  pr = (doc[on_key(doc)] || {})["pull_request"]
  abort("#{rel} has no pull_request.paths list") unless pr.is_a?(Hash) && pr["paths"].is_a?(Array)
  pr["paths"]
end

def write_wf(rel, doc)
  File.write(writable(rel), YAML.dump(doc))
end

case op
when "restore"
  lines = File.exist?(MANIFEST) ? File.readlines(MANIFEST).map(&:chomp) : []
  lines.select { |l| l.start_with?("file\t") }.each do |l|
    _, rel, backup = l.split("\t")
    path = File.join(ROOT, rel)
    if backup == "-"
      File.delete(path) if File.exist?(path)
    else
      FileUtils.cp(backup, path)
    end
  end
  lines.select { |l| l.start_with?("dir\t") }.reverse_each { |l| Dir.rmdir(File.join(ROOT, l.split("\t")[1])) }
  FileUtils.rm_rf([MANIFEST, File.join(STATE, "backup")])
when "wf-add-job" # <workflow> <job id> <job name>
  rel, id, name = args
  doc, = load_wf(rel)
  abort("#{rel} already has job #{id}") if (doc["jobs"] || {}).key?(id)
  doc["jobs"][id] = { "name" => name, "runs-on" => "ubuntu-latest", "steps" => [{ "run" => "true" }] }
  write_wf(rel, doc)
when "wf-set" # <workflow> <dotted key> <YAML value>
  rel, dotted, value = args
  doc, = load_wf(rel)
  parent, key = dig_parent(doc, dotted)
  new_value = YAML.load(value)
  abort("#{rel}: #{dotted} is already #{new_value.inspect}") if parent[key] == new_value
  parent[key] = new_value
  write_wf(rel, doc)
when "wf-delete" # <workflow> <dotted key>
  rel, dotted = args
  doc, = load_wf(rel)
  parent, key = dig_parent(doc, dotted)
  abort("#{rel}: #{dotted} is missing") unless parent.key?(key)
  parent.delete(key)
  write_wf(rel, doc)
when "wf-add-path", "wf-remove-path" # <workflow> <pattern>
  rel, pattern = args
  doc, = load_wf(rel)
  paths = paths_of(doc, rel)
  if op == "wf-add-path"
    abort("#{rel} already lists #{pattern}") if paths.include?(pattern)
    paths << pattern
  else
    abort("#{rel} does not list #{pattern}") unless paths.include?(pattern)
    paths.delete(pattern)
  end
  write_wf(rel, doc)
when "wf-add-step" # <workflow> <job id> <YAML step>
  rel, id, step = args
  doc, = load_wf(rel)
  job = (doc["jobs"] || {})[id]
  abort("#{rel} has no job #{id}") unless job.is_a?(Hash) && job["steps"].is_a?(Array)
  job["steps"] << YAML.load(step)
  write_wf(rel, doc)
when "wf-replace-step" # <workflow> <job id> <step name> <YAML step>
  rel, id, name, step = args
  doc, = load_wf(rel)
  job = (doc["jobs"] || {})[id]
  abort("#{rel} has no job #{id}") unless job.is_a?(Hash) && job["steps"].is_a?(Array)
  at = job["steps"].index { |s| s.is_a?(Hash) && s["name"] == name }
  abort("#{rel} job #{id} has no step named #{name}") unless at
  job["steps"][at] = YAML.load(step)
  write_wf(rel, doc)
when "wf-remove-step", "wf-set-step" # <workflow> <job id> <step name> [<key> <YAML value>]
  rel, id, name, key, value = args
  doc, = load_wf(rel)
  job = (doc["jobs"] || {})[id]
  abort("#{rel} has no job #{id}") unless job.is_a?(Hash) && job["steps"].is_a?(Array)
  at = job["steps"].index { |s| s.is_a?(Hash) && s["name"] == name }
  abort("#{rel} job #{id} has no step named #{name}") unless at
  if op == "wf-remove-step"
    job["steps"].delete_at(at)
  else
    abort("#{rel}: step #{name} already has #{key}") if job["steps"][at].key?(key)
    job["steps"][at][key] = YAML.load(value)
  end
  write_wf(rel, doc)
when "insert-after" # <file> <anchor line> <new line>
  rel, anchor, line = args
  path = File.join(ROOT, rel)
  abort("#{rel} does not exist in the copy") unless File.file?(path)
  lines = File.read(path).split("\n", -1)
  at = lines.index(anchor)
  abort("#{rel} has no line #{anchor.inspect}") unless at
  lines.insert(at + 1, line)
  File.write(writable(rel), lines.join("\n"))
when "create" # <file> <content>
  rel, content = args
  abort("#{rel} already exists in the copy") if File.exist?(File.join(ROOT, rel))
  File.write(writable(rel), content)
when "delete" # <file>
  rel, = args
  abort("#{rel} is not a file in the copy") unless File.file?(File.join(ROOT, rel))
  File.delete(writable(rel))
when "json-add-dependency" # <package.json> <name> <spec> [<field>, default dependencies]
  rel, name, spec, field = args
  field ||= "dependencies"
  path = File.join(ROOT, rel)
  abort("#{rel} does not exist in the copy") unless File.file?(path)
  pkg = JSON.parse(File.read(path))
  deps = (pkg[field] ||= {})
  abort("#{rel} already has #{name} in #{field}") if deps.key?(name)
  deps[name] = spec
  File.write(writable(rel), JSON.pretty_generate(pkg) + "\n")
when "json-set" # <package.json> <top-level key> <JSON value>
  rel, key, value = args
  path = File.join(ROOT, rel)
  abort("#{rel} does not exist in the copy") unless File.file?(path)
  pkg = JSON.parse(File.read(path))
  abort("#{rel} already has #{key}") if pkg.key?(key)
  pkg[key] = JSON.parse(value)
  File.write(writable(rel), JSON.pretty_generate(pkg) + "\n")
else
  abort("unknown mutation #{op}")
end
RUBY

COPY_ROOT="$WORK/root"
STATE="$WORK/state"
if ! RUBYOPT=--disable=gems ruby "$WORK/copy.rb" "$REPO_ROOT" "$COPY_ROOT"; then
  echo "FAIL - could not copy the repository files into $COPY_ROOT" >&2
  exit 1
fi
if ! run_check "$COPY_ROOT" >"$WORK/copy.out" 2>&1; then
  echo "FAIL - the copy of the repository fails the check although the repository passes: $(grep '^FAIL' "$WORK/copy.out" | head -3)" >&2
  exit 1
fi

CASES_FAILED=0
CASE_NAME=""
CASE_APPLIED=1
begin_case() { CASE_NAME="$1"; CASE_APPLIED=1; }
apply() { # <mutation> <args...>
  local out
  [ "$CASE_APPLIED" -eq 1 ] || return 0
  if ! out="$(RUBYOPT=--disable=gems ruby "$WORK/mutate.rb" "$COPY_ROOT" "$STATE" "$@" 2>&1)"; then
    echo "FAIL - case '$CASE_NAME' did not apply: $out" >&2
    CASE_APPLIED=0
    CASES_FAILED=$((CASES_FAILED + 1))
  fi
}
restore_copy() {
  if ! RUBYOPT=--disable=gems ruby "$WORK/mutate.rb" "$COPY_ROOT" "$STATE" restore; then
    echo "FAIL - could not restore the copy after case '$CASE_NAME'" >&2
    exit 1
  fi
}
expect_rejected() { # <expected violation substring>
  local want="$1"
  if [ "$CASE_APPLIED" -eq 1 ]; then
    if run_check "$COPY_ROOT" >"$WORK/case.out" 2>&1; then
      echo "FAIL - case '$CASE_NAME' passed the check" >&2
      CASES_FAILED=$((CASES_FAILED + 1))
    elif ! grep -qF -- "$want" "$WORK/case.out"; then
      echo "FAIL - case '$CASE_NAME' was rejected for another reason, want '$want': $(grep '^FAIL' "$WORK/case.out" | head -3)" >&2
      CASES_FAILED=$((CASES_FAILED + 1))
    else
      echo "ok   - case '$CASE_NAME' is rejected with '$want'"
    fi
  fi
  restore_copy
}
expect_passes() {
  if [ "$CASE_APPLIED" -eq 1 ]; then
    if run_check "$COPY_ROOT" >"$WORK/case.out" 2>&1; then
      echo "ok   - case '$CASE_NAME' passes"
    else
      echo "FAIL - case '$CASE_NAME' should pass: $(grep '^FAIL' "$WORK/case.out" | head -3)" >&2
      CASES_FAILED=$((CASES_FAILED + 1))
    fi
  fi
  restore_copy
}

CI_PUBLIC=.github/workflows/ci-public.yml
NODE_WF=.github/workflows/side-node-image-runtime.yml
NEXT_WF=.github/workflows/side-next-app-supply-chain.yml
EGRESS_WF=.github/workflows/side-egress-proxy-tls.yml
HOST_COPY_ANCHOR='COPY packages/action-context-contracts ./packages/action-context-contracts'

# Rule 1: the side jobs stay out of ci-public.yml.
begin_case 'node-runtime-images left in ci-public.yml'
apply wf-add-job "$CI_PUBLIC" node-runtime-images 'Node image runtime (host-alpine, amd64)'
expect_rejected 'ci-public.yml defines the side job node-runtime-images'

begin_case 'a side job name in ci-public.yml'
apply wf-add-job "$CI_PUBLIC" egress-copy 'Egress proxy TLS (amd64)'
expect_rejected 'ci-public.yml job egress-copy is named "Egress proxy TLS (amd64)", a side job name'

begin_case 'the Repo hygiene step that runs this test removed'
apply wf-remove-step "$CI_PUBLIC" repo-hygiene 'Test the side workflows'
expect_rejected 'repo-hygiene runs "bash scripts/tests/test-ci-side-workflows.sh" in 0 steps, want 1'

begin_case 'the Repo hygiene step that runs this test may fail'
apply wf-set-step "$CI_PUBLIC" repo-hygiene 'Test the side workflows' continue-on-error 'true'
expect_rejected 'the repo-hygiene step that runs this test has the keys ["continue-on-error", "name", "run"], want ["name", "run"]'

begin_case 'the Repo hygiene job given an if'
apply wf-set "$CI_PUBLIC" jobs.repo-hygiene.if 'false'
expect_rejected 'job repo-hygiene has ["if"], which could skip or soften this test'

# Rule 2: the workflows' shape.
begin_case 'a required check in a side workflow'
apply wf-add-job "$EGRESS_WF" build-test 'Build / test / typecheck (x)'
expect_rejected 'job build-test is named "Build / test / typecheck (x)", which starts with the required check prefix'

begin_case 'pull_request filtered by branch'
apply wf-set "$NEXT_WF" on.pull_request.branches '[dev]'
expect_rejected 'pull_request has a branches filter'

begin_case 'push filtered by path'
apply wf-set "$NODE_WF" on.push.paths '["mcp-host/**"]'
expect_rejected 'push has a path filter'

begin_case 'push to dev only'
apply wf-set "$EGRESS_WF" on.push.branches '[dev]'
expect_rejected 'push branches are ["dev"], want ["dev", "main"]'

begin_case 'a schedule trigger'
apply wf-set "$EGRESS_WF" on.schedule '[{cron: "0 3 * * *"}]'
expect_rejected 'the triggers are ["pull_request", "push", "schedule", "workflow_dispatch"]'

begin_case 'a job-level if'
apply wf-set "$EGRESS_WF" jobs.nginx-egress-proxy-tls.if "\"github.event_name == 'pull_request'\""
expect_rejected 'job nginx-egress-proxy-tls has ["if"], want only keys from'

begin_case 'a job-level concurrency block'
# shellcheck disable=SC2016 # a literal GitHub expression, not a shell one.
apply wf-set "$EGRESS_WF" jobs.nginx-egress-proxy-tls.concurrency '{group: "egress-${{ matrix.arch }}", cancel-in-progress: true}'
expect_rejected 'job nginx-egress-proxy-tls has ["concurrency"], want only keys from'

begin_case 'a step that runs only on pull requests'
apply wf-add-step "$NODE_WF" node-runtime-images "{name: PR only, if: \"github.event_name == 'pull_request'\", run: 'true'}"
expect_rejected "step 'PR only' runs only when \"github.event_name == 'pull_request'\""

begin_case 'the concurrency group changed'
# shellcheck disable=SC2016 # a literal GitHub expression, not a shell one.
apply wf-set "$NEXT_WF" concurrency.group '${{ github.workflow }}'
# shellcheck disable=SC2016 # a literal GitHub expression, not a shell one.
expect_rejected 'concurrency group is "${{ github.workflow }}"'

begin_case 'pull_request filtered by branches-ignore'
apply wf-set "$NEXT_WF" on.pull_request.branches-ignore '[main]'
expect_rejected 'pull_request has a branches filter (branches-ignore: ["main"])'

begin_case 'push filtered by paths-ignore'
apply wf-set "$NODE_WF" on.push.paths-ignore '["docs/**"]'
expect_rejected 'push has a path filter (paths-ignore: ["docs/**"])'

begin_case 'pull_request filtered by type'
apply wf-set "$NEXT_WF" on.pull_request.types '[opened]'
expect_rejected 'pull_request has ["types"], want only paths'

begin_case 'push of tags'
apply wf-set "$NODE_WF" on.push.tags '["v*"]'
expect_rejected 'push has ["tags"], want only branches'

begin_case 'workflow_dispatch with inputs'
apply wf-set "$EGRESS_WF" on.workflow_dispatch '{inputs: {x: {type: string}}}'
expect_rejected 'workflow_dispatch is {'

begin_case 'a second job with an ordinary name'
apply wf-add-job "$EGRESS_WF" extra Extra
expect_rejected 'the jobs are ["nginx-egress-proxy-tls", "notify-failure", "extra"], want only ["nginx-egress-proxy-tls", "notify-failure"]'

# Rule 2: the notify-failure job, one Telegram message for a failed push run on dev or main.
begin_case 'a second notify job'
apply wf-add-job "$NODE_WF" notify-again 'Notify push failure'
expect_rejected 'the jobs are ["node-runtime-images", "notify-failure", "notify-again"], want only ["node-runtime-images", "notify-failure"]'

begin_case 'the notify job removed'
apply wf-delete "$NODE_WF" jobs.notify-failure
expect_rejected 'the jobs are ["node-runtime-images"], want only ["node-runtime-images", "notify-failure"]'

begin_case 'the notify job runs on pull requests and manual runs'
apply wf-set "$NEXT_WF" jobs.notify-failure.if "\"\${{ always() && github.event_name != 'merge_group' && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')) }}\""
expect_rejected "job notify-failure if is \"\${{ always() && github.event_name != 'merge_group'"

begin_case 'the notify job on feature branch pushes'
apply wf-set "$NEXT_WF" jobs.notify-failure.if "\"\${{ always() && github.event_name == 'push' && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')) }}\""
expect_rejected 'job notify-failure if is'

begin_case 'the notify job misses a timed-out job'
apply wf-set "$EGRESS_WF" jobs.notify-failure.if "\"\${{ failure() && github.event_name == 'push' && (github.ref == 'refs/heads/dev' || github.ref == 'refs/heads/main') }}\""
expect_rejected "job notify-failure if is \"\${{ failure() && github.event_name == 'push'"

begin_case 'the notify job with extra steps'
apply wf-set "$EGRESS_WF" jobs.notify-failure.steps '[{run: "true"}]'
expect_rejected 'job notify-failure has the keys ["if", "name", "needs", "permissions", "secrets", "steps", "uses"]'

begin_case 'the notify job may fail'
apply wf-set "$NODE_WF" jobs.notify-failure.continue-on-error 'true'
expect_rejected 'job notify-failure has the keys ["continue-on-error", "if", "name", "needs", "permissions", "secrets", "uses"]'

begin_case 'the notify job needs nothing'
apply wf-delete "$NODE_WF" jobs.notify-failure.needs
expect_rejected 'job notify-failure has the keys ["if", "name", "permissions", "secrets", "uses"]'

begin_case 'the notify job needs another job'
apply wf-set "$NEXT_WF" jobs.notify-failure.needs '[node-runtime-images]'
expect_rejected 'job notify-failure needs is ["node-runtime-images"], want ["next-app-supply-chain"]'

begin_case 'the notify job inherits every secret'
apply wf-set "$EGRESS_WF" jobs.notify-failure.secrets 'inherit'
expect_rejected 'job notify-failure secrets is "inherit"'

begin_case 'the notify job gets a write token'
apply wf-set "$NODE_WF" jobs.notify-failure.permissions '{actions: read, contents: write}'
# Ruby 3.4 prints a Hash with spaces around =>, so the message is matched up to its brace.
expect_rejected 'job notify-failure permissions is {'

begin_case 'the notify job gets contents: read again'
apply wf-set "$EGRESS_WF" jobs.notify-failure.permissions '{actions: read, contents: read}'
# Ruby 3.4 prints a Hash with spaces around =>, so the message is matched up to its brace.
expect_rejected 'job notify-failure permissions is {'

begin_case 'the notify job calls another workflow'
apply wf-set "$NEXT_WF" jobs.notify-failure.uses './.github/workflows/notify-pr-merged.yml'
expect_rejected 'job notify-failure uses is "./.github/workflows/notify-pr-merged.yml"'

begin_case 'the notify job as a job of its own steps'
apply wf-delete "$EGRESS_WF" jobs.notify-failure.uses
apply wf-delete "$EGRESS_WF" jobs.notify-failure.secrets
apply wf-set "$EGRESS_WF" jobs.notify-failure.runs-on 'ubuntu-latest'
apply wf-set "$EGRESS_WF" jobs.notify-failure.steps '[{run: "true"}]'
expect_rejected 'job notify-failure has the keys ["if", "name", "needs", "permissions", "runs-on", "steps"]'

begin_case 'the side job renamed'
apply wf-set "$EGRESS_WF" jobs.nginx-egress-proxy-tls.name 'Other'
expect_rejected 'job nginx-egress-proxy-tls is named "Other", want a name starting with "Egress proxy TLS ("'

begin_case 'push runs cancelled too'
apply wf-set "$EGRESS_WF" concurrency.cancel-in-progress 'true'
expect_rejected 'concurrency cancel-in-progress is true, want'

begin_case 'the concurrency block removed'
apply wf-delete "$NODE_WF" concurrency
expect_rejected 'no workflow-level concurrency block'

begin_case 'a concurrency key beyond group and cancel-in-progress'
apply wf-set "$NEXT_WF" concurrency.extra 'x'
expect_rejected 'concurrency has ["extra"], want only group and cancel-in-progress'

# Rule 3: exact paths and <dir>/** only.
begin_case 'a glob pattern'
apply wf-add-path "$NODE_WF" 'mcp-host/*.json'
expect_rejected 'pattern "mcp-host/*.json" is neither an exact path nor <dir>/**'

# Rule 4: every derived input is covered.
begin_case 'a new COPY source'
apply insert-after mcp-host/Dockerfile "$HOST_COPY_ANCHOR" 'COPY packages/display-field ./packages/display-field'
expect_rejected 'packages/display-field (COPY source in mcp-host/Dockerfile, context .) is not covered'

begin_case 'a new COPY source in an image docker/build-push-action builds'
# shellcheck disable=SC2016 # literal GitHub expressions, not shell ones.
apply wf-replace-step "$NODE_WF" node-runtime-images 'Build the final runtime image' '{name: Build the final runtime image, uses: docker/build-push-action@v6, with: {file: "${{ matrix.variant.dockerfile }}", context: "${{ matrix.variant.context }}", load: true, tags: runtime-smoke}}'
apply insert-after mcp-host/Dockerfile "$HOST_COPY_ANCHOR" 'COPY packages/image-policy ./x'
expect_rejected 'packages/image-policy (COPY source in mcp-host/Dockerfile, context .) is not covered'

begin_case 'a Dockerfile no recognised build reads'
# shellcheck disable=SC2016 # literal GitHub expressions, not shell ones.
apply wf-replace-step "$NODE_WF" node-runtime-images 'Build the final runtime image' '{name: Build the final runtime image, uses: some-org/other-builder@v1, with: {dockerfile: "${{ matrix.variant.dockerfile }}", context: "${{ matrix.variant.context }}"}}'
expect_rejected 'mcp-host/Dockerfile (named in the matrix) is a Dockerfile that no recognised build in this job reads'

begin_case 'a RUN --mount bind source'
apply insert-after mcp-host/Dockerfile "$HOST_COPY_ANCHOR" 'RUN --mount=type=bind,source=packages/image-policy,target=/tmp/ip ls /tmp/ip'
expect_rejected 'packages/image-policy (RUN --mount source in mcp-host/Dockerfile, context .) is not covered'

begin_case 'a glob COPY source'
apply create glob-fixture/a.json '{}'
apply create glob-fixture/b.json '{}'
apply insert-after mcp-host/Dockerfile "$HOST_COPY_ANCHOR" 'COPY glob-fixture/*.json ./'
apply wf-add-path "$NODE_WF" glob-fixture/a.json
expect_rejected 'glob-fixture/*.json (COPY source in mcp-host/Dockerfile, context .) is not covered; want glob-fixture/** or an ancestor'"'"'s, or each current match (uncovered: glob-fixture/b.json)'

begin_case 'a glob COPY source with each current match listed'
apply create glob-fixture/a.json '{}'
apply create glob-fixture/b.json '{}'
apply insert-after mcp-host/Dockerfile "$HOST_COPY_ANCHOR" 'COPY glob-fixture/*.json ./'
apply wf-add-path "$NODE_WF" glob-fixture/a.json
apply wf-add-path "$NODE_WF" glob-fixture/b.json
expect_passes

begin_case 'the Dockerfile ignore-file candidate dropped'
apply wf-remove-path "$NEXT_WF" control-ui/Dockerfile.dockerignore
expect_rejected 'control-ui/Dockerfile.dockerignore (ignore-file candidate for control-ui/Dockerfile, context .) is not listed'

begin_case 'a new file: dependency'
apply json-add-dependency host-context-controller/package.json @clerum/display-field file:../packages/display-field
expect_rejected 'packages/display-field (file: dependency of host-context-controller) is not covered'

begin_case 'npm ci after a global --prefix option'
apply wf-replace-step "$EGRESS_WF" nginx-egress-proxy-tls 'Install host-context-controller dependencies' '{name: Install host-context-controller dependencies, run: npm --prefix host-context-controller ci}'
apply json-add-dependency host-context-controller/package.json @clerum/display-field file:../packages/display-field
expect_rejected 'packages/display-field (file: dependency of host-context-controller) is not covered'

begin_case 'npm cit'
apply wf-replace-step "$EGRESS_WF" nginx-egress-proxy-tls 'Install host-context-controller dependencies' '{name: Install host-context-controller dependencies, working-directory: host-context-controller, run: npm cit}'
apply json-add-dependency host-context-controller/package.json @clerum/display-field file:../packages/display-field
expect_rejected 'packages/display-field (file: dependency of host-context-controller) is not covered'

begin_case 'an npm command the check cannot read'
apply wf-add-step "$EGRESS_WF" nginx-egress-proxy-tls '{name: Odd install, run: npm --unknown-option value ci}'
expect_rejected "the npm command \"npm --unknown-option value ci\" in step 'Odd install' has the subcommand \"value\", which the check does not know"

begin_case 'npm run and npm test are not installs'
apply wf-add-step "$EGRESS_WF" nginx-egress-proxy-tls '{name: Scripts, working-directory: host-context-controller, run: npm run ci && npm --silent test}'
expect_passes

begin_case 'a file: override'
apply json-add-dependency host-context-controller/package.json @clerum/display-field file:../packages/display-field overrides
expect_rejected 'packages/display-field (file: dependency of host-context-controller) is not covered'

begin_case 'npm workspaces in an installed package'
apply json-set host-context-controller/package.json workspaces '["sub"]'
expect_rejected 'host-context-controller/package.json declares npm workspaces, which the check cannot derive'

begin_case 'a newly sourced file'
apply create scripts/lib/x.sh $'#!/usr/bin/env bash\n'
apply insert-after scripts/tests/test-nginx-egress-proxy-tls.sh '#!/usr/bin/env bash' 'source scripts/lib/x.sh'
expect_rejected 'scripts/lib/x.sh (sourced by scripts/tests/test-nginx-egress-proxy-tls.sh) is not covered'

begin_case 'a new step-named script'
apply create scripts/tests/new-smoke.cjs $'process.exit(0);\n'
apply wf-add-step "$NODE_WF" node-runtime-images '{name: New smoke, run: node scripts/tests/new-smoke.cjs}'
expect_rejected "scripts/tests/new-smoke.cjs (named in the run: of step 'New smoke') is not covered"

begin_case 'a path named in the workflow env'
apply create scripts/tests/new-smoke.cjs $'process.exit(0);\n'
apply wf-set "$NODE_WF" env '{SMOKE: scripts/tests/new-smoke.cjs}'
expect_rejected 'scripts/tests/new-smoke.cjs (named in env.SMOKE of the workflow) is not covered'

begin_case 'a script run through bash -c'
apply create scripts/tests/new-smoke.cjs $'process.exit(0);\n'
apply wf-add-step "$NODE_WF" node-runtime-images "{name: New smoke, run: \"bash -c 'node scripts/tests/new-smoke.cjs'\"}"
expect_rejected "scripts/tests/new-smoke.cjs (named in the run: of step 'New smoke') is not covered"

begin_case 'an existing step-named script dropped'
apply wf-remove-path "$NODE_WF" scripts/tests/http-fixture-image-smoke.cjs
expect_rejected "scripts/tests/http-fixture-image-smoke.cjs (named in the run: of step 'Verify HTTP payloads in the upgraded fixture images') is not covered"

begin_case 'the directory the Next.js image checks mount dropped'
apply wf-remove-path "$NEXT_WF" 'scripts/ci/**'
expect_rejected "scripts/ci (mounted by the run: of step 'Check the React bundled inside next (runtime image)') is not covered; want scripts/ci/**"

begin_case 'a step-named script under the GITHUB_WORKSPACE variable'
apply create scripts/tests/new-smoke.cjs $'process.exit(0);\n'
# shellcheck disable=SC2016 # a literal shell variable, expanded by the check.
apply wf-add-step "$NODE_WF" node-runtime-images '{name: New smoke, run: node "$GITHUB_WORKSPACE/scripts/tests/new-smoke.cjs"}'
expect_rejected "scripts/tests/new-smoke.cjs (named in the run: of step 'New smoke') is not covered"

begin_case 'a step-named script under the github.workspace expression'
apply create scripts/tests/new-smoke.cjs $'process.exit(0);\n'
# shellcheck disable=SC2016 # a literal GitHub expression, not a shell one.
apply wf-add-step "$NODE_WF" node-runtime-images '{name: New smoke, run: "node ${{ github.workspace }}/scripts/tests/new-smoke.cjs"}'
expect_rejected "scripts/tests/new-smoke.cjs (named in the run: of step 'New smoke') is not covered"

begin_case 'the directory the egress test builds dropped'
apply wf-remove-path "$EGRESS_WF" 'nginx-egress-proxy/**'
expect_rejected 'nginx-egress-proxy (built at runtime by scripts/tests/test-nginx-egress-proxy-tls.sh) is not covered; want nginx-egress-proxy/**'

begin_case 'a minimum input that no longer exists'
apply delete scripts/ci/next-bundled-react-advisories.json
expect_rejected 'the minimum input scripts/ci/next-bundled-react-advisories.json (read at runtime by scripts/ci/check-next-bundled-react.mjs) names no repository file'

begin_case 'the whole checkout mounted'
# shellcheck disable=SC2016 # a literal shell variable, expanded by the check.
apply wf-add-step "$NODE_WF" node-runtime-images "{name: Root mount, run: 'docker run --rm -v \"\$GITHUB_WORKSPACE:/w\" alpine true'}"
expect_rejected "the whole repository (mounted by the run: of step 'Root mount') is an input, which no pattern can scope"

begin_case 'a script named after cd into the workspace from a working directory'
apply create scripts/tests/new-smoke.cjs $'process.exit(0);\n'
# shellcheck disable=SC2016 # a literal shell variable, expanded by the check.
apply wf-add-step "$EGRESS_WF" nginx-egress-proxy-tls '{name: Cd smoke, working-directory: host-context-controller, run: cd "$GITHUB_WORKSPACE/scripts/tests" && node new-smoke.cjs}'
expect_rejected "scripts/tests/new-smoke.cjs (named in the run: of step 'Cd smoke') is not covered"

begin_case 'a new directory a docker --mount names'
apply create scripts/newdir/data.txt $'x\n'
apply wf-add-step "$NODE_WF" node-runtime-images '{name: New mount, run: "docker run --rm --mount type=bind,source=./scripts/newdir,target=/x alpine true"}'
expect_rejected "scripts/newdir (mounted by the run: of step 'New mount') is not covered; want scripts/newdir/**"

begin_case 'the context ignore-file candidate dropped'
apply wf-remove-path "$NEXT_WF" .dockerignore
expect_rejected '.dockerignore (ignore-file candidate for control-ui/Dockerfile, context .) is not listed'

begin_case 'the workflow file itself dropped'
apply wf-remove-path "$EGRESS_WF" .github/workflows/side-egress-proxy-tls.yml
expect_rejected '.github/workflows/side-egress-proxy-tls.yml (the workflow file itself) is not covered'

begin_case 'the reusable workflow the notify job calls dropped'
apply wf-remove-path "$NEXT_WF" .github/workflows/notify-push-failure.yml
expect_rejected '.github/workflows/notify-push-failure.yml (the reusable workflow job notify-failure calls) is not covered'

begin_case 'a transitive file: dependency'
apply json-add-dependency packages/image-policy/package.json @clerum/display-field file:../display-field
expect_rejected 'packages/display-field (file: dependency of packages/image-policy) is not covered'

begin_case 'a new local action'
apply create .github/actions/local-x/action.yml $'name: x\nruns: {using: composite, steps: []}\n'
apply wf-add-step "$NODE_WF" node-runtime-images '{name: Local action, uses: ./.github/actions/local-x}'
expect_rejected ".github/actions/local-x (local action used by step 'Local action') is not covered"

begin_case 'a new working directory'
apply create scripts/newdir/data.txt $'x\n'
apply wf-add-step "$NODE_WF" node-runtime-images '{name: In newdir, working-directory: scripts/newdir, run: "true"}'
expect_rejected "scripts/newdir (named in working-directory of step 'In newdir') is not covered"

begin_case 'a script named after cd'
apply create scripts/tests/new-smoke.cjs $'process.exit(0);\n'
apply wf-add-step "$NODE_WF" node-runtime-images '{name: New smoke, run: "cd scripts/tests && node new-smoke.cjs"}'
expect_rejected "scripts/tests/new-smoke.cjs (named in the run: of step 'New smoke') is not covered"

begin_case 'a file sourced through an unknown variable'
# shellcheck disable=SC2016 # a literal shell variable, read by the check.
apply insert-after scripts/tests/test-nginx-egress-proxy-tls.sh '#!/usr/bin/env bash' 'source "$UNKNOWN/x.sh"'
# shellcheck disable=SC2016 # a literal shell variable, read by the check.
expect_rejected 'sources $UNKNOWN/x.sh, which resolves to no repository file'

begin_case 'a matrix expression the check cannot expand'
# shellcheck disable=SC2016 # a literal GitHub expression, not a shell one.
apply wf-add-step "$NODE_WF" node-runtime-images "{name: Odd matrix, run: \"echo \${{ matrix['arch'] }}\"}"
expect_rejected "the run: of step 'Odd matrix' holds a matrix expression the check cannot expand"

begin_case 'a docker build with two contexts'
apply wf-add-step "$NODE_WF" node-runtime-images '{name: Two contexts, run: "docker build -t x mcp-host scripts"}'
expect_rejected "the docker build in step 'Two contexts' has the context arguments [\"mcp-host\", \"scripts\"], want one directory"

begin_case 'npm ci where there is no package.json'
apply wf-add-step "$EGRESS_WF" nginx-egress-proxy-tls '{name: No manifest, working-directory: scripts/tests, run: npm ci}'
expect_rejected "npm installs in scripts/tests (step 'No manifest'), which has no package.json"

begin_case 'the whole build context copied'
apply insert-after mcp-host/Dockerfile "$HOST_COPY_ANCHOR" 'COPY . /tmp/all'
expect_rejected 'the whole repository (COPY source in mcp-host/Dockerfile, context .) is an input, which no pattern can scope'

# Clauses the review fixes added: each case pins one parser branch.
begin_case 'the test run from another ci-public.yml job too'
apply wf-add-step "$CI_PUBLIC" desktop-app-gate '{name: Side workflows again, run: bash scripts/tests/test-ci-side-workflows.sh}'
expect_rejected 'want only ["repo-hygiene"]'

begin_case 'a directory a docker --volume= names'
apply create scripts/newdir/data.txt $'x\n'
apply wf-add-step "$NODE_WF" node-runtime-images '{name: New volume, run: "docker run --rm --volume=./scripts/newdir:/x alpine true"}'
expect_rejected "scripts/newdir (mounted by the run: of step 'New volume') is not covered"

begin_case 'a directory a docker --mount= names'
apply create scripts/newdir/data.txt $'x\n'
apply wf-add-step "$NODE_WF" node-runtime-images '{name: New mount, run: "docker run --rm --mount=type=bind,source=./scripts/newdir,target=/x alpine true"}'
expect_rejected "scripts/newdir (mounted by the run: of step 'New mount') is not covered"

begin_case 'a directory a docker --mount src= names'
apply create scripts/newdir/data.txt $'x\n'
apply wf-add-step "$NODE_WF" node-runtime-images '{name: New mount, run: "docker run --rm --mount type=bind,src=./scripts/newdir,target=/x alpine true"}'
expect_rejected "scripts/newdir (mounted by the run: of step 'New mount') is not covered"

begin_case 'npm -C X ci'
apply wf-replace-step "$EGRESS_WF" nginx-egress-proxy-tls 'Install host-context-controller dependencies' '{name: Install host-context-controller dependencies, run: npm -C host-context-controller ci}'
apply json-add-dependency host-context-controller/package.json @clerum/display-field file:../packages/display-field
expect_rejected 'packages/display-field (file: dependency of host-context-controller) is not covered'

begin_case 'a script run through bash -ec'
apply create scripts/tests/new-smoke.cjs $'process.exit(0);\n'
apply wf-add-step "$NODE_WF" node-runtime-images "{name: New smoke, run: \"bash -ec 'node scripts/tests/new-smoke.cjs'\"}"
expect_rejected "scripts/tests/new-smoke.cjs (named in the run: of step 'New smoke') is not covered"

begin_case 'a script run through bash -euo pipefail -c'
apply create scripts/tests/new-smoke.cjs $'process.exit(0);\n'
apply wf-add-step "$NODE_WF" node-runtime-images "{name: New smoke, run: \"bash -euo pipefail -c 'node scripts/tests/new-smoke.cjs'\"}"
expect_rejected "scripts/tests/new-smoke.cjs (named in the run: of step 'New smoke') is not covered"

begin_case 'a RUN --mount bind mount of the whole context'
apply insert-after mcp-host/Dockerfile "$HOST_COPY_ANCHOR" 'RUN --mount=type=bind,target=/ctx ls /ctx'
expect_rejected 'the whole repository (RUN --mount source in mcp-host/Dockerfile, context .) is an input'

begin_case 'a nested file: override'
apply json-set host-context-controller/package.json overrides '{"some-package": {"@clerum/display-field": "file:../packages/display-field"}}'
expect_rejected 'packages/display-field (file: dependency of host-context-controller) is not covered'

begin_case 'a docker/build-push-action build context'
apply create scripts/newdir/data.txt $'x\n'
# shellcheck disable=SC2016 # literal GitHub expressions, not shell ones.
apply wf-replace-step "$NODE_WF" node-runtime-images 'Build the final runtime image' '{name: Build the final runtime image, uses: docker/build-push-action@v6, with: {file: "${{ matrix.variant.dockerfile }}", context: "${{ matrix.variant.context }}", build-contexts: "extra=scripts/newdir", load: true, tags: runtime-smoke}}'
expect_rejected "scripts/newdir (build context extra=scripts/newdir of step 'Build the final runtime image') is not covered"

begin_case 'docker/build-push-action with no context builds from the root'
# shellcheck disable=SC2016 # a literal GitHub expression, not a shell one.
apply wf-replace-step "$NODE_WF" node-runtime-images 'Build the final runtime image' '{name: Build the final runtime image, uses: docker/build-push-action@v6, with: {file: "${{ matrix.variant.dockerfile }}", load: true, tags: runtime-smoke}}'
expect_rejected 'side-node-image-runtime.yml inputs: server.js (COPY source in hooks/reference-guardrail-hook/Dockerfile, context .) is not covered'

begin_case 'a cd inside a sh -c script leaves the step directory alone'
apply wf-replace-step "$EGRESS_WF" nginx-egress-proxy-tls 'Install host-context-controller dependencies' "{name: Install host-context-controller dependencies, working-directory: host-context-controller, run: \"docker run --rm alpine sh -c 'cd /app && true'\\nnpm ci\"}"
apply json-add-dependency host-context-controller/package.json @clerum/display-field file:../packages/display-field
expect_rejected 'packages/display-field (file: dependency of host-context-controller) is not covered'

begin_case 'a cd inside a bash -c script moves the later commands of that script'
apply create scripts/tests/new-smoke.cjs $'process.exit(0);\n'
apply wf-add-step "$NODE_WF" node-runtime-images "{name: New smoke, run: \"bash -c 'cd scripts/tests && node new-smoke.cjs'\"}"
expect_rejected "scripts/tests/new-smoke.cjs (named in the run: of step 'New smoke') is not covered"

begin_case 'permissions on a side job'
apply wf-set "$EGRESS_WF" jobs.nginx-egress-proxy-tls.permissions '{contents: read}'
expect_passes

begin_case 'a job-level continue-on-error'
apply wf-set "$EGRESS_WF" jobs.nginx-egress-proxy-tls.continue-on-error 'true'
expect_rejected 'job nginx-egress-proxy-tls has ["continue-on-error"], want only keys from'

begin_case 'a job default working directory'
apply wf-set "$EGRESS_WF" jobs.nginx-egress-proxy-tls.defaults '{run: {working-directory: host-context-controller}}'
expect_passes

begin_case 'a job default working directory is an input'
apply create scripts/newdir/data.txt $'x\n'
apply wf-set "$EGRESS_WF" jobs.nginx-egress-proxy-tls.defaults '{run: {working-directory: scripts/newdir}}'
expect_rejected "scripts/newdir (named in working-directory of step 'Run egress proxy TLS contract') is not covered"

begin_case 'a job default shell'
apply wf-set "$EGRESS_WF" jobs.nginx-egress-proxy-tls.defaults '{run: {shell: "bash {0}"}}'
expect_rejected 'want only run.working-directory, the one default the check derives'

begin_case 'npm workspaces in a transitive file: dependency'
apply json-set packages/image-policy/package.json workspaces '["nonexistent/*"]'
expect_passes

begin_case 'a directory a docker -v names under the PWD variable'
apply create scripts/lib/x.sh $'#!/usr/bin/env bash\n'
# shellcheck disable=SC2016 # a literal shell variable, expanded by the check.
apply wf-add-step "$NODE_WF" node-runtime-images '{name: Pwd mount, run: "docker run --rm -v \"$PWD/scripts/lib:/x\" alpine true"}'
expect_rejected "scripts/lib (mounted by the run: of step 'Pwd mount') is not covered; want scripts/lib/**"

begin_case 'a directory a docker -v names under the braced PWD variable'
apply create scripts/lib/x.sh $'#!/usr/bin/env bash\n'
# shellcheck disable=SC2016 # a literal shell variable, expanded by the check.
apply wf-add-step "$NODE_WF" node-runtime-images '{name: Pwd mount, run: "docker run --rm -v \"${PWD}/scripts/lib:/x\" alpine true"}'
expect_rejected "scripts/lib (mounted by the run: of step 'Pwd mount') is not covered; want scripts/lib/**"

begin_case 'a directory a docker -v names under a pwd substitution after cd'
apply create scripts/lib/x.sh $'#!/usr/bin/env bash\n'
# shellcheck disable=SC2016 # a literal command substitution, expanded by the check.
apply wf-add-step "$NODE_WF" node-runtime-images '{name: Pwd mount, run: "cd scripts && docker run --rm -v \"$(pwd)/lib:/x\" alpine true"}'
expect_rejected "scripts/lib (mounted by the run: of step 'Pwd mount') is not covered; want scripts/lib/**"

begin_case 'the whole checkout mounted through the PWD variable'
# shellcheck disable=SC2016 # a literal shell variable, expanded by the check.
apply wf-add-step "$NODE_WF" node-runtime-images '{name: Root pwd mount, run: "docker run --rm -v \"$PWD:/w\" alpine true"}'
expect_rejected "the whole repository (mounted by the run: of step 'Root pwd mount') is an input, which no pattern can scope"

begin_case 'the PWD variable in a working directory names that directory'
# shellcheck disable=SC2016 # a literal shell variable, expanded by the check.
apply wf-add-step "$EGRESS_WF" nginx-egress-proxy-tls '{name: Hcc pwd mount, working-directory: host-context-controller, run: "docker run --rm -v \"$PWD:/w\" alpine true"}'
expect_passes

if [ "$CASES_FAILED" -ne 0 ]; then
  echo "FAIL - $CASES_FAILED mutation case(s) did not behave" >&2
  exit 1
fi
