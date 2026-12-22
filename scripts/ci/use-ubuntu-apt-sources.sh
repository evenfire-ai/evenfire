#!/usr/bin/env bash
# Playwright runs apt-get under sudo, so options passed to Desktop's earlier
# libsecret install do not reach it. Scope APT to Ubuntu for this disposable job.
set -euo pipefail

if [[ "${RUNNER_ENVIRONMENT:-}" != github-hosted ]]; then
  echo '::error::Ubuntu source selection requires a GitHub-hosted runner.' >&2
  exit 1
fi

sources=/etc/apt/sources.list.d/ubuntu.sources
if [[ ! -s "$sources" ]]; then
  echo "::error::Missing Ubuntu package sources at $sources" >&2
  exit 1
fi

sudo tee /etc/apt/apt.conf.d/99-evenfire-ubuntu-only >/dev/null <<APT
Dir::Etc::sourcelist "$sources";
Dir::Etc::sourceparts "-";
APT::Update::Error-Mode "any";
APT::Get::List-Cleanup "false";
APT
