#!/usr/bin/env bash
# Lint: every mcp-host builder stage either skips install scripts or can
# compile them without a download.
#
# Why: better-sqlite3's install script downloads a prebuilt binary from
# GitHub, and that download fails now and then. A builder stage whose
# node_modules no later stage copies only compiles TypeScript, so it runs
# `npm ci --ignore-scripts` and makes no download that could fail the build.
# A builder stage whose node_modules a later stage copies needs the native
# binary, so before its `npm ci` it installs python3, make and g++ (or
# build-essential) and sets npm_package_config_node_gyp_nodedir, so that
# node-gyp's compile fallback uses the image's Node headers instead of
# downloading them from nodejs.org. Dropping either property keeps CI green
# until the next failed download.
#
# Only stages before the final one are checked. The final stage's `npm ci`
# installs the runtime dependencies for its own libc and is not covered here.
#
# Usage: check-dockerfile-native-install.sh [DOCKERFILE...]
# With no arguments it checks mcp-host/Dockerfile*.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

dockerfiles=("$@")
if [ "${#dockerfiles[@]}" -eq 0 ]; then
  while IFS= read -r f; do dockerfiles+=("$f"); done < <(find mcp-host -maxdepth 1 -type f -name 'Dockerfile*' | sort)
fi

violations=0
report() {
  echo "VIOLATION: $1" >&2
  violations=$((violations + 1))
}

for dockerfile in ${dockerfiles[@]+"${dockerfiles[@]}"}; do
  output="$(awk -v file="$dockerfile" '
    # Packages each install command of `cmd` names, added to installed[].
    function collect(cmd,   rest, list, cut, n, tok, i) {
      rest = cmd
      while (1) {
        if (!match(rest, /apt(-get)?[ \t]+(-[^ \t]+[ \t]+)*install/) && !match(rest, /apk[ \t]+add/)) break
        list = substr(rest, RSTART + RLENGTH)
        rest = list
        cut = match(list, /(&&|\|\||[;|])/)
        if (cut > 0) list = substr(list, 1, cut - 1)
        n = split(list, tok, /[ \t]+/)
        for (i = 1; i <= n; i++) {
          if (tok[i] == "" || substr(tok[i], 1, 1) == "-") continue
          sub(/=.*$/, "", tok[i])
          installed[tok[i]] = 1
        }
      }
    }

    function toolchain_missing(   out) {
      out = ""
      if (!("python3" in installed)) out = "python3"
      if (!("make" in installed) && !("build-essential" in installed)) out = (out == "" ? "make" : out " make")
      if (!("g++" in installed) && !("build-essential" in installed)) out = (out == "" ? "g++" : out " g++")
      return out
    }

    function instruction(cmd, at,   kw, from) {
      kw = cmd
      sub(/^[ \t]+/, "", kw)
      sub(/[ \t].*$/, "", kw)
      kw = toupper(kw)
      if (kw == "FROM") {
        stage++
        label[stage] = stage
        if (match(cmd, /[ \t][Aa][Ss][ \t]+[^ \t]+/)) {
          label[stage] = tolower(substr(cmd, RSTART, RLENGTH))
          sub(/^[ \t]+as[ \t]+/, "", label[stage])
        }
        delete installed
        nodedir = 0
        return
      }
      if (kw == "ENV" && cmd ~ /npm_package_config_node_gyp_nodedir[= \t]/) nodedir = 1
      if (kw == "COPY" && match(cmd, /--from=[^ \t]+/) && cmd ~ /node_modules/) {
        shipped[tolower(substr(cmd, RSTART + 7, RLENGTH - 7))] = 1
      }
      if (kw != "RUN") return
      collect(cmd)
      if (cmd !~ /(^|[ \t;&|(])npm[ \t]+ci([ \t;&|)]|$)/) return
      ci++
      ci_stage[ci] = stage
      ci_line[ci] = at
      ci_ignore[ci] = (cmd ~ /--ignore-scripts/)
      ci_tools[ci] = toolchain_missing()
      ci_nodedir[ci] = nodedir || (cmd ~ /npm_package_config_node_gyp_nodedir=/)
    }

    BEGIN { stage = -1; ci = 0; buf = "" }

    {
      line = $0
      sub(/\r$/, "", line)
      stripped = line
      gsub(/^[ \t]+|[ \t]+$/, "", stripped)
      if (stripped == "" || substr(stripped, 1, 1) == "#") next
      if (buf == "") start = NR
      buf = buf " " line
      if (line ~ /\\[ \t]*$/) {
        sub(/\\[ \t]*$/, " ", buf)
        next
      }
      instruction(buf, start)
      buf = ""
    }

    END {
      if (buf != "") instruction(buf, start)
      for (i = 1; i <= ci; i++) {
        s = ci_stage[i]
        if (s == stage) continue
        where = sprintf("%s:%d: stage %s", file, ci_line[i], label[s])
        if ((label[s] in shipped) || ((s "") in shipped)) {
          if (ci_ignore[i]) {
            printf "%s ships its node_modules but runs npm ci with --ignore-scripts, so its native modules are never built\n", where
            continue
          }
          if (ci_tools[i] != "") printf "%s ships its node_modules but installs no %s before npm ci, so better-sqlite3 cannot compile when its prebuilt download fails\n", where, ci_tools[i]
          if (!ci_nodedir[i]) printf "%s ships its node_modules but sets no npm_package_config_node_gyp_nodedir before npm ci, so the compile fallback downloads the Node headers\n", where
        } else if (!ci_ignore[i]) {
          printf "%s runs npm ci with install scripts, but no later stage copies its node_modules; add --ignore-scripts so a failed prebuilt download cannot fail the build\n", where
        }
      }
    }
  ' "$dockerfile")"
  if [ -n "$output" ]; then
    while IFS= read -r v; do report "$v"; done <<<"$output"
  fi
done

if [ "$violations" -ne 0 ]; then
  echo "FAIL: $violations violation(s): a failed prebuilt download can fail an mcp-host image build." >&2
  exit 1
fi
echo "PASS: every mcp-host builder stage skips install scripts or can compile them without a download."
