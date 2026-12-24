#!/usr/bin/env bash
# Lint: every mcp-host builder stage either skips install scripts or can
# compile them without a download, and no stage that copies a builder's
# node_modules installs a toolchain.
#
# Why: better-sqlite3's install script downloads a prebuilt binary from
# GitHub, and that download fails now and then. A builder stage whose
# node_modules no later stage copies only compiles TypeScript, so it runs
# `npm ci --ignore-scripts` and makes no download that could fail the build.
# A builder stage whose node_modules a later stage copies needs the native
# binary, so before its `npm ci` it installs python3, make and g++ (or
# build-essential or build-base) and sets npm_package_config_node_gyp_nodedir,
# so that node-gyp's compile fallback uses the image's Node headers instead of
# downloading them from nodejs.org. Dropping either property keeps CI green
# until the next failed download.
#
# A stage that copies a builder's node_modules must not install python3,
# make, g++, gcc, build-essential or build-base with apk or apt: the toolchain
# belongs in the builder. A toolchain that comes with the stage's base image,
# or that the stage inherits with `FROM <builder>`, isn't seen.
#
# The builder rules check only stages before the final one. The final stage's
# `npm ci` installs the runtime dependencies for its own libc and is not
# covered here.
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
checked=0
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
          if (tok[i] ~ /^(python3|make|g\+\+|gcc|build-essential|build-base)$/ && index(" " tools[stage] " ", " " tok[i] " ") == 0)
            tools[stage] = (tools[stage] == "" ? tok[i] : tools[stage] " " tok[i])
        }
      }
    }

    # build-essential (Debian) and build-base (Alpine) both bring make and g++.
    function toolchain_missing(   meta, out) {
      meta = ("build-essential" in installed) || ("build-base" in installed)
      out = ""
      if (!("python3" in installed)) out = "python3"
      if (!("make" in installed) && !meta) out = (out == "" ? "make" : out " make")
      if (!("g++" in installed) && !meta) out = (out == "" ? "g++" : out " g++")
      return out
    }

    # 1 when `cmd` passes --ignore-scripts in a form that turns it on, 0 when
    # it does not, 2 when the value comes from a variable. npm 11 turns it off
    # only for the value `false` (`=false` or ` false`, quoted or not) and for
    # --no-ignore-scripts. Any other value counts as on: `=1`, `=yes`, `=TRUE`,
    # even `=0`. A longer option such as --ignore-scripts-x is not the flag.
    function skips_scripts(cmd) {
      if (cmd ~ ignore_var) return 2
      if (cmd ~ ignore_off) return 0
      return cmd ~ ignore_on
    }

    function instruction(cmd, at,   kw, from) {
      kw = cmd
      sub(/^[ \t]+/, "", kw)
      sub(/[ \t].*$/, "", kw)
      kw = toupper(kw)
      if (kw == "FROM") {
        stage++
        label[stage] = stage
        from_line[stage] = at
        if (match(cmd, /[ \t][Aa][Ss][ \t]+[^ \t]+/)) {
          label[stage] = tolower(substr(cmd, RSTART, RLENGTH))
          sub(/^[ \t]+as[ \t]+/, "", label[stage])
        }
        delete installed
        nodedir = 0
        return
      }
      if (kw == "ENV" && cmd ~ nodedir_env) nodedir = 1
      if (kw == "COPY" && match(cmd, /--from=[^ \t]+/) && cmd ~ /node_modules/) {
        shipped[tolower(substr(cmd, RSTART + 7, RLENGTH - 7))] = 1
        receives[stage] = 1
      }
      if (kw != "RUN") return
      collect(cmd)
      if (cmd !~ /(^|[ \t;&|(])npm[ \t]+ci([ \t;&|)]|$)/) return
      ci++
      ci_stage[ci] = stage
      ci_line[ci] = at
      ci_ignore[ci] = skips_scripts(cmd)
      ci_tools[ci] = toolchain_missing()
      ci_nodedir[ci] = nodedir || (cmd ~ nodedir_inline)
    }

    BEGIN {
      stage = -1; ci = 0; buf = ""
      # The headers setting counts only with a value: an empty one, quoted or
      # not, leaves node-gyp downloading the headers.
      q = sprintf("%c", 39)
      value = "(\"[^\"]|" q "[^" q "]|[^ \t\"" q "])"
      nodedir_env = "npm_package_config_node_gyp_nodedir(=|[ \t]+)" value
      nodedir_inline = "npm_package_config_node_gyp_nodedir=" value
      quote = "[\"" q "]?"
      ignore_off = "--ignore-scripts" quote "(=|[ \t]+)" quote "false" quote "([ \t;&|)]|$)"
      ignore_on = "--ignore-scripts([=\"" q " \t;&|)]|$)"
      ignore_var = "--ignore-scripts" quote "(=|[ \t]+)" quote "[$]"
    }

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
      checked = 0
      for (i = 1; i <= ci; i++) {
        s = ci_stage[i]
        if (s == stage) continue
        checked++
        where = sprintf("%s:%d: stage %s", file, ci_line[i], label[s])
        if (ci_ignore[i] == 2) {
          printf "%s sets --ignore-scripts from a variable, so this check cannot tell whether install scripts run; write the value\n", where
          continue
        }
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
      for (s = 0; s <= stage; s++) {
        if (!(s in receives) || tools[s] == "") continue
        printf "%s:%d: stage %s copies node_modules from another stage and also installs %s; install the toolchain only in the builder that compiles them\n", file, from_line[s], label[s], tools[s]
      }
      printf "#checked %d\n", checked
    }
  ' "$dockerfile")"
  while IFS= read -r v; do
    case "$v" in
      '#checked '*) checked=$((checked + ${v#\#checked })) ;;
      '') ;;
      *) report "$v" ;;
    esac
  done <<<"$output"
done

# A check that reads no builder proves nothing, so it fails: a renamed
# Dockerfile, an empty glob or an unrecognised install command would otherwise
# print PASS.
if [ "$checked" -eq 0 ]; then
  report "checked no builder stage that runs npm ci (files: ${#dockerfiles[@]})"
fi

if [ "$violations" -ne 0 ]; then
  echo "FAIL: $violations violation(s) in the mcp-host native module installs." >&2
  exit 1
fi
echo "PASS: $checked builder stage(s) checked; each skips install scripts or can compile them without a download, and no stage that copies a builder's node_modules installs a toolchain."
