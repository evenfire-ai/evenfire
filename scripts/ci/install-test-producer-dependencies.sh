#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
producers="$(node "${ROOT_DIR}/scripts/ci/discover-test-producers.mjs" "${1:-}")"

if [[ -z "${producers}" ]]; then
  exit 0
fi

if [[ "${CI_TEST_PRODUCER_INSTALL_DRY_RUN:-0}" == '1' ]]; then
  printf '%s\n' "${producers}"
  exit 0
fi

while IFS= read -r producer; do
  echo "Installing producer-backed test dependencies: ${producer}"
  npm --prefix "${ROOT_DIR}/${producer}" ci
done <<< "${producers}"
