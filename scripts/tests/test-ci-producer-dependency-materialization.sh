#!/usr/bin/env bash
# Usage: test-ci-producer-dependency-materialization.sh [workflow.yml]
# With a path, the workflow checks read that file instead of ci-public.yml.
set -euo pipefail

if [ "$#" -gt 1 ]; then
  echo "usage: $0 [workflow.yml]" >&2
  exit 2
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
INSTALLER="${ROOT_DIR}/scripts/ci/install-test-producer-dependencies.sh"
WORKFLOW="${1:-${ROOT_DIR}/.github/workflows/ci-public.yml}"
SCHEDULER_WORKFLOW="${ROOT_DIR}/.github/workflows/desktop-scheduler-stall.yml"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# Requires the installer's exact run line inside one job, tracked by the
# 2-space job ids. A file-wide grep is also satisfied by another job that
# installs the same service.
require_job_installs() {
  local job="$1"
  local service="$2"
  local message="$3"
  local workflow="${4:-${WORKFLOW}}"
  awk -v job="${job}" \
    -v want="        run: bash scripts/ci/install-test-producer-dependencies.sh ${service}" '
    /^  [a-z0-9-]+:$/ { current = substr($0, 3, length($0) - 3); next }
    current == job && $0 == want { found = 1 }
    END { exit(found ? 0 : 1) }
  ' "${workflow}" || fail "${message}"
}

assert_packages() {
  local service="$1"
  shift
  local actual
  local expected
  actual="$(CI_TEST_PRODUCER_INSTALL_DRY_RUN=1 bash "${INSTALLER}" "${service}")"
  expected="$(printf '%s\n' "$@")"
  [[ "${actual}" == "${expected}" ]] || {
    printf 'FAIL: %s producer dependencies\nexpected:\n%s\nactual:\n%s\n' \
      "${service}" "${expected}" "${actual}" >&2
    exit 1
  }
}

[[ -f "${INSTALLER}" ]] || fail 'CI lacks the producer dependency installer'
[[ -f "${WORKFLOW}" ]] || fail "workflow not found: ${WORKFLOW}"
[[ -f "${SCHEDULER_WORKFLOW}" ]] || fail "workflow not found: ${SCHEDULER_WORKFLOW}"

node "${ROOT_DIR}/scripts/tests/run-node-test-files.mjs" \
  "${ROOT_DIR}/scripts/ci/discover-test-producers.test.mjs"

grep -Fq \
  'bash scripts/ci/install-test-producer-dependencies.sh "${{ matrix.service }}"' \
  "${WORKFLOW}" || fail 'ordinary service CI does not install discovered producer dependencies'
require_job_installs control-api-migration control-api \
  'real PostgreSQL CI (control-api-migration) does not install discovered producer dependencies'
require_job_installs desktop-app-shards desktop-app \
  'desktop-app-shards does not install discovered producer dependencies for desktop-app'
require_job_installs stall-shards desktop-app \
  'desktop scheduler-stall shards do not install discovered producer dependencies for desktop-app' \
  "${SCHEDULER_WORKFLOW}"
require_job_installs mcp-host-shards mcp-host \
  'mcp-host-shards does not install discovered producer dependencies for mcp-host'
require_job_installs control-api-shards control-api \
  'control-api-shards does not install discovered producer dependencies for control-api'

assert_packages rpc-proxy control-api
assert_packages workflow-recipes control-api rpc-proxy gfs-controller
assert_packages external-rest-api control-api profile-ui
assert_packages mcp-host channel-reader control-api rpc-proxy
assert_packages control-api channel-reader external-rest-api profile-ui rpc-proxy workflow-recipes gfs-controller workspace-files-controller
assert_packages host-context-controller gfs-controller
assert_packages workflow-approval-request-reader channel-reader control-api
assert_packages channel-reader
assert_packages packages/action-context-contracts
assert_packages control-ui control-api
assert_packages desktop-app control-api external-rest-api gfs-controller

node --input-type=module - "${ROOT_DIR}" <<'NODE'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const { discoverTestProducers } = await import(
  pathToFileURL(join(process.argv[2], 'scripts/ci/discover-test-producers.mjs'))
)
const fixture = mkdtempSync(join(tmpdir(), 'ci-producer-import.'))
try {
  const service = join(fixture, 'external-rest-api')
  mkdirSync(join(service, 'test'), { recursive: true })
  writeFileSync(join(service, 'package.json'), '{}\n')
  writeFileSync(join(service, 'test', 'source.test.ts'),
    "import '../../control-api/src/routes/external/gfsWatch.routes.js'\n")
  assert.deepEqual(discoverTestProducers(fixture, 'external-rest-api'), ['control-api'])
} finally {
  rmSync(fixture, { recursive: true, force: true })
}
NODE

echo 'PASS: CI materializes producer dependencies derived from producer-backed tests'
