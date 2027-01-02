# Releases and upgrades

How evenfire is versioned and released, how to run a specific release, and what
to read before you upgrade.

## Version numbers

evenfire uses three version numbers, in two kinds: the release (which the Desktop App shares) and the per-service counter. They mean different things.

| Version                     | Where it lives                                                                                  | What it means                                                                                                                               |
| --------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Release** `vX.Y.Z`        | Git tag, image tag `ghcr.io/evenfire-ai/<image>:vX.Y.Z`                                         | The repository release. Released images, the Desktop App, and the ghcr image pin all carry this one number.                                 |
| **Desktop App** `X.Y.Z`     | `desktop-app/package.json`                                                                      | Always equal to the release version. Only the release script writes it.                                                                     |
| **Service counter** `0.1.N` | `version` in each service's `package.json` (`external-rest-api`, `rpc-proxy`, `control-api`, …) | A per-service counter, raised once per release for every service whose code changed since the previous release. It is not a release number. |

So `v0.10.0` is a release, and `external-rest-api` `0.1.100` is only that
service's counter, raised in a release that changed the service. A counter
can repeat across releases: a release that leaves the service's code alone does
not raise it, and a patch release cut from `main` (prepared with
`--no-service-counters`) raises none. Do not compare
service counters across services, and do not use them to pick a release. A
build is identified by the release ID and by the `<counter>+<sha7>` version
below, not by the counter alone.

### How service counters are bumped

Feature branches never change them. The release preparation raises them:
`scripts/release/prepare-release.mjs` first runs
[`bump-service-counters.mjs`](../../scripts/release/bump-service-counters.mjs),
which raises the patch number (keeping any prerelease suffix) of every counter
root with code changes since the previous release. It syncs each
`package-lock.json` and regenerates `external-rest-api/src/releaseManifest.ts`,
so one change carries the counters and the Desktop version. The roots are the
`packageRoots` in `scripts/prettier/paths.mjs`, and a change counts only for its
innermost root. A shared runtime package (`packages/jwt-key-policy/`,
`packages/desktop-app-links/`, the `SHARED_RUNTIME_PACKAGES` in
`scripts/release/service-counter-roots.mjs`) counts for the roots that declare
it as a `file:` dependency. Rerunning it for the same release bumps nothing more.

A release `X.Y.0` runs this step unless you pass `--no-service-counters`. The
version alone does not say where a patch release (`X.Y.Z`, Z > 0) is cut, so
`prepare-release.mjs` refuses one until you name its lane:

- A patch release cut from `main` (the hotfix lane) passes
  `--no-service-counters`. It ships `main`'s tree under the counters it finds,
  and the script prints that it bumped none.
- A patch release prepared on `dev` passes `--service-counters` and bumps like
  an `X.Y.0` release.

`--since` names the base of the bump, so it cannot be combined with
`--no-service-counters`.

The previous release is the highest `vX.Y.Z` tag by version in your clone;
pre-release tags such as `v1.0.0-rc.1` do not count. The script warns if that
tag is not merged into `HEAD` and stops with `no v* release tag found; pass
--since <ref>` if there is none. Pass `--since <ref>` to
`prepare-release.mjs` (or to `bump-service-counters.mjs`) to name another base.
Both print the base they used and the commit it names.

Release tags sit on `main`, so a clone that fetched only `dev` can lack the
newest one, and an older base would hide what that release raised. So, without
`--since`, `prepare-release.mjs` stops before writing anything if the tag of the
release it follows, `v<committed Desktop App version>`, is not in your clone.
Run `git fetch origin --tags`, or pass `--since <ref>`.
The pre-commit hook does not bump versions; `make install-git-hooks` only
enables Prettier and the style rules.

Two counters are also published to clients. `external-rest-api/src/releaseManifest.ts`
declares `externalRestApiVersion` and `rpcProxyVersion`. CI checks both rules on
every pull request:

- `update-desktop-release-manifest.mjs --validate-only` fails if the manifest
  disagrees with the package versions.
- `validate-release-version-bumps.mjs` fails if a counter goes down.

`dev` merges through GitHub's merge queue (on since 2026-12-30). A pull
request into `dev` no longer has to be up to date with `dev`: once it has its
approval and its required checks pass, it is added to the queue, which tests it
on top of `dev` and the pull requests queued ahead of it and merges it with a
merge commit. Merging past the queue with the admin bypass is kept for a hotfix
and for a queue that is broken.

On pull requests into `dev` and in `dev`'s merge queue, the required check `Repo
hygiene (no internal working artifacts)` runs the same script with `--previous HEAD^1
--all-services` against the merge result's first parent. In the merge queue that
result is the commit `dev` moves to, built on `dev`'s tip or on the pull request
queued ahead of it. That relies on two queue settings in `dev`'s ruleset: merge
commits (or squash), and every entry must pass. A rebase can make the first parent
one of the pull request's own commits, and a queue that requires only its last entry
to pass can merge an entry whose check failed. With `--all-services`, a counter may
change only in a release preparation, that is, a change that raises
`desktop-app/package.json`'s version. Any other change to a counter fails with
`version changed … outside a release preparation`. To fix it, reset the version and
do not bump it:

```bash
(cd <service> && npm version --no-git-tag-version <version on the base>)
```

For external-rest-api and rpc-proxy, also restore the release manifest:

```bash
git checkout <base sha> -- external-rest-api/src/releaseManifest.ts
```

What counts as a code change is the same for the bump script and for the check: every file under a root, except what a running service does not
load. That is test code (`test/`, `tests/` and `e2e/` at the root,
`__tests__/`, JavaScript and TypeScript files named `*.test.*` or `*.spec.*`,
`*.testFixtures.ts`), Markdown, the dev-only files `Makefile`, `makefile`,
`vitest.config.*` and `.env.example` at the root, and `scripts/` in
`control-api`, `mcp-host` and `workflow-recipes`. The same names lower down
still count, and so does `scripts/` in any other service. `external-rest-api/src/releaseManifest.ts` is not a change either, because the release script writes it.
`channel-reader` and `external-rest-api` compile the test files under `src/`
into `dist/`, so for those two one counter can name two `dist/` trees that
differ only in test modules no production module imports.

Services without a counter (`workflow-approval-request-reader`,
`gfs-controller`, `workspace-files-controller`, `webhook-gateway`,
`webhook-proxy`, `codex-llm-proxy`, `grok-llm-proxy`), and images with no
`package.json` (for example `nginx-egress-proxy`, `hooks/reference-guardrail-hook`,
`mcp-servers/airtable` and `mcp-servers/playwright`), are not
covered.

#### Service version in an image

Each image is built with `EVENFIRE_SERVICE_VERSION=<counter>+<sha7>`: the
counter in the service's `package.json` at the built revision, plus the first
seven characters of that revision (resolved by
`scripts/ci/resolve-package-version.cjs <package.json> <revision>`). Local
minikube builds add `.dirty` when the tree has uncommitted changes. Because the
counter alone repeats across builds between releases, the `+<sha7>` part is
what names the build.

The `serviceVersion` of each row in `CONTROL_API_PR2_BUILD_EVIDENCE_RECORD` must
equal the `EVENFIRE_SERVICE_VERSION` of the image it describes, read from that
image. The repository does not produce this record.

**A revert fails this check on purpose.** `git revert` and GitHub's Revert button
can lower a counter that a release raised, and the check reports `service counters never go down`. A revert that
changes a counter at all also fails the check on a pull request into `dev`, so in the
revert pull request set each package the error names back to exactly the base's
version, with the `npm version --no-git-tag-version` command above, and for
`external-rest-api` and `rpc-proxy` restore the release manifest as the error says.

**If the check itself is wrong**, fix it in the pull request that needs it. The check
runs from the merge result, workflow and script included, so a corrected
`validate-release-version-bumps.mjs` and its test apply to that pull request's own run.
When an incident leaves no time for that, remove the check's two steps from the
`repo-hygiene` job in that pull request and restore them in the next one; the other
required checks and the approval still apply. Removing only the first step turns the
second one red, and removing or renaming the job leaves the required status missing, so
that pull request cannot merge until the ruleset changes.

`desktop-app` has no service counter: its version is the release version, set only
by `scripts/release/prepare-release.mjs`. Raising it is what makes a change a release
preparation.

## How a release is made

Images are built by `build-publish.yml`: automatically on pushes to `dev`, or
when a maintainer runs that workflow by hand (`workflow_dispatch`, optionally
with `build_all`). It runs one at a time on a branch, so a push whose run is
replaced while waiting builds nothing; the next push's run builds its images. A release never rebuilds them. It copies images that were
already built to the release tag.

```text
push to dev ──► build-publish.yml ──► ghcr.io/evenfire-ai/<image>:sha-<7> and :latest
                                       (multi-arch: linux/amd64 + linux/arm64)

prepare-release.mjs ──► release-prep commit ──► tag vX.Y.Z
                                                   │
                                                   ▼
                                     release-images.yml ──► :vX.Y.Z (and :stable)
```

1. **Continuous builds.** On a push to `dev`,
   [`build-publish.yml`](../../.github/workflows/build-publish.yml) rebuilds only
   the images whose source paths changed since the last push whose run succeeded. Each image is built natively for
   `linux/amd64` and `linux/arm64` and merged into one manifest list tagged
   `sha-<7 chars>` and `latest`. The manifest list records the commit it was
   built from in the `org.opencontainers.image.revision` annotation. Pushes to
   `main` do not build images.

   Because runs on a branch wait for each other, every job has a time limit:
   10 minutes to detect changed images, 45 for each per-architecture build, 15
   for each manifest merge, 10 for the infra dispatch and 5 for the failure
   message (see [Failed push runs](#failed-push-runs)). A job that reaches
   its limit is cancelled and the run does not succeed, so the next push's run
   builds its images again.
   - **Superseded runs.** A run on `dev` is superseded when a push run that
     succeeded has already published a newer commit that contains this run's
     commit. It does not move `:latest` or dispatch the infra deploy, so the
     dev pins stay on the newer build. A first run, or a re-run of all
     jobs, ends green without building anything; its "Resolve build mode"
     step names the newer run. "Re-run failed jobs" and a single-job re-run
     do not run that step again unless detect itself is re-run, so each manifest merge and the infra
     dispatch check again: the failed legs still rebuild, each manifest
     merge still pushes `sha-<7 chars>` but not `:latest`, and the dispatch
     is skipped. So do not re-run a replaced or older run: once a newer run
     has succeeded, the re-run does not move `:latest` or the dev pins, and
     while it waits it can replace the waiting run for `dev`'s tip. Push
     again, or run the workflow on `dev` with `build_all`.
     If the check cannot decide, for example on a GitHub API error, it prints
     a warning and each job goes on as if the run were not superseded:
     - On a push run, "Resolve build mode" goes on to look up the last push
       run that succeeded, which also calls the GitHub API. If that lookup
       fails, the run fails before it builds anything, and the next push's
       run builds its images. A manual run makes no lookup and builds every
       image.
     - Each manifest merge pushes `:latest` as well as `sha-<7 chars>`.
     - The infra dispatch is sent, so a superseded re-run dispatches its older
       commit. It uses `INFRA_DISPATCH_TOKEN`, not the token the check uses, so
       it can succeed while the check fails; in a full GitHub API outage it
       fails too and the run does not succeed.
   - **A stuck run.** A normal run takes under 20 minutes. If a Build & Publish
     run has waited more than about 30 minutes behind another, the running one
     is stuck: cancel it, and the waiting run starts.

2. **Cut the release.** A maintainer runs:

   ```bash
   node scripts/release/prepare-release.mjs --version X.Y.Z --release-id vX.Y.Z \
     [--minimum-desktop-version A.B.C] \
     [--service-counters | --no-service-counters] [--since <ref>]
   ```

   It refuses a version that is not greater than the last committed Desktop App
   version, and a patch version that names no lane. First, unless you pass
   `--no-service-counters`, it raises the service counters (see
   [How service counters are bumped](#how-service-counters-are-bumped)) for every
   service that changed since the highest `vX.Y.Z` tag; it stops if there is no
   such tag, or if the previous release's tag is not in your clone, unless you
   pass `--since <ref>`. Then it writes every release coordinate (listed in
   [`release-coordinates.mjs`](../../scripts/release/release-coordinates.mjs)):

   | Coordinate                                                   | Rule                                                                               |
   | ------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
   | `desktop-app/package.json` and `package-lock.json`           | Equals `X.Y.Z`                                                                     |
   | `releaseManifest.desktopVersion`                             | Equals `X.Y.Z`                                                                     |
   | `releaseManifest.releaseId`                                  | Set explicitly (never `local`)                                                     |
   | `releaseManifest.minimumDesktopVersion`                      | A floor, at most `X.Y.Z`. Changes only when `--minimum-desktop-version` is passed. |
   | `releaseManifest.externalRestApiVersion` / `rpcProxyVersion` | Equal their own `package.json` counters, as this release leaves them               |
   | `newTag` of every row in `deploy/components/ghcr-images`     | Equals `vX.Y.Z`                                                                    |

   `node scripts/release/validate-release-tag.mjs --version X.Y.Z` checks that
   all coordinates agree. It does not check that the images exist, because they
   are only created when the tag is pushed.

3. **Tag.** Pushing a `v*` tag to `evenfire-ai/evenfire` starts
   [`release-images.yml`](../../.github/workflows/release-images.yml). For each
   published image in [`deploy/images.json`](../../deploy/images.json),
   [`resolve-release-images.mjs`](../../scripts/release/resolve-release-images.mjs)
   tries these tags in order and takes the first that passes:
   1. `:vX.Y.Z` itself, when an earlier run of this release already wrote it;
   2. `:latest`;
   3. `:sha-<7>` for each commit on `main`'s first-parent line since the
      previous release, newest first (built on `main` with `build-publish.yml`
      `hotfix_images`). The image must record exactly that commit;
   4. the previous release's `:vX.Y.Z`.

   Each candidate is resolved to a digest once, and rejected if:
   - the tag does not exist;
   - it has no revision annotation;
   - the revision it was built from is not an ancestor of the tagged commit;
   - its source paths changed between that revision and the tagged commit.

   Any other registry or git error fails the image instead of falling back to
   an older candidate. When every candidate is rejected, the image is refused,
   with one reason per candidate.

   [`promote-release-images.sh`](../../scripts/release/promote-release-images.sh)
   then checks that each digest is a manifest list with both `amd64` and
   `arm64`. Promotion is all or nothing: if any image is refused or fails a
   check, the job fails and copies nothing. Otherwise it copies (with
   `crane copy`) every image to `:vX.Y.Z` first, and only then to `:stable`. If
   a run fails partway through the copies, run it again: each image's own
   `:vX.Y.Z` is its first candidate, so the re-run finishes the same release.
   A manual `workflow_dispatch` run is a dry run: it prints what it would
   promote and through which candidate, and copies nothing.

The hosted evenfire service deploys from these same images through a separate,
private pipeline. That pipeline is not part of this repository.

### Failed push runs

A push run on `dev` or `main` of Build & Publish, or of one of the side
workflows (Node image runtime, Next.js supply chain, Egress proxy TLS), that
has a failed or cancelled job posts one message to the deploy Telegram
channel. Each of these workflows ends with a `notify-failure` job that needs
every other job and calls
[`notify-push-failure.yml`](../../.github/workflows/notify-push-failure.yml).
The message names the workflow, the branch, the short commit and its subject,
the jobs that failed, were cancelled or timed out, and links to the run.
Build & Publish runs only on pushes to `dev`, so its messages come from `dev`.

- A job that reached its time limit counts: GitHub reports it as cancelled.
  So a run someone cancels by hand while its jobs run posts too.
- Pull request runs and manual runs (`workflow_dispatch`) post nothing.
- Re-running a failed run re-runs `notify-failure`, so a re-run that fails
  again posts again.
- The job reads the `TELEGRAM_DEPLOY_BOT_TOKEN` and `TELEGRAM_DEPLOY_CHAT_ID`
  repository secrets, the ones merge announcements use. Without them it prints
  the message as a warning in the run log and posts nothing.

Push runs on `dev` belong to `github-merge-queue[bot]`, because `dev` merges
through the merge queue, so GitHub's own failure email reaches nobody and this
message is the report.

### What is fixed and what moves

| Tag                   | Moves?                                                                                                                                                                             |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `:latest`, `:sha-<7>` | `:latest` moves on every `dev` build of that image. `:sha-<7>` names one build.                                                                                                    |
| `:vX.Y.Z`             | Written by the release workflow for that tag. A run never points an existing `:vX.Y.Z` at another digest.                                                                          |
| `:stable`             | Only moves forward: to a strict `vX.Y.Z` that is not below any other release tag, and whose commit contains the highest other one. A patch to an older line leaves it where it is. |
| `@sha256:…` digest    | Never moves. Use a digest when you need a byte-for-byte guarantee.                                                                                                                 |

Runs of the release workflow for the same tag wait for each other. Before it
moves `:stable`, a run fetches the release tags again, so a higher release
pushed in the meantime keeps `:stable` where it is. Anyone who can write to the
registry can still re-tag an image by hand: if you need an image that cannot
change, pin the digest.

## Run a specific release

### Minikube

`make minikube-setup` pulls images from `ghcr.io/evenfire-ai` by default
(`IMAGE_SOURCE=ghcr`). The `minikube-ghcr` and `minikube-no-uis-ghcr` overlays
add the [`ghcr-images`](../../deploy/components/ghcr-images/kustomization.yaml)
component. It rewrites the 25 images that are both published and deployed to
minikube from their local `clerum/<name>` refs to
`ghcr.io/evenfire-ai/<name>:vX.Y.Z`. It also rewrites image refs inside
Deployment env values, such as the images HCC uses to start child pods.

To run a release, check out its tag and run setup:

```bash
git checkout vX.Y.Z
make minikube-setup
```

`MINIKUBE_IMAGE_TAG` overrides the pinned tag for one run. It edits a temporary
copy of the deploy tree, never the committed file. For the newest dev builds:

```bash
MINIKUBE_IMAGE_TAG=latest make minikube-setup
```

For an older release:

```bash
MINIKUBE_IMAGE_TAG=v0.9.0 make minikube-setup
```

On a branch where the release-prep commit has landed but the tag has not been
promoted yet, the pin names images that do not exist yet. In that window,
re-run with `MINIKUBE_IMAGE_TAG=latest`, as
[the quickstart](../get-started/quickstart.md) explains.
To build every image from source instead, use `make minikube-setup-local`.
See [minikube.md](minikube.md) for the full setup.

### Your own cluster

[`deploy/base`](../../deploy/base) refers to images by local `clerum/<name>`
names. To run published images, rewrite them in your own kustomize overlay:

- include `deploy/components/ghcr-images` as a component, which pins the 25
  minikube-deployed images to the release tag of the commit you check out; or
- write your own `images:` block with `newName: ghcr.io/evenfire-ai/<name>` and
  a `digest:` per image.

Do not deploy `:latest` or `:stable` to a cluster you care about. Every image
in a cluster should come from the same release.
[`deploy/images.json`](../../deploy/images.json) lists every image, whether it
is published (`published`), and whether minikube deploys it
(`deployed_to_minikube`). Images such as `mcp-host-desktop`,
`clerum-workflow-base`, and `playwright-server` are published but are not in
the component.

The CRD Helm chart ([`charts/clerum-crds`](../../charts/clerum-crds)) has its
own chart version. It does not follow the release number. Always apply the CRDs
from the same checkout as your images.

## Desktop App versions

The Desktop App version is the release version, and its GitHub release tag is
the same `vX.Y.Z` tag. There is no separate `desktop-app-<version>` tag.

The External REST API serves `GET /api/v1/desktop/release` (authenticated). It returns
the values in `releaseManifest.ts` plus `releaseTag` (`v<desktopVersion>`) and
`releaseUrl`. `releaseUrl` is built from `EXTERNAL_REST_API_DESKTOP_RELEASE_BASE_URL`,
which defaults to `https://github.com/evenfire-ai/evenfire/releases`. Point it
at your own releases page if you ship your own builds.

When the installed app is older than `minimumDesktopVersion`, the app shows
**Desktop update required** and links to `releaseUrl`. See
[Use the Desktop App](../how-to/use-the-desktop-app.md).

No workflow in this repository builds or signs Desktop App installers. To build
one yourself, use the Electron Forge scripts in `desktop-app/package.json`
(`make:mac:arm64`, `make:mac:x64`, `make:windows:x64`, `make:windows:arm64`,
`make:linux:x64`, `make:linux:arm64`) with Node 24, after `npm ci` and
`npm run verify:electron`.

## Upgrade notes

Read the notes for every release you skip over, not only the target release.

### General order

1. **Back up the database** (`control-postgres`) before any upgrade, and
   [verify that the backup restores](control-database-backup.md).
2. **Check the release floor**, from the checkout of the release you are about
   to roll out. It comes before the CRDs, because a refused release must not
   leave its older CRDs under the newer pods that keep running. Set `KCTX` to
   the cluster you are upgrading; never rely on the current context:

   ```bash
   KCTX='<your-context>'
   ```

   The check applies nothing. Continue only if it exits 0; the
   [install steps](production.md#install-order) explain each code it prints.

   ```bash
   CONTEXT="${KCTX:?set it first}" ALLOWED_CONTEXTS="$KCTX" \
     bash deploy/scripts/run-control-api-db-migration.sh \
     --check-release-floor --overlay '<your-overlay>'
   ```

3. **Apply the CRDs**, from the same checkout and before any image.

   ```bash
   kubectl --context "${KCTX:?set it as in step 2}" apply -f ./charts/clerum-crds/crds/
   ```

   `helm upgrade` does not update files in a chart's `crds/` directory, so you
   must apply them yourself. The order matters: the API server drops fields
   that the installed CRD schema does not know, without an error. If new
   `control-api` or `mcp-host` pods write a new field (for example
   `spec.guardrails` or `spec.llmPolicy` on a Host) while the old CRD is still
   installed, that field is silently lost. The `ROLLOUT ORDER — CRD FIRST`
   comments in
   [`charts/clerum-crds/crds/host.yaml`](../../charts/clerum-crds/crds/host.yaml)
   mark these fields. See also the [CRD reference](../crds/README.md).

4. **Then roll out the images** for the new release, all from the same tag.
   Before you do, check the feature-specific notes below for an order that
   replaces this step. [V2 user sessions](#v2-user-sessions) is one: External
   REST goes before control-api, and Profile UI after it. The [user access
   foundation upgrade](user-access-foundation-upgrade.md) is another: it runs
   the migration Job, then External REST, and only then control-api. Its place
   for Profile UI depends on the release you install.
   gfs-controller images that include the upload authority change write
   `gfs_upload_sessions.action_authority`, so control-api migration
   `0152_gfs_upload_authority_bindings` must be applied first; do not bump
   `CONTEXT_MAPPER_GFSC_IMAGE` on its own ahead of control-api. v0.12.1 does
   not include that change. workflow-recipes images of the same release need
   `0151_workflow_authority_bindings` and `0155_workflow_run_failure_reason` to
   start a run: roll workflow-recipes after the control-api migration Job. If
   it rolls first, runs already in progress continue, and new runs stay
   `Pending` and are retried on each run poll until the migrations are
   applied.
5. **Follow any feature-specific runbook** below.

### v0.13.0

v0.13.0 is the release after v0.12.1. The tag points at
`023555993ffd5a0ce1591e96c8adfc82d368644e`. Signed desktop installers for
version `0.13.0` are on the
[GitHub Release](https://github.com/evenfire-ai/evenfire/releases/tag/v0.13.0).
Member-facing behavior is in
[Use the Desktop App](../how-to/use-the-desktop-app.md),
[Configure approvals](../how-to/configure-approvals.md), and
[McpServer](../crds/mcpserver.md).

Before you roll images from `:v0.12.1` to `:v0.13.0`:

1. Apply the CRDs, as in the general order above. Host gains
   `spec.approval.modeCeiling`, per-channel `allowModeChange`,
   `shellClassifierModel`, `approvers`, and `teams`. A ceiling or an
   `allowModeChange: false` written while the old CRD is installed is dropped
   by the API server; write it again after the CRD is applied. See
   [Host approval mode ceiling](../crds/host.md#approval-mode-ceiling).
   McpServer no longer has `spec.contextRef`. Applying the new CRD prunes that
   field from objects already stored. WorkflowRecipe gains terminal teardown
   and secret-ownership status. The CommunicationChannel schema changed in
   the same chart.
2. Apply the Role updates the deploy account cannot write.
   host-context-controller needs `watch` on Deployments in `mcp-server`
   ([HCC Deployment watch RBAC](#hcc-deployment-watch-rbac)). Its Role in
   `rpc-proxy` needs `list` on Pods and `get` on the `rpc-proxy` Deployment.
   Run `deploy/scripts/bootstrap-rbac.sh` before the new
   host-context-controller image. On the managed cluster the same step is
   `CONFIRM=yes make -f Makefile.infra gcp-prod-post-deploy-sync`.
3. Roll the images only after those two steps. If this upgrade also crosses
   the user-access migration, follow
   [User access foundation](user-access-foundation-upgrade.md): External REST
   and Profile UI before control-api. That place of Profile UI is for v0.13.0;
   from the release with [V2 user sessions](#v2-user-sessions), it goes after
   control-api. Roll workflow-recipes after the control-api migration Job, or
   new runs stay `Pending`.
4. Read [Changed code defaults](#changed-code-defaults-v0130-and-one-later-change)
   for variables you left unset. The session-lifetime item in that section is
   not in the v0.13.0 tag.

OIDC member sign-in stays off until the deployment enables it. The desktop
sign-in screen offers **Continue with** only then. See
[First run](../how-to/use-the-desktop-app.md#first-run).

### Feature-specific notes

| Note                                                                                     | Read it when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Workflow output PVC upgrade](workflow-output-pvc-upgrade.md)                            | You use WorkflowRecipes with `spec.output.destination: pvc`. The default PVC is now one per parent recipe.                                                                                                                                                                                                                                                                                                                                                                                                  |
| [Plugin Workload SDK upgrade and policy migration](plugin-workload-sdk-upgrade.md)       | You use the Plugin Workload SDK. It has a required order with the SDK turned off during the upgrade.                                                                                                                                                                                                                                                                                                                                                                                                        |
| [GFS permission-store credential lifecycle](gfs-permission-store.md)                     | You run the Global File System. It covers provisioning, rotating, and recovering the `gfs_controller` credential.                                                                                                                                                                                                                                                                                                                                                                                           |
| [Host PVC layout upgrade](host-pvc-layout-upgrade.md)                                    | You upgrade from v0.10.x or v0.11.x and have created stateless Hosts. Run the inventory before the upgrade.                                                                                                                                                                                                                                                                                                                                                                                                 |
| [Snippet runner Node permissions](#snippet-runner-node-permissions)                      | You run workflow snippets with your own runner image (`CLERUM_SNIPPET_RUNNER_IMAGE`). It must run Node 24.x; Node 25+ blocks its network.                                                                                                                                                                                                                                                                                                                                                                   |
| [rpc-proxy default changes](#rpc-proxy-default-changes)                                  | You run rpc-proxy from a ConfigMap without `RPC_PROXY_ARTIFACT_DOWNLOAD_TIMEOUT_MS`, or you set a status or activity stream cap.                                                                                                                                                                                                                                                                                                                                                                            |
| [User access foundation upgrade](user-access-foundation-upgrade.md)                      | You upgrade to the release with External REST user sessions. It has a required order: edge before control-api.                                                                                                                                                                                                                                                                                                                                                                                              |
| [v0.13.0](#v0130)                                                                        | You upgrade from v0.12.1. Apply the CRDs and the two Role updates before the new images.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| [Changed code defaults](#changed-code-defaults-v0130-and-one-later-change)               | You run HCC, WRC, control-api, control-ui or the approval reader with a variable unset. The pull Secret and Host memory limit changes restart non-Desktop Host pods once; plan a window.                                                                                                                                                                                                                                                                                                                    |
| [LLM catalog seed retirement](llm-catalog-seed-retirement-upgrade.md)                    | You upgrade across migration `0135_llm_retire_seeded_catalog`, use `cost` budgets, or install fresh. Review the kept placeholder prices.                                                                                                                                                                                                                                                                                                                                                                    |
| [HCC NetworkPolicy pass bounds](#hcc-networkpolicy-pass-bounds)                          | You upgrade host-context-controller. It can now exit and restart when a NetworkPolicy pass reaches its hard limit, and it refuses to start when `HCC_K8S_REQUEST_TIMEOUT_MS`, `HCC_HOST_K8S_REQUEST_TIMEOUT_MS` or the hard limit is not plain digits, or when a request timeout is not below the hard limit. No RBAC change.                                                                                                                                                                               |
| [mcp-host authority staleness floor](#mcp-host-authority-staleness-floor)                | Your `mcp-host-config` sets `HCC_AUTHORITY_MAX_STALENESS_MS` or `CLERUM_CONTEXT_MAPPER_POLL_INTERVAL`, for example as a copy of the minikube file with `60000`.                                                                                                                                                                                                                                                                                                                                             |
| [HCC Deployment watch RBAC](#hcc-deployment-watch-rbac)                                  | Every cluster. Apply the updated Role before you roll the new host-context-controller image.                                                                                                                                                                                                                                                                                                                                                                                                                |
| [Per-Host channel-reader RBAC](#per-host-channel-reader-rbac)                            | Every cluster. Apply the CRDs and the HCC channels Role, and roll the channel-reader image, before you roll the new host-context-controller image. Managed tenants update MCC's HCC channels Role.                                                                                                                                                                                                                                                                                                          |
| [HCC McpServer verdict changes](#hcc-mcpserver-verdict-changes)                          | You alert, filter or report on HCC's McpServer conditions, NetworkPolicy pass results, Secret informer metrics or log lines.                                                                                                                                                                                                                                                                                                                                                                                |
| [Numeric settings in plain digits](#numeric-settings-in-plain-digits)                    | You set one of twelve HCC or mcp-host numeric variables to anything but plain digits, or `CLERUM_DYNAMIC_TOOLS_THRESHOLD` to an invalid value. The pod no longer starts.                                                                                                                                                                                                                                                                                                                                    |
| [Desktop floor for the GFS watch](#desktop-floor-for-the-gfs-watch)                      | You cut the first release that serves the GFS watch. Pass `--minimum-desktop-version` equal to that release, or older Desktop Apps lose live updates.                                                                                                                                                                                                                                                                                                                                                       |
| [Channel attachments rollout order](#channel-attachments-rollout-order)                  | You upgrade to the release with channel attachments. Roll mcp-host, then channel-reader, then workflow-approval-request-reader, and give `clerum-channel-reader-config` its two queue keys before or with the channel-reader image.                                                                                                                                                                                                                                                                         |
| [File-read hooks and `json_transform`](#file-read-hooks-and-json_transform)              | A `preToolUse` hook enforces your file-read policy by matching `file_read`. It does not see `json_transform {file}` reads.                                                                                                                                                                                                                                                                                                                                                                                  |
| [Approval mode in Telegram, Slack and Teams](#approval-mode-in-telegram-slack-and-teams) | A Host has an active Telegram, Slack or Teams channel. Those sessions run at `allow_all` after the mcp-host upgrade unless the Host ceiling or the channel cap is lower.                                                                                                                                                                                                                                                                                                                                    |
| [Slack email linking rollout order](#slack-email-linking-rollout-order)                  | You upgrade to the release that links Slack senders by email (migration `0163_external_channel_identities`). Add `users:read.email` to every Slack app of a workspace your company administers first, remove Slack accounts linked to two users, then roll control-api, channel-reader, mcp-host. Each external conversation starts a new session once.                                                                                                                                                     |
| [Teams directory ids](#teams-directory-ids)                                              | You upgrade to the release that links Teams accounts by Microsoft Entra object id (migration `0170_workflow_approval_medium_directory_user_id`). The migration disables every active Teams account row, so every Teams user links again. Roll workflow-approval-request-reader, then control-api, then mcp-host and channel-reader close together. Teams messages, codes and notifications stop from the control-api rollout until channel-reader and mcp-host have rolled.                                 |
| [Teams thread follow-ups](#teams-thread-follow-ups-rollout-order)                        | You use Microsoft Teams channels and upgrade to the release that lets the bot answer thread replies without a mention. The order of the images differs from a Slack release, and the app permissions come last. Where a team or chat already accepted them, channel-reader goes before the reader.                                                                                                                                                                                                          |
| [Email link recheck](#email-link-recheck)                                                | You upgrade to the release that checks email links of Slack and Teams accounts again (migration `0171_external_channel_link_revalidation`). Roll control-api before control-ui, and roll both back together. A person whose email in Slack or Teams no longer matches their Evenfire email loses the link at their next message or approval decision.                                                                                                                                                       |
| [Approval writes through control-api](#approval-writes-through-control-api)              | An API client or script changes `spec.approval` through control-api's Host API. A capping change while a Telegram, Slack or Teams channel is active is stored with warnings, and an approval change that carries a field the cluster's Host CRD does not declare is refused with 422.                                                                                                                                                                                                                       |
| [Session catalog rollout](#session-catalog-rollout)                                      | You upgrade to the release with the cross-agent session list (All sessions in the Desktop App). Add the title key to `control-api-secrets`, roll control-api, mcp-host and host-context-controller, restart `nginx-workflow-approval-gateway`, run `rebuild-session-catalog.sh --all`, and only then ship the Desktop App.                                                                                                                                                                                  |
| [Channels open to everyone](#channels-open-to-everyone)                                  | You use Slack, Teams or Telegram channels. A new channel gives its agent to every active member by default. Roll the CRDs, control-api, then Control UI, and roll control-api back only together with Control UI.                                                                                                                                                                                                                                                                                           |
| [Refused messages of external channels](#refused-messages-of-external-channels)          | You upgrade to the release that adds the Refusals page (migration `0173_external_channel_refused_messages`). It stores the text of refused messages, which every Control UI administrator can read.                                                                                                                                                                                                                                                                                                         |
| [Restricted database logins](production.md#serve-with-the-restricted-logins)             | control-api or workflow-recipes logs `serving_role_is_owner` after the upgrade, or your overlay sets `CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE`. With the flag on, a service that still connects as the Postgres owner does not start.                                                                                                                                                                                                                                                                        |
| [Google ID token sign-in removed](#google-id-token-sign-in-removed)                      | You set `CONTROL_API_GOOGLE_CLIENT_ID`, or your own client calls `POST /api/v1/auth/google`. That sign-in no longer exists. Delete the setting after the upgrade.                                                                                                                                                                                                                                                                                                                                           |
| [Remote desktop view removed](#remote-desktop-view-removed)                              | You run rpc-proxy, or you create its secrets with `gen-jwt-keys.sh`. rpc-proxy no longer reads six settings, but the earlier image does not start without two of them. Delete them only after the rollback window. Deploy rpc-proxy right after control-api.                                                                                                                                                                                                                                                |
| [Access token for one resource](#access-token-for-one-resource)                          | You run rpc-proxy and control-api. Roll control-api before rpc-proxy, and roll rpc-proxy back first. The release adds `CONTROL_API_RESOURCE_TOKEN_TTL_SECONDS`, waking a Host requires access to it, and the activity and progress streams end when their token expires.                                                                                                                                                                                                                                    |
| [V2 user sessions](#v2-user-sessions)                                                    | You upgrade to the release where Profile UI asks for V2 sessions. Roll external-rest-api, control-api, rpc-proxy and mcp-host, and Profile UI last. Roll Profile UI back first.                                                                                                                                                                                                                                                                                                                             |
| [Slack conversation read](../how-to/connect-slack.md#upgrade-order)                      | You upgrade to the release where a Slack mention reads the conversation around it. Apply the CommunicationChannel CRD, roll control-api and mcp-host, apply the `nginx-workflow-approval-gateway` ConfigMap and restart that Deployment, then roll channel-reader, and control-ui last. With another order, Slack mentions get a `host_upgrading` or `sender_check_unavailable` reply. The later release where a thread reply without a mention reads its thread also rolls mcp-host before channel-reader. |

#### Snippet runner Node permissions

The workflow snippet runner starts each snippet worker under the Node permission
model with the `--permission` flag. Node 24 accepts only this flag name and
rejects the earlier `--experimental-permission`. Each path has its own grant: a
worker can read the runner's `dist/` and `node_modules/` directories, and can
write to the workflow output directory but not read it. Other workloads share
the output volume, and Node follows a symlink inside a granted directory, so a
read grant would let a snippet read the target of a link placed there.

On earlier releases the snippet worker ran without the Node permission model
(the old `--experimental-permission` flag was rejected and the runner continued
without it), so an `ERR_ACCESS_DENIED` after this release comes from the
sandbox now being enforced.

At startup the runner checks that its Node runtime provides the permission
model. If it does not, the runner exits with an error and its Pod does not
become Ready.

`CLERUM_SNIPPET_DISABLE_NODE_PERMISSIONS` is removed. The workflow-recipes
controller never passed it to snippet-runner Pods: it passes them only an
allowlisted set of environment variables, and this variable is not in that set.

No action is needed when you use the runner image built from this repository:
the repository images use Node 24. If `CLERUM_SNIPPET_RUNNER_IMAGE` points at
your own image, run Node 24.x: `workflow-recipes` declares Node `>=24.22.3` and
is tested only on Node 24. On Node 25 and later the runner starts, but snippet
workers cannot open network connections, because those releases also restrict
network access under `--permission`, and the runner does not pass `--allow-net`
(Node 24 rejects that flag). On a runtime that rejects `--permission` (Node older
than 22.13.0, or a 23.x release older than 23.5.0) the startup check fails and
the runner exits.

### Changed code defaults (v0.13.0, and one later change)

The items below shipped in v0.13.0, except **Session lifetimes**, which
landed on `dev` after tag `v0.13.0`. They apply only where a variable is
unset. Check the env of your Deployments against each item before you upgrade.

- **Session lifetimes.** Not in v0.13.0. Shared V1 session tokens have a fixed 30-day issuance
  lifetime (2592000 seconds), with no environment-variable override. Profile
  session cookies also default to 30 days and their retention can be changed
  with `EXTERNAL_REST_API_PROFILE_SESSION_COOKIE_TTL_SECONDS`; changing cookie
  retention does not shorten the signed V1 token's authority. Both the V1
  lifetime and Profile cookie retention were 12 hours in v0.12.1 and 7 days on
  development after #1356. The Control API administrator session defaults to
  7 days (previously 1 hour); `CONTROL_API_ADMIN_JWT_TTL_SECONDS` overrides
  it, and both managed configuration maps now set 7 days. Existing signed
  tokens keep their expiration.

- **Host memory limit (HCC).** `CONTEXT_MAPPER_HOST_RESOURCES_LIMIT_MEMORY` now defaults to `2Gi` (was `512Mi` on v0.12.0 and v0.12.1). The request stays `128Mi`. An install that does not set the variable rolls every running non-Desktop Host once. Desktop Hosts use `desktopResources` and do not roll for this change. A suspended Host keeps its current template until it wakes, and a Host whose suspension is blocked takes the new limit when the hold ends. `512Mi` refused every document read, because admission needs about 568–598 MiB at an idle Host's working set. Set the variable to `512Mi` before the upgrade only if you intend to keep that refusal. HCC now also refuses to start when any of the eight Host or Desktop request and limit quantities is empty or not a Kubernetes quantity. A bad Desktop or CPU value used to fail only the Hosts that read it, at reconcile.
- **Host and workspace-files-controller pull Secret (HCC).** `CONTEXT_MAPPER_HOST_IMAGE_PULL_SECRET` and `CONTEXT_MAPPER_WFC_IMAGE_PULL_SECRET` now default to empty (no `imagePullSecrets`) instead of `clerum`. If neither variable is set on your HCC Deployment, as in installs that use `deploy/base` without an overlay, the first reconcile after the upgrade removes `imagePullSecrets: [{name: clerum}]` from every Host and workspace-files-controller Deployment. Both use the `Recreate` strategy, so every running non-Desktop Host pod and every workspace-files-controller pod restarts once; suspended Hosts stay suspended, and a Host whose suspension is blocked changes when the hold ends. Upgrade HCC in a maintenance window. If you rely on a pull Secret named `clerum`, set both variables to `clerum` on HCC before the upgrade, and before the [Host PVC layout](host-pvc-layout-upgrade.md#before-the-upgrade) `inventory` if you run it: the pull-Secret change then leaves the pod templates identical; Hosts still roll once for the Host memory limit unless `CONTEXT_MAPPER_HOST_RESOURCES_LIMIT_MEMORY` is set (see above). Overlays that set both pull-Secret variables, including to `""` as the minikube overlay does, are unaffected by the pull-Secret change. They still roll for the Host memory limit when that variable is unset.
- **Host workspace StorageClass (HCC).** `CONTEXT_MAPPER_HOST_WORKSPACE_STORAGE_CLASS` no longer defaults to `do-block-storage-retain`. When it is unset, new Host workspace PVCs omit `storageClassName` and get your cluster's default StorageClass and its reclaim policy. If you relied on the old default on DigitalOcean, set the variable to `do-block-storage-retain` on HCC before the upgrade to keep that class. Existing PVCs keep their StorageClass: HCC does not update a bound PVC, and when it updates an unbound one with the variable unset it carries over the class already set, because Kubernetes does not allow changing it. A Host workspace PVC that stayed `Pending` because your cluster has no `do-block-storage-retain` class therefore keeps that class; delete it, and HCC creates it again with the default class on its next reconcile. HCC deletes a Host's workspace PVC when you delete the Host, so with a default class whose reclaim policy is `Delete` the workspace volume and its data are deleted with it; the old default `do-block-storage-retain` kept the volume.
- **External-egress window (HCC, WRC).** `HCC_EXTERNAL_EGRESS_OVERLAP_SEC` and `WRC_EXTERNAL_EGRESS_OVERLAP_SECONDS` now default to `3600` (was `300`), and `WRC_EXTERNAL_EGRESS_MAX_ENTRIES` to `256` (was `128`). The overlap window keeps each resolved IP of an allowed hostname in the egress NetworkPolicy after its DNS TTL. An IP that a provider rotates out of DNS stays allowed for at most that hour and for about half of it at least, because HCC and WRC write a renewed window only when less than half of it is left; size long-lived connections on the half hour. The entry cap bounds how many IPs one policy keeps. While DNS lookups for that hostname fail with a transient error such as a timeout or `SERVFAIL`, HCC and WRC keep the IPs they already have beyond that hour (fail-static) until a lookup succeeds or the hostname is removed from the declaration; when the resolver answers that the hostname has no records (`ENOTFOUND`, `ENODATA`), HCC and WRC remove its IPs on the next pass that reaches that policy, without waiting for that hour. This release's `deploy/base` also sets all three explicitly, so an install that uses it carries these values instead of relying on the code default. The minikube overlays keep `WRC_EXTERNAL_EGRESS_OVERLAP_SECONDS` at `300`, because the WRC egress degradation E2E bounds its recovery wait by that window. Overlays that patch these `env` entries by name keep their values. A value supplied through `envFrom` (a ConfigMap or Secret) no longer applies, because `deploy/base` now declares the entries explicitly and an `env` entry takes precedence over `envFrom`: patch the `env` entries instead. To keep the old behaviour, set them to `300` and `128`.
- **Defaults that `deploy/base` already sets.** An install that uses `deploy/base` sees no change; a Deployment from which you removed one of these variables gets the new value. `CONTEXT_MAPPER_RUNTIME_NAMESPACES` defaults to `mcp-server,sandbox-recipes,rpc-proxy,sandbox-ui` (was `mcp-server,mcp-host,sandbox-recipes,rpc-proxy`, so `mcp-host` drops out) and `CONTEXT_MAPPER_MINIMAL_INFRA_NAMESPACES` to `sandbox-ui` (was empty, which gave every runtime namespace the full infrastructure set). HCC does not delete NetworkPolicies it wrote before. If you listed `sandbox-ui` in `CONTEXT_MAPPER_RUNTIME_NAMESPACES` and left `CONTEXT_MAPPER_MINIMAL_INFRA_NAMESPACES` unset, `allow-hcc-api-egress-sandbox-ui` and `allow-k8s-api-egress-sandbox-ui` stay after the upgrade and are no longer reconciled. To reach the DNS-only set, delete them if they carry the label `clerum.io/managed-by=host-context-controller`. If you relied on the old runtime default, the HCC-labelled policies in `mcp-host` also stay; keep `deny-all-mcp-host` unless another deny-all covers that namespace (`deploy/base/mcp-host/networkpolicies.yaml` ships one). A fresh install that does not use `deploy/base` and leaves `CONTEXT_MAPPER_RUNTIME_NAMESPACES` unset gets none of the four namespace-wide baseline policies HCC used to write in `mcp-host` (`deny-all-mcp-host`, `allow-dns-egress-mcp-host`, `allow-hcc-api-egress-mcp-host`, `allow-k8s-api-egress-mcp-host`). `deploy/base/mcp-host/networkpolicies.yaml` holds the set `deploy/base` applies there instead, but do not apply that file as is: its `mcp-host` policy opens ports 443 and 80 to `0.0.0.0/0` with an empty `except` list, which `deploy/base/kustomization.yaml` fills through a `replacements` entry from `deploy/base/public-egress-exceptions.yaml`. Apply it through a kustomization that carries that resource and that `replacements` entry, or fill `except` with those ranges yourself, and patch `allow-k8s-api-egress-mcp-host`, which ships with the example address `10.109.0.1/32`, to your API server's IP. With the new runtime default HCC also manages `sandbox-ui`. It needs that namespace and HCC's Role and RoleBinding there (`deploy/base/sandbox-ui/`), or HCC fails its startup NetworkPolicy pass. `deploy/scripts/np-enforce-preflight.sh` reads either variable, when your overlay leaves it unset, as the new default whichever HCC is running: if your overlay leaves one unset, upgrade HCC before you run the preflight, because an older HCC still manages `mcp-host` and gives a listed `sandbox-ui` the Kubernetes API policy. `WORKFLOW_APPROVAL_MAX_TTL_SEC` defaults to `172800` (was `604800`); where it is unset, a workflow approval step with `timeoutSeconds` above `172800` now fails when the step starts, with `Approval request failed (400)`. `WORKFLOW_APPROVAL_READER_ENABLED_MEDIA` defaults to `telegram,slack,teams` (was `telegram,slack`).
- **Plugin image allowlist default.** `CONTEXT_MAPPER_ALLOWED_IMAGE_PREFIXES` and `CONTROL_API_ALLOWED_IMAGE_PREFIXES` default to `ghcr.io/evenfire-ai/,mongodb/,mcr.microsoft.com/,clerum/,registry.evenfire.ai/`: the `deploy/base` list plus the Evenfire registry. The placeholder Artifact Registry path `us-central1-docker.pkg.dev/your-gcp-project/clerum/` is no longer listed. An install that uses `deploy/base` sets the variables and sees no change. Where a variable is unset, images from `ghcr.io/evenfire-ai/` now pass the check; with `CONTEXT_MAPPER_ENFORCE_IMAGE_ALLOWLIST=true` or `CONTROL_API_ENFORCE_IMAGE_ALLOWLIST=true` they are accepted, and images under the placeholder path are refused.
- **Control UI proxy timeout.** `CONTROL_API_PROXY_TIMEOUT_MS` on control-ui defaults to `300000` (was `30000`), the value `deploy/base` already sets. It bounds the server-side proxy call from control-ui to control-api for every method except GET and HEAD, so event streams have no proxy timeout; GFS upload-v2 part requests use `CONTROL_UI_GFS_UPLOAD_PROXY_TIMEOUT_MS` instead. An install that uses `deploy/base` sees no change. Where the variable is unset, not a positive integer, or above `2147483647`, such a request now waits up to 5 minutes for control-api instead of 30 seconds. The browser keeps its own 30-second limit on ordinary requests. To keep the old behaviour, set it to `30000`.

### rpc-proxy default changes

v0.13.0 changes one rpc-proxy built-in default and makes
an invalid status or activity stream cap stop startup. A built-in default
applies when the variable is unset or empty in `rpc-proxy-config`.

| Variable                                 | Old default       | New default         |
| ---------------------------------------- | ----------------- | ------------------- |
| `RPC_PROXY_ARTIFACT_DOWNLOAD_TIMEOUT_MS` | `60000` ms (60 s) | `100000` ms (100 s) |

If `RPC_PROXY_ARTIFACT_DOWNLOAD_TIMEOUT_MS` is set in `rpc-proxy-config` or
`rpc-proxy-secrets`, that value wins and nothing changes. rpc-proxy reads both
through `envFrom`, the Secret last, so a key set in both takes the Secret's
value. The common case is a ConfigMap without the variable, which was added in
v0.11.0: rpc-proxy then used the old 60 s default and now uses 100 s. The timer
bounds the in-cluster transfer of an artifact body from the Host after the
Host's response headers arrive. It does not bound the client's download from
rpc-proxy. The largest body it has to move is
`RPC_PROXY_ARTIFACT_DOWNLOAD_MAX_MB` (50 MiB by default), because rpc-proxy
refuses a larger response. The Host's own 50 MiB limit applies to the file
before the Host redacts secrets, and redaction can make the response longer. The
slowest transfer that still completes is that cap divided by the timer: with the
default 50 MiB, about 0.83 MiB/s with the old 60 s and 0.5 MiB/s with the new
100 s.
When the Host has to be woken first, the transfer is also bounded by the
remaining request hold, which is at most 48 s (`MAX_REQUEST_HOLD_MS`).

rpc-proxy sends nothing to the client until it has the whole body, so the edge
waits for three phases in a row: the Host lookup against control-api and the
Host's response headers, each bounded by `RPC_PROXY_UPSTREAM_TIMEOUT_MS` (8 s by
default), and then this body timer. Behind Cloudflare, the origin read timeout
(125 s by default) ends the request with an HTTP 524 when the three take longer,
while rpc-proxy keeps reading. With the defaults the worst case is
8 + 8 + 100 = 116 s. Keep twice `RPC_PROXY_UPSTREAM_TIMEOUT_MS` plus
`RPC_PROXY_ARTIFACT_DOWNLOAD_TIMEOUT_MS` below your edge's timeout. If your
`rpc-proxy-config` started as a copy of the minikube ConfigMap, as
[the production guide](production.md) suggests, it sets `60000` and `300000`, a
worst case of 420 s: lower both before you serve it behind an edge. A copy taken
before v0.11.0 sets `RPC_PROXY_UPSTREAM_TIMEOUT_MS` to `60000` and
`RPC_PROXY_ARTIFACT_DOWNLOAD_MAX_MB` to `250` but not the download timer, so it
now waits up to 60 + 60 + 100 = 220 s (180 s before this release), above
Cloudflare's 125 s default: lower `RPC_PROXY_UPSTREAM_TIMEOUT_MS` so that the
sum stays below your edge's timeout (the 8 s default gives 116 s). A body at its
250 MiB cap also needs 2.5 MiB/s to finish within the 100 s timer. Confirming
the timeout of the operated zones is tracked in #1309.

The six stream caps below keep their defaults, but an invalid value is now a
startup error. rpc-proxy reads the value as a number, as it already does for its
timeouts, and stops with an error naming the variable unless that number is a
whole number of at least 1: `abc`, `0`, `-1`, `1.5`, `Infinity` and a value that
is only whitespace all stop it. A numeric form that evaluates to a whole number,
such as `1e3` or `0x10`, is accepted as that number, and there is no upper
limit. Each cap counts the open streams of one rpc-proxy pod, and
a new stream gets HTTP 429 once its count reaches the cap. Before this release
`abc` parsed as `NaN` and `Infinity` stayed unbounded, which turned the cap off
in both cases, while `0` rejected every stream and a whitespace-only value parsed
as `0` with the same effect.

| Variable                                      | Limits                                  | Default |
| --------------------------------------------- | --------------------------------------- | ------- |
| `RPC_PROXY_STREAM_MAX_CONCURRENT`             | Host status streams, all users          | `1000`  |
| `RPC_PROXY_STREAM_MAX_PER_USER`               | Host status streams per user            | `3`     |
| `RPC_PROXY_STREAM_MAX_PER_USER_HOST`          | Host status streams per user and Host   | `1`     |
| `RPC_PROXY_ACTIVITY_STREAM_MAX_CONCURRENT`    | Host activity streams, all users        | `1000`  |
| `RPC_PROXY_ACTIVITY_STREAM_MAX_PER_USER`      | Host activity streams per user          | `3`     |
| `RPC_PROXY_ACTIVITY_STREAM_MAX_PER_USER_HOST` | Host activity streams per user and Host | `1`     |

To keep the old artifact download timeout, set
`RPC_PROXY_ARTIFACT_DOWNLOAD_TIMEOUT_MS` in `rpc-proxy-config` before you roll
out the new image, and check every stream cap set in `rpc-proxy-config` or
`rpc-proxy-secrets` against the rule above. For the Secret, list its key names
only, for example
`kubectl -n rpc-proxy get secret rpc-proxy-secrets -o go-template='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}'`;
do not print its values. rpc-proxy reads these values at startup, so the new
default and the cap check apply when the new pods start.

### HCC NetworkPolicy pass bounds

This release bounds every host-context-controller (HCC) NetworkPolicy pass
(#1338). A pass is single-flight, so one pass that never finished used to block
every later pass. Two settings are new, `HCC_K8S_REQUEST_TIMEOUT_MS` and
`HCC_NETPOL_PASS_HARD_LIMIT_MS`; `deploy/base` sets neither, so both take their
code defaults. The table also lists the existing
`HCC_HOST_K8S_REQUEST_TIMEOUT_MS` (`deploy/base` sets `30000`), because the hard
limit now bounds it too:

| Variable                          | Default            | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HCC_K8S_REQUEST_TIMEOUT_MS`      | `30000`            | Deadline in milliseconds for each finite Kubernetes request of the NetworkPolicy, McpServer runtime and binding reconcilers, of the watcher's McpServer/Context and Secret clients, and of the list requests of the mcp-server SecretInformer and the Deployment informer. A timed-out request fails with error code `HCC_K8S_REQUEST_TIMEOUT`, and the pass fails and retries. It must be below `HCC_NETPOL_PASS_HARD_LIMIT_MS`. |
| `HCC_HOST_K8S_REQUEST_TIMEOUT_MS` | `30000`            | Deadline in milliseconds for each finite Kubernetes request on the Host convergence path, including Host work queued behind a Context. It must be below `HCC_NETPOL_PASS_HARD_LIMIT_MS`.                                                                                                                                                                                                                                          |
| `HCC_NETPOL_PASS_HARD_LIMIT_MS`   | `1800000` (30 min) | Longest a NetworkPolicy pass may run. It must be above `300000`, the 5-minute overrun mark.                                                                                                                                                                                                                                                                                                                                       |

All three accept plain decimal digits only. Unset or `""` means the default;
any other spelling (`3e4`, `+30000`, `030000`, `30000.0`, surrounding white
space) or a value out of range fails startup. HCC also refuses to start when
either request timeout is not below the hard limit: a request that runs to its
deadline would hold the pass to the hard limit and exit the process instead of
failing the pass. The
[HCC README](../../host-context-controller/README.md#networkpolicy) has the full
rules.

A pass still running after 5 minutes logs `networkpolicy-pass-overrun` and
increments `clerum_hcc_networkpolicy_pass_overruns_total{severity="warn"}`, and
again every 5 minutes. At the hard limit HCC logs
`networkpolicy-pass-hard-limit`, increments the same counter with
`severity="fatal"` and **exits with status 1**. Kubernetes restarts the
container, so the HCC pod's restart count grows, and the startup pass converges
again. Such a restart is expected behaviour, not a crash to roll back; look at
the `networkpolicy-pass-hard-limit` log line for the stage and the pending
effect the pass was waiting on.

The hard limit restarts HCC; it does not keep consumers serving until then.
Once a Context or McpServer changes while a pass is stuck, or when the stuck
pass is the startup pass, HCC's request lane answers 503. A pass stuck on a
Kubernetes request ends at its 30 s deadline and retries; when a retry
certifies within the mcp-host bound, no fleet is revoked. A pass stuck on
anything else stays stuck: mcp-host revokes each Host's MCP fleet `HCC_AUTHORITY_MAX_STALENESS_MS`
(180 s by default) after that Host's last successful poll, and mcp-proxy fails
readiness 300 s after its last successful poll, until HCC exits and its startup
pass certifies. Act on the first `networkpolicy-pass-overrun` line (5 minutes)
and treat the exit as the backstop.

Timeouts on the Host path now use the same error code and name as the other
bounded clients: `HCC_K8S_REQUEST_TIMEOUT` and `K8sRequestTimeoutError`, where
earlier releases used `HCC_HOST_K8S_REQUEST_TIMEOUT` and
`HostK8sRequestTimeoutError`. Update any log filter or alert that matches the
old names.

**RBAC.** The pass bounds need no change to the HCC Role, ClusterRole or their
bindings in `deploy/base`. The Deployment watch in the same release does: see
[HCC Deployment watch RBAC](#hcc-deployment-watch-rbac).

### HCC Deployment watch RBAC

host-context-controller (HCC) now watches its managed Deployments in `mcp-server`,
so its Role there needs `watch` on `deployments`. Apply the Role before you roll
the new HCC image. If your CD identity may not patch Roles, re-run
`deploy/scripts/bootstrap-rbac.sh` before upgrading.

If the image rolls first, the list succeeds, the watch answers 403, and the
informer retries at up to 30 s and logs an error line per attempt
(`event: deployment-informer-watch-forbidden`), with
`clerum_hcc_deployment_informer_running` at 0. HCC readiness does not depend on
the informer. While the informer is down, a rollout that converges after its
readiness budget is published at HCC's next re-read of the Deployment (every
60 s) instead of within seconds. Control UI can still report a false failure
for a credential rotation that converges between 120 s and 180 s when that
correction arrives after 180 s.

### Per-Host channel-reader RBAC

host-context-controller (HCC) now gives each Host's channel-reader its own
ServiceAccount, Role and RoleBinding, all named `channel-reader-<host>`, in the
channels namespace. The Role grants `list` and `watch` on CommunicationChannels
and `get` on only the own credentials Secret of each of the Host's
CommunicationChannels, `cc-<channel-name>-credentials`. HCC also writes a
`SecretResolved` condition to each CommunicationChannel's status, which Control
UI shows as the channel's credentials state.

A CommunicationChannel whose `spec.credentialsSecretRef` names another Secret,
for example one that several channels share, gets no grant for it. Its condition
is `False` with reason `ReaderAccessNotGranted`. The channel-reader of this
release also refuses such a channel itself, without reading the Secret, so the
refusal starts when the reader image rolls, even before the new HCC image. Once
any channel of the Host has a provider entry or provider settings, the Host's
reader reads the credentials of all of them: it leaves the refused channel out,
and it does not start when every channel that names a Secret is refused. control-api answers 400 when you save the channel with
that reference and 409 when you change its credentials.
Channels created in Control UI already use their own Secret. List the others
before you upgrade, in every namespace of the cluster: managed tenants keep their
channels in `channels-<slug>`. No output and no error means there is nothing to
repair in the cluster that `KCTX` names:

```bash
KCTX='<kubectl context of the cluster you upgrade>'
kubectl --context "$KCTX" get communicationchannels.clerum.io --all-namespaces -o json \
  | jq -r '.items[]
      | select(.spec.credentialsSecretRef != null
          and .spec.credentialsSecretRef.name != "cc-\(.metadata.name)-credentials")
      | "\(.metadata.namespace)/\(.metadata.name) -> \(.spec.credentialsSecretRef.name)"'
```

Until you repair a refused channel, the reader does not post the cron results
of jobs created in its Slack, Teams or Telegram conversations. Such a job
records the CommunicationChannel it was created through, and its results go out
only through that channel's adapter, which a refused channel does not have. The
reader logs `channel_adapter_missing` once and a
`No adapter for <medium>, cannot deliver cron result <id>` warning at every
poll, leaves the result in mcp-host and still delivers the results after it.
mcp-host keeps an unacknowledged result for 30 minutes after the end of its
run: a result is posted when you repair the channel within that time, and is
dropped after it. A job stored before mcp-host recorded the channel goes out
through the adapter of another channel of the Host that lists the same
conversation, or else through the Host's first adapter of the same medium, so
another channel's bot can post it. The reader sends no email cron results: it
has no recipient for them.

To repair one, see
[Credentials Secret name](../crds/communicationchannel.md#credentials-secret-name).

Before you roll the new HCC image:

1. Apply the CRDs, after the release floor check (steps 2 and 3 of the
   [general order](#general-order)). The CommunicationChannel CRD now declares `status.conditions`.
2. Apply the HCC channels Role (`host-context-controller-channels-runtime`). It
   gains `get`, `list`, `create` and `delete` on `serviceaccounts`, `roles` and
   `rolebindings`, `update` on `roles` and `rolebindings`, and `get` and `patch` on
   `communicationchannels/status`. If your CD identity may not patch Roles,
   re-run `deploy/scripts/bootstrap-rbac.sh`, or the RBAC sync step of your
   deployment pipeline.
3. Roll out the channel-reader image of this release together with or before
   the new HCC image: it is the `CONTEXT_MAPPER_CHANNEL_READER_IMAGE` value on
   the HCC Deployment. When it is unset, HCC uses the default built into its
   own image.

Managed (MCC) tenants run HCC with a channels namespace `channels-<slug>`, whose
HCC channels Role comes from MCC, not from `deploy/base`. Update that Role with
the same rules, including the `communicationchannels/status` grant, and install
the updated CommunicationChannel CRD in that cluster before the new HCC image
reaches the tenant.

If the image rolls first, every reader ServiceAccount, Role and RoleBinding call
answers 403 until the Role is applied: reader reconciles fail (error in the HCC
log, controller error `channel_reader_reconcile_failed`),
no reader Deployment is created, scaled or rolled, credential rotations are
logged and not rolled out, Host deletes and orphan sweeps fail on the reader
RBAC 403 after their other deletes ran, and a missing Host Secret is reported as
a reconcile exception. Running reader pods keep the shared ServiceAccount and
keep serving. Without the `communicationchannels/status` grant HCC logs each
refused status write; with the previous CRD the API server drops the status and
the credentials badge stays `Unknown`.

The five shared objects (ServiceAccount `clerum-channel-reader`, Role and
RoleBinding `clerum-channel-reader-secrets`, ClusterRole and ClusterRoleBinding
`clerum-channel-reader`) are no longer in `deploy/base`, and an overlay apply
does not delete them. Delete them only after the rollback window closes and the
pod check in [Running evenfire on your own cluster](production.md) passes; a
rollback after the deletion re-applies them first.

### HCC McpServer verdict changes

These host-context-controller (HCC) changes need no action unless you alert,
filter or report on the signals they name.

- **Fail-closed verdicts are persisted before the retract.** When an McpServer's
  Secret check fails closed (`SecretNotFound`, `SecretMissingKey`,
  `SecretAccessDenied`), HCC writes `SecretResolved=False` and `Ready=False`
  before it deletes the runtime. NetworkPolicy intent follows `SecretResolved`,
  so the server's allows are revoked from that write on, also when the
  Deployment delete then fails. The delete starts after both writes return.
  Each write is a status GET and PATCH, repeated up to three times only on a
  write conflict, and each call is bounded by `HCC_K8S_REQUEST_TIMEOUT_MS`
  (default 30 s), so a status endpoint that does not answer delays the delete
  by up to about 2 minutes at the default.
- **Restart comparison.** After a restart HCC compares the Secret it reads with
  the `clerum.io/credentials-revision` annotation of the managed Deployment, so a
  Secret changed while HCC was down no longer keeps a ready verdict over a
  transient failure of a later call. It costs one extra Deployment read per
  reconcile of a Secret-backed, ready McpServer until HCC's first completed sync
  of it. No CRD or RBAC change. If that Deployment read itself fails
  transiently, HCC has nothing to compare and keeps the verdict until a read
  succeeds: usually about 35 s for a single failure, up to about 330 s in
  uncommon conditions, and for the API outage plus up to about 330 s while the
  API keeps failing. A failed carried read is reported as
  `site=resource_sync` in `clerum_hcc_mcpserver_reconcile_call_failures_total`.
- **NetworkPolicy pass outcomes.** A NetworkPolicy pass that returns without
  certifying because the desired Context or McpServer inventory changed is now
  reported as
  `clerum_hcc_initial_convergence_pass_results_total{result="aborted-bump"}` and
  `clerum_hcc_initial_convergence_swallowed_total{sink="inventory-changed"}`.
  Before, it was counted as `aborted-authority` / `authority-lost`, which now
  mean only that a watch cache lost authority. A pass that ends with an
  inventory-changed error was already classified the same way (`aborted-bump`
  when the inventory moved, `aborted-authority` otherwise) and, as before,
  increments no `swallowed` series.
- **Secret informer metrics carry a `namespace` label.**
  `clerum_hcc_secret_informer_events_total` (labels `type` → `namespace`,
  `type`), `clerum_hcc_secret_informer_reconnects_total` and
  `clerum_hcc_secret_informer_running` (no label → `namespace`) now report
  their series per informer namespace (McpServer, channels and llm-hooks
  namespaces). Before, the three informers shared the same series: one each for
  the reconnects and running metrics, one per event `type` for the events
  metric. A query or alert on the bare name now returns one series per
  namespace for each of those: select a namespace or aggregate with
  `sum by (namespace)` (or `sum by (type)` for the events metric).
  `clerum_hcc_secret_informer_events_total` now counts events delivered to the
  consumer, where it used to count events received from the watch. Each
  informer namespace exposes `clerum_hcc_secret_informer_reconnects_total` at 0,
  `clerum_hcc_secret_informer_events_total` at 0 for `ADDED`, `MODIFIED` and
  `DELETED`, and `clerum_hcc_secret_informer_running` at 0 from the informer's
  construction. `clerum_hcc_deployment_informer_running` is also exposed at 0
  from construction, so a watch that never connects reads 0 instead of having
  no series.
- **Structured HCC watcher and dev-mode configuration logs.** HCC's watcher and
  dev-mode configuration lines are now structured JSON lines like the rest of
  HCC's log. The fixed part of the old text is the `msg` field. An error that
  used to follow that text is now the `err` field (`err.name`, `err.message`,
  the stack frame lines as `err.stack`, a string or numeric `err.code`, and an
  Error cause as `err.cause`; the response `body` and `headers` of a Kubernetes
  API error are not copied as fields); a Kubernetes API status code and
  response body are in `err.message`, not in `msg`. Dev-mode configuration lines log `hasUrl`
  instead of the URL and `errorName` instead of a parse error's message. Update
  log filters anchored on the start or end of those lines, and filters that
  matched the text and the error as one string.

### Numeric settings in plain digits

Twelve numeric settings now follow the plain-digit rule of the HCC pass bounds:
unset or `""` means the default, and any other value must be plain decimal
digits, or the component refuses to start.

| Component               | Variables                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| host-context-controller | `HCC_EXTERNAL_EGRESS_DNS_TIMEOUT_MS`, `CONTEXT_MAPPER_HEARTBEAT_POLL_MS`, `HCC_HOST_FULL_RECONCILE_CONCURRENCY`                                                                                                                                                                                                                                                       |
| mcp-host                | `CLERUM_STATELESS_HEARTBEAT_INTERVAL_MS`, `CLERUM_DYNAMIC_TOOLS_THRESHOLD`, `MCP_CATALOG_BOOTSTRAP_WAIT_BUDGET_MS`, `MCP_CATALOG_BOOTSTRAP_PROBE_TIMEOUT_MS`, `MCP_CATALOG_BOOTSTRAP_CONNECT_TIMEOUT_MS`, `MCP_CATALOG_BOOTSTRAP_NEGATIVE_TTL_MS`, `MCP_CATALOG_BOOTSTRAP_FAILURE_TTL_MS`, `MCP_CATALOG_BOOTSTRAP_PROBES_PER_MIN`, `MCP_CATALOG_BOOTSTRAP_BACKOFF_MS` |

Values that used to be accepted and now stop the pod: surrounding white space,
`+5000`, `05000`, `5e3`, `0x1388`, `5000.0` (for
`HCC_HOST_FULL_RECONCILE_CONCURRENCY`, whose range is 1 to 8, the same forms of
an in-range value, such as `+5` or `05`), and for the catalog-bootstrap
variables and `CLERUM_DYNAMIC_TOOLS_THRESHOLD` also a fraction such as `2000.5`
(the threshold used to truncate it). `CONTEXT_MAPPER_HEARTBEAT_POLL_MS`,
`CLERUM_STATELESS_HEARTBEAT_INTERVAL_MS`, `CLERUM_DYNAMIC_TOOLS_THRESHOLD` and
the catalog-bootstrap variables also used to accept a value above
9007199254740991 (for example `99999999999999999999`); it now stops the pod.
`CONTEXT_MAPPER_HEARTBEAT_POLL_MS` and `CLERUM_STATELESS_HEARTBEAT_INTERVAL_MS`
also stop the pod above 2147483647, the largest delay a timer holds; a larger
value used to make the poll or the heartbeat fire after about 1 ms. The same
bound applies to `MCP_CATALOG_BOOTSTRAP_WAIT_BUDGET_MS`,
`MCP_CATALOG_BOOTSTRAP_PROBE_TIMEOUT_MS` and
`MCP_CATALOG_BOOTSTRAP_CONNECT_TIMEOUT_MS`: a larger wait budget or probe
timeout used to end after about 1 ms, and a larger connect timeout used to fail
every catalog-bootstrap connection.
A value of only white space used to
mean the default for the HCC variables and `CLERUM_STATELESS_HEARTBEAT_INTERVAL_MS`;
it now stops the pod. `deploy/base` sets the three HCC variables in plain
digits, the minikube overlay sets `CONTEXT_MAPPER_HEARTBEAT_POLL_MS` in plain
digits, and neither sets any of the mcp-host ones.

A value that used to be replaced by the default with a warning
(`CLERUM_DYNAMIC_TOOLS_THRESHOLD`: `0`, a negative number, text or `0x3c`) now
stops the Host at startup; `60abc` used to become `60` and now stops it too.

`""` now means the default for the catalog-bootstrap variables; it used to stop
the Host.

The rule covers only the variables in the table. The other external-egress
settings of HCC (`HCC_EXTERNAL_EGRESS_RESYNC_SEC`, `HCC_EXTERNAL_EGRESS_OVERLAP_SEC`,
`HCC_EXTERNAL_EGRESS_REFRESH_FLOOR_SEC`, `HCC_EXTERNAL_EGRESS_MAX_ENTRIES`) keep
their unsigned-digits rule, which still accepts leading zeros such as `05000`.

### mcp-host authority staleness floor

mcp-host keeps its MCP fleet while host-context-controller (HCC) is unreachable
for at most `HCC_AUTHORITY_MAX_STALENESS_MS` after the last successful HCC poll.
Before this release mcp-host only required that bound to be above
`CLERUM_CONTEXT_MAPPER_POLL_INTERVAL`. A bound that small tolerates no missed
poll, so a short HCC restart could revoke every healthy Host fleet (#1350). In
cluster mode mcp-host now refuses to start unless the bound, after the 600000 ms
cap, absorbs two missed polls:

```
HCC_AUTHORITY_MAX_STALENESS_MS >= interval + 2 × max(interval, 10000) + 10000 + 1000
```

`10000` is the inventory request timeout and `1000` a scheduling allowance, both
in milliseconds. At the default 30000 ms interval the minimum is 101000 ms.

The bound is measured on the wall clock. A step of the Host's clock moves it:
after a forward step, the next failed poll can revoke the fleet before the bound
has passed; after a backward step, the revocation comes later by the size of
the step.

The poll interval must be a positive whole number of milliseconds in plain
digits, at most 2147483647, in every mode, including dev mode. `30s`, `3e4` and
`30_000` used to be read as 30 ms, 3 ms and 30 ms, and now stop startup. So do
`030000`, ` 30000`, `+30000` and `30000.5`, which work today as 30 s.

`HCC_AUTHORITY_MAX_STALENESS_MS` also accepts plain digits only, in every mode.
Unlike the poll interval, an empty value is not an error: unset or `""` means
the 180000 ms default, while an empty poll interval stops startup. It used to be read with
`parseInt`: `abc`, `0` or `-5` fell back to the default with a warning, and
`180s` or `1e5` were read as 180 ms and 1 ms (in dev mode they started that
way). Every such value now stops startup.

The rule also caps the poll interval. With the default
`HCC_AUTHORITY_MAX_STALENESS_MS` (180000 ms) the poll interval may be at most
56333 ms. A larger interval needs a larger bound, up to the 600000 ms cap, which
allows intervals up to 196333 ms. The general ceiling is
`floor((bound − 10000 − 1000) / (1 + 2))` for intervals of at least 10000 ms.

The 101000 ms floor is a validity check, not a recommended value. Keep the
180000 ms default, which absorbs four missed polls: HCC outages longer than two
polls have been observed. The minikube `mcp-host-config` set `60000` before this
release. If your `mcp-host-config` started as a copy of it, raise
`HCC_AUTHORITY_MAX_STALENESS_MS` or remove the key before you roll out the new
mcp-host image; otherwise every Host refuses to start. mcp-host reads both
values at startup through `envFrom`, so a ConfigMap change applies when each
Host pod starts again.

### Desktop floor for the GFS watch

The External REST API no longer serves `GET /api/v1/entity-changes/stream`. It
answers 404, like any unrouted path. Desktop Apps that include the GFS watch
client use the GFS watch routes instead. Older Desktop Apps keep requesting the
retired stream and treat the 404 as a transient error: they retry in the
background every 15 to 18 s until the app is updated. Those apps get no live
refresh and show no error, so users are not told that the view has stopped
updating. Each one sends three to four requests per minute that fail with 404.

`minimumDesktopVersion` is what makes those apps show **Desktop update
required**. `prepare-release.mjs` changes it only when you pass the flag, so cut
the first release that contains the GFS watch with the flag set to that
release's own version:

```bash
node scripts/release/prepare-release.mjs --version X.Y.Z --release-id vX.Y.Z \
  --minimum-desktop-version X.Y.Z
```

For a patch release, also pass `--service-counters` or `--no-service-counters`
(see [How service counters are bumped](#how-service-counters-are-bumped)).

You cannot raise the floor ahead of the release in a feature branch. The script
refuses a floor above `--version`, and it refuses a `--version` that is not
greater than the Desktop App version already committed.

Before that release is cut, only a cluster deployed from `dev` serves the new
routes. Older Desktop Apps pointed at such a cluster lose live updates in the
same way.

### Channel attachments rollout order

Roll the images in this order:

1. mcp-host (`CONTEXT_MAPPER_HOST_IMAGE` on host-context-controller), and wait
   until every Host pod runs it.
2. channel-reader (`CONTEXT_MAPPER_CHANNEL_READER_IMAGE`), and wait until every
   `channel-reader-<host>` Deployment has rolled.
3. workflow-approval-request-reader.

Out of order, file messages degrade only during the window. With a new
workflow-approval-request-reader and an old channel-reader, Slack and Teams file
messages get the "attachments are temporarily unavailable" notice. With a new
channel-reader and an old mcp-host, a message whose files all fail before
upload loses the per-file failure notice. Text-only messages are unaffected by
the image order.

During the rollout in the order above there are two short-lived effects.
Between the mcp-host and channel-reader rollouts, if control-api becomes
unreachable between the authorization of a channel message and its admission,
the old channel-reader drops that message with no reply (its log shows
`Failed to process message: HTTP 503`); the user resends it. Between the
channel-reader and workflow-approval-request-reader rollouts, an old
result-download button (posted by a release built before mid-July 2026)
accepts one click per message for 10 minutes; another person's click in that
time is ignored and can be repeated after the rollout.

This release changes which messages share an agent session, and sessions are
not migrated. A conversation in progress in a Slack direct message with
`replyInThreads: true`, a Teams personal or group chat, a thread in a Slack
channel, private channel or group DM with `replyInThreads` false or unset, or a
Teams channel thread continues in a new session, without its earlier turns.
Slack direct messages with `replyInThreads` false or unset keep their session.

- Slack direct messages and Teams personal or group chats: one session per
  sender for the whole chat. Before, in Teams chats and in Slack direct
  messages with `replyInThreads: true`, the session followed the message's
  reply target, so a new message could start a session of its own (in Slack,
  every new top-level message did). Slack direct messages with
  `replyInThreads` false or unset already had one session per sender.
- Slack channels, private channels and group DMs with `replyInThreads` false or
  unset: a message inside a thread uses that thread's own session, and the
  agent's reply is posted in that thread. Before, it shared the sender's channel
  session. In this release, workflow-approval decision notices still post at the
  top level; later releases post them in that thread too.
- Teams channels: one session per sender and thread, keyed by the thread's root
  post.

The Teams channel change starts when mcp-host rolls (step 1): from then on a
Teams channel thread continues in a new session. The Slack direct message and
Teams personal or group chat changes start when channel-reader rolls (step 2).
The Slack channel thread change starts when workflow-approval-request-reader
rolls (step 3).

A Slack app installed before this release lacks the `files:read` bot scope:
add it and reinstall the app (see "Upgrading to file attachments" in the Slack
how-to). Until then text messages work and every shared file is reported to the
user as not readable.
While workflow-approval-request-reader itself rolls to this release, a Slack
post with a file that a pod of the previous release receives can be answered
without its files, because that release does not read Slack files; resend it.

`clerum-channel-reader-config` gets `CLERUM_CONVERSATION_QUEUE_MAX_DEPTH` and
`CLERUM_CONVERSATION_QUEUE_MAX_TOTAL` before, or together with, the new
channel-reader image. A channel-reader pod that starts without them exits at
config load and restarts until they arrive.

### File-read hooks and `json_transform`

`json_transform` can read a workspace JSON file through its `file` argument.
Guardrail `file_read` rules apply to those reads, but hooks are not called for
them: a `preToolUse` hook receives the real call, named `json_transform`. If a
hook enforces your file-read policy by matching `file_read`, extend it to
`json_transform` calls that carry a `file` argument, or express the policy as
`file_read` rules before you upgrade. See
[`file_read` rules cover `json_transform` file reads](../how-to/configure-guardrails.md#file_read-rules-cover-json_transform-file-reads).

### Slack email linking rollout order

v0.14.0 links a Slack sender to the Evenfire user with the same email,
except guests, bots and deactivated accounts, adds migrations
`0163_external_channel_identities`, `0164_delivery_claimed_medium`,
`0165_external_channel_remembered_senders`,
`0166_workflow_approval_link_code_unique` and
`0167_communication_channel_thread_participation`, and gives each
communication channel in a conversation its own agent session. Follow this
order.

Before you upgrade:

1. Add the `users:read.email` bot scope to every Slack app that serves a
   communication channel, reinstall each app, and re-check the bot token stored
   in each channel, since a reinstall can issue a new one. The steps are in
   [Turn on email linking](../how-to/connect-slack.md#turn-on-email-linking).
   Leave the scope out only in a
   [workspace your company does not administer](../how-to/connect-slack.md#workspaces-your-company-does-not-administer).
   The release you run now does not read the scope, so you can add it at any
   time before the upgrade. After the upgrade, a Slack channel without the scope
   links nobody new, its edit page shows an error that names the scope, and a
   pending task of a user you retire is not ended through that channel: it stays
   pending until the scope is added. Until then, no message from a sender who
   is not linked is processed, and the app tries to tell them so at most once a
   minute in each conversation, without naming the scope. Each such message
   repeats the read of the channel, the read of its bot token Secret and a call
   to Slack's `auth.test`.
2. Find Slack accounts linked to two Evenfire users and remove the extra links:
   [Before upgrading: Slack accounts linked to two users](../how-to/connect-slack.md#before-upgrading-slack-accounts-linked-to-two-users).
   Migration `0163_external_channel_identities` stops on such an account. The
   migration Job then fails, the deploy stops before the new control-api image
   rolls out, and the old control-api keeps serving. Remove the links and deploy
   again.
3. Apply every Role, RoleBinding and NetworkPolicy of this release before the
   images move. host-context-controller moves each per-Host channel-reader and
   mcp-host Deployment. When it lacks a permission, the Host reconcile fails
   and it logs `Fleet reconcile failed for Host`; the check after the apply
   shows whether every Host moved. If you deploy from
   rendered manifests, `kubectl diff -f <your rendered manifests>` lists every
   object that is not applied yet. Then check the controller's permissions:

   ```bash
   SA=system:serviceaccount:control-plane:host-context-controller
   kubectl auth can-i get deployments.apps/rpc-proxy -n rpc-proxy --as="$SA"
   kubectl auth can-i watch deployments.apps -n mcp-server --as="$SA"
   kubectl auth can-i create deployments.apps -n channels --as="$SA"
   kubectl auth can-i create deployments.apps -n mcp-host --as="$SA"
   ```

   Each command prints `yes`. For a full check, compare
   `kubectl auth can-i --list -n <namespace> --as="$SA"` with the Role in
   `deploy/base/<namespace>/rbac.yaml` for `channels`, `gfs`, `llm-hooks`,
   `mcp-host`, `mcp-server`, `rpc-proxy`, `sandbox-recipes` and `sandbox-ui`.

Roll the images in this order:

1. control-api. A migration Job applies migrations
   `0163_external_channel_identities`, `0164_delivery_claimed_medium`,
   `0165_external_channel_remembered_senders`,
   `0166_workflow_approval_link_code_unique` and
   `0167_communication_channel_thread_participation` before the new image
   rolls out.
   control-api runs one replica with the `Recreate` strategy, so the old and the
   new pod never serve at the same time. The old image can still serve the
   migrated schema: from the end of the migration Job until the rollout replaces
   its pod, and after a rollback. A plugin notification that a channel claimed in
   the 30 seconds before the new control-api serves, or across a rollback, can be
   sent twice: the new control-api accepts the acknowledgement only for the
   medium and the channel it recorded when it claimed the delivery, so the
   channel claims it again.

   Migration `0166_workflow_approval_link_code_unique` lets one unfinished
   Slack or Teams verification in Profile hold a six-digit code of its medium at
   a time. The migration ends the unfinished verifications that share a code
   with another one; those users start verification again in Profile. While the
   old image serves the migrated schema, starting a verification can fail with
   a server error when the drawn code is still held by an unfinished one,
   including an expired one; no account is linked to the wrong user, and the
   user starts again. A Slack code that the old image confirms on the migrated
   schema links only that conversation: after the upgrade, unless email linking
   links them, the person's other conversations are not linked, and approval
   requests for workflow runs asked for in a Slack conversation do not reach
   them in Slack. An approval request that is not tied to a conversation can
   still be sent to the confirmed conversation. They fix both by linking again
   with a code.

2. channel-reader (`CONTEXT_MAPPER_CHANNEL_READER_IMAGE` on
   host-context-controller), and wait until every `channel-reader-<host>`
   Deployment has rolled.
3. mcp-host (`CONTEXT_MAPPER_HOST_IMAGE` on host-context-controller), and wait
   until every Host pod runs it.
4. control-ui. Before control-api has rolled, the channel edit page cannot read
   the Slack permission and shows that it cannot verify it, and the user page
   tab **Approval DMs** (named **Linked accounts** from the release that checks
   email links again) shows an error instead of the approval list.
5. External REST API, then Profile UI. Before control-api and the External REST
   API have rolled, the Profile UI page **Social channels** shows an error
   instead of the approval list.

A Slack link removed while an image older than this release serves the migrated
schema comes back once the new image serves. This covers a removal between the
end of the migration Job and the control-api rollout, and one made after a
rollback. The older image disables only the account of the conversation, and the
link in `external_channel_identities` stays active, so the person's next message
restores the account. Remove those links again after the upgrade.

When a Slack CommunicationChannel's `spec.hostRef` changes, control-api can
accept delivery claims, and acknowledgements and failures of plugin
notifications, from the previous Host for up to 30 seconds, because it keeps
each channel's Host in memory for that time. Acknowledgements and failures of
conversational approvals have no such limit: control-api checks the Host that
asked for the approval, not the channel's current Host. Linking and resolving
senders reads the Host live.

Deploy channel-reader before mcp-host for this release. With a new mcp-host and
an old channel-reader, two communication channels of one Host that serve the
same conversation get separate sessions, but the old channel-reader still
groups their pending approvals together: when the second channel asks a person
for an approval, the old channel-reader can drop the first channel's pending
approval for that person in that conversation. The opposite pair, a new
channel-reader with the old mcp-host, can keep the first channel's approval
prompt after that approval has ended, when the second channel asks: for up to
10 minutes after it was posted, a click on it reaches mcp-host, which refuses
it because no approval is pending.

An upgrade that skips this release and goes straight to one with the
[Slack conversation read](../how-to/connect-slack.md#upgrade-order) rolls
mcp-host before channel-reader instead. With a new channel-reader and an old
mcp-host, a Slack mention or a thread reply without one gets a `host_upgrading`
reply whenever the read finds an earlier message to classify. The dropped
approval described above can then happen until channel-reader has rolled, so
keep the time between the two short.

The order above still has a window. From the control-api rollout until mcp-host
has rolled, every Slack notification that channel-reader claims stops: workflow
approval requests and updates, run results and plugin notifications. control-api
refuses the old components' delivery claims with
`communication_channel_ref_required`, and the old mcp-host refuses the new
channel-reader's claims. The reverse pair stops them too: a new mcp-host answers
every Slack claim of an old channel-reader with
`400 communicationChannelRef is required`, which happens when channel-reader is
rolled back alone or when both roll at the same time. This window is accepted:
no component accepts the old claim for one more release. It belongs to the
upgrade that crosses this release, not to later ones. Once both have rolled:

- an approval request is sent only while it is still pending and has not
  expired, so a request that expires, is cancelled or is decided elsewhere
  during the window never reaches Slack. For a workflow run asked for in a Slack
  conversation, the Host waits 3 minutes for the decision and cancels the
  request only when that wait ends, so most of those asked for during the window
  are cancelled before they can be sent, and the person has to ask again. A
  request is not cancelled when the Host stops waiting earlier: its pod is
  replaced while it waits, which happens to requests made in the last 3 minutes
  before the Host rolls, or its status read fails, which can happen while
  control-api rolls. Such a request stays pending for 24 hours by default
  (`WORKFLOW_APPROVAL_DEFAULT_TTL_SEC`), is sent to Slack once both have rolled,
  and approving it creates the run. A request made by asking again is a
  separate one;
- an approval update (for example approved or denied) is sent only within
  5 minutes of the change, so an update older than that is lost;
- a run result is sent late, if it is less than 7 days old;
- a plugin notification is sent late, if it is less than 72 hours old.

Keep the time between the control-api and mcp-host rollouts short, and check
right after the apply that host-context-controller moved every Host:

```bash
kubectl -n control-plane set env deployment/host-context-controller --list \
  | grep -E '^CONTEXT_MAPPER_(CHANNEL_READER|HOST|DESKTOP)_IMAGE='
kubectl -n channels get deployments \
  -l app=channel-reader,clerum.io/managed-by=host-context-controller \
  -o custom-columns='NAME:.metadata.name,IMAGE:.spec.template.spec.containers[?(@.name=="channel-reader")].image,READY:.status.readyReplicas,WANTED:.spec.replicas'
kubectl -n mcp-host get deployments \
  -l clerum.io/managed-by=host-context-controller,clerum.io/host \
  -o custom-columns='NAME:.metadata.name,IMAGE:.spec.template.spec.containers[?(@.name=="mcp-host")].image,READY:.status.readyReplicas,WANTED:.spec.replicas'
kubectl -n control-plane logs deployment/host-context-controller --since=15m \
  | grep -c 'Fleet reconcile failed for Host'
```

- The first command lists the images the controller pins. It shows only
  variables set on the Deployment itself, not those from `envFrom`. If
  `CONTEXT_MAPPER_CHANNEL_READER_IMAGE` or `CONTEXT_MAPPER_HOST_IMAGE` is not
  set at all, the controller uses its built-in default, which is not this
  release's image: set it.
- Every `channel-reader-<host>` row shows the pinned channel-reader image, and
  every Host row shows the pinned mcp-host image, or the desktop image for a
  desktop Host. READY equals WANTED. A Deployment scaled to 0 (a Host without
  communication channels, or a suspended stateless Host) shows no READY value, and its
  image must still match.
- The last command prints `0`.

Run the mcp-host check in the namespace of your Host resources if it is not
`mcp-host`.

After the deploy:

- Each Slack, Teams and Telegram conversation starts a new agent session once,
  with its first message after the deploy. Sessions are not migrated: the new
  session does not have the earlier turns.
- The channel attachments of the old session cannot be read from the new
  session.
- Workspace files and daily logs are kept, and the new session can read them.
- A task that was paused for an approval before the deploy continues in its old
  session once the approval is decided. A new message in that conversation
  meanwhile goes to the new session.
- A scheduled job created in a Slack, Teams or Telegram conversation before the
  deploy keeps running in that conversation's old session: its runs do not see
  the new session's turns. To move a job to the new session, delete it and
  create it again from the conversation after the deploy.

### Teams directory ids

This section covers the upgrade from v0.14.0 to the release that links Teams
senders by their Microsoft Entra object id. Against v0.14.0 that change adds two
migrations, `0169_workflow_approval_link_code_limits` and
`0170_workflow_approval_medium_directory_user_id`; the migrations from
`0163_external_channel_identities` to `0168_session_catalog` shipped in
v0.14.0. After this upgrade every Teams user links again.

Roll the images in this order:

1. workflow-approval-request-reader. It reads the object id from each Teams
   activity and passes it on. The v0.14.0 control-api, mcp-host and
   channel-reader do not check for it, so Teams works as before until step 2,
   with two exceptions: the reader drops an activity whose object id is not a
   GUID, and it refuses with HTTP 401 a request whose service URL it does not
   accept, as described below. If a team or chat already accepted the app
   permissions of
   [Teams thread follow-ups](#teams-thread-follow-ups-rollout-order), read that
   section first.
2. control-api. A migration Job applies
   `0169_workflow_approval_link_code_limits` and
   `0170_workflow_approval_medium_directory_user_id` before the new image rolls
   out.

   Migration `0170_workflow_approval_medium_directory_user_id` adds the
   nullable column `provider_directory_user_id` to
   `workflow_approval_medium_accounts`. No row has a value before the
   migration, so it disables every active Teams row, clears
   `preferred_account_id` in each notification preference that points to one
   of those rows, and logs both counts. The preferred medium of those
   preferences is kept. It then rebuilds the two unique indexes of active rows:
   Teams moves to the index that includes the CommunicationChannel ref, which
   Slack already used, and the other index now covers only the remaining
   media. Slack, Telegram and other rows are not changed, and a second run
   changes nothing. Its first statement adds a column, so reads and writes of
   `workflow_approval_medium_accounts` wait from that statement until the
   migration commits. The same transaction reinstalls the
   `workflow_runs_notify` trigger, so queries on `workflow_runs` can wait too.
   Each lock wait is limited to 10 seconds and each statement to 15 seconds.
   When a lock wait runs out, the Job pod runs the migration again, at most
   twice more. If those runs fail too, the Job starts a new pod, at most twice,
   so the migration runs at most nine times within the Job deadline of 300
   seconds, and then the deploy fails. A rollback does not reverse the
   migration: there is no down migration, and the rows it disabled stay
   disabled.

   Migration `0169_workflow_approval_link_code_limits` records the Host that
   issued each Telegram verification and lets one unfinished Telegram
   verification in Profile hold a six-digit code at a time. It ends every
   unfinished Telegram verification; no row is deleted, and those users start
   verification again in Profile. Its first statement adds a column, so reads
   and writes of that table wait from that statement until the migration
   commits. While the old control-api image serves the migrated schema, from
   the end of the migration Job until the rollout and after a rollback, it can
   still start and finish Telegram verifications with the codes it issues. A
   user whose code the other image refuses starts again in Profile. After the
   upgrade, a Telegram code is confirmed only through a Host that owned the
   channel of the verification when the code was issued: control-api finds
   only the verifications issued by the caller's Hosts, then checks with one
   read of that channel that the caller still owns it. A code issued before
   its channel moved to another Host is not found through the new Host; the
   user starts again in Profile. A confirmed code then records the Telegram
   target on the same channel, and that update reads the channel again.

3. mcp-host (`CONTEXT_MAPPER_HOST_IMAGE` on host-context-controller), then
   channel-reader (`CONTEXT_MAPPER_CHANNEL_READER_IMAGE` on
   host-context-controller), with as little time between them as you can.
   Before channel-reader, restart `nginx-workflow-approval-gateway` as in
   [Upgrade order](../how-to/connect-slack.md#upgrade-order).
   Wait until every Host pod and every `channel-reader-<host>` Deployment runs
   this release; the commands in
   [Slack email linking rollout order](#slack-email-linking-rollout-order)
   check both.

control-api goes before channel-reader and mcp-host because the v0.14.0
control-api refuses their Teams notification claims with
`provider_channel_id_required`. workflow-approval-request-reader goes first
because the v0.14.0 images accept what it sends, which keeps it out of the
window below. For Teams, channel-reader and mcp-host stop the same flows in
either order; mcp-host goes first because the same release adds the Slack
conversation read, which needs it (see
[Upgrade order](../how-to/connect-slack.md#upgrade-order)).

Each Teams flow needs a different set of images of this release. Until step 2,
Teams works as in v0.14.0, except for the two step 1 refusals above. From the
control-api rollout:

- **Typed messages.** control-api answers every Teams sender, linked before or
  not, with 404 `medium_account_not_found`, and channel-reader replies that the
  account is not linked and points to Profile. A message can link a person
  again only once workflow-approval-request-reader, channel-reader and mcp-host
  all run this release, because each of them carries the object id to
  control-api.
- **Connect Teams codes.** control-api refuses every code with HTTP 409
  `teams_directory_id_missing` until the same three run this release. The
  channel-reader of this release tells the person that Teams sent no directory
  ID; the v0.14.0 channel-reader replies that the verification failed.
- **Approval buttons.** A click is refused with HTTP 403
  (`account_not_verified` or `medium_identity_not_verified`) until the person
  has linked again. The click itself needs only workflow-approval-request-reader
  and control-api of this release, but nobody can link again before
  channel-reader and mcp-host have rolled too.
- **Notifications**: approval requests and updates, run results and plugin
  notifications. Every Teams claim fails until both channel-reader and mcp-host
  run this release. control-api refuses the v0.14.0 mcp-host's Teams claims
  with `communication_channel_ref_required`, the v0.14.0 mcp-host answers this
  release's channel-reader with `400 providerChannelIds are required`, and this
  release's mcp-host answers the v0.14.0 channel-reader with
  `400 communicationChannelRef is required`. workflow-approval-request-reader
  takes no part in claims. Once both have rolled, a delivery queued during the
  window is sent only to a person who has linked again, only if it has not
  expired, and, for an approval request, only while the request is pending.

So no Teams flow works from the control-api rollout until step 3 ends, and
after step 3 each person gets Teams back once they link again.

A person links again in one of two ways:

- **By email, on their first message.** control-api links the Teams account
  at once, with no code, when all of these hold:
  - the message comes from the Teams tenant set on the channel, and Teams
    reports the member in that tenant;
  - the member is not a guest;
  - Teams reports an email for the member, and exactly one active Evenfire
    user has that email, ignoring letter case;
  - that user can use the channel: its Host is one of their agents, and, unless
    the channel is open to everyone, its `spec.access` names them or one of
    their teams.

  Evenfire trusts the email that the channel's tenant reports for its members.
  An administrator of that tenant who gives a member the email of an Evenfire
  user who can use the channel links that member to that user.

- **With a Connect Teams code** from Profile, sent in the conversation.

For runs asked for in a Teams conversation of the channel, a person linked
only by email gets approval requests, approval updates and run results in
Teams, but no plugin notifications. A plugin notification goes only
to a conversation the person confirmed with a **Connect Teams** code in that
channel, and only when channel fallback is on in their notification
preferences. To get plugin notifications in Teams, they also use a code.

A Teams approval request whose binding has no CommunicationChannel ref matches
no claim of this release: it is never sent, and its deliveries stay queued or
retrying. The v0.14.0 mcp-host writes the ref when the message that asked for
the run names its CommunicationChannel; a request created through an older
mcp-host has none.

While the v0.14.0 control-api serves the migrated schema, from the end of the
migration Job until the rollout replaces its pod and after a rollback, a
**Connect Teams** code it confirms writes a Teams row without an object id.
This release does not match such a row. The row is disabled, with its
preferences cleared, when that person's next Teams message in that
conversation and channel carries an object id and is linked; a
**Connect Teams** code in that conversation and channel updates it in place
instead.

Removing a Teams account now ends the person's Teams link, as removing a Slack
account does. **Delete connection** in the Profile UI, **Revoke** in the Control
UI and retiring the user disable every active Teams row with the same tenant
and object id, not only the row of that conversation. **Revoke** on a row
without an object id disables only that row. A later release makes **Revoke**
end every link of the person in the tenant: see
[Exclusions from external channels](#exclusions-from-external-channels).

Rolling back one image:

- **control-api.** The v0.14.0 control-api refuses the Teams claims of this
  release's mcp-host with `provider_channel_id_required`, so Teams
  notifications stop. It matches Teams rows by the Teams user id of the
  conversation, so a person who linked again after the upgrade is still
  recognised in the conversations they linked in; a person who had not linked
  again stays unlinked. Codes it confirms write rows without an object id, as
  described above.
- **mcp-host or channel-reader.** Teams notifications stop with
  `400 providerChannelIds are required` (mcp-host rolled back) or
  `400 communicationChannelRef is required` (channel-reader rolled back). Every
  Teams message, from a linked person or not, gets the reply for an unlinked
  account, and every code is refused with `teams_directory_id_missing`.
- **workflow-approval-request-reader.** Teams buttons are refused with HTTP
  403, every Teams message gets the reply for an unlinked account, and every
  code is refused with `teams_directory_id_missing`. Notifications keep
  working.

No test starts the v0.14.0 images on the migrated schema. The tests run only
the previous image's account statements against it, so the rollback effects
above are read from the code, not tested.

channel-reader accepts a Teams service URL only on `https://smba.trafficmanager.net`,
without credentials or a port. Earlier releases also accepted any
`botframework.com` or `trafficmanager.net` host. Before you upgrade, check that
each `serviceUrl` in the `spec.teams` list of your Teams CommunicationChannels
uses that host. channel-reader takes a conversation's address from its
`serviceUrl` in the channel's `spec.teams`, from a message received since it
started, or from the approval request. It does not keep an address on another
host from a message or a request. Approval requests created through this
release's mcp-host carry the address of their conversation; those created
through the v0.14.0 mcp-host carry none, and plugin notifications never carry
one. A reply or a notification to a conversation without an address fails with
`teams_service_url_missing` in the channel-reader log, and one whose address
is on another host fails with `teams_service_url_unsupported`.

workflow-approval-request-reader accepts a Teams request only when the
activity names a service URL, the token's signed service URL is the same URL,
and that URL is on `https://smba.trafficmanager.net`, over HTTPS, without
credentials or a port. Earlier releases checked the signed service URL only
when the activity named one, and accepted any host. A Teams request whose
activity has no `serviceUrl`, or whose body does not parse, now gets HTTP 401
`teams_activity_service_url_missing`. A signed service URL on another host,
including the service hosts of other Microsoft clouds, or with `http`,
credentials or a port, gets HTTP 401 `teams_service_url_not_allowed`. The
reader logs neither refusal. This applies from step 1 of the order above.

### Teams thread follow-ups rollout order

This section covers the release that lets a Teams bot answer replies in a thread
it follows without a mention. What people see is in
[Who is answered](../how-to/connect-teams.md#who-is-answered).

The order depends on whether any team or chat has already accepted the app
permissions `ChannelMessage.Read.Group` or `ChatMessage.Read.Chat`, for example
an app that was installed with them before this release. With them Teams
delivers every message, also a typed `/approve` that names no bot.

**No team or chat has accepted the permissions.** Roll the images in this
order, and wait for each step to finish before the next:

1. control-api. It adds the internal route that tells the reader whether the bot
   follows a thread. The previous reader does not call it.
2. workflow-approval-request-reader. With an older control-api that route does
   not exist: a channel message that mentions only this bot is still processed,
   with an error in the reader's log, but one that also names another bot gets
   HTTP 502 `teams_thread_participation_failed` and is not processed.
3. channel-reader (`CONTEXT_MAPPER_CHANNEL_READER_IMAGE`) and mcp-host
   (`CONTEXT_MAPPER_HOST_IMAGE`), both on host-context-controller. Wait until
   every Host pod and every `channel-reader-<host>` Deployment runs this
   release; the commands in
   [Slack email linking rollout order](#slack-email-linking-rollout-order)
   check both. The new channel-reader decides a typed approval command in a
   Teams channel or group chat only when the reader says that the message names
   the bot. The previous reader does not say it, so if channel-reader goes
   first, every typed approval command there is refused, also
   `@YourBot /approve`, until the reader is updated. The approval buttons and
   the commands in 1:1 chats keep working.
4. Last, and only when the check of step 3 passes for every Host: the app
   permissions `ChannelMessage.Read.Group` and `ChatMessage.Read.Chat`. Someone
   in each team and chat accepts them; see
   [Let the bot receive messages that do not mention it](../how-to/connect-teams.md#let-the-bot-receive-messages-that-do-not-mention-it).
   Check the limits of `webhook-proxy` before this step
   ([Microsoft Teams volume](../../webhook-proxy/README.md#microsoft-teams-volume)).
   From this step on control-api also calls `graph.microsoft.com`. The
   NetworkPolicies in `deploy/base` allow it; if you run a perimeter firewall,
   allow it there too.

**A team or chat has already accepted the permissions.** Roll channel-reader
before the reader:

1. control-api.
2. channel-reader and mcp-host. Wait until every Host pod and every
   `channel-reader-<host>` Deployment runs this release, with the same check.
3. workflow-approval-request-reader. Before this step, check the limits of
   `webhook-proxy` and, if you run a perimeter firewall, allow
   `graph.microsoft.com` for control-api: it calls it from this step on.

The new reader hands a typed approval command that names no bot to
channel-reader, and the new channel-reader refuses it with a notice. The
previous channel-reader decides it. The previous reader ignores such a message,
so a new reader with a previous channel-reader on any Host is the only mix in
which a bare `/approve` in a channel or a group chat decides an approval.
Between steps 2 and 3 every typed approval command in a Teams channel or group
chat is refused with a notice, also `@YourBot /approve`, and a typed answer
to a tool approval reaches the agent as ordinary text. The approval buttons and
1:1 chats keep working.

With the permissions accepted, a reader of this release that runs against an
older control-api answers HTTP 502 `teams_thread_participation_failed` to every
reply inside a channel thread that does not mention the bot, not only to a
message that names another bot. A typed approval command that does not name the
bot does not use the route. Neither order above reaches that state.

**The first order is not the order of a Slack release.** The
[upgrade order in Connect Slack](../how-to/connect-slack.md#upgrade-order) puts
channel-reader before the reader, because the reader answers Slack only after
channel-reader has answered it. That order stays as it is for a release that
changes the Slack path.

If your upgrade also crosses [Teams directory ids](#teams-directory-ids) and no
team or chat has accepted the permissions, follow the order of that section,
which puts the reader first, and add the permissions after its last step.
Between its first two steps the reader runs with an older control-api, with the
effect that step 2 of the first order above describes.

If it crosses that section and a team or chat has already accepted the
permissions, follow the order of that section too, and keep the time between its
steps 1 and 2 as short as you can. From the reader rollout until the control-api
rollout has finished, a bare `/approve` from a linked person with access decides
an approval in a channel or a group chat, and a reply in a channel thread that
does not mention the bot gets HTTP 502.

**Rolling back.** While no team or chat has accepted the permissions, roll back
in the reverse order: channel-reader and mcp-host, then the reader, then
control-api. Once one has accepted them, fix a defect forward: the previous
version receives every message and would execute commands meant for another bot.
That holds for each service on its own: with the reader of this release, a
previous channel-reader decides a bare `/approve`. Until the reader has been
updated, you can still return channel-reader and mcp-host to the previous
version: that is the state you started from.
See [Rolling back](../how-to/connect-teams.md#rolling-back) in Connect Teams.

### Email link recheck

This section covers the upgrade to the release that checks an email link again
after it was made. An email link is a Slack or Teams account that control-api
linked to an Evenfire user because both have the same email. Until this release
such a link stayed when the email changed later.

Roll the images in this order:

1. control-api. A migration Job applies
   `0171_external_channel_link_revalidation` before the new image rolls out.

   The migration adds the nullable column `email_checked_at` and the end reason
   `email_revalidation` to `external_channel_identities`, one action and one
   target type to `administrative_events`, the table
   `external_channel_lookup_pauses`, and a default of 1 to `attempt_count` in
   `external_channel_unmatched_senders`. It then marks an active email link as
   a code link when the account row that proves that the person confirmed the
   account with a code still exists, and logs how many links it marked
   (`codeLinks`). An active row always counts; a disabled one counts only when it
   was confirmed after the link was made. Without such a row the link stays an
   email link and is checked. A second run changes nothing.

   It replaces CHECK constraints and a column default, so reads and writes of
   `external_channel_identities`, `administrative_events` and
   `external_channel_unmatched_senders` wait from the statement that changes
   each table until these changes commit. Each lock wait is limited to 10
   seconds and each statement to 15 seconds. These changes run again after a
   lock wait that runs out, with the same limits as
   `0170_workflow_approval_medium_directory_user_id` in
   [Teams directory ids](#teams-directory-ids).

   The migration then checks the existing rows of `administrative_events`
   against its two new constraints, each in its own transaction of at most 120
   seconds. Reads and writes of the table continue meanwhile. If one of these
   checks fails, the Job fails, and its next run repeats the migration. A
   rollback does not reverse the migration: there is no down migration.

2. control-ui. The user page tab **Linked accounts**, named **Approval DMs**
   before this release, needs a list that only the new control-api returns, and
   shows an error with an older one. Roll control-ui after control-api, and roll
   both back together.

For this check workflow-approval-request-reader can roll before or after them; if
your upgrade also crosses
[Teams thread follow-ups](#teams-thread-follow-ups-rollout-order), that section
puts it after control-api. Until it runs this release, an approval button in Teams does not check the link, because the
decision carries no service URL. The link is kept, and the person's next Teams
message checks it.

From the control-api rollout:

- control-api checks an email link at the person's next message or approval
  decision, and again when a day has passed since the link was made or last
  checked. No link has a check time after the migration, so the first use of
  each one is checked. An answer that does not give the person's email counts as
  a check and keeps the link: one without an email, from another workspace or
  tenant, with incomplete account data, or saying that the person is not found.
- The link ends when Slack or Teams reports an email that is not the person's
  Evenfire email, or reports the account as a guest. For Slack it also ends for
  a bot or a deactivated account. That message or decision is refused as one
  from an unlinked account. The account is not linked by email again; the
  person links it with a code from Profile.
- The link is also kept when the check cannot be completed: a failed request,
  a missing `users:read.email` scope, or a Teams request without a usable service
  URL. The person's next message or decision then asks again, unless lookups
  through that communication channel are paused.
- After a failed request or without the scope, control-api sends no email lookup
  through that communication channel for 60 seconds. When Slack names a wait time
  in `Retry-After`, that time is used instead, up to 10 minutes. A Slack user the
  bot cannot see does not pause the channel.
- A code link is never checked.
- An account whose link ended because its user was retired is no longer linked
  by email to another user. It can be linked with a code.

While the previous control-api image serves the migrated schema, from the end of
the migration Job until the rollout replaces its pod and after a rollback, it
checks no link, and it can link by email an account whose link ended through a
check or a retirement. Links that ended stay ended. A link it creates has no
check time, and an email link that the person confirms with a code through it
stays an email link, so this release checks both at their next use. The tests
run that image's statements on the migrated schema; none starts the image.

### Approval mode in Telegram, Slack and Teams

After the mcp-host upgrade, Telegram, Slack and Microsoft Teams sessions run at
`allow_all`, whatever mode they stored, unless the Host's
`spec.approval.modeCeiling` or that channel's cap is lower
(`allowModeChange: false`, or an approver policy that does not allow the
session's owner). At `allow_all` these sessions show no approval card: a
guardrail `ask` and a `cron_manage` `create` or `enable` on a stateless Host
are refused, and every other gated call runs.

A Host whose `modeCeiling` was never set has no ceiling. That includes one
whose approval settings come only from Control UI's per-tool overrides (it may
carry `spec.approval.tools`). Each such Host with an active Telegram, Slack or
Teams channel moves to `allow_all` in those channels. Desktop and email
sessions do not change: they read an absent ceiling as `manual`.

To keep cards in those three channels:

1. Apply the Host CRD first (see [General order](#general-order)). On an
   older CRD, control-api refuses `modeCeiling` with
   `422 approval_field_unsupported`, and the API server prunes it from a
   write that does not use strict field validation.
2. Set `modeCeiling` on the Host before upgrading mcp-host, through
   control-api or by writing the Host CR directly (`kubectl`). While a
   Telegram, Slack or Teams channel of the Host is active, the new control-api
   accepts the field and answers with a warning that those sessions get
   approval cards again.

See [Configure approvals](../how-to/configure-approvals.md#ceiling) and the
[Kill switch](../how-to/configure-approvals.md#kill-switch).

### Approval writes through control-api

Three changes reach API clients and scripts that create or update Hosts
through control-api:

- While a Telegram, Slack or Teams channel of the Host is active, a write that
  lowers `modeCeiling`, moves `defaultPolicy` to a more restricting value, or
  sets `allowModeChange: false` for Telegram, Slack or Teams is stored. Its
  answer (200, or 201 for a create) carries one `warnings` entry per change.
  Before, control-api stored such a write with no warning. The codes and
  messages are in
  [Kill switch](../how-to/configure-approvals.md#kill-switch).
- A create that sets `spec.approval`, or an update that changes it, is sent
  with strict field validation. If it carries a field the cluster's Host CRD
  does not declare, nothing is stored and control-api answers 422 with
  `error` `approval_field_unsupported` and the `fields` it names. The v0.12.1
  Host CRD, for example, does not declare `modeCeiling`,
  `shellClassifierModel`, `allowModeChange` or `channels.teams`. Before, the
  API server pruned such a field and the write succeeded. Apply the current
  Host CRD before you send these fields.
- When every field such a write carries that the Host schema does not
  declare is outside `spec.approval`, the answer is the ordinary 422 with
  only `errors`, one entry per field, on any Host CRD; before, the API
  server pruned such a field. A strict-validation refusal that names no
  readable field gets that answer too, with one entry naming `spec`; any
  other 400 is passed through as before. A Host write that does not change
  `spec.approval` is sent as before.

### Session catalog rollout

The Desktop App's All sessions view reads one catalog per user that
control-api keeps from what every Host reports. A Host reports a session only
when it changes, so sessions that existed before the upgrade are missing
until you rebuild the catalog once. Do these steps in order:

1. **Add the title key** to Secret `control-api-secrets` (namespace
   `control-plane`) if it is not there. On a new install `gen-jwt-keys.sh`
   creates it, and `scripts/minikube/generate-keys.sh` also adds it to an
   existing Secret. On an existing cluster do not run `gen-jwt-keys.sh` again
   (it regenerates every key); add this one by hand:

   ```bash
   KCTX=<your-context>
   unset KEY
   if ! STATE=$(kubectl --context "$KCTX" -n control-plane get secret control-api-secrets \
         -o jsonpath='{.metadata.resourceVersion} {.data.SESSION_CATALOG_TITLE_ENCRYPTION_KEY}') \
       || [ -z "${STATE%% *}" ]; then
     echo "could not read control-api-secrets: nothing written" >&2
   elif [ -n "${STATE#* }" ]; then
     echo "the key is already set: nothing written"
   elif ! KEY=$(openssl rand -hex 32) || [ "${#KEY}" -ne 64 ]; then
     echo "could not generate the key: nothing written" >&2
   else
     printf '{"metadata":{"resourceVersion":"%s"},"stringData":{"SESSION_CATALOG_TITLE_ENCRYPTION_KEY":"%s"}}' \
         "${STATE%% *}" "$KEY" \
       | kubectl --context "$KCTX" -n control-plane patch secret control-api-secrets \
           --type merge --patch-file /dev/stdin \
       || unset KEY
   fi
   ```

   `printf` is a shell builtin, so the key goes to `kubectl` through stdin
   and never appears on a command line. The patch carries the
   `resourceVersion` it read, so the API server refuses it with a conflict
   if the Secret changed since. The block has no comments because a zsh
   without `interactivecomments`, the macOS default, would not read them as
   comments. The guard leaves an existing key alone: overwriting it is an
   unplanned rotation that makes every stored title unreadable. It writes nothing when
   it cannot read the Secret or generate the key. If the patch fails with a
   conflict, the Secret changed between the read and the write: run the block
   again, and it leaves a key that is now set alone. `$KEY` is set only
   when the patch succeeded, and the block clears it each time it runs: store
   it where you keep your other cluster secrets before you run anything else,
   this block included, then `unset KEY`. Do not read it back with
   `kubectl get secret`. The key is not
   needed for disaster recovery: if it is lost, set a new key and change
   `SESSION_CATALOG_TITLE_KEY_VERSION`, then restart control-api and rebuild
   as described after these steps.

   Without the key control-api still starts, but it logs
   `session_catalog_titles_unavailable` and stores every session without a
   title. See the [control-api README](../../control-api/README.md#key-environment-variables)
   for the key and `SESSION_CATALOG_TITLE_KEY_VERSION`.

2. **Roll out control-api, mcp-host and host-context-controller** from the
   same release, as in [General order](#general-order). The control-api
   migration Job must apply `0168_session_catalog` and finish before the new
   control-api starts. No CRD changes.
3. **Restart `nginx-workflow-approval-gateway`** and check its routes. mcp-host
   sends catalog events and rebuilds through this gateway, and only this
   release's ConfigMap `nginx-workflow-approval-gateway` has the two catalog
   routes. Applying the release restarts the gateway only if its Deployment
   changed since the release you run, and the routes do not change it. Its pods
   mount `nginx.conf` with `subPath` and never see a ConfigMap change: a pod
   started before the new ConfigMap answers 403 on both routes while its health
   checks pass, and every rebuild in step 4 fails. Apply the ConfigMap, then:

   ```bash
   kubectl --context "${KCTX:?}" -n control-plane rollout restart deployment/nginx-workflow-approval-gateway
   kubectl --context "${KCTX:?}" -n control-plane rollout status deployment/nginx-workflow-approval-gateway
   for pod in $(kubectl --context "${KCTX:?}" -n control-plane get pods \
       -l app=nginx-workflow-approval-gateway -o name); do
     printf '%s %s\n' "$pod" "$(kubectl --context "${KCTX:?}" -n control-plane exec "$pod" -- \
       grep -c 'location = /api/v1/mcp-host/session-catalog/' /etc/nginx/nginx.conf)"
   done
   ```

   Set `KCTX` as in step 1: with `${KCTX:?}` each command refuses to run
   when it is unset instead of falling back to your current context. Every
   pod must print `2`, one per route. A pod that prints `0` still runs
   the old configuration: wait until old pods finish terminating and run the
   loop again. A `/health` check does not tell the two configurations apart.

4. **Rebuild every Host's catalog** once:

   ```bash
   CONTEXT="$KCTX" ALLOWED_CONTEXTS="$KCTX" \
     bash deploy/scripts/rebuild-session-catalog.sh --all
   ```

   The script writes the `clerum.io/session-catalog-rebuild` annotation on
   each Host. host-context-controller registers the request with control-api,
   control-api wakes the Host (suspended ones too), and the Host sends a full
   snapshot of its sessions. The script waits for each Host's
   `clerum.io/session-catalog-rebuild-result` annotation and prints one row
   per Host (status, rows, error). It needs `jq` and `openssl`. Exit codes:
   `0` every Host completed, `1` a Host failed or the run was superseded, `2`
   a usage error, a request it could not write, or Host reads that keep
   failing, `3` timeout (27 min by default). A `1` can come with `pending`
   rows, as a `3` always does: those Hosts are still rebuilding. A `2` can
   come after some or all of the requests were written. In those cases do
   not start another run right away: a new run supersedes the one in
   progress. Keep the nonce the script logs (`nonce=…`, next to the Host
   namespace as `namespace=…`) and read each Host's result:

   ```bash
   kubectl --context "$KCTX" -n <host-namespace> get hosts.clerum.io/<host> \
     -o jsonpath='{.metadata.annotations.clerum\.io/session-catalog-rebuild-result}'
   ```

   The result reads `<nonce>:<status>:<rows>:<error>` and counts only when it
   starts with this run's nonce. When every Host that got the request has
   one, rebuild with `--host <ref>` the Hosts that ended `failed` (a
   `superseded` Host is already in a newer run) and the Hosts whose `clerum.io/session-catalog-rebuild` annotation does
   not carry the nonce (a `2` while writing the requests leaves the Hosts
   after the failed one without it). `--help` lists every option.

5. **Ship the Desktop App** that shows All sessions only after the rebuild
   completed.

Run the rebuild again for every Host after you rotate the title key or change
`SESSION_CATALOG_TITLE_KEY_VERSION` (stored titles are unreadable under the
new key until the Host writes them again), and for a Host after a Host
restore. After a key or version change, restart control-api first and wait
until its rollout has finished: control-api reads both values only when it
starts, and a rebuild served by the old process completes with every title
written under the old key.

```bash
kubectl --context "${KCTX:?}" -n control-plane rollout restart deployment/control-api
kubectl --context "${KCTX:?}" -n control-plane rollout status deployment/control-api
```

control-api runs one replica with the `Recreate` strategy, so once
`rollout status` returns no old process is serving. After a rotation because
the key leaked, the rebuild is also what replaces the titles
encrypted under the old key in the database.

### Channels open to everyone

The release that adds the setting "Who can talk to this agent" to Slack, Teams
and Telegram channels changes who gets an agent:

- **New channels are open.** A Slack, Teams or Telegram channel created in the
  Control UI is set to "Everyone in Evenfire" unless you choose "Only selected
  members and teams". Creating it gives its agent to every active member, and
  members who join later get it too, except the
  [new accounts that do not get the agent](../how-to/manage-users-and-teams.md#new-accounts-that-do-not-get-the-agent).
- **Existing channels do not change.** They keep their list, and the upgrade
  gives an agent to nobody. A channel that an API client creates without
  `spec.access.mode` also uses a list.
- **Opening a Slack channel needs `users:read.email`.** control-api refuses a
  create or a save that opens a Slack channel to everyone when its Slack app does
  not have that permission. This also applies to API clients: see the
  [cases and answers](../how-to/connect-slack.md#the-email-permission-of-a-channel-open-to-everyone).
  A channel that is already open stays open. When control-api cannot check the
  permission, it answers `503 slack_email_permission_check_unavailable` and that
  request saves nothing. An earlier Control UI does not know this answer, so its
  message leaves open whether the channel was saved.
- **Adding to a list gives the agent.** Adding a person or team to a channel's
  list in the Control UI also gives them the agent. Giving someone an agent on
  the agent's, member's or team's page also adds them to the agent's channels that
  use a list.
- **Giving an agent to few people again takes two separate steps:** restrict the
  channel, and revoke the agent on the agent's page. Restricting or deleting a
  channel takes the agent from nobody.
- **Opening a channel again gives the agent back to everyone,** also to people
  you removed earlier. Saving a channel that is already open gives it to nobody.
- **Invited people** who have not accepted have no account and cannot talk to
  the agent. They get the agents of the open channels when they accept.
- **People who join after a channel was restricted** get neither the agent nor a
  place in the list from that channel. An operator adds them.
- **No user can be created while Kubernetes does not answer,** except the
  [new accounts that do not get the agent](../how-to/manage-users-and-teams.md#new-accounts-that-do-not-get-the-agent).
  Accepting an invitation, a first sign-in or an API call that creates a user then
  fails. Try again when the cluster answers.
- **Check who can create an account before you open a channel.** An account
  created after the first-run setup receives the agents of the open channels,
  except the
  [new accounts that do not get the agent](../how-to/manage-users-and-teams.md#new-accounts-that-do-not-get-the-agent).
  Every account later receives the agent of every channel that you open. Not only
  operators can bring in an account:
  - A member who is Leader or Inviter of a team can invite any email address, and
    no operator approves it. Any signed-in member can create a team through the
    API and is its Leader.
  - Your OIDC provider creates accounts on a first sign-in when its settings let
    it. See `CONTROL_API_OIDC_ACCOUNT_CREATION` in the
    [control-api README](../../control-api/README.md). Entra ID creates them
    without that setting.

  If you do not want this for an agent, set all its channels to "Only selected
  members and teams". A person who is invited to a team that has the agent still
  gets it through the team.

[Agent access through external channels](../how-to/manage-users-and-teams.md#agent-access-through-external-channels)
describes the setting. People link their Slack, Teams or Telegram account as
before.

Roll out in this order:

1. The CRDs (see [General order](#general-order)). With the earlier
   CommunicationChannel CRD, the new control-api refuses a save that sets
   `spec.access.mode` to `workspace` with
   `409 communication_channel_crd_outdated`, undoes it and gives the agent to
   nobody. A save that uses a list works.
2. control-api.
3. Control UI. Until it is rolled out, the earlier Control UI keeps creating
   channels with a list. If you give an agent to several people at once there,
   it can fail for some of them: give it to those again.

Roll control-api back together with Control UI. While an earlier control-api
runs, an open channel behaves as a channel with a list: only the people and
teams in its stored list can talk to the agent there, and nobody can when that
list is empty. Nobody loses the agent, but users created meanwhile do not get
it. After you roll forward, restrict each open channel and save, then open it
again and save. This also gives the agent back to people you removed. For a Slack
channel, check first that its page shows no notice about `users:read.email`:
without that permission the second save is
[refused](../how-to/connect-slack.md#the-email-permission-of-a-channel-open-to-everyone)
and the channel stays restricted. Saving a
channel that is already open does not repair it. An open channel that you save in
the earlier Control UI while the earlier control-api runs becomes a channel with
a list, and stays one after you roll forward: open it again.

Rolling back only one of the two has more effects:

- **Only control-api.** The new Control UI cannot create a channel for everyone
  or open one to everyone, because it cannot load how many members would get the
  agent. It saves a
  channel's list but reports that the server did not process the access change,
  and people added there may not have the agent. Giving access on the agent's
  **Access** tab fails.
- **Only Control UI.** The earlier channel page does not know the setting. Saving
  a list there on an open channel leaves the channel open: everyone who has the
  agent can still talk to it, whatever the list says. To restrict the channel, set
  `spec.access.mode` to `members` with `kubectl`. The earlier page cannot change
  the agent of an open channel: control-api refuses the save with
  [`409 access_change_required`](../crds/communicationchannel.md#change-the-access-through-control-api)
  and changes nothing.

### Exclusions from external channels

From this release, removing a member's Slack, Teams or Telegram account in the
Control UI, with **Revoke** or **Remove**, also excludes the member from that
Slack workspace, that Teams tenant or Telegram. Before, it only ended the link,
and the person could link again with a code. Now neither the email nor a code
links them until an administrator reverts the exclusion. An administrator can
also exclude a member through the API:
[Agent access through external channels](../how-to/manage-users-and-teams.md#agent-access-through-external-channels).

**What the upgrade records.** The migration `0172_external_channel_exclusions`
creates the table. It also writes one exclusion, with no author, for each member
whose removal from a Slack workspace or Teams tenant the database records as an
administrator's, and who is not linked there again. Those people can no longer
link with a code. The migration logs how many it wrote. Revert the exclusions of
the people you want back. The upgrade records nothing for:

- **Older removals.** v0.14.0 and earlier do not record that an administrator
  removed a Teams account, and v0.13.0 and earlier do not record it for Slack.
  A person you removed then can link again. Exclude them through the API.
- **An account that another member has linked since.** The person it was removed
  from is not excluded for it. Exclude them through the API.
- **Telegram removals.** The stored rows do not say who ended them, so a person
  you removed from Telegram can still link with a code. Exclude them through the
  API.
- **A person who is linked again** in the same workspace or tenant, with the same
  account or another one. They keep that access. An account that an administrator
  removed from them, and that nobody has linked since, is refused for everyone.
  To free it, exclude the person and revert the exclusion. This also ends their
  other links there.

**Rolling out.** Only control-api changes, so the other components need no order.
While the previous control-api serves the migrated schema, from the end of the
migration Job until the rollout replaces its pod, a removal ends the link and
records no exclusion. The removed Slack account is refused afterwards, but the
person can link another one, and any Teams or Telegram account, the removed one
included. In the same period, a person whom the migration excluded can still
link with a code. Exclude both through the API once the rollout is complete.

**Rolling back.** The previous control-api ignores the exclusions, and there is
no down migration. Excluded people can link with a code and are answered again.
An excluded person who never linked an account in a Slack workspace can be
linked there by email with their next message; a Slack account that an administrator
removed is still not linked by email. The records stay and apply when you upgrade
again. The upgrade does not run the migration a second time, so it excludes
nobody whom you removed while the previous release was running: exclude those
people through the API. It does not end a link
that an excluded person made in between: their messages are refused, but
notifications can still reach the conversation, and some approval buttons still
work. Exclude the person again through the API, which keeps the record and ends
those links.

### Refused messages of external channels

The release that adds the
[Refusals page](../surfaces/control-ui.md#refused-messages) stores the messages
that a Slack, Teams or Telegram channel refuses because of their sender. It
includes the control-api migration `0173_external_channel_refused_messages`,
which creates one table and changes no existing one.

The text of those messages, up to 300 characters of each, is kept for 30 days,
and every Control UI administrator can read it. Read
[What is stored, and who can read it](../surfaces/control-ui.md#what-is-stored-and-who-can-read-it)
before you upgrade.

Deploy in this order:

1. control-api, with the migration. It stores the refused messages and answers
   the page.
2. mcp-host (`CONTEXT_MAPPER_HOST_IMAGE`). It passes the text of a message from
   channel-reader to control-api.
3. channel-reader (`CONTEXT_MAPPER_CHANNEL_READER_IMAGE`). It sends the text to
   mcp-host.
4. control-ui. It adds the page.

Another order is safe too: a service of the earlier release ignores the new
field, and people get the same answers in the channels with every mix of
versions. What is missing until each one is deployed:

- Until control-api, the Host's mcp-host and its channel-reader all run this
  release, the refused messages of that Host's channels are not stored. The page
  never lists them later.
- A new control-ui with an earlier control-api shows an error on the Refusals
  page. The other pages do not change.

If you roll control-api back after the migration, the stored messages stay in
the database, and the expired ones are deleted only when this release runs
again.

### Removing a member ends their grants and sessions

From this release, removing a member ends the following in one transaction: team
memberships, direct agent access, Context membership, workflow grants, file
grants and shares, personal connector grants, approval requests addressed to
them, Desktop sign-in codes, sessions, and the draft and pending member and
password reset invitations to their address. This holds when an administrator or
a team admin removes the member, and when a new administrator replaces the one
who invited them. When an account is hard-deleted, the invitations that it
accepted end with it: a member invitation, and the member access of an
administrator invitation. An accepted invitation belongs only to the account
that accepted it. The steps that an administrator does by hand after a removal
are in
[Manage users and teams](../how-to/manage-users-and-teams.md#after-you-delete-a-member).

**Members removed before.** Their old rows stay, and the upgrade changes none of
them. The rows give no access: every check refuses an account that is retired or
that no longer exists, and an accepted invitation without an account gives
nothing. These rows need no clean-up. Reports that read the tables directly can
still show them.

**Old accepted invitations.** An invitation that was accepted before the database
recorded the account of an acceptance (migration
`0004_invitation_and_user_password_columns`) names no account either. It no
longer restores a missing team membership at the sign-in, and **Resend invite**
is not offered for it. Add the person to the team instead. **Forgot password**
sets a password.

**Open invitations from before.** Open member invitations to the address of a
member who was hard-deleted, or to a former address of a member, stay valid
until they expire. You can cancel them under **Pending invitations** on the
Members tab. Password reset invitations to an address without an account do
nothing.

**When a removal cannot start.** A removal waits while somebody else changes the
same member or while one of their connectors is being renewed. If it cannot go on,
it answers `503` with the code `removal_busy` and `Retry-After`, and it changes
nothing. Send the same request again.

**Rolling out.** control-api, control-ui and profile-ui change, and there is no
migration. This change needs no order, but the same release needs Profile UI after
control-api: see [V2 user sessions](#v2-user-sessions). Until control-api is updated,
a removal behaves as before.

### Google ID token sign-in removed

`POST /api/v1/auth/google` of external-rest-api no longer exists. Evenfire no
longer validates a Google ID token that a client sends to it. No client of the
product used this sign-in by default.

- To sign in with Google, set up Google as the OIDC provider: see "OIDC member
  sign-in" in the [control-api README](../../control-api/README.md).
- If your own client calls `POST /api/v1/auth/google`, change it before you
  upgrade.
- Accounts that signed in this way stay. Their owners can set a password with
  **Forgot password**, or sign in through OIDC with the same verified email
  address. Google as the OIDC provider accepts only Google Workspace accounts.
- control-api no longer reads `CONTROL_API_GOOGLE_CLIENT_ID`, and external-rest-api
  no longer reads `EXTERNAL_REST_API_GOOGLE_CLIENT_ID`. Delete them only after both
  services run the new images: the earlier images do not start without them, so a
  rollback needs them too.
- You can delete `GOOGLE_CLIENT_ID` and `NEXT_PUBLIC_GOOGLE_CLIENT_ID` from
  profile-ui at any time. It does not read them.

### Remote desktop view removed

A person can no longer view or control an agent's desktop from outside. The
`/api/v1/desktop/*` routes of rpc-proxy, their session cookie and their
WebSocket no longer exist. The agent's own desktop tools and `spec.desktop` on a
Host do not change.

- rpc-proxy answers 404 to `/api/v1/desktop/*` and to every `Upgrade` request.
- `POST /api/v1/rpc/token` no longer knows the `desktop:view` scope. A request
  whose `scopes` list is not empty and names no scope the server knows is
  refused with 403 `no_permitted_scopes`. Before, it received every scope of the
  user's role. The reason `desktop_requires_team` no longer exists.
- Earlier Desktop Apps keep working. You do not need to raise the minimum
  Desktop version.
- The host-context-controller API gateway no longer has the `/api/v1/desktop/`
  route and no longer accepts connections from rpc-proxy. The route goes away
  only when you restart the gateway (step 2 below).

rpc-proxy no longer reads six variables:

- The earlier image does not start in production without
  `RPC_PROXY_HCC_BASE_URL` and `RPC_PROXY_DESKTOP_COOKIE_SECRET`.
- The earlier image starts without `RPC_PROXY_DESKTOP_API_TOKEN` (it logs a
  warning), `RPC_PROXY_DESKTOP_COOKIE_NAME`,
  `RPC_PROXY_DESKTOP_COOKIE_MAX_AGE_MS` and `RPC_PROXY_DESKTOP_PORT`.

Because of the first two, the order matters:

1. Roll out the new images with the values you have still set, in the order of
   [V2 user sessions](#v2-user-sessions), and deploy rpc-proxy right after
   control-api. This removal does not need it, but the same release stops
   sending the team of the session to the Host. While an old and a new version of
   the two run side by side, in either order, the Host answers 401
   (`teamId mismatch`) to users whose session has a team. It stops when both are
   up to date.
2. Restart `host-context-controller-api-gateway`. Applying the release restarts
   it only if its Deployment changed since the release you run, and this removal
   does not change it. Its pods mount `nginx.conf` with `subPath` and never see a
   ConfigMap change: a pod started before the new ConfigMap keeps serving
   `/api/v1/desktop/`. Apply the ConfigMap, set `KCTX` to the context of the
   cluster you are upgrading, then:

   ```bash
   kubectl --context "${KCTX:?}" -n control-plane rollout restart deployment/host-context-controller-api-gateway
   kubectl --context "${KCTX:?}" -n control-plane rollout status deployment/host-context-controller-api-gateway
   ```

3. Delete the values after the rollback window closes. Leaving them set
   does no harm.
4. To go back to an earlier rpc-proxy image, go back to the earlier control-api
   image too. With only one of them back, the Host keeps answering the 401 of
   step 1. If you deleted the values, set them again first. To have the desktop
   view again, also restore the `/api/v1/desktop/` route and the rpc-proxy
   ingress rule of the host-context-controller API gateway. After you apply the
   earlier ConfigMap, restart the gateway with the commands in step 2: for the
   same reason, a running pod keeps answering 403 on that route.
5. `deploy/scripts/gen-jwt-keys.sh` no longer creates the two secrets, and
   running it again deletes them from `rpc-proxy-secrets`. Do not rotate keys
   with it during the rollback window, or set both values again afterwards. Do
   not use it to install an earlier release.
6. On minikube, the overlay drops `RPC_PROXY_DESKTOP_API_TOKEN`. It keeps
   `RPC_PROXY_HCC_BASE_URL` and `RPC_PROXY_DESKTOP_COOKIE_SECRET` with unused
   values, because the published images it can pull do not start without them.
   To go back to the desktop view, apply the earlier overlay too.

Keep the `desktop-api-token` key of `inter-service-tokens`. An installation may
connect it to `CONTEXT_MAPPER_DESKTOP_API_TOKEN` of host-context-controller.

### Access token for one resource

control-api can issue a token for one Host or one workflow recipe. It carries
the user, their session and the resource, and no team, role or scopes: every
request with it checks that the session is live and that the user still reaches
the resource. The routes that connect or disconnect an MCP account take a token
for any Host, and check the session but not the access to that Host. The RPC
access token of `POST /api/v1/rpc/token` keeps working.

An open recipe app sends its cookie, not the token, and its pages do not check the
session or the access again. See the
[security model of rpc-proxy](../../rpc-proxy/README.md#security-model) for how long
an open app goes on after a logout or a lost access.

- `POST /api/v1/rpc/resource-token` issues it, for V2 sessions only. A V1 session
  gets 403 `session_v2_required`. No Desktop App asks for it yet.
- `CONTROL_API_RESOURCE_TOKEN_TTL_SECONDS` sets its lifetime: 120 by default,
  from 60 to 300. control-api does not start with another value.
  `CONTROL_API_RPC_TOKEN_TTL_SECONDS` does not change.
- `POST /api/v1/rpc/token` no longer looks at the team of the session. It grants a
  Host, or `sandbox:ui:view`, that the user reaches directly or through any of
  their teams. The error `direct_host_access_required` no longer exists: a Host the
  user does not reach answers 403 `host_access_denied`.
- Waking a Host requires access to it. control-api checks that the user reaches
  the Host and that the Host is enabled, before it counts the wake against the limit
  of the Host. Before, a token with `host:wake:write` that named the Host was enough
  until it expired, even if the user had lost the access since or the Host was
  disabled.
- A request that waits for a sleeping Host reaches it only if control-api
  confirmed the access in the last 5 s. If the access is lost meanwhile, the wait
  ends with the refusal. With a token for one resource, the same goes for its
  session; an RPC access token names no session.
- The activity and progress streams end when their token expires, with the events
  `auth-expired` and `closed`. Before, a progress stream lasted as long as its task,
  and an activity stream up to 10 minutes. A stream does not open with a token that
  is about to expire: it answers 401 `token_expiring`. If tokens live too short for a
  new one to pass either, the stream opens instead, ends early, and rpc-proxy logs a
  warning. The Desktop App reconnects by itself in both cases; a client of your own
  must open the stream again with a new token.
  The new stream does not repeat the steps that happened in between. A progress
  stream does send how the task ended, if it ended in the last 5 minutes.
- A progress stream now needs control-api each time its token expires, and not only
  to open. If control-api is down at that moment, the Desktop App runs out of attempts
  and reads the state of the task from the server instead. The task goes on.
- The status stream ends `RPC_PROXY_UPSTREAM_TIMEOUT_MS` plus 2 s before its token,
  as before. Keep each token lifetime at least 10 s above that timeout: with less,
  the stream can end before it delivers a status.

Roll out control-api and wait until every pod runs the new image before you roll out
rpc-proxy and mcp-host. [V2 user sessions](#v2-user-sessions) gives the whole order,
with external-rest-api first.

With the new rpc-proxy and the earlier control-api, a request whose token expires
on the way does not answer 401, and the Desktop App does not ask for another token:
the Host routes answer 503 `authority_unavailable` and the OAuth routes 502. To go
back, roll back rpc-proxy and mcp-host before control-api.

There is no migration and no CRD change.

### V2 user sessions

control-api now issues V2 user sessions. A V1 session is one token of 30 days that
belongs to a team. A V2 session belongs to the user, reaches what all their teams
grant, and has a token of one hour that the client renews.

- **Who gets one.** A client that signs in with the header
  `x-evenfire-session-contract: v2`: with a password, with an external provider, or
  by accepting an invitation. Without the header it still gets a V1 session. V1
  sessions stay valid and do not change.
- **What the client sees.** `teamId`, `teamName` and `role` are null in the profile
  of the user, and the routes that act on the team of the session do not work. A
  client of your own that asks for V2 uses `/api/v1/teams/:teamId` to read the team
  and the role of the user in it, rename it, invite, change or remove a member, and
  search its members. No route replaces the lists of `/api/v1/team/members`,
  `/api/v1/team/contexts` and `/api/v1/team/agents`: `GET /api/v1/me/access/catalog`
  gives what the user reaches directly and through all their teams together.
- **Renewal.** `POST /api/v1/auth/session/renew` returns a new token, also when the
  one presented has expired. The session ends after 14 days without use, and 30
  days after the sign-in in any case. These limits have no variable. A user keeps up
  to 20 sessions: one more ends the one used least recently.
- **Revocation.** Signing out ends the session on the server, also with an expired
  token. A password change or reset, and retiring the user, end every session of
  the user. A renewed token replaces the earlier one, which still renews for about
  10 s. Presented later, the earlier one is taken for a stolen copy and ends the
  session. A client that loses the answer to a renewal and tries again after that
  time must sign in again.
- **GFS watch.** The watch now accepts a V2 session. It closes when every session of
  the user ends. After signing out of a single session, a stream already open can
  last until the token it was opened with expires, one hour at most.
- **Database.** Each request with a V2 session writes the row of that session in
  `control-postgres`, so requests of one session wait for each other there.

Before you upgrade:

- `CONTROL_API_USER_ACCESS_SESSION_V2_ISSUANCE` now defaults to `true`. If you set
  `CONTROL_API_USER_ACCESS_SESSION_V2_ACCEPTANCE` to `false`, control-api does not
  start unless you set the first one to `false` too. No manifest of this repository
  sets either.
- Keep `CONTROL_API_USER_ACCESS_ACTION_CONTEXT_V2` and
  `CONTROL_API_USER_ACCESS_RPC_DELEGATION_V2` unset. V2 sessions do not need them.
- Keep the clocks of `control-postgres`, control-api and external-rest-api within 5 s
  of each other. With more, a token just issued can be refused.
- Every `users.id` must be a UUID of version 1 to 5, as the product creates them. A
  user with another id cannot sign in with V2: a password sign-in answers 500, and one
  with an external provider 503.

The order matters. It also covers [Access token for one resource](#access-token-for-one-resource):

1. Roll out external-rest-api. It works with the earlier control-api.
2. Roll out control-api and wait until every pod runs the new image.
3. Roll out rpc-proxy and mcp-host, in any order.
4. Roll out the clients that ask for V2: Profile UI, which always asks for it from
   this release, and any client of your own that does.

To go back, follow it in reverse: Profile UI goes back before control-api.

An earlier control-api does not issue V2 sessions. If Profile UI runs against one,
because it was rolled out first or because only control-api was rolled back:

- A password sign-in fails with 426 `upgrade_required`. The page asks the user to
  reload, but reloading does not help.
- Setting the first password with the link of an invitation fails with 400
  `Invitation is not pending`, although the invitation stays pending.
- A sign-in with an external provider still works and gives a V1 session.
- Open V2 sessions cannot renew. Each one ends when its token expires, one hour at
  most.

The password sign-in and the invitation link work again once control-api is on this
release, or once Profile UI is back on the earlier one too.

To stop issuing V2 sessions without changing images, set
`CONTROL_API_USER_ACCESS_SESSION_V2_ISSUANCE` to `false` on control-api:

- A client that asks for V2 cannot sign in, and does not get a V1 session instead: go
  back to an earlier version of that client as well. A password sign-in and the
  sign-in of the Desktop App with an external provider answer 426 `upgrade_required`.
  The sign-in of Profile UI with an external provider answers 503. Accepting an
  invitation, or setting the first password with its link, answers 400
  `Invitation is not pending`, although the invitation stays pending.
- `POST /api/v1/auth/session/renew` answers 401 from that moment, even for a token that
  has not expired. An open V2 session works until its token expires, one hour at most.
  The session is not revoked: if you turn issuance on again before it ends, its token
  renews.
- V1 sessions, and clients that do not ask for V2, notice nothing.

To turn it on again, remove the variable; do not set it to `true`. An earlier
control-api image does not start with `true` (`session_v2_issuance_unavailable`), so
remove it or set it to `false` before you go back to one. That image does not issue or
renew V2 sessions either, and can refuse the open ones at once.

There is no migration and no CRD change.

### Remote OAuth connectors in the Marketplace

Administrators can install remote OAuth connectors from the Marketplace. No CRD
changes, and connectors that are already installed keep working. Three answers
of control-api change:

- **A sign-in to a connector that is in progress during the upgrade is refused
  once**, with `400 oauth_state_outdated`. The person starts **Connect** again.
  A sign-in is valid for 10 minutes, so this ends 10 minutes after the upgrade.
- **Adding a connector to a Context needs an existing McpServer.** `POST` and
  `PUT` of a Context through control-api answer `422 unknown_mcp_server` when
  they add a name that has no McpServer. Names already in the Context are not
  checked. If a script of yours creates the Context first, create the McpServer
  first instead. Writes with `kubectl` are not checked.
- **`POST /api/v1/admin/registry/upgrade` refuses two cases** that it accepted
  before: a remote OAuth connector (`409 remote_oauth_upgrade_unsupported`;
  uninstall it and install the new version), and an entry with a different name
  than the installed one (`409 mcp_server_entry_identity_mismatch`).
