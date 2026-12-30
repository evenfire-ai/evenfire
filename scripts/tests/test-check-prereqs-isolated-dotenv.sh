#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
repo="$tmp/repo"
bin="$tmp/bin"
mkdir -p "$repo/scripts/e2e" "$bin"
cp "$root/scripts/check-prereqs.sh" "$root/scripts/check-node-version.cjs" "$repo/scripts/"
cp "$root/scripts/e2e/load-dotenv.sh" "$root/scripts/e2e/admin-credentials.sh" "$repo/scripts/e2e/"
cp "$root/.nvmrc" "$repo/.nvmrc"
git init -q "$repo"

# These values exist only in this disposable fixture. The process-only mode
# must not use the fixture file even though it contains a valid password.
printf '%s\n' 'ADMIN_PASSWORD=fixture-file-password' > "$repo/.env"

cat > "$bin/kubectl" <<'STUB'
#!/bin/bash
printf '{"clientVersion":{"gitVersion":"v1.35.1"}}\n'
STUB
cat > "$bin/minikube" <<'STUB'
#!/bin/bash
printf 'v1.38.1\n'
STUB
cat > "$bin/ruby" <<'STUB'
#!/bin/bash
printf 'ruby 3.3.0\n'
STUB
cat > "$bin/docker" <<'STUB'
#!/bin/bash
case "$*" in
  *MemTotal*) printf '18039439360\n' ;;
  *NCPU*) printf '8\n' ;;
esac
STUB
cat > "$bin/crane" <<'STUB'
#!/bin/bash
printf 'v0.20.2\n'
STUB
chmod +x "$bin/kubectl" "$bin/minikube" "$bin/ruby" "$bin/docker" "$bin/crane"

run_check() {
  env -i HOME="$HOME" PATH="$bin:$PATH" "$@" bash "$repo/scripts/check-prereqs.sh" > "$tmp/output" 2>&1
}

if run_check E2E_DISABLE_CANONICAL_DOTENV=true ADMIN_PASSWORD=fixture-process-password &&
   grep -Fq 'isolated test environment' "$tmp/output" &&
   ! grep -Fq '.env     present' "$tmp/output"; then
  printf 'PASS: isolated prereqs use the process credential without loading .env\n'
else
  cat "$tmp/output" >&2
  printf 'FAIL: isolated prereqs did not use only the process environment\n' >&2
  exit 1
fi

for alias in E2E_ADMIN_PASSWORD TEST_ADMIN_PASSWORD ADMIN_PASS; do
  if run_check E2E_DISABLE_CANONICAL_DOTENV=true "$alias=fixture-process-password" &&
     grep -Fq 'isolated test environment' "$tmp/output"; then
    printf 'PASS: isolated prereqs accept %s\n' "$alias"
  else
    cat "$tmp/output" >&2
    printf 'FAIL: isolated prereqs rejected %s\n' "$alias" >&2
    exit 1
  fi
done

if run_check E2E_DISABLE_CANONICAL_DOTENV=true; then
  printf 'FAIL: isolated prereqs accepted a missing process credential\n' >&2
  exit 1
else
  printf 'PASS: isolated prereqs reject a missing process credential\n'
fi

if run_check && grep -Fq '.env     ADMIN_PASSWORD set' "$tmp/output"; then
  printf 'PASS: default prereqs still use the canonical .env\n'
else
  cat "$tmp/output" >&2
  printf 'FAIL: default prereqs did not use the canonical .env\n' >&2
  exit 1
fi

# Published images carry the label that the release floor check reads with
# crane; images built here are read with docker. The host may have a real crane,
# so the runs without one get a PATH that holds only links to the other tools.
no_crane="$tmp/no-crane"
mkdir -p "$no_crane"
for tool in awk bash cat dirname docker env git grep head jq kubectl make minikube node \
  python3 ruby sed sort tail tr uname; do
  path="$(PATH="$bin:$PATH" command -v "$tool")"
  ln -s "$path" "$no_crane/$tool"
done
run_without_crane() { run_check PATH="$no_crane" "$@"; }

if run_check IMAGE_SOURCE=ghcr && grep -Fq 'crane    v0.20.2' "$tmp/output"; then
  printf 'PASS: prereqs find crane\n'
else
  cat "$tmp/output" >&2
  printf 'FAIL: prereqs do not report an installed crane\n' >&2
  exit 1
fi

# No IMAGE_SOURCE means ghcr, as in the Makefile.
for mode in '' IMAGE_SOURCE=ghcr; do
  if run_without_crane ${mode:+"$mode"}; then
    cat "$tmp/output" >&2
    printf 'FAIL: prereqs accepted published images without crane (%s)\n' "${mode:-default}" >&2
    exit 1
  fi
  if ! grep -Fq 'crane    not found' "$tmp/output" ||
     ! grep -Fq '1 required prerequisite(s) missing' "$tmp/output"; then
    cat "$tmp/output" >&2
    printf 'FAIL: crane is not the one thing reported missing (%s)\n' "${mode:-default}" >&2
    exit 1
  fi
done
printf 'PASS: prereqs require crane for published images\n'

if run_without_crane IMAGE_SOURCE=local && ! grep -Fq 'crane    not found' "$tmp/output"; then
  printf 'PASS: prereqs do not require crane for local builds\n'
else
  cat "$tmp/output" >&2
  printf 'FAIL: prereqs require crane for local builds\n' >&2
  exit 1
fi

# setup-local reaches the check through two nested makes.
for target in minikube-setup:ghcr minikube-setup-local:local; do
  recipe="$(make -n -C "$root" "${target%%:*}" 2>/dev/null)"
  if [[ "$recipe" != *"IMAGE_SOURCE=\"${target##*:}\" bash scripts/check-prereqs.sh"* ]]; then
    printf 'FAIL: make %s does not tell prereqs where the images come from\n' "${target%%:*}" >&2
    exit 1
  fi
done
printf 'PASS: make tells prereqs where the images come from\n'
