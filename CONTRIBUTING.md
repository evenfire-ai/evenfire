# Contributing to evenfire

Thanks for your interest! evenfire is **open source** under the
[Mozilla Public License 2.0](LICENSE) (MPL-2.0). Contributions are accepted
under the same license. There is no Contributor License Agreement to sign.
See [CLA.md](CLA.md).

## Set up

- **Node.js 24.22.3 or a later Node 24 patch.** `.nvmrc` pins `24.22.3`, most services declare
  `"node": ">=24.22.3"`, `desktop-app` declares `^24.22.3`, and CI reads `.nvmrc`.
- Install dependencies across the repo:

  ```bash
  make install-all
  ```

  This runs `npm install` at the root, then in each directory listed in
  `SERVICES` in the Makefile, in parallel, then in `tests/e2e`. Directories not
  in that list, such as `control-ui`, `gfs-controller` and
  `workspace-files-controller`, need their own `npm install`. The root install's `postinstall` sets
  `git config core.hooksPath .githooks`, so the git hooks below are active from
  then on. `make install-git-hooks` does the same on its own.

## Dev loop (per service)

Each service is a standalone Node/TypeScript package:

```bash
cd <service>            # e.g. mcp-host, channel-reader, control-api
npm install
npm run build
npm test
npx tsc --noEmit
```

`control-api`, `workflow-recipes` and `packages/workflow-sdk` link
`packages/workflow-runtime-core`; run `npm ci && npm run build` there first or
their build fails with "Cannot find module '@clerum/workflow-runtime-core'".

From the repo root:

| Command                | What it does                                                                                                                        |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `make test-unit-all`   | Checks the local service list against the CI matrix and sharded test jobs, then runs `npm test` in each service in `TEST_SERVICES`. |
| `npm run format`       | Runs Prettier with `--write` over the projects and root files listed in `scripts/prettier/paths.mjs`.                               |
| `npm run format:check` | Same, with `--check`. Use it to see what the pre-commit hook would change.                                                          |
| `npm run style-rules`  | Runs the repo's style rules (see [scripts/style-rules](scripts/style-rules/README.md)). CI runs them on PRs, except into `main`.    |

To run `mcp-host` on its own without Kubernetes, see
[Single-service dev mode](docs/get-started/dev-mode.md). Dev mode is for
iterating on one service; it is not full platform security.

## Tests are required

PRs must include tests for new behavior and keep `npm test` + `npx tsc --noEmit`
green for every changed service. PRs without tests may be closed.

## Git hooks

`core.hooksPath` is `.githooks`:

- **pre-commit** runs `npm run format:staged`, then `npm run style-rules:staged`.
  - `format:staged` runs Prettier on your staged files that fall inside the
    Prettier targets in `scripts/prettier/paths.mjs`.
  - `style-rules:staged` checks staged files against the style rules. One of
    them, `no-text-decision`, covers every service: do not decide by the wording
    of an error, use its `status` or `code`. `control-ui` allows no case at all;
    the other services are checked for new ones. When there is no alternative, add a
    [per-line exception](scripts/style-rules/README.md#exceptions) with a reason.
- **commit-msg** runs commitlint with `@commitlint/config-conventional`
  (`commitlint.config.cjs`). Commit messages must follow
  [Conventional Commits](https://www.conventionalcommits.org/), for example
  `fix(mcp-host): ...` or `docs: ...`. Body line length is not limited.

Every refusal names the file and the fix. If you need to bypass the hook to
get unstuck, say so in the PR rather than leaving it silent.

### Do not change service versions in a feature PR

The hook does not touch `package.json` versions. Each service's `version`
(its service counter) is raised once per release by
`scripts/release/prepare-release.mjs`, not by feature commits, and
`external-rest-api/src/releaseManifest.ts` is regenerated there too. The
required version check on pull requests into `dev` fails with
`<service>/package.json version changed … outside a release preparation` if
your branch changes a service counter, and also if a counter goes down. To fix
it, reset the version rather than bumping it:

```bash
(cd <service> && npm version --no-git-tag-version <version on dev>)
```

For `external-rest-api` and `rpc-proxy`, also restore
`external-rest-api/src/releaseManifest.ts` with `git checkout <dev sha> -- external-rest-api/src/releaseManifest.ts`.
See [Releases and upgrades](docs/deploy/releases-and-upgrades.md).

## Branches and pull requests

- Name branches with a conventional prefix: `feat/`, `fix/`, `hotfix/`,
  `chore/`, `docs/`, `test/`, `refactor/`, `ci/`, `build/`, `perf/` or
  `revert/`. Do not use agent or vendor prefixes such as `codex/`, `claude/`,
  `openai/` or `anthropic/`.
- Open pull requests against **`dev`**, the integration branch. `main` is the
  release branch; changes reach it when `dev` is promoted.
- CI (`.github/workflows/ci-public.yml`) builds, tests and typechecks every
  service on each pull request. Most services run as legs of its `test`
  matrix. desktop-app, mcp-host and control-api run their tests in shard jobs
  behind one gate job each, which carries the service's
  `Build / test / typecheck (<service>)` check.
- Pull requests that touch `desktop-app` also run the desktop suite a second
  time with a stall after every React Scheduler task
  (`.github/workflows/desktop-scheduler-stall.yml`). It catches tests that read
  an effect's result before the effect has run. Those tests otherwise fail
  only now and then. See "Tests that read an effect too early" in
  [desktop-app/README.md](desktop-app/README.md).
- CI also runs three dependency checks; none is a required check. `npm audit`
  checks every lockfile against a reviewed baseline on every pull request. A
  check of the React copy bundled inside `next` and a Trivy scan of the
  Next.js app images run from
  `.github/workflows/side-next-app-supply-chain.yml`: on a pull request only
  when it changes the Next.js apps or their other inputs, and in full on every
  push to `dev` and `main`. Lockfile scanners cannot see the React inside
  `next`. See [dependency scanning](docs/testing/dependency-scanning.md) for
  why, and for what to do when one of these checks fails.

## Desktop App (Electron)

Electron 42 and later do not download the runtime in a `postinstall` script.
`npm ci` installs only the `electron` package; the runtime is downloaded the
first time `require('electron')` resolves. A missing or failed download then
shows up later as a test error that looks like a product bug. For any
`desktop-app` work:

1. Use Node 24.
2. Run `npm ci` **without** `--ignore-scripts` (keytar, esbuild and the macOS
   DMG tooling still build in lifecycle scripts).
3. Run `npm run verify:electron` and confirm it passes before you trust any
   test or build result. It downloads the runtime if it is missing and fails
   unless `electron` resolves to an executable.

If the check reports `Electron failed to install correctly`, switch to Node 24,
delete `desktop-app/node_modules/electron`, rerun `npm ci`, and rerun the
check. Do not point `ELECTRON_OVERRIDE_DIST_PATH` at an unverified binary.

## Validating against a cluster

Unit tests run without Kubernetes. For changes that need the full platform,
use the local Minikube lanes:

- [Minikube T2 runbook](docs/testing/minikube-t2-runbook.md) — the canonical
  `make minikube-t2-preflight`, `make minikube-t2` and
  `make minikube-t2-runtime` entry points.
- [E2E guide](docs/testing/e2e-guide.md) — integration, E2E and Playwright
  suites.

## Documentation

- Public docs describe what `deploy/base` and the Minikube overlays ship. If a
  feature is off by default, say so and name the flag.
- Follow the [claims guardrails](docs/meta/claims-guardrails.md): every claim
  must be backed by code in this repo, with honest caveats.

## What we accept

- Bug fixes and improvements to the platform services and core CRDs.
- New first-class capabilities — please open an issue to discuss first.

## What we do NOT accept as PRs

- New third-party MCP servers or WorkflowRecipes. Publish these to the registry
  (see docs) — they are not merged into this repo. This keeps the core lean and
  maintainable (the same model LangChain and n8n use).

## Security issues

Do not open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md)
for private reporting.

## License of contributions

Contributions are accepted under MPL-2.0, the license of the project. There is
no contributor license agreement to sign. Keyper Labs does not relicense files
in this repository under proprietary terms. Details are in [CLA.md](CLA.md).
