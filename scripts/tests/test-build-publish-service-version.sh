#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RESOLVER="$ROOT/scripts/ci/resolve-package-version.cjs"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf -- "$WORK_DIR"' EXIT

workflow_block="$(sed -n '/id: buildargs/,/^[[:space:]]*id: build$/p' \
  "$ROOT/.github/workflows/build-publish.yml")"
if ! grep -Fq 'node scripts/ci/resolve-package-version.cjs "$MATRIX_PATH/package.json" "$GITHUB_SHA"' \
  <<< "$workflow_block"; then
  echo 'build-publish does not use the checked package-file version resolver' >&2
  exit 1
fi
grep -Fq 'service_version=unknown' <<< "$workflow_block"
grep -Fq 'echo "service-version=$service_version" >> "$GITHUB_OUTPUT"' \
  <<< "$workflow_block"

resolver_line="$(grep -nF 'node scripts/ci/resolve-package-version.cjs' <<< "$workflow_block" | cut -d: -f1)"
output_line="$(grep -nF '>> "$GITHUB_OUTPUT"' <<< "$workflow_block" | head -n1 | cut -d: -f1)"
[[ -n "$resolver_line" && -n "$output_line" && "$resolver_line" -lt "$output_line" ]]

fixture_root="$WORK_DIR/service fixture"
mkdir -p "$fixture_root/mcp-host"
revision=abcdef0123456789abcdef0123456789abcdef01

# A canonical version gets the first 7 hex characters of the revision.
printf '{"name":"mcp-host","version":"0.1.9"}\n' > "$fixture_root/mcp-host/package.json"
actual="$(cd "$fixture_root" && node "$RESOLVER" 'mcp-host/package.json' "$revision")"
[[ "$actual" == '0.1.9+abcdef0' ]]

# A prerelease keeps its suffix; the build metadata follows it.
printf '{"name":"mcp-host","version":"1.0.37-beta.0"}\n' > "$fixture_root/mcp-host/package.json"
actual="$(cd "$fixture_root" && node "$RESOLVER" 'mcp-host/package.json' "$revision")"
[[ "$actual" == '1.0.37-beta.0+abcdef0' ]]

# A dirty tree marker is kept; a bare 7-character revision is accepted.
printf '{"name":"mcp-host","version":"0.1.9"}\n' > "$fixture_root/mcp-host/package.json"
actual="$(cd "$fixture_root" && node "$RESOLVER" 'mcp-host/package.json' "${revision}.dirty")"
[[ "$actual" == '0.1.9+abcdef0.dirty' ]]
actual="$(cd "$fixture_root" && node "$RESOLVER" 'mcp-host/package.json' abcdef0)"
[[ "$actual" == '0.1.9+abcdef0' ]]

# A missing revision fails with its own message and prints nothing.
missing_out="$(cd "$fixture_root" && node "$RESOLVER" 'mcp-host/package.json' 2>&1 >/dev/null)" && {
  echo 'resolver accepted a missing revision' >&2
  exit 1
}
grep -Fq 'revision is required' <<< "$missing_out"

# Malformed revisions fail.
for bad_revision in abc123 ABCDEF0123 'abcdef0.dirt' 'zzzzzzz' 'abcdef0;ls' ''; do
  if (cd "$fixture_root" && node "$RESOLVER" 'mcp-host/package.json' "$bad_revision" >/dev/null 2>&1); then
    echo "resolver accepted malformed revision: $bad_revision" >&2
    exit 1
  fi
done

# A version that already has build metadata fails.
printf '{"name":"mcp-host","version":"1.2.3-beta.1+build.5"}\n' \
  > "$fixture_root/mcp-host/package.json"
if (cd "$fixture_root" && node "$RESOLVER" 'mcp-host/package.json' "$revision" >/dev/null 2>&1); then
  echo 'resolver accepted a version that already has build metadata' >&2
  exit 1
fi

repo_version="$(node "$RESOLVER" control-api/package.json "$revision")"
expected_version="$(node -p "require('$ROOT/control-api/package.json').version")+abcdef0"
[[ "$repo_version" == "$expected_version" ]]

output_file="$WORK_DIR/github-output"

run_version_output() {
  local package_path=$1
  local service_version=unknown

  if [ -f "$fixture_root/$package_path" ]; then
    if ! service_version="$(cd "$fixture_root" && node "$RESOLVER" "$package_path" "$revision" 2>/dev/null)"; then
      return 1
    fi
  fi

  printf 'service-version=%s\n' "$service_version" >> "$output_file"
}

expect_invalid_package_to_fail_without_output() {
  local input=$1
  printf 'prior=preserved\n' > "$output_file"

  if run_version_output "$input"; then
    echo "workflow accepted invalid package input: $input" >&2
    return 1
  fi
  [[ "$(cat "$output_file")" == 'prior=preserved' ]]
}

printf '{"name":"missing-version"}\n' > "$fixture_root/mcp-host/package.json"
expect_invalid_package_to_fail_without_output mcp-host/package.json

printf '{"name":"empty-version","version":"  "}\n' > "$fixture_root/mcp-host/package.json"
expect_invalid_package_to_fail_without_output mcp-host/package.json

printf '{"name":"invalid-version","version":"1.2"}\n' > "$fixture_root/mcp-host/package.json"
expect_invalid_package_to_fail_without_output mcp-host/package.json

printf '{not-json}\n' > "$fixture_root/mcp-host/package.json"
expect_invalid_package_to_fail_without_output mcp-host/package.json

printf '{"name":"unreadable","version":"1.2.3"}\n' \
  > "$fixture_root/mcp-host/package.json"
chmod 000 "$fixture_root/mcp-host/package.json"
expect_invalid_package_to_fail_without_output mcp-host/package.json
chmod 600 "$fixture_root/mcp-host/package.json"

mkdir -p "$fixture_root/mcp-host/not-a-file"
if (cd "$fixture_root" && node "$RESOLVER" mcp-host/not-a-file >/dev/null 2>&1); then
  echo 'resolver accepted a non-file package path' >&2
  exit 1
fi

printf 'prior=preserved\n' > "$output_file"
grep -Fq 'path: nginx-egress-proxy' "$ROOT/.github/workflows/build-publish.yml"
[[ ! -f "$ROOT/nginx-egress-proxy/package.json" ]]
service_version=unknown
if [ -f "$ROOT/nginx-egress-proxy/package.json" ]; then
  service_version="$(node "$RESOLVER" nginx-egress-proxy/package.json "$revision")"
fi
printf 'service-version=%s\n' "$service_version" >> "$output_file"
grep -Fxq 'prior=preserved' "$output_file"
grep -Fxq 'service-version=unknown' "$output_file"

# The minikube build uses the same resolver with the build commit, and no
# longer reads package.json's version on its own.
build_images="$ROOT/scripts/minikube/build-images.sh"
grep -Fq 'scripts/ci/resolve-package-version.cjs" "${package_dir}/package.json" "$version_revision"' \
  "$build_images"
grep -Fq 'version_revision="${version_revision}.dirty"' "$build_images"
if grep -Fq 'p.version' "$build_images"; then
  echo 'build-images.sh still reads package.json version inline' >&2
  exit 1
fi

echo 'build-publish service-version checks passed'
