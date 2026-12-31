#!/usr/bin/env bash
# Rehearses the release of the identity migration on a local cluster of its own.
# See --help.
#
# Everything that a command prints goes to a private file. The log for a pull
# request holds fixed sentences and values whose form is checked, nothing else.
#
# Sourcing this file defines the functions, and removes the variables of the caller. Its
# stub test does that, and scripts/e2e/unified-identity-cutover.sh, which has steps of its
# own.
set -euo pipefail

# The scripts below read many variables, among them credentials and the names of
# other clusters. None of the caller's reach them. This comes first, because a variable
# that the caller has exported would take the value of this script with it.
clean_environment() {
  local name
  for name in $(compgen -e); do
    case "$name" in
      PATH | HOME | USER | LOGNAME | SHELL | LANG | LC_* | TERM | TZ) ;;
      MINIKUBE_HOME | DOCKER_HOST | DOCKER_CONTEXT | DOCKER_CONFIG) ;;
      *) unset "$name" 2>/dev/null || true ;;
    esac
  done
}
clean_environment

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd -P)"
# shellcheck source=scripts/minikube/context-identity.sh
source "$REPO_ROOT/scripts/minikube/context-identity.sh"
# shellcheck source=scripts/lib/admin-login.sh
source "$REPO_ROOT/scripts/lib/admin-login.sh"

STEP_COUNT=8
MIGRATION=0174_identity_migration_foundation
MIGRATION_FILE=control-api/src/migrations/identityMigrationFoundation.ts
FLOOR_ENTRY=control-api:identity-foundation
MARKER=identity-migration-rehearsal
TITLE='Rehearsal of the identity migration on a local cluster of its own'
WHAT_IS_NEW='the identity migration'
PUBLISHED=ghcr.io/evenfire-ai
MIGRATION_JOB=control-api-db-migrate
# What the setup keeps in the checkout about its cluster: which images it has,
# its private signing keys, and how far a recovery of the database writers came.
IMAGE_RECORD=deploy/minikube/.image-manifest.json
SIGNING_KEYS=deploy/minikube/secrets/jwt-signing-keys.yaml
RECOVERY_RECORDS=.local-notes/infra/runs/writer-recovery
# What Minikube itself takes with the image of its node and those of Kubernetes.
# A guess until the first run, like the limits.
MINIKUBE_DISK_GIB=5
# The memory of a branch profile (scripts/minikube-profiles/branch.mk).
CLUSTER_MEMORY_MIB=10240

usage() {
  cat <<'HELP'
Usage:
  identity-migration-rehearsal.sh run    --profile <name> --work-dir <directory>
    [--old-release vX.Y.Z] [--from <step>] [--keep]
    [--saved-images <file>]
    [--min-free-disk-gib <n>] [--min-docker-memory-gib <n>]
  identity-migration-rehearsal.sh delete --profile <name> --work-dir <directory>

Shows on a local Minikube cluster of its own that the release before this one
keeps working on the new database schema, that an interrupted migration can be
repeated, and that the deploy paths refuse the old release after a restore.

Steps:
  1  Install the old release, make accounts, take a backup
  2  Migrate to the commit of this checkout
  3  Classify, resolve and attest
  4  Start the old control-api and gfs-controller again, without their Job
  5  Use the old release on the new schema
  6  Lose the answer to a classification and repeat it
  7  Restore the backup, interrupt the migration and repeat it
  8  Restore the backup again and offer the old release to the deploy paths

Options:
  --profile <name>       The Minikube profile to create. It has to be the name
                         that belongs to this checkout and its branch
                         (make -f scripts/minikube-profiles/branch.mk
                         branch-profile-resolve prints it).
  --work-dir <directory> An absolute path outside of a git checkout. It must not
                         exist yet, except with --from and for "delete".
  --old-release <tag>    Default: the newest release tag of this checkout. Its
                         images have to be published.
  --saved-images <file>  Only with step 1, for a slow connection: an absolute path
                         of an archive of "docker save" with images of the old
                         release. The setup downloads what is not in it. The
                         images of ghcr.io/evenfire-ai are compared with the
                         published digests as always. Images of others in it, such
                         as postgres or node, are used without a check: take a
                         file that you made yourself.
  --from <step>          Go on from this step after it stopped. Step 1 cannot be
                         continued: delete the cluster and start again with
                         another --work-dir. After step 8 has begun, only step
                         8 can be repeated. The commit has to be the same, except
                         for changes in scripts/e2e and scripts/tests.
  --keep                 Do not delete the cluster after the last step.
  --min-free-disk-gib    Default 30, on this computer. Where Docker keeps its data
                         it is 5 less, because the cluster runs already when
                         that is measured. --min-docker-memory-gib: default 9.
                         These are guesses. Lower them if you know better.

The script creates the cluster, marks it, and touches no other one. It never
uses a profile that exists already. Use a git worktree and a branch that you
made for this run: a profile belongs to a worktree and its branch.

No other Minikube cluster may run at the same time: Docker may not have the
memory for two, and then the other one can stop as well.

The setup hashes the password of the administrator with a package of
control-api. Install it before the first run: npm ci in the folder control-api.

"delete" deletes the cluster of the run and its private files. When the cluster
is gone already, it deletes what the run left on this computer.

pull-request.log in the work directory is the log to show to others. The folder
private holds passwords and the output of every command. Do not share it.

Exit codes:
  0  every check passed; the log names what this rehearsal cannot check
  1  a check failed, or something was refused
  2  wrong usage
HELP
}

# ── Speaking ────────────────────────────────────────────────────────────────

# To the terminal only: paths and advice for the person who runs this.
tell() { printf '%s\n' "$*" >&2; }

# To the log for the pull request, and to the terminal.
say() {
  printf '%s\n' "$*"
  [ -z "${PUBLIC_LOG:-}" ] || printf '%s\n' "$*" >>"$PUBLIC_LOG"
}

wrong_usage() {
  tell "$*"
  tell 'Run with --help to see the usage.'
  exit 2
}

refuse() {
  say "REFUSED: $*"
  exit 1
}

# Prints a value only if it has the form that is expected of it.
shown() { # <form> <value>
  local pattern
  case "$1" in
    commit) pattern='^[0-9a-f]{40}$' ;;
    digest) pattern='^sha256:[0-9a-f]{64}$' ;;
    release) pattern='^v[0-9]+\.[0-9]+\.[0-9]+$' ;;
    image) pattern='^(ghcr\.io/evenfire-ai|clerum)/[a-z0-9-]+(:[A-Za-z0-9._-]+)?$' ;;
    codes) pattern='^[A-Z0-9_]+(, [A-Z0-9_]+)*$' ;;
    profile) pattern='^clerum-[a-z0-9][a-z0-9-]*-[0-9a-f]{8}$' ;;
    time) pattern='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$' ;;
    *) pattern='^$' ;;
  esac
  if [[ "${2:-}" =~ $pattern ]]; then printf '%s' "$2"; else printf '(a value of an unexpected form)'; fi
}

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# ── Arguments and work directory ───────────────────────────────────────────────

parse_arguments() {
  COMMAND='' PROFILE='' WORK='' OLD_RELEASE='' SAVED_IMAGES='' FROM=1 KEEP=no
  MIN_DISK_GIB=30 MIN_MEMORY_GIB=9
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -h | --help)
        usage
        exit 0
        ;;
      --keep) KEEP=yes ;;
      --profile | --work-dir | --old-release | --saved-images | --from | --min-free-disk-gib | --min-docker-memory-gib)
        [ "$#" -ge 2 ] && [ -n "$2" ] || wrong_usage "$1 needs a value."
        case "$1" in
          --profile) PROFILE="$2" ;;
          --work-dir) WORK="$2" ;;
          --old-release) OLD_RELEASE="$2" ;;
          --saved-images) SAVED_IMAGES="$2" ;;
          --from) FROM="$2" ;;
          --min-free-disk-gib) MIN_DISK_GIB="$2" ;;
          --min-docker-memory-gib) MIN_MEMORY_GIB="$2" ;;
        esac
        shift
        ;;
      run | delete)
        [ -z "$COMMAND" ] || wrong_usage 'Give one command.'
        COMMAND="$1"
        ;;
      *) wrong_usage 'There is an argument that does not exist.' ;;
    esac
    shift
  done
  [ -n "$COMMAND" ] || wrong_usage 'Give one of the commands run or delete.'
  # The names that several people or sessions share never have this form.
  [[ "$PROFILE" =~ ^clerum-[a-z0-9][a-z0-9-]*-[0-9a-f]{8}$ ]] && [ "${#PROFILE}" -le 63 ] ||
    wrong_usage '--profile has to be the profile of this checkout and branch, clerum-<branch>-<8 characters>.'
  case "$WORK" in
    /*) ;;
    *) wrong_usage '--work-dir has to be an absolute path.' ;;
  esac
  [ -z "$OLD_RELEASE" ] || [[ "$OLD_RELEASE" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
    wrong_usage '--old-release has to be a release tag, vX.Y.Z.'
  [[ "$FROM" =~ ^[1-9]$ ]] && [ "$FROM" -le "$STEP_COUNT" ] || wrong_usage "--from has to be a step from 1 to $STEP_COUNT."
  if [ -n "$SAVED_IMAGES" ]; then
    [ "$FROM" = 1 ] || wrong_usage '--saved-images is only for step 1.'
    [[ "$SAVED_IMAGES" = /* && -f "$SAVED_IMAGES" && -r "$SAVED_IMAGES" ]] ||
      wrong_usage '--saved-images has to be the absolute path of a file.'
  fi
  [[ "$MIN_DISK_GIB" =~ ^[0-9]{1,6}$ && "$MIN_MEMORY_GIB" =~ ^[0-9]{1,6}$ ]] ||
    wrong_usage 'A limit has to be a number of GiB.'
}

# Everything that this run creates outside of the cluster is in its directory,
# also the kubeconfig: the caller's own is never read or written.
use_work_directory() {
  PRIVATE="$WORK/private"
  SECRETS="$PRIVATE/secrets"
  BACKUP="$PRIVATE/backup"
  STATE="$WORK/state"
  NOT_COVERED="$WORK/not-covered"
  PUBLIC_LOG="$WORK/pull-request.log"
  OWN_KUBECONFIG="$WORK/kubeconfig"
  export KUBECONFIG="$OWN_KUBECONFIG"
  export TMPDIR="$WORK/tmp"
  export CACHE_ROOT="$WORK/profiles" CLERUM_PROFILE_CACHE_ROOT="$WORK/profiles"
  export T2_LOCK_ROOT="$WORK/locks"
  export E2E_DISABLE_CANONICAL_DOTENV=true
  # The longest that scripts/minikube/docker-cli-env.sh allows for one image. Its
  # own ten minutes are too short for the largest ones on a slow connection, and a
  # stop in step 1 costs the cluster.
  export MINIKUBE_DOCKER_PULL_TIMEOUT_SECONDS=3600
}

is_in_git_checkout() {
  local parent="$1"
  while [ ! -d "$parent" ]; do parent="$(dirname -- "$parent")"; done
  git -C "$parent" rev-parse --show-toplevel >/dev/null 2>&1
}

new_work_directory() {
  [ ! -e "$WORK" ] && [ ! -L "$WORK" ] ||
    refuse 'the work directory exists already. Go on with --from, or name a new one.'
  ! is_in_git_checkout "$WORK" || refuse 'the work directory must be outside of a git checkout: it will hold a backup.'
  # The second one without -p, so that only one of two runs gets the directory.
  mkdir -p -- "$(dirname -- "$WORK")" && mkdir -- "$WORK" && chmod 700 "$WORK" ||
    refuse 'the work directory cannot be made.'
  UNUSED_WORK=yes
  WORK="$(cd -- "$WORK" && pwd -P)"
  use_work_directory
  mkdir -- "$PRIVATE" "$SECRETS" "$WORK/tmp" "$WORK/profiles" "$WORK/locks"
  : >"$PUBLIC_LOG"
  : >"$NOT_COVERED"
  : >"$STATE"
}

# After a refusal before the first step nothing in it is of use, and it would
# only make the same command fail. Every file is named, so that something that
# this script did not put there stays, and the directory with it.
remove_unused_work_directory() {
  PUBLIC_LOG=''
  rm -rf -- "${WORK:?}/private" "${WORK:?}/tmp" "${WORK:?}/profiles" "${WORK:?}/locks" "${WORK:?}/state" \
    "${WORK:?}/state.new" "${WORK:?}/not-covered" "${WORK:?}/pull-request.log" "${WORK:?}/old-images" || true
  rmdir -- "$WORK/running" || true
  if rmdir -- "$WORK" 2>/dev/null; then
    tell 'No cluster was started, and the work directory was removed again. The same command can be repeated.'
  else
    tell "No cluster was started. Remove $WORK, or name another --work-dir, before you repeat the command."
  fi
}

existing_work_directory() {
  [ -d "$WORK" ] && [ ! -L "$WORK" ] && [ -f "$WORK/state" ] ||
    refuse 'the work directory is not one of this script.'
  WORK="$(cd -- "$WORK" && pwd -P)"
  use_work_directory
  [ "$(recall profile)" = "$PROFILE" ] || refuse 'the work directory belongs to another profile.'
  RUN_ID="$(recall run_id)"
  [[ "$RUN_ID" =~ ^[0-9a-f]{16}$ ]] || refuse 'the work directory names no run.'
}

# Two runs at once would change the same cluster. Whoever does not get the lock
# leaves everything alone, also the log of the other run.
take_lock() {
  if ! mkdir -- "$WORK/running" 2>/dev/null; then
    PUBLIC_LOG=''
    refuse 'another run uses this work directory. If there is none, because it was killed, remove the folder "running" in it.'
  fi
  HAS_LOCK=yes
}

remember() { # <key> <value>
  { grep -v "^$1=" "$STATE" || true; printf '%s=%s\n' "$1" "$2"; } >"$STATE.new"
  mv -- "$STATE.new" "$STATE"
}
recall() { sed -n "s/^$1=//p" "$STATE"; }

random_hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }

# ── Running commands ────────────────────────────────────────────────────────

# The output goes to a private file. LAST_OUTPUT names it.
run_private() { # <label> <command...>
  local label="$1" count
  shift
  count="$(find "$PRIVATE" -maxdepth 1 -name '*.log' | wc -l | tr -d ' ')"
  LAST_OUTPUT="$PRIVATE/$(printf '%03d' "$((count + 1))")-$label.log"
  ("$@") >"$LAST_OUTPUT" 2>&1 </dev/null
}

kc() { kubectl --kubeconfig="$OWN_KUBECONFIG" --context="$PROFILE" "$@"; }

# ── Whose cluster it is ─────────────────────────────────────────────────────

DOES_NOT_ANSWER='the cluster of the profile does not answer'
# Succeeds only for the cluster that this run created. WHY_NOT says what is
# different. Every answer that cannot be read counts as different.
cluster_is_own() {
  local config server profiles address nodes id marker
  WHY_NOT='KUBECONFIG is not the file of this run'
  [ "${KUBECONFIG:-}" = "$OWN_KUBECONFIG" ] && [ -f "$OWN_KUBECONFIG" ] && [ ! -L "$OWN_KUBECONFIG" ] || return 1
  WHY_NOT='the kubeconfig of this run names another cluster or context'
  config="$(kubectl --kubeconfig="$OWN_KUBECONFIG" config view -o json 2>/dev/null)" || return 1
  printf '%s' "$config" | jq -e --arg profile "$PROFILE" '
    (.contexts | length) == 1 and (.clusters | length) == 1 and
    .contexts[0].name == $profile and .contexts[0].context.cluster == .clusters[0].name and
    ((."current-context" // "") as $current | $current == "" or $current == $profile)' >/dev/null || return 1
  WHY_NOT='the API server is not on this computer'
  server="$(printf '%s' "$config" | jq -r '.clusters[0].cluster.server // ""')" || return 1
  kube_endpoint_is_local "$server" || return 1
  WHY_NOT='Minikube does not list the profile'
  profiles="$(minikube profile list -o json 2>/dev/null)" || return 1
  minikube_profile_list_names "$profiles" "$PROFILE" || return 1
  WHY_NOT="$DOES_NOT_ANSWER"
  address="$(minikube -p "$PROFILE" ip 2>/dev/null)" || return 1
  nodes="$(kc --request-timeout=30s get nodes -o json 2>/dev/null)" || return 1
  WHY_NOT='the node is not the one of the profile'
  minikube_nodes_identify_profile "$nodes" "$PROFILE" "$address" || return 1
  WHY_NOT='it is not the cluster that this run created'
  id="$(kc --request-timeout=30s get namespace kube-system -o 'jsonpath={.metadata.uid}' 2>/dev/null)" || return 1
  [ -n "$id" ] && [ "$id" = "$(recall cluster_id)" ] || return 1
  WHY_NOT='the marker of this run is not in the cluster'
  marker="$(kc --request-timeout=30s -n default get configmap "$MARKER" -o 'jsonpath={.data.run}' 2>/dev/null)" || return 1
  [ -n "$RUN_ID" ] && [ "$marker" = "$RUN_ID" ] || return 1
  WHY_NOT=''
}

require_own_cluster() {
  cluster_is_own && return 0
  [ "$WHY_NOT" != "$DOES_NOT_ANSWER" ] || tell_how_to_start
  refuse "$WHY_NOT. Nothing more was done."
}

# Every command that changes the cluster goes through here.
change() { # <label> <command...>
  require_own_cluster
  run_private "$@"
}

# ── Checking ────────────────────────────────────────────────────────────────

# Runs a command and says what its success shows. The first failure ends the
# run, and a command that cannot tell has failed.
#
# `if` and `||` switch `set -e` off inside of the command, so every function
# that is used here has to return its failures itself.
check() { # <what it shows> <command...>
  local text="$1"
  shift
  if [ "${CLUSTER_EXISTS:-yes}" != no ] && [ "$1" != change ]; then require_own_cluster; fi
  if ! "$@"; then
    say "  FAILED       $text"
    exit 1
  fi
  say "  PASSED       $text"
}

# What a local rehearsal cannot show. The end of the log names it again.
not_covered() {
  say "  NOT CHECKED  $1"
  printf '%s %s\n' "$STEP" "$1" >>"$NOT_COVERED"
}

note() { say "  NOTE         $*"; }

# Asks again until the command succeeds. Returns its last failure.
wait_for() { # <seconds> <command...>
  local deadline=$((SECONDS + $1)) status
  shift
  while :; do
    status=0
    "$@" || status=$?
    [ "$status" != 0 ] || return 0
    [ "$SECONDS" -lt "$deadline" ] || return "$status"
    sleep "${REHEARSAL_POLL_SECONDS:-5}"
  done
}

# ── The log for the pull request ────────────────────────────────────────────

# The last line of defence: nothing of this should ever get into the log.
public_log_is_clean() {
  local secret
  for secret in "$SECRETS"/*; do
    [ -s "$secret" ] || continue
    ! grep -qFf "$secret" "$PUBLIC_LOG" || return 1
  done
  ! grep -qF -- "$WORK" "$PUBLIC_LOG" || return 1
  [ -z "${HOME:-}" ] || [ "$HOME" = / ] || ! grep -qF -- "$HOME" "$PUBLIC_LOG" || return 1
  ! grep -qEi '[^[:space:]@]+@[^[:space:]@]+\.[a-z]+|[a-z][a-z0-9+.-]*://|bearer |eyJ[A-Za-z0-9_-]{8}|BEGIN [A-Z ]*PRIVATE KEY' "$PUBLIC_LOG"
}

finish_log() {
  public_log_is_clean && return 0
  mv -- "$PUBLIC_LOG" "$PRIVATE/withheld-pull-request.log"
  PUBLIC_LOG=''
  tell 'The log for the pull request held something that must not be shown. It was moved into the folder private.'
  return 1
}

tell_how_to_delete() {
  if [ -n "$(recall cluster_id)" ]; then
    tell "To delete the cluster: $0 delete --profile $PROFILE --work-dir $WORK"
  elif [ -n "$(recall start_tried)" ]; then
    # Without the marker "delete" refuses it. The name was free before the start.
    tell "The cluster did not get its marker. If \"minikube profile list\" shows $PROFILE, delete it by hand:"
    tell_how_to_delete_by_hand
  else
    tell 'No cluster was started.'
  fi
}

by_hand() { # <action> [<variable=value>...]
  tell "  KUBECONFIG=$OWN_KUBECONFIG make -C $REPO_ROOT -f scripts/minikube-profiles/branch.mk branch-profile-$1 MINIKUBE_PROFILE=$PROFILE CACHE_ROOT=$CACHE_ROOT $2"
}
tell_how_to_delete_by_hand() {
  by_hand delete "CONFIRM_DELETE=$PROFILE"
  tell "or, if that refuses because there is no context yet: minikube delete -p $PROFILE"
}

# A cluster that stopped with the computer or with Docker has lost nothing.
# Without its container a start would make another cluster under the same name.
tell_how_to_start() {
  local names
  if names="$(docker ps -a --format '{{.Names}}' 2>/dev/null)" && ! grep -Fqx -- "$PROFILE" <<<"$names"; then
    tell 'Minikube lists the profile, but its container is gone, so this run cannot go on. Delete the rest by hand:'
    tell_how_to_delete_by_hand
    tell 'and then run "delete" for what is left of the run.'
    return 0
  fi
  tell 'If the computer or Docker was restarted, the cluster has stopped. Start Docker, then the cluster, and repeat the command:'
  by_hand start "MINIKUBE_MEMORY=$(recall cluster_memory_mib)"
}

on_exit() {
  local status=$? output="${LAST_OUTPUT:-none}"
  trap - EXIT
  # A second Ctrl-C would leave the lock, and a command that still changes the cluster.
  trap '' HUP INT TERM
  # Without the lock everything here belongs to another run.
  [ "${HAS_LOCK:-no}" = yes ] || exit "$status"
  close_door
  stop_streams
  end_interruption
  restore_image_record || status=1
  if [ "${UNUSED_WORK:-no}" = yes ]; then
    remove_unused_work_directory
    exit "$status"
  fi
  if [ "${FINISHED:-no}" = no ] && [ -n "${STEP:-}" ]; then
    say "STOPPED in step $STEP of $STEP_COUNT. The steps after it did not run."
    tell "Output of the last command: $output"
    if [ "$STEP" -gt 1 ]; then
      tell "To go on: $0 run --profile $PROFILE --work-dir $WORK --from $STEP"
    else
      tell 'Step 1 cannot be continued. If there is a cluster, delete it. Then start again with another --work-dir.'
    fi
    tell_how_to_delete
  fi
  if [ -n "${PUBLIC_LOG:-}" ] && [ -f "$PUBLIC_LOG" ] && [ -d "$SECRETS" ]; then
    finish_log || status=1
  fi
  rmdir -- "$WORK/running" || status=1
  exit "$status"
}

# ── Before the first step ───────────────────────────────────────────────────

require_commands() {
  local name
  for name in "$@"; do
    command -v "$name" >/dev/null || refuse "the command $name is missing."
  done
}

# scripts/minikube/generate-keys.sh stops without it, but only when the cluster
# is there already, and a stop in step 1 costs the cluster.
require_password_hashing() {
  [ ! -f "$REPO_ROOT/control-api/node_modules/bcryptjs/index.js" ] || return 0
  tell "To install it: (cd $REPO_ROOT/control-api && npm ci)"
  refuse 'the package bcryptjs of control-api is not installed, and the setup needs it.'
}

require_packages() { require_password_hashing; }

newest_release() {
  git -C "$REPO_ROOT" tag --list 'v[0-9]*' --sort=-v:refname |
    grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sed -n 1p
}

inspect_sources() {
  HEAD_COMMIT="$(git -C "$REPO_ROOT" rev-parse --verify --quiet 'HEAD^{commit}')" || refuse 'this checkout has no commit.'
  [ -z "$(git -C "$REPO_ROOT" status --porcelain)" ] ||
    refuse 'the checkout has changes that are not committed, so the images would not be those of the commit.'
  DEV_COMMIT="$(git -C "$REPO_ROOT" rev-parse --verify --quiet 'refs/remotes/origin/dev^{commit}')" ||
    refuse 'this checkout has no origin/dev to compare with.'
  git -C "$REPO_ROOT" merge-base --is-ancestor "$DEV_COMMIT" "$HEAD_COMMIT" ||
    refuse 'the commit does not contain origin/dev as this checkout knows it. Merge it first: this script merges nothing.'
  [ -n "$OLD_RELEASE" ] || OLD_RELEASE="$(newest_release)" || refuse 'this checkout has no release tag.'
  [ -n "$OLD_RELEASE" ] || refuse 'this checkout has no release tag.'
  OLD_COMMIT="$(git -C "$REPO_ROOT" rev-parse --verify --quiet "refs/tags/$OLD_RELEASE^{commit}")" ||
    refuse 'the tag of the old release is not in this checkout.'
  git -C "$REPO_ROOT" cat-file -e "$HEAD_COMMIT:$MIGRATION_FILE" 2>/dev/null ||
    refuse "this commit does not have $WHAT_IS_NEW."
  ! git -C "$REPO_ROOT" cat-file -e "$OLD_COMMIT:$MIGRATION_FILE" 2>/dev/null ||
    refuse "the old release already has $WHAT_IS_NEW. Name the release before it."
}

require_local_docker() { docker_is_local || refuse 'Docker does not run on this computer.'; }
docker_is_local() {
  local endpoint="${DOCKER_HOST:-}"
  [ -n "$endpoint" ] || endpoint="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null)" || return 1
  case "$endpoint" in unix:///*) ;; *) return 1 ;; esac
}

# Two clusters can need more memory than Docker has, and then either can stop.
# There is no way around this: the other one is not this script's to risk.
require_no_other_cluster() {
  local running
  running="$(docker ps --filter label=created_by.minikube.sigs.k8s.io=true --format '{{.Names}}' 2>/dev/null)" ||
    refuse 'Docker does not say which clusters are running.'
  running="$(grep -Fvx -- "$PROFILE" <<<"$running" | paste -sd ' ' -)" || true
  [ -n "$running" ] || return 0
  tell "Running: $running"
  tell 'It can belong to another session. Stop it, or wait until it has stopped, and start this again.'
  refuse 'another Minikube cluster is running on this computer. Nothing was done.'
}

measure_machine() {
  local free memory
  free="$(df -Pk "$WORK" | awk 'NR == 2 { print $4 }')"
  memory="$(docker info --format '{{.MemTotal}}' 2>/dev/null)" || refuse 'Docker does not answer.'
  [[ "$free" =~ ^[0-9]+$ && "$memory" =~ ^[0-9]+$ ]] || refuse 'the free disk space or the memory of Docker cannot be read.'
  FREE_DISK_GIB=$((free / 1024 / 1024))
  DOCKER_MEMORY_GIB=$((memory / 1024 / 1024 / 1024))
  # Minikube refuses to give a cluster more than Docker has, and Docker that was
  # set to 10 GiB has a little less.
  memory=$((memory / 1024 / 1024))
  [ "$memory" -ge "$CLUSTER_MEMORY_MIB" ] || CLUSTER_MEMORY_MIB="$memory"
}

# The seeds, also the one of the setup, open a port-forward on this port. Their
# usual one can be in use, and that would show only after the images were built.
# Not a port that the system hands out itself: hours can pass until it is used.
use_free_seed_port() {
  CONTROL_API_LOCAL_PORT="$(python3 -c '
import random, socket, sys
for port in random.sample(range(20000, 30000), 50):
    with socket.socket() as probe:
        try:
            probe.bind(("127.0.0.1", port))
        except OSError:
            continue
    print(port)
    sys.exit()
sys.exit(1)' 2>/dev/null)" || refuse 'no free local port was found for the port-forward of the seeds.'
  export CONTROL_API_LOCAL_PORT
}

require_machine() {
  [ "$FREE_DISK_GIB" -ge "$MIN_DISK_GIB" ] ||
    refuse "there are $FREE_DISK_GIB GiB of free disk space, and the limit is $MIN_DISK_GIB. --min-free-disk-gib lowers it."
  [ "$DOCKER_MEMORY_GIB" -ge "$MIN_MEMORY_GIB" ] ||
    refuse "Docker has $DOCKER_MEMORY_GIB GiB of memory, and the limit is $MIN_MEMORY_GIB. --min-docker-memory-gib lowers it."
}

# Docker can keep its data on a disk of its own, which can be full although this
# computer has space. Only something that runs in Docker sees that disk, so this
# comes after the start of the cluster, when Minikube has taken its own part.
docker_has_space() {
  local free limit=$((MIN_DISK_GIB > MINIKUBE_DISK_GIB ? MIN_DISK_GIB - MINIKUBE_DISK_GIB : 0))
  free="$(minikube -p "$PROFILE" ssh -- df -Pk /var </dev/null 2>/dev/null | tr -d '\r' | awk 'NR == 2 { print $4 }')" || return 1
  [[ "$free" =~ ^[0-9]+$ ]] || return 1
  free=$((free / 1024 / 1024))
  note "free disk space where Docker keeps its data: $free GiB (limit $limit)"
  [ "$free" -ge "$limit" ]
}

# Before anything is pulled: what the tags name now is what has to run later.
resolve_old_images() {
  local images image digest
  images="$(git -C "$REPO_ROOT" show "$OLD_COMMIT:deploy/components/ghcr-images/kustomization.yaml" 2>/dev/null |
    sed -n 's#^[[:space:]]*newName:[[:space:]]*\(ghcr\.io/evenfire-ai/[a-z0-9-]*\)[[:space:]]*$#\1#p' | sort -u)" ||
    refuse 'the old release does not name its images.'
  : >"$WORK/old-images"
  for image in $images; do
    digest="$(crane digest "$image:$OLD_RELEASE" 2>/dev/null </dev/null)" || digest=''
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || refuse "the image $(shown image "$image:$OLD_RELEASE") is not published or cannot be read."
    printf '%s %s\n' "$image" "$digest" >>"$WORK/old-images"
  done
  for image in control-api host-context-controller gfs-controller workflow-recipes; do
    grep -q "^$PUBLISHED/$image " "$WORK/old-images" || refuse "the old release does not name an image of $image."
  done
}

print_start() {
  local image digest
  say "$TITLE"
  say "started: $(shown time "$(now)")"
  say "new release: commit $(shown commit "$HEAD_COMMIT"), built on this computer. It has no digest of a registry; step 2 shows the ids of its images."
  say "  It contains origin/dev as this checkout knows it: $(shown commit "$DEV_COMMIT"). Nothing was fetched or merged."
  say "old release: $(shown release "$OLD_RELEASE"), commit $(shown commit "$OLD_COMMIT"), with the published images"
  while read -r image digest; do
    say "  $(shown image "$image") $(shown digest "$digest")"
  done <"$WORK/old-images"
  say "cluster: $(shown profile "$PROFILE") (Minikube on this computer)"
  say "free disk space: $FREE_DISK_GIB GiB (limit $MIN_DISK_GIB); memory of Docker: $DOCKER_MEMORY_GIB GiB (limit $MIN_MEMORY_GIB)"
}

# A repair of a rehearsal or of a test is another commit too. It changes nothing that the
# steps before have installed or shown, so they need not run again.
only_rehearsals_differ_from() { # <commit>
  git -C "$REPO_ROOT" diff --quiet "$1" "$HEAD_COMMIT" -- . ':!scripts/e2e' ':!scripts/tests' 2>/dev/null
}

resume_run() {
  local step=1 first
  first="$(recall head)"
  [ "$first" = "$HEAD_COMMIT" ] || only_rehearsals_differ_from "$first" ||
    refuse 'the steps before ran with another commit. Start again.'
  [ "$(recall old_release)" = "$OLD_RELEASE" ] && [ "$(recall old_commit)" = "$OLD_COMMIT" ] ||
    refuse 'the steps before ran with another old release. Start again, or name that one.'
  while [ "$step" -lt "$FROM" ]; do
    [ "$(recall "step_$step")" = 'done' ] || refuse "step $step is not done, so step $FROM cannot follow."
    step=$((step + 1))
  done
  # An offer that was not refused can have changed the images and the database.
  [ "$FROM" = 8 ] || [ -z "$(recall offers)" ] ||
    refuse 'the old release was offered to the cluster already. Only step 8 can be repeated.'
}

# The rehearsal of the switch has a rule for this.
require_step_fits() { :; }

forget_from_step() { # <step>: what it and the steps after it recorded is no longer true
  local step="$1"
  while [ "$step" -le "$STEP_COUNT" ]; do
    remember "step_$step" open
    step=$((step + 1))
  done
  awk -v from="$1" '$1 < from' "$NOT_COVERED" >"$NOT_COVERED.new"
  mv -- "$NOT_COVERED.new" "$NOT_COVERED"
}

# ── The cluster ─────────────────────────────────────────────────────────────

branch_profile() { # <action> [<variable=value>...]
  local action="$1"
  shift
  make --no-print-directory -C "$REPO_ROOT" -f scripts/minikube-profiles/branch.mk "branch-profile-$action" \
    MINIKUBE_PROFILE="$PROFILE" CACHE_ROOT="$WORK/profiles" "$@"
}

# Succeeds if Minikube says clearly that it has no such profile.
minikube_has_no_profile() {
  local profiles status=0
  profiles="$(minikube profile list -o json 2>/dev/null)" || return 1
  minikube_profile_list_names "$profiles" "$PROFILE" || status=$?
  [ "$status" = 1 ]
}

# Succeeds if Docker says clearly that nothing has the name of the profile.
docker_has_nothing() {
  local names
  names="$(docker ps -a --format '{{.Names}}' && docker volume ls --format '{{.Name}}' &&
    docker network ls --format '{{.Name}}')" || return 1
  ! grep -Fqx -- "$PROFILE" <<<"$names"
}

# The rule for the name is in scripts/minikube/profile-owner.sh. What Minikube
# or Docker still has under it belongs to somebody else.
name_is_free() {
  run_private resolve-profile branch_profile resolve || return 1
  grep -Fqx "PROFILE=$PROFILE" "$LAST_OUTPUT" || return 1
  minikube_has_no_profile && docker_has_nothing
}

# Files that are there already belong to another cluster. The setup would
# overwrite the first two and take the last for its own.
checkout_has_no_records() {
  local file has_none=yes
  for file in "$REPO_ROOT/$IMAGE_RECORD" "$REPO_ROOT/$SIGNING_KEYS" "$REPO_ROOT/$RECOVERY_RECORDS/$PROFILE.json"; do
    [ -e "$file" ] || continue
    has_none=no
    tell "This file belongs to another cluster of this checkout: $file"
  done
  [ "$has_none" = no ] || return 0
  tell 'It stays as it is. Use a git worktree in which no setup has run, or delete the file if its cluster is gone.'
  return 1
}

create_cluster() {
  local id
  # A start that fails late, or that is stopped, leaves a cluster without marker.
  remember start_tried yes
  remember cluster_memory_mib "$CLUSTER_MEMORY_MIB"
  run_private start-cluster branch_profile start MINIKUBE_MEMORY="$CLUSTER_MEMORY_MIB" || return 1
  id="$(kc get namespace kube-system -o 'jsonpath={.metadata.uid}')" || return 1
  [[ "$id" =~ ^[0-9a-f-]{36}$ ]] || return 1
  # `create` fails if there is a marker already.
  run_private mark-cluster kc -n default create configmap "$MARKER" "--from-literal=run=$RUN_ID" || return 1
  remember cluster_id "$id"
  remember created_at "$(now)"
  CLUSTER_EXISTS=yes
}

# A new node pulls the images of its network plugin from the internet, and the
# setup waits three minutes for them. It can be repeated then, but step 1 of this
# rehearsal cannot, so a slow connection would cost the cluster.
network_is_ready() {
  kc -n kube-system wait pod -l k8s-app=calico-node --for=condition=Ready --timeout=10s >/dev/null 2>&1
}

delete_cluster() {
  require_own_cluster
  say 'This will be deleted:'
  say "  the Minikube profile $(shown profile "$PROFILE") with its container, its volume and its network, created by this run at $(shown time "$(recall created_at)")"
  say '  what the setup left in this checkout about that cluster: its images, its signing keys and the state of a recovery'
  say '  the folder private of the work directory, with the passwords, the backup and the output of the commands'
  say 'Nothing else is deleted. Images that the build left in the cache of Docker stay there.'
  change delete-cluster branch_profile delete CONFIRM_DELETE="$PROFILE" || refuse 'the cluster could not be deleted.'
  minikube_has_no_profile || refuse 'Minikube does not say that the cluster is gone.'
  # The setup wrote them for this cluster: checkout_has_no_records made sure that
  # there were none before.
  rm -f -- "${REPO_ROOT:?}/${IMAGE_RECORD:?}" "${REPO_ROOT:?}/${SIGNING_KEYS:?}" \
    "${REPO_ROOT:?}/${RECOVERY_RECORDS:?}/${PROFILE:?}.json"
  say 'Deleted.'
}

# After a "delete" that was stopped, or one by hand. There is nothing left that
# could carry the marker, so everything that can answer has to say so clearly.
cluster_is_gone() { minikube_has_no_profile && docker_has_nothing; }

# This checkout can have had another cluster since then, so its record of the
# images goes only if it names the profile of this run. The signing keys name none,
# so they go with that record only. The one of a recovery has the name in its own.
delete_records_of_gone_cluster() {
  local record="${REPO_ROOT:?}/${IMAGE_RECORD:?}" keys="${REPO_ROOT:?}/${SIGNING_KEYS:?}"
  say 'There is no cluster of this run any more. This will be deleted:'
  say '  what the setup left in this checkout about that cluster: its images, its signing keys and the state of a recovery'
  say '  the folder private of the work directory, with the passwords, the backup and the output of the commands'
  if [ -e "$record" ]; then
    if jq -e --arg profile "$PROFILE" '.profile == $profile' "$record" >/dev/null 2>&1; then
      rm -f -- "$record" "$keys"
    else
      tell "This record is not of the cluster of this run, so it stays: $record"
    fi
  fi
  [ ! -e "$keys" ] || tell "These signing keys can be of another cluster, so they stay. Delete them if it is gone: $keys"
  rm -f -- "${REPO_ROOT:?}/${RECOVERY_RECORDS:?}/${PROFILE:?}.json" "${PRIVATE:?}/own-image-record"
}

delete_private_files() {
  finish_log || return 1
  rm -rf -- "${WORK:?}/private" "${WORK:?}/kubeconfig" "${WORK:?}/old-release" "${WORK:?}/tmp" \
    "${WORK:?}/profiles" "${WORK:?}/locks" || return 1
  # Until here "delete" can be repeated.
  remember cluster_id deleted
}

# ── Releases and pods ───────────────────────────────────────────────────────

extract_old_deploy_tree() {
  [ ! -d "$WORK/old-release/deploy" ] || return 0
  mkdir -p -- "$WORK/old-release" || return 1
  # Through a file, so that a failure is not hidden behind the one of tar.
  git -C "$REPO_ROOT" archive -o "$WORK/old-release/deploy.tar" "$OLD_COMMIT" deploy || return 1
  tar -x -f "$WORK/old-release/deploy.tar" -C "$WORK/old-release"
}

setup() { # <make variable=value>...
  local ADMIN_PASSWORD ADMIN_EMAIL
  ADMIN_PASSWORD="$(cat "$SECRETS/password")" && ADMIN_EMAIL="$(cat "$SECRETS/admin-email")" || return 1
  export ADMIN_PASSWORD ADMIN_EMAIL ADMIN_USERNAME=admin
  make --no-print-directory -C "$REPO_ROOT" minikube-setup MINIKUBE_PROFILE="$PROFILE" "$@"
}

# With the script of the old release: this one compares the database with lists
# that name tables which the old release does not have.
install_old_release() {
  extract_old_deploy_tree || return 1
  export BRANCH_PROFILE_DEPLOY_DIR="$WORK/old-release/deploy"
  setup IMAGE_SOURCE=ghcr MINIKUBE_IMAGE_TAG="$OLD_RELEASE" MINIKUBE_MIGRATION_FROM_DEPLOY_TREE=true REUSE_DB=true
}

install_new_release() { setup IMAGE_SOURCE=local REUSE_DB=true; }

# The setup records in the checkout which images the cluster has. A deploy that
# pulls nothing follows that record, so step 8 needs the one of the old release.
keep_old_image_record() {
  jq -e --arg release "$OLD_RELEASE" '.imageSource == "ghcr" and .imageTag == $release' \
    "$REPO_ROOT/$IMAGE_RECORD" >/dev/null || return 1
  cp -- "$REPO_ROOT/$IMAGE_RECORD" "$PRIVATE/old-image-record"
}

# For one command the checkout looks as if the old release had just been pulled.
with_old_image_record() { # <command...>
  local status=0
  cp -- "$REPO_ROOT/$IMAGE_RECORD" "$PRIVATE/own-image-record" || return 1
  cp -- "$PRIVATE/old-image-record" "$REPO_ROOT/$IMAGE_RECORD" || return 1
  "$@" || status=$?
  restore_image_record || return 1
  return "$status"
}
# Also after a command that was killed, and at the start of the next run.
restore_image_record() {
  [ -n "${PRIVATE:-}" ] && [ -f "$PRIVATE/own-image-record" ] || return 0
  mv -- "$PRIVATE/own-image-record" "$REPO_ROOT/$IMAGE_RECORD"
}

# Compares what the node runs with the digests from the start of the run. Fails
# if one is different or unknown, or if a container that has to be there is
# missing or not ready.
pods_run_old_images() { # <containers that have to be there...>
  local pods images required
  pods="$(kc get pods -A -o json)" || return 1
  images="$(jq -Rn '[inputs | split(" ") | {key: .[0], value: .[1]}] | from_entries' <"$WORK/old-images")" || return 1
  required="$(printf '%s\n' "$@" | jq -Rn '[inputs]')" || return 1
  printf '%s' "$pods" | jq -e --arg release "$OLD_RELEASE" --arg prefix "$PUBLISHED/" \
    --argjson images "$images" --argjson required "$required" '
    [.items[]
      | select(.metadata.deletionTimestamp == null and (.status.phase | IN("Succeeded", "Failed") | not))
      | . as $pod | .spec.containers[]
      | select(.image | startswith($prefix))
      | . as $container
      | ($pod.status.containerStatuses // [] | map(select(.name == $container.name))[0]) as $status
      | ($images[$container.image | rtrimstr(":" + $release)] // "unknown") as $digest
      | {name, ready: ($status.ready == true), started: (($status.imageID // "") != ""),
         same: (($container.image | endswith(":" + $release)) and
           ($status.imageID // "" | endswith("@" + $digest)))}] as $found
    | all($found[]; .same or (.started | not))
      and all($required[]; . as $name | [$found[] | select(.name == $name)]
        | length > 0 and all(.[]; .same and .ready))' >/dev/null
}

deployment_image() { # <namespace> <deployment> <container>
  kc -n "$1" get deployment "$2" -o json |
    jq -er --arg name "$3" '.spec.template.spec.containers[] | select(.name == $name) | .image'
}

old_image() { printf '%s/%s:%s' "$PUBLISHED" "$1" "$OLD_RELEASE"; }
new_image() { printf 'clerum/%s:test' "$1"; }

# The images that the release floor and this rehearsal are about.
workload_images() {
  deployment_image gfs gfsc-writer gfsc || return 1
  deployment_image gfs gfsc-reader gfsc || return 1
  deployment_image control-plane control-api control-api || return 1
  deployment_image control-plane host-context-controller host-context-controller || return 1
  deployment_image control-plane workflow-recipes workflow-recipes
}

new_release_runs() {
  local found expected
  found="$(workload_images)" || return 1
  expected="$(for name in gfs-controller gfs-controller control-api host-context-controller workflow-recipes; do
    printf '%s\n' "$(new_image "$name")"
  done)"
  [ "$found" = "$expected" ] || return 1
  deployments_are_ready
}

deployments_are_ready() {
  local name
  for name in control-api host-context-controller; do
    kc -n control-plane rollout status "deployment/$name" --timeout=300s >/dev/null || return 1
  done
  for name in gfsc-writer gfsc-reader; do
    kc -n gfs rollout status "deployment/$name" --timeout=300s >/dev/null || return 1
  done
}

# Says nothing, and fails, before all four are known.
say_new_image_ids() {
  local found image id
  found="$(kc get pods -A -o json | jq -r '
    [.items[] | select(.metadata.deletionTimestamp == null) | . as $pod | .spec.containers[]
      | select(.name | IN("control-api", "host-context-controller", "workflow-recipes", "gfsc")) | . as $container
      | {name, image, id: ($pod.status.containerStatuses // [] | map(select(.name == $container.name))[0].imageID // ""
          | capture("(?<id>sha256:[0-9a-f]{64})$").id)}]
    | unique_by(.name)[] | "\(.image) \(.id)"')" || return 1
  [ "$(grep -c . <<<"$found")" = 4 ] || return 1
  while read -r image id; do
    say "  image        $(shown image "$image") $(shown digest "$id")"
  done <<<"$found"
}

# Goes back to the pod template that a Deployment had with this image. That is
# what `kubectl rollout undo` does for somebody who goes back by hand: no Job.
point_deployment_at() { # <deployment> <image>
  local revision
  [ "$(deployment_image control-plane "$1" "$1")" != "$2" ] || return 0
  revision="$(kc -n control-plane get replicasets -o json | jq -r --arg name "$1" --arg image "$2" '
    [.items[]
      | select(any(.metadata.ownerReferences[]?; .kind == "Deployment" and .name == $name))
      | select(any(.spec.template.spec.containers[]; .name == $name and .image == $image))
      | .metadata.annotations["deployment.kubernetes.io/revision"] | tonumber] | max // empty')" || return 1
  [ -n "$revision" ] || return 1
  change "undo-$1" kc -n control-plane rollout undo "deployment/$1" "--to-revision=$revision"
}

gfs_deployments_have() { # <image>
  [ "$(deployment_image gfs gfsc-writer gfsc)" = "$1" ] && [ "$(deployment_image gfs gfsc-reader gfsc)" = "$1" ]
}

# host-context-controller starts the GFS controllers with the image that its own
# environment names, so it has to go back too.
go_back_to_old_release() {
  point_deployment_at host-context-controller "$(old_image host-context-controller)" || return 1
  point_deployment_at control-api "$(old_image control-api)" || return 1
  wait_for 300 gfs_deployments_have "$(old_image gfs-controller)" || return 1
  deployments_are_ready
}

return_to_new_release() {
  point_deployment_at host-context-controller "$(new_image host-context-controller)" || return 1
  point_deployment_at control-api "$(new_image control-api)" || return 1
  wait_for 300 gfs_deployments_have "$(new_image gfs-controller)" || return 1
  deployments_are_ready
}

migration_jobs() {
  kc -n control-plane get jobs -l clerum.io/component=control-api-db-migrate -o json |
    jq -r '[.items[].metadata.uid] | sort | join(" ")'
}

no_new_migration_job() { # <ids before>
  local id ids
  ids="$(migration_jobs)" || return 1
  for id in $ids; do
    case " $1 " in *" $id "*) ;; *) return 1 ;; esac
  done
}

# ── The database ────────────────────────────────────────────────────────────

in_database() { # <shell command in the pod>
  kc -n control-plane exec -i deployment/control-postgres -- sh -c "$1"
}

# shellcheck disable=SC2016
sql() {
  printf '%s\n' "$1" | in_database 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At'
}

answers() { # <expected> <query>
  local answer
  answer="$(sql "$2")" || return 1
  [ "$answer" = "$1" ]
}

# How often the migration is recorded, and how many of its two tables, two
# columns and one function there are.
migration_state() {
  sql "SELECT concat_ws(' ',
    (SELECT count(*) FROM schema_migrations WHERE version = '$MIGRATION'),
    (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'
      AND table_name IN ('identity_migration_plans', 'identity_migration_journal')),
    (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users'
      AND column_name IN ('is_administrator', 'admin_authority_generation')),
    (SELECT count(*) FROM pg_proc WHERE proname = 'users_admin_generation_monotonic'))"
}
migration_is_absent() { [ "$(migration_state)" = '0 0 0 0' ]; }
migration_is_complete() { [ "$(migration_state)" = '1 2 2 1' ]; }

accounts() {
  sql "SELECT concat_ws(' ',
    (SELECT count(*) || ' ' || md5(string_agg(id::text || ' ' || coalesce(email, ''), ',' ORDER BY id)) FROM users),
    (SELECT count(*) || ' ' || md5(string_agg(id::text || ' ' || username, ',' ORDER BY id)) FROM control_admin_users))"
}
accounts_are_unchanged() {
  local before found
  before="$(recall accounts)"
  found="$(accounts)" || return 1
  [ -n "$before" ] && [ "$found" = "$before" ]
}
nobody_is_administrator() {
  answers 0 'SELECT count(*) FROM users WHERE is_administrator OR admin_authority_generation <> 1'
}

recorded_floor() {
  kc -n control-plane get configmap control-api-release-floor -o 'jsonpath={.data.requiredCapabilities}'
}
floor_is_recorded() {
  local floor
  floor="$(recorded_floor)" || return 1
  case ",$(printf '%s' "$floor" | tr -d ' ')," in *",$FLOOR_ENTRY,"*) ;; *) return 1 ;; esac
}

# With `exec` the script takes the place of the shell, so that the process id of
# a run in the background is the one of the script.
run_new_migration() { # [exec]
  ${1:+"$1"} env CONTEXT="$PROFILE" ALLOWED_CONTEXTS="$PROFILE" CONTROL_API_IMAGE_LABEL_SOURCE=docker \
    bash "$REPO_ROOT/deploy/scripts/run-control-api-db-migration.sh" --overlay "$REPO_ROOT/deploy/overlays/minikube"
}

# ── Requests ────────────────────────────────────────────────────────────────

ready_pod() { # <namespace> <selector> <container>
  kc -n "$1" get pods -l "$2" -o json | jq -er --arg name "$3" '
    [.items[] | select(.metadata.deletionTimestamp == null)
      | select(any(.status.containerStatuses[]?; .name == $name and .ready)) | .metadata.name][0] // empty'
}

# The request with its password or session is read from the standard input,
# because the arguments of a program show in a process list.
# shellcheck disable=SC2016
REQUEST_PROGRAM='
let text = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", part => { text += part })
process.stdin.on("end", async () => {
  try {
    const asked = JSON.parse(text)
    if (asked.internal) {
      const secret = process.env.INTERNAL_CONTROL_JWT_HCC_HMAC_SECRET
      const token = require("jsonwebtoken").sign(
        { sub: "identity-migration-rehearsal", jti: require("node:crypto").randomUUID() }, secret,
        { algorithm: "HS256", issuer: "hcc", audience: "control-api", expiresIn: 300 })
      asked.headers.Authorization = "Bearer " + token
    }
    const answer = await fetch(asked.url, { method: asked.method, headers: asked.headers,
      body: asked.body === null ? undefined : JSON.stringify(asked.body),
      signal: AbortSignal.timeout(asked.seconds * 1000) })
    if (asked.stream) {
      process.stdout.write(JSON.stringify({ type: "answer", status: answer.status }) + "\n")
      for await (const part of answer.body) process.stdout.write(part)
      return
    }
    process.stdout.write(JSON.stringify({ status: answer.status, text: await answer.text() }))
  } catch {
    process.stderr.write("no answer\n")
    process.exit(1)
  }
})'

# Who asks is nobody, internal, or the name of a session: one that ends with admin is
# the session of an administrator, one that ends with member that of a member. The
# body comes on the standard input, or is empty. REQUEST_KEY is the key of a request
# that has to be recognized when it comes twice.
build_request() { # <who> <method, or STREAM> <url> <seconds>
  local session=/dev/null
  case "$1" in *admin | *member) session="$SECRETS/$1-session" ;; esac
  jq -Rsc --arg who "$1" --arg method "$2" --arg url "$3" --argjson seconds "$4" --rawfile session "$session" \
    --arg key "${REQUEST_KEY:-}" '
    {method: (if $method == "STREAM" then "GET" else $method end), $url, $seconds,
     internal: ($who == "internal"), stream: ($method == "STREAM"),
     body: (if . == "" then null else fromjson end),
     headers: ({"Content-Type": "application/json"}
       + (if $key == "" then {} else {"Idempotency-Key": $key} end)
       + if $who | endswith("admin") then {Cookie: ("control_ui_admin_session=" + $session)}
         elif $who | endswith("member") then {Authorization: ("Bearer " + $session)} else {} end)}'
}

address_of() { # <service>: sets where the request runs
  case "$1" in
    control-api) SERVICE_NAMESPACE=control-plane SERVICE_PORT=8090 ;;
    external-rest-api) SERVICE_NAMESPACE=profiles SERVICE_PORT=8091 ;;
    *) return 1 ;;
  esac
}

# The answer goes to ANSWER as {status, text}. Succeeds only with one
# of the expected statuses.
ask() { # <service> <who> <method> <path> <expected statuses> [<body>]
  local pod request
  ANSWER="$PRIVATE/answer.json"
  : >"$ANSWER"
  address_of "$1" || return 1
  pod="$(ready_pod "$SERVICE_NAMESPACE" "app=$1" "$1")" || return 1
  request="$(printf '%s' "${6:-}" | build_request "$2" "$3" "http://localhost:$SERVICE_PORT$4" 60)" || return 1
  printf '%s' "$request" | kc -n "$SERVICE_NAMESPACE" exec -i "$pod" -c "$1" -- \
    node -e "$REQUEST_PROGRAM" >"$ANSWER" 2>"$PRIVATE/answer.error" || return 1
  jq -e --arg expected "$5" '(.status | tostring) as $status | any($expected | split(" ")[]; . == $status)' "$ANSWER" >/dev/null
}
answer_text() { jq -r .text "$ANSWER"; }

# control-api checks one password in 7.5 seconds, whoever asks, and five in a minute for
# one address. The next one is refused at once with a 429. So this waits until 13 seconds
# after the last one, and that keeps both limits. The time is in a file, because a part of
# these commands runs in a subshell. See docs/operations/password-admission.md. Should a
# 429 come all the same, admin_login waits by itself, and ADMIN_LOGIN_LONGEST_WAIT ends that.
# LAST_PAUSE is for who measures a time.
LAST_PAUSE=0
after_a_pause() { # <command that has a password checked once>
  local file="$PRIVATE/last-password-check" passed=13 status=0
  [ ! -s "$file" ] || passed=$(($(date +%s) - $(cat "$file")))
  # A clock that was set back must not make this wait long.
  [ "$passed" -ge 0 ] || passed=0
  LAST_PAUSE=$((passed < 13 ? 13 - passed : 0))
  [ "$LAST_PAUSE" = 0 ] || sleep "$LAST_PAUSE"
  "$@" || status=$?
  date +%s >"$file"
  return "$status"
}

sign_in_admin() { # [<name of the session, and of the username>]
  local who="${1:-admin}" pod ADMIN_USERNAME ADMIN_PASSWORD ADMIN_EMAIL
  # shellcheck disable=SC2034 # admin_login gets the name of the variable.
  ADMIN_USERNAME="$who"
  ADMIN_PASSWORD="$(cat "$SECRETS/password")" && ADMIN_EMAIL="$(cat "$SECRETS/$who-email")" || return 1
  address_of control-api || return 1
  pod="$(ready_pod "$SERVICE_NAMESPACE" app=control-api control-api)" || return 1
  admin_login_use_exec "http://localhost:$SERVICE_PORT" \
    kc -n "$SERVICE_NAMESPACE" exec -i "$pod" -c control-api --
  if ! after_a_pause admin_login ADMIN_USERNAME ADMIN_EMAIL ADMIN_PASSWORD 2>"$PRIVATE/answer.error"; then
    printf '%s\n' "$ADMIN_LOGIN_PROBLEM" >>"$PRIVATE/answer.error"
    return 1
  fi
  printf '%s' "$ADMIN_LOGIN_SESSION" >"$SECRETS/$who-session"
}

sign_in_member() { # [<name of the session> <whose address>]
  local session="${1:-member}" email="${2:-member}" body
  body="$(jq -Rsc --rawfile email "$SECRETS/$email-email" '{email: $email, password: .}' <"$SECRETS/password")" || return 1
  after_a_pause ask external-rest-api nobody POST /api/v1/auth/password-login 200 "$body" || return 1
  answer_text | jq -er '.token | strings' | tr -d '\n' >"$SECRETS/$session-session" || return 1
  [ -s "$SECRETS/$session-session" ]
}

both_can_sign_in() { sign_in_admin && sign_in_member; }

# Opens a stream in the background. Its frames go to <name>.frames.
STREAM_PIDS=''
open_stream() { # <name> <service> <who> <path>
  local pod
  address_of "$2" || return 1
  pod="$(ready_pod "$SERVICE_NAMESPACE" "app=$2" "$2")" || return 1
  build_request "$3" STREAM "http://localhost:$SERVICE_PORT$4" 600 </dev/null >"$SECRETS/$1-request" || return 1
  kubectl --kubeconfig="$OWN_KUBECONFIG" --context="$PROFILE" -n "$SERVICE_NAMESPACE" exec -i "$pod" -c "$2" -- \
    node -e "$REQUEST_PROGRAM" <"$SECRETS/$1-request" >"$PRIVATE/$1.frames" 2>"$PRIVATE/$1.error" &
  STREAM_PIDS="$STREAM_PIDS $!"
}
stop_streams() {
  local pid
  for pid in ${STREAM_PIDS:-}; do
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  STREAM_PIDS=''
}
frames() { wc -l <"$PRIVATE/$1.frames" | tr -d ' '; }
frame_after() { # <name> <lines to skip> <jq condition>
  tail -n "+$(($2 + 1))" "$PRIVATE/$1.frames" | jq -Rse --arg key "${WATCH_KEY:-}" \
    "[split(\"\\n\")[] | fromjson? | select($3)] | length > 0" >/dev/null
}

# ── The client for the identity migration ───────────────────────────────────

DOOR_PID=''
open_door() { # [<namespace> <deployment or service> <port here, or nothing>:<port there>]
  local waited=0
  close_door
  : >"$PRIVATE/door.txt"
  kubectl --kubeconfig="$OWN_KUBECONFIG" --context="$PROFILE" -n "${1:-control-plane}" \
    port-forward --address 127.0.0.1 "${2:-deployment/control-api}" "${3:-:8090}" >"$PRIVATE/door.txt" 2>&1 &
  DOOR_PID=$!
  while :; do
    DOOR_PORT="$(sed -n 's/^Forwarding from 127\.0\.0\.1:\([0-9]*\) .*/\1/p' "$PRIVATE/door.txt" | sed -n 1p)"
    [ -z "$DOOR_PORT" ] || return 0
    kill -0 "$DOOR_PID" 2>/dev/null && [ "$waited" -lt 60 ] || return 1
    waited=$((waited + 1))
    sleep 1
  done
}
close_door() {
  [ -n "${DOOR_PID:-}" ] || return 0
  kill "$DOOR_PID" 2>/dev/null || true
  wait "$DOOR_PID" 2>/dev/null || true
  DOOR_PID=''
}

# The answer holds account data, so it goes to a private file.
client_to() { # <file> <arguments of the client...>
  local file="$1"
  shift
  "$REPO_ROOT/deploy/scripts/identity-migration-client.sh" \
    --base-url "http://127.0.0.1:$DOOR_PORT" --login admin "$@" <"$SECRETS/password" >"$file"
}

journal_rows() { # <action>: rows and operations
  sql "SELECT count(*) || ' ' || count(DISTINCT operation_id) FROM identity_migration_journal WHERE action = '$1'"
}
classify_rows() { sql "SELECT count(*) FROM identity_migration_journal WHERE action = 'classify'"; }
administrators() { sql 'SELECT count(*) FROM control_admin_users'; }

# ── Step 1 ──────────────────────────────────────────────────────────────────

# Made at run time, with an address that can belong to nobody.
make_credentials() {
  printf 'Aa1-%s' "$(random_hex 20)" >"$SECRETS/password"
  printf 'admin-%s@rehearsal.invalid' "$RUN_ID" >"$SECRETS/admin-email"
  printf 'member-%s@rehearsal.invalid' "$RUN_ID" >"$SECRETS/member-email"
}

# The setup makes the administrator and a member account that is linked to them.
# This adds a member without a link, because a linked one has more rights.
make_member() { # [<address of the second member that the seed makes>]
  local ADMIN_PASSWORD ADMIN_EMAIL E2E_DEV_LOGIN_EMAIL
  ADMIN_PASSWORD="$(cat "$SECRETS/password")" && ADMIN_EMAIL="$(cat "$SECRETS/admin-email")" &&
    E2E_DEV_LOGIN_EMAIL="$(cat "$SECRETS/member-email")" || return 1
  export ADMIN_PASSWORD ADMIN_EMAIL E2E_DEV_LOGIN_EMAIL
  # The seed signs in as the administrator.
  after_a_pause env CONTEXT="$PROFILE" SEED_PROFILE=e2e E2E_DEV_LOGIN_EMAIL_2="${1:-second-$RUN_ID@rehearsal.invalid}" \
    bash "$REPO_ROOT/scripts/e2e/seed-e2e-data.sh"
}

take_backup() {
  "$REPO_ROOT/deploy/scripts/backup-control-postgres.sh" --context "$PROFILE" --namespace control-plane \
    --output-dir "$BACKUP"
}
verify_backup() { "$REPO_ROOT/deploy/scripts/verify-backup-control-postgres.sh" --backup-dir "$BACKUP"; }

# The node of Minikube is a container of Docker with the name of the profile. It has its
# own Docker, which finds the images here when the setup asks for them.
load_saved_images() { docker exec -i "$PROFILE" docker load -q <"$SAVED_IMAGES"; }
make_installation() {
  CLUSTER_EXISTS=no
  check 'the checkout has no records of another cluster' checkout_has_no_records
  check 'the profile belongs to this checkout and branch, and neither Minikube nor Docker has it yet' name_is_free
  check 'the cluster was created by this run and carries its marker' create_cluster
  check 'Docker has enough free disk space for the run' docker_has_space
  [ -z "$SAVED_IMAGES" ] || check 'the saved images are in the cluster' change load-saved-images load_saved_images
  check 'the network plugin of the cluster has its images and is ready' wait_for 1200 network_is_ready
  make_credentials
  check 'the old release installs with its own migration script' change install-old-release install_old_release
  note 'The setup of this checkout applied its newer CRDs under the old release. An upgrade passes through that state too.'
  check 'the checkout records that the cluster has the published images of the old release' keep_old_image_record
  check 'every published image that runs has the digest from the start of this log' \
    wait_for 300 pods_run_old_images control-api host-context-controller gfsc workflow-recipes
  check 'the database has nothing of the identity migration' migration_is_absent
  check 'a member without administrator rights was made' change make-member make_member
  check 'the administrator and the member can sign in' both_can_sign_in
}

remember_accounts() {
  local found
  found="$(accounts)" && [ -n "$found" ] || refuse 'the accounts cannot be read.'
  remember accounts "$found"
}

step_1() {
  make_installation
  remember_accounts
  check 'the backup script takes a backup' change take-backup take_backup
  check 'the backup restores into an empty server and matches its manifest' run_private verify-backup verify_backup
}

# ── Step 2 ──────────────────────────────────────────────────────────────────

step_2() {
  migration_is_absent ||
    note 'The step is repeated, and the database had the migration already or could not be read. So the next line does not show a migration.'
  check 'the setup migrates the database and installs this commit' change install-new-release install_new_release
  check 'control-api, host-context-controller, workflow-recipes and the GFS controllers run the images of this commit' new_release_runs
  check 'the ids of these images are known' wait_for 300 say_new_image_ids
  check 'the migration is recorded once, with its two tables, two columns and its function' migration_is_complete
  check 'the release floor is recorded' floor_is_recorded
  check 'the accounts are the same, with the same ids and addresses' accounts_are_unchanged
  check 'the migration made nobody an administrator' nobody_is_administrator
}

# ── Step 3 ──────────────────────────────────────────────────────────────────

# A step that is repeated finds the rows of the first try.
empty_the_tables() {
  answers '0 0' "SELECT (SELECT count(*) FROM identity_migration_journal) || ' ' ||
    (SELECT count(*) FROM identity_migration_plans)" && return 0
  change empty-tables sql 'TRUNCATE identity_migration_journal, identity_migration_plans' || return 1
  note 'The step is repeated, so the rows of the first try were removed.'
}

send_classification() {
  change classify client_to "$PRIVATE/classify.json" classify || return 1
  jq -e '.status == "RECORDED" and .replayed == false' "$PRIVATE/classify.json" >/dev/null
}

classify() {
  local count
  count="$(administrators)" && send_classification || return 1
  answers "$count" 'SELECT count(*) FROM identity_migration_plans' || return 1
  [ "$(journal_rows classify)" = "$count 1" ]
}

send_decision() {
  run_private plans client_to "$PRIVATE/plans.json" plans || return 1
  # Exactly one member may match the administrator, or a person would have to look.
  jq -e '[.items[] | select(.administrator.username == "admin")]
    | if length == 1 then .[0] else error("administrator") end
    | [.members[] | select((.matchedBy | length) > 0)] as $matches
    | if ($matches | length) == 1 then . else error("members") end
    | {legacyAdminId, targetUserId: $matches[0].userId, disposition: "same_person",
       observedDigest: .fresh.digest, observedRevision: .revision,
       corroboration: {identityRecord: "Rehearsal: this run made both accounts",
         controlOfBothAccounts: "Rehearsal: this run signed in to both accounts"},
       reason: "Rehearsal on a local cluster"}' "$PRIVATE/plans.json" >"$PRIVATE/resolve-payload.json" || return 1
  change resolve client_to "$PRIVATE/resolve.json" --payload "$PRIVATE/resolve-payload.json" resolve || return 1
  jq -e '.status == "RECORDED"' "$PRIVATE/resolve.json" >/dev/null
}

resolve_admin() {
  send_decision || return 1
  [ "$(journal_rows resolve)" = '1 1' ]
}

# What each GFS pod says about the new columns, null for one that says nothing.
gfs_pods() { # <role>
  local pods pod value list='[]'
  pods="$(kc -n gfs get pods -l "app=gfs-controller,clerum.io/gfsc-role=$1" -o json |
    jq -r '.items[] | select(.metadata.deletionTimestamp == null) | .metadata.name')" || return 1
  for pod in $pods; do
    # shellcheck disable=SC2016
    value="$(kc -n gfs exec "$pod" -c gfsc -- node -e '
      fetch("http://localhost:" + process.env.GFS_PORT + "/metrics").then(answer => answer.text())
        .then(text => console.log(/^gfs_identity_schema_prepared(?:\{[^}]*\})? ([01])$/m.exec(text)?.[1] ?? "null"))')" || return 1
    list="$(printf '%s' "$list" | jq -c --arg name "$pod" --argjson prepared "$value" '. + [{$name, $prepared}]')" || return 1
  done
  printf '%s' "$list" | jq -ce 'if length > 0 then {podCount: length, pods: .} else error("no pod") end'
}

# Reads the manifest, and builds the attestation for it from what the cluster says.
build_attestation() { # <file> <JSON object with the results of the three checks>
  local status=0 writer reader floor
  run_private manifest client_to "$PRIVATE/manifest.json" manifest || status=$?
  [ "$status" = 0 ] || [ "$status" = 3 ] || return 1
  writer="$(gfs_pods writer)" && reader="$(gfs_pods reader)" && floor="$(recorded_floor)" || return 1
  jq -e --argjson writer "$writer" --argjson reader "$reader" --arg floor "$floor" --argjson checks "$2" \
    --arg commit "$HEAD_COMMIT" --arg controlApi "$(new_image control-api)" \
    --arg gfsController "$(new_image gfs-controller)" --arg workflowRecipes "$(new_image workflow-recipes)" '
    {observedDigest: .digest, censusVersion: ("commit " + $commit),
     releasePins: {$controlApi, $gfsController, $workflowRecipes},
     floorState: {requiredCapabilities: $floor}, gfsIdentitySchema: {$writer, $reader},
     backupReference: "backup of the rehearsal",
     recoveryOwner: "Rehearsal on a local cluster",
     oidcCallback: {notApplicable: "No single sign-on in the rehearsal"},
     managedServiceVersion: {notApplicable: "No managed service in the rehearsal"},
     memberRegistrationVersion: {notApplicable: "Not part of the rehearsal"},
     registry: {neverConnected: "A cluster made for one rehearsal"}} + $checks' \
    "$PRIVATE/manifest.json" >"$1"
}

# The old release and the restore come later, so this states honestly that they
# were not checked. The installation must not count as ready then.
attest() {
  local checks
  checks="$(jq -nc --arg release "$OLD_RELEASE" '{result: "failed", reference: "not run yet"} as $open
    | {oldReaderSmoke: ($open + {$release}), watchAndFeed: $open, restoreCheck: $open}')" || return 1
  build_attestation "$PRIVATE/attest-payload.json" "$checks" || return 1
  change attest client_to "$PRIVATE/attest.json" --payload "$PRIVATE/attest-payload.json" attest || return 1
  jq -e '.status == "RECORDED"' "$PRIVATE/attest.json" >/dev/null || return 1
  [ "$(journal_rows attest)" = '1 1' ]
}

is_not_ready_because_of_the_attestation() {
  local status=0
  run_private manifest-after client_to "$PRIVATE/manifest-after.json" manifest || status=$?
  [ "$status" = 3 ] || return 1
  jq -e '.status == "BLOCKED" and .attestation.current == true and any(.blockers[]; .code == "ATTESTATION_INCOMPLETE")' \
    "$PRIVATE/manifest-after.json" >/dev/null
}

step_3() {
  check 'the services run the images of this commit' return_to_new_release
  check 'control-api can be reached from this computer' open_door
  check 'the two tables of the migration are empty' empty_the_tables
  check 'a classification stores a plan and a journal row for every administrator' classify
  check 'a decision about the administrator is recorded with one journal row' resolve_admin
  check 'an attestation is recorded with one journal row' attest
  check 'the installation counts as not ready, because the attestation says that three checks were not run' \
    is_not_ready_because_of_the_attestation
  say "  blockers     $(shown codes "$(jq -r '[.blockers[].code] | unique | join(", ")' "$PRIVATE/manifest-after.json")")"
  close_door
}

# ── Step 4 ──────────────────────────────────────────────────────────────────

step_4() {
  local jobs
  jobs="$(migration_jobs)" || refuse 'the Jobs cannot be read.'
  check 'the database has the new schema' migration_is_complete
  check 'control-api, host-context-controller and the GFS controllers of the old release start and are ready' go_back_to_old_release
  check 'they run the digests from the start of this log' \
    wait_for 300 pods_run_old_images control-api host-context-controller gfsc
  check 'no migration Job was started for it' no_new_migration_job "$jobs"
  check 'the database still has the new schema' migration_is_complete
  note 'The other services keep running this commit.'
}

# ── Step 5 ──────────────────────────────────────────────────────────────────

old_readers_run() {
  [ "$(deployment_image control-plane control-api control-api)" = "$(old_image control-api)" ] &&
    gfs_deployments_have "$(old_image gfs-controller)" && deployments_are_ready
}

# The administrator gives the member a folder.
give_folder() {
  local folder id member body
  folder="rehearsal-$(random_hex 4)"
  ask control-api internal POST /api/v1/gfs/seed '200 201' "{\"drive\":\"main\",\"rootDirectories\":[\"/$folder\"]}" || return 1
  id="$(sql "SELECT resource_id FROM gfs_resources WHERE drive = 'main' AND name = '$folder' AND deleted_at IS NULL")" || return 1
  member="$(sql "SELECT id FROM users WHERE email = '$(cat "$SECRETS/member-email")'")" || return 1
  [[ "$id" =~ ^[0-9a-f-]{32,36}$ && "$member" =~ ^[0-9a-f-]{36}$ ]] || return 1
  body="$(jq -nc --arg id "$id" --arg member "$member" \
    '{drive: "main", resourceId: $id, subjects: [{type: "user", id: $member}], permissions: ["read", "write"], inherit: true}')" || return 1
  ask control-api admin PUT /api/v1/gfs/grants 200 "$body" || return 1
  FOLDER_ID="$id"
}

member_writes_file() {
  ask external-rest-api member POST "/api/v1/me/gfs/resources/$FOLDER_ID/children?drive=main" 201 \
    '{"name":"first.txt","kind":"file","content":"first text"}' || return 1
  FILE_ID="$(answer_text | jq -er '.data.resourceId | select(test("^[0-9a-f-]{32,36}$"))')" || return 1
  FILE_VERSION="$(answer_text | jq -er '.data.version | numbers')" || return 1
}

member_reads() { # <expected text>
  ask external-rest-api member GET "/api/v1/me/gfs/proxy/$FILE_ID?drive=main" 200 || return 1
  [ "$(answer_text)" = "$1" ]
}

member_lists_folder() {
  ask external-rest-api member GET "/api/v1/me/gfs/resources/$FOLDER_ID/children?drive=main" 200 || return 1
  answer_text | jq -e '[.. | objects | select(.name? == "first.txt")] | length == 1' >/dev/null
}

open_both_streams() {
  WATCH_KEY="file:gfs://main/$(printf '%s' "$FILE_ID" | tr -d '-')"
  open_stream watch external-rest-api member "/api/v1/me/gfs/watch?k=$(jq -rn --arg key "$WATCH_KEY" '$key | @uri')" || return 1
  open_stream feed control-api admin /api/v1/gfs/entity-changes/stream || return 1
  wait_for 60 frame_after watch 0 '.type == "ready"' || return 1
  # Its first frame says from where it reports. Changes before that do not count.
  wait_for 60 frame_after feed 0 '.type != "answer"'
}

# Counts the frames first, so that only a report about this change counts.
member_changes_file() {
  WATCH_FRAMES="$(frames watch)" FEED_FRAMES="$(frames feed)"
  ask external-rest-api member PUT "/api/v1/me/gfs/resources/$FILE_ID/content?drive=main" 200 \
    "{\"content\":\"second text\",\"ifMatch\":$FILE_VERSION}"
}
watch_reports_change() {
  wait_for 60 frame_after watch "$WATCH_FRAMES" '.type == "changed" and any(.keys[]; . == $key)'
}
feed_reports_change() {
  wait_for 60 frame_after feed "$FEED_FRAMES" '.type == "scope.invalidated" and any(.scopes[]; . == "gfs")'
}

# The clock of the database, because the events carry its time.
event_time() { # <how much later than now>
  sql "SELECT to_char((now() + interval '$1') AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
}

# The route wants both ends of the time.
events_are_listed() {
  local window="occurredFrom=$EVENTS_SINCE&occurredTo=$EVENTS_UNTIL"
  ask control-api admin GET "/api/v1/admin/tracing/events?families=administrative&$window&limit=100" 200 || return 1
  EVENT_IDS="$(answer_text | jq -er --arg since "$EVENTS_SINCE" '
    [.events[] | select(.eventFamily == "administrative" and .occurredAt >= $since) | .eventId | @uri]
    | if length > 0 then join(" ") else empty end')"
}
event_has_detail() {
  local id
  for id in $EVENT_IDS; do
    ask control-api admin GET "/api/v1/admin/tracing/administrative/$id" 200 || return 1
    answer_text | jq -e --arg id "$id" '(.eventId | @uri) == $id' >/dev/null || return 1
    ! answer_text | jq -e '.action == "permission_grant"' >/dev/null || return 0
  done
  return 1
}

check_file_system() {
  check 'the administrator can give the member a folder' give_folder
  check 'the member can write a file' member_writes_file
  check 'the member can list the folder' member_lists_folder
  check 'the member reads what was written' member_reads 'first text'
  check 'the member can open a watch on the file, and the administrator the feed of changes' open_both_streams
  check 'the member can change the file' member_changes_file
  check 'the open watch reports this change' watch_reports_change
  check 'the open feed of the administrator reports a change of the file system' feed_reports_change
  check 'the member reads the changed text' member_reads 'second text'
}

step_5() {
  EVENTS_SINCE="$(event_time '0 days')" && EVENTS_UNTIL="$(event_time '1 day')" ||
    refuse 'the database does not answer.'
  check 'control-api and the GFS controllers run the old release' old_readers_run
  check 'the administrator can sign in' sign_in_admin
  check 'the member can sign in' sign_in_member
  check_file_system
  check 'the list of governed events has events of this step' wait_for 60 events_are_listed
  check 'the detail of the event about the folder can be read' event_has_detail
  stop_streams
}

# ── Step 6 ──────────────────────────────────────────────────────────────────

# Stands before curl for one call of the client: Control API gets the request
# and answers it, and the answer is thrown away like on a broken connection.
make_losing_curl() {
  local curl
  curl="$(command -v curl)" || return 1
  mkdir -p -- "$PRIVATE/losing" || return 1
  {
    printf '#!/usr/bin/env bash\nset -u\ncurl=%q\n' "$curl"
    cat <<'SHIM'
asked="$(cat)"
case "$asked" in
  */identity-migration/classify\"*)
    printf '%s\n' "$asked" | "$curl" "$@" >/dev/null 2>&1
    exit 52
    ;;
esac
printf '%s\n' "$asked" | "$curl" "$@"
SHIM
  } >"$PRIVATE/losing/curl" || return 1
  chmod 700 "$PRIVATE/losing/curl"
}

classify_with_losing_curl() {
  PATH="$PRIVATE/losing:$PATH"
  client_to "$PRIVATE/lost.json" classify
}

classify_without_answer() {
  local status=0
  make_losing_curl || return 1
  ROWS_BEFORE="$(classify_rows)" || return 1
  change lose-answer classify_with_losing_curl || status=$?
  [ "$status" = 4 ] && [ ! -s "$PRIVATE/lost.json" ] || return 1
  LOST_KEY="$(sed -n 's/^  --idempotency-key \([A-Za-z0-9._-]*\)$/\1/p' "$LAST_OUTPUT" | sed -n 1p)"
  [ -n "$LOST_KEY" ]
}

lost_request_was_recorded() {
  local count
  count="$(administrators)" && ROWS_AFTER="$(classify_rows)" || return 1
  [ "$count" -gt 0 ] && [ "$ROWS_AFTER" = $((ROWS_BEFORE + count)) ]
}

repeat_with_same_key() {
  local operation
  operation="$(sql "SELECT operation_id FROM identity_migration_journal WHERE action = 'classify'
    ORDER BY recorded_at DESC LIMIT 1")" || return 1
  change repeat-classify client_to "$PRIVATE/repeated.json" --idempotency-key "$LOST_KEY" classify || return 1
  jq -e --arg operation "$operation" '.status == "RECORDED" and .replayed == true and .operationId == $operation' \
    "$PRIVATE/repeated.json" >/dev/null || return 1
  [ "$(classify_rows)" = "$ROWS_AFTER" ]
}

step_6() {
  check 'the services of this commit start again and are ready' return_to_new_release
  check 'control-api can be reached from this computer' open_door
  check 'the client says that the result is not known, and names the key' classify_without_answer
  check 'the classification was recorded all the same' lost_request_was_recorded
  check 'the same key gives the same operation and adds no row' repeat_with_same_key
  close_door
}

# ── Step 7 ──────────────────────────────────────────────────────────────────

# With its pods: `kubectl delete` alone would return while they still run.
delete_migration_job() { # <time limit>
  kc -n control-plane delete job "$MIGRATION_JOB" --ignore-not-found --cascade=foreground --timeout="$1"
}

# The steps 1 to 3 of "Restore for real" in docs/deploy/control-database-backup.md.
stop_database_users() {
  local name
  # A run that was stopped in this step can have left a Job that still tries. It
  # would migrate the database that is restored here.
  delete_migration_job 180s || return 1
  for name in host-context-controller control-api workflow-recipes trace-maintenance-worker; do
    kc -n control-plane scale --replicas=0 "deployment/$name" || return 1
  done
  kc -n gfs scale --replicas=0 deployment/gfsc-writer deployment/gfsc-reader || return 1
  kc -n control-plane wait --for=delete pod -l app=host-context-controller --timeout=180s || return 1
  # The finished pods of the migration Job have the same `app`.
  kc -n control-plane wait --for=delete pod \
    -l 'app=control-api,clerum.io/component!=control-api-db-migrate' --timeout=180s
}

# The guide keeps the old volume. This deletes it, and load_backup makes sure
# that the new one is empty.
#
# It can be repeated after a stop at any point. Once the claim is deleted, the
# cluster does not say any more what it was and which volume it had, so both are
# in a file of this run before that. A claim without a volume is the new one: the
# run stopped right after it was made, and the volume comes with the next pod.
replace_volume() {
  local claim volume='' saved="$PRIVATE/control-postgres-claim.json"
  kc -n control-plane scale --replicas=0 deployment/control-postgres || return 1
  kc -n control-plane wait --for=delete pod -l app=control-postgres --timeout=180s || return 1
  claim="$(kc -n control-plane get pvc control-postgres-data --ignore-not-found -o json)" || return 1
  if [ -n "$claim" ]; then
    volume="$(jq -r '.spec.volumeName // ""' <<<"$claim")" || return 1
  fi
  if [ -n "$volume" ]; then
    # Under another name first: half of a file would be worse than the one before.
    jq -e '{volume: .spec.volumeName,
      claim: {apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: (.metadata | {name, namespace, labels}),
        spec: (.spec | {accessModes, resources, storageClassName, volumeMode})}}' <<<"$claim" >"$saved.new" || return 1
    mv -- "$saved.new" "$saved" || return 1
    kc -n control-plane delete pvc control-postgres-data --timeout=180s || return 1
    claim=''
  fi
  if [ -z "$claim" ]; then
    volume="$(jq -er '.volume | strings' "$saved")" || return 1
    kc wait --for=delete "pv/$volume" --timeout=180s || return 1
    jq -e .claim "$saved" | kc create -f - || return 1
  fi
  kc -n control-plane scale --replicas=1 deployment/control-postgres || return 1
  kc -n control-plane rollout status deployment/control-postgres --timeout=300s
}

# shellcheck disable=SC2016
load_backup() {
  local errors="$PRIVATE/roles-errors.txt" superuser
  answers 0 "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'" || return 1
  superuser="$(in_database 'printf %s "$POSTGRES_USER"' </dev/null)" || return 1
  in_database 'psql -U "$POSTGRES_USER" -d postgres -f -' <"$BACKUP/roles.sql" 2>"$errors" || return 1
  # One error is expected: the superuser exists already.
  ! grep 'ERROR:' "$errors" | grep -vF "role \"$superuser\" already exists" | grep -q . || return 1
  in_database 'dropdb -U "$POSTGRES_USER" --maintenance-db=postgres "$POSTGRES_DB"' </dev/null || return 1
  in_database 'pg_restore -U "$POSTGRES_USER" -d postgres --create --exit-on-error' <"$BACKUP/database.dump"
}

restore_backup() {
  change stop-services stop_database_users || return 1
  change replace-volume replace_volume || return 1
  change load-backup load_backup || return 1
  accounts_are_unchanged
}

LOCK_NAME=identity-migration-rehearsal-lock
# A reader of `users` that does not end: by the time that the migration waits
# for it, it has made its tables and only the change of `users` is missing.
# shellcheck disable=SC2016
hold_lock() {
  printf 'BEGIN;\nLOCK TABLE users IN ACCESS SHARE MODE;\nSELECT pg_sleep(900);\nCOMMIT;\n' >"$PRIVATE/lock.sql" || return 1
  kubectl --kubeconfig="$OWN_KUBECONFIG" --context="$PROFILE" -n control-plane exec -i deployment/control-postgres -- \
    sh -c "exec env PGAPPNAME=$LOCK_NAME "'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At' \
    <"$PRIVATE/lock.sql" >"$PRIVATE/lock.txt" 2>&1 &
  LOCK_PID=$!
}
lock_is_held() {
  answers 1 "SELECT count(*) FROM pg_stat_activity WHERE application_name = '$LOCK_NAME' AND wait_event = 'PgSleep'"
}
migration_is_waiting() {
  answers 1 "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()
    AND query LIKE '%identity_migration_plans%'"
}
release_lock() {
  sql "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE application_name = '$LOCK_NAME'"
}

# By its name, because `kubectl delete` with a label succeeds without a pod too,
# and then nothing would have been interrupted.
kill_migration_pod() {
  local pod
  pod="$(kc -n control-plane get pods -l "job-name=$MIGRATION_JOB" -o json | jq -er '
    [.items[] | select(.metadata.deletionTimestamp == null and .status.phase == "Running") | .metadata.name]
    | if length == 1 then .[0] else empty end')" || return 1
  kc -n control-plane delete pod "$pod" --grace-period=0 --force
}

# Kills the pod in the middle of the migration. The Job starts further pods;
# they fail at the same lock, so the script ends with an error.
LOCK_PID='' MIGRATION_PID=''
interrupt_migration() {
  local status=0 is_interrupted=no
  require_own_cluster
  hold_lock || return 1
  if wait_for 60 lock_is_held; then
    (run_new_migration exec) </dev/null >"$PRIVATE/interrupted-migration.txt" 2>&1 &
    MIGRATION_PID=$!
    # The migration waits for ten seconds only.
    if REHEARSAL_POLL_SECONDS=1 wait_for 300 migration_is_waiting &&
      run_private kill-migration kill_migration_pod; then
      is_interrupted=yes
    fi
    wait "$MIGRATION_PID" || status=$?
    MIGRATION_PID=''
  fi
  # When this fails, the next check cannot read the database either.
  run_private release-lock release_lock || true
  wait "$LOCK_PID" 2>/dev/null || true
  LOCK_PID=''
  [ "$is_interrupted" = yes ] && [ "$status" != 0 ]
}

# For a run that is stopped in the middle of this, for example with Ctrl-C. What
# runs in the background does not get that signal, and a Job that is left would
# migrate the database that the next try restores. The run has failed already, so
# a failure here changes nothing; the output is in the private folder.
end_interruption() {
  local pid
  [ -n "$LOCK_PID$MIGRATION_PID" ] || return 0
  [ -z "$MIGRATION_PID" ] || kill "$MIGRATION_PID" 2>/dev/null || true
  if cluster_is_own; then
    run_private delete-migration-job delete_migration_job 60s || true
    run_private release-lock release_lock || true
  fi
  for pid in $MIGRATION_PID $LOCK_PID; do
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  LOCK_PID='' MIGRATION_PID=''
}

# The steps 5 to 7 of the guide.
start_after_restore() {
  local name
  CONTEXT="$PROFILE" ALLOWED_CONTEXTS="$PROFILE" \
    bash "$REPO_ROOT/deploy/scripts/provision-control-api-runtime-roles.sh" || return 1
  kc -n control-plane scale --replicas=1 deployment/control-api || return 1
  kc -n control-plane rollout status deployment/control-api --timeout=300s || return 1
  sql 'ALTER ROLE gfs_controller NOLOGIN; ALTER ROLE gfs_controller_reader NOLOGIN;' || return 1
  kc -n gfs scale --replicas=1 deployment/gfsc-writer deployment/gfsc-reader || return 1
  for name in stage-writer stage-reader; do
    GFS_RESTORE_ACTIVE_NOLOGIN=true CONTEXT="$PROFILE" bash "$REPO_ROOT/deploy/scripts/provision-gfs-db.sh" "$name" || return 1
  done
  for name in workflow-recipes trace-maintenance-worker host-context-controller; do
    kc -n control-plane scale --replicas=1 "deployment/$name" || return 1
  done
  deployments_are_ready
}

step_7() {
  check 'the backup from before the migration is restored, with the same accounts' restore_backup
  not_covered 'keeping the old volume during a restore, as the guide asks for: the rehearsal deletes it'
  check 'the restored database has nothing of the identity migration' migration_is_absent
  check 'the migration is interrupted while it waits to change the users table, and its script reports a failure' interrupt_migration
  check 'nothing of the interrupted migration is left: no record, no table, no column, no function' migration_is_absent
  check 'the same script completes the migration' change repeat-migration run_new_migration
  check 'the migration is recorded once, with its two tables, two columns and its function' migration_is_complete
  check 'a further run succeeds too' change further-migration run_new_migration
  check 'it changed nothing' migration_is_complete
  check 'the accounts are the same, with the same ids and addresses' accounts_are_unchanged
  check 'the services of this commit start on the restored database' change start-services start_after_restore
  check 'the administrator and the member can sign in' wait_for 180 both_can_sign_in
}

# ── Step 8 ──────────────────────────────────────────────────────────────────

# What an offer must not change: the images of the workloads and the record of
# the images that were built or pulled, the Jobs, the accounts, the schema and
# the volume.
state_that_matters() {
  cat -- "$REPO_ROOT/$IMAGE_RECORD" || return 1
  workload_images || return 1
  migration_jobs || return 1
  accounts || return 1
  migration_state || return 1
  kc -n control-plane get pvc control-postgres-data -o 'jsonpath={.metadata.uid}'
}

# Offers the old release to one path. It has to fail, and for the reason that is
# expected: a failure for another reason shows nothing about the floor.
is_refused() { # <label> <reason> <command...>
  local label="$1" reason="$2" before after status=0
  shift 2
  before="$(state_that_matters)" || return 1
  change "offer-$label" "$@" || status=$?
  [ "$status" != 0 ] || return 1
  grep -Eq -- "$reason" "$LAST_OUTPUT" || return 1
  after="$(state_that_matters)" || return 1
  [ "$after" = "$before" ]
}

offer_setup() { setup IMAGE_SOURCE=ghcr MINIKUBE_IMAGE_TAG="$OLD_RELEASE" REUSE_DB=true; }
offer_setup_with_reset() {
  local volume
  volume="$(kc -n control-plane get pvc control-postgres-data -o 'jsonpath={.metadata.uid}')" && [ -n "$volume" ] || return 1
  setup IMAGE_SOURCE=ghcr MINIKUBE_IMAGE_TAG="$OLD_RELEASE" REUSE_DB=false ARGS=--reset-db \
    CONTROL_DB_RESET_PVC_UID="$volume"
}
offer_deploy_all() {
  make --no-print-directory -C "$REPO_ROOT" minikube-deploy-all MINIKUBE_PROFILE="$PROFILE" \
    IMAGE_SOURCE=ghcr MINIKUBE_IMAGE_TAG="$OLD_RELEASE"
}
# With the overlay that `make minikube-deploy-all` renders.
offer_migration_script() { # [--check-release-floor]
  local overlay
  overlay="$(IMAGE_SOURCE=ghcr MINIKUBE_IMAGE_TAG="$OLD_RELEASE" bash "$REPO_ROOT/scripts/minikube/image-mode.sh" --render-dir)" || return 1
  CONTEXT="$PROFILE" ALLOWED_CONTEXTS="$PROFILE" \
    bash "$REPO_ROOT/deploy/scripts/run-control-api-db-migration.sh" "$@" --overlay "$overlay"
}

step_8() {
  local below='release_below_floor'
  check 'the backup from before the migration is restored again' restore_backup
  check 'the database has nothing of the identity migration' migration_is_absent
  check 'the release floor survived the restore' floor_is_recorded
  remember offers begun
  check 'make minikube-setup refuses the old release, and the images stay as they are' is_refused setup "$below" offer_setup
  check 'make minikube-setup refuses it with the migration script of the old release too' \
    is_refused setup-own-script "$below" install_old_release
  check 'make minikube-setup with a database reset refuses it, and the database is still there' \
    is_refused setup-reset "$below" offer_setup_with_reset
  check 'make minikube-deploy-all refuses it' is_refused deploy-all "$below" with_old_image_record offer_deploy_all
  check 'the check of the migration script refuses it' \
    is_refused migration-check "$below" with_old_image_record offer_migration_script --check-release-floor
  check 'the migration script refuses it and starts no Job' \
    is_refused migration "$below" with_old_image_record offer_migration_script
  not_covered 'deploy paths of other repositories, such as managed or infrastructure deploys'
  not_covered 'make minikube-db-reset, make minikube-deploy-service and the sync before a gate with the old release: they use and judge local images only'
  not_covered 'an installation that is connected to a Registry'
  note "The scripts that $(shown release "$OLD_RELEASE") itself ships have no release floor check, and neither has kubectl: step 4 started the old release by hand."
}

# ── The run ─────────────────────────────────────────────────────────────────

step_title() { usage | sed -n "s/^  $1  //p" | sed -n 1p; }

run_steps() {
  STEP="$FROM"
  forget_from_step "$FROM"
  while [ "$STEP" -le "$STEP_COUNT" ]; do
    [ "$STEP" = 1 ] || require_own_cluster
    say ''
    say "Step $STEP of $STEP_COUNT: $(step_title "$STEP")"
    "step_$STEP"
    remember "step_$STEP" 'done'
    STEP=$((STEP + 1))
  done
  STEP=''
}

print_result() {
  local step text
  say ''
  if [ -s "$NOT_COVERED" ]; then
    say 'NOT CHECKED, because this rehearsal cannot show it:'
    while read -r step text; do say "  $text"; done <"$NOT_COVERED"
  fi
  say "RESULT: every check of the $STEP_COUNT steps passed. finished: $(shown time "$(now)")"
}

# From here on whatever ends the script goes through on_exit.
start_guarding() {
  trap on_exit EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  take_lock
}

run_command() {
  local status=0
  require_commands git make kubectl minikube docker crane jq ruby node curl python3 helm
  if [ "$FROM" = 1 ]; then
    new_work_directory
    RUN_ID="$(random_hex 8)"
    remember run_id "$RUN_ID"
    remember profile "$PROFILE"
  else
    existing_work_directory
    [ -n "$OLD_RELEASE" ] || OLD_RELEASE="$(recall old_release)"
  fi
  start_guarding
  restore_image_record || refuse 'the record of the images cannot be put back.'
  inspect_sources
  require_local_docker
  require_no_other_cluster
  use_free_seed_port
  require_packages
  if [ "$FROM" = 1 ]; then
    measure_machine
    require_machine
    resolve_old_images
    remember head "$HEAD_COMMIT"
    remember old_release "$OLD_RELEASE"
    remember old_commit "$OLD_COMMIT"
    print_start
  else
    resume_run
    require_own_cluster
    require_step_fits
    say ''
    say "Going on from step $FROM with the same old release. time: $(shown time "$(now)")"
    if [ "$(recall head)" = "$HEAD_COMMIT" ]; then
      say '  The commit is the same.'
    else
      say "  The commit is $(shown commit "$HEAD_COMMIT") now, and was $(shown commit "$(recall head)") at the start of this log."
      say '  Nothing is different between the two outside of scripts/e2e and scripts/tests.'
    fi
  fi
  # A step can start the cluster, and what it leaves is needed to go on or to look.
  UNUSED_WORK=no
  run_steps
  print_result
  FINISHED=yes
  if [ "$KEEP" = yes ]; then
    say 'The cluster was kept.'
    tell "To delete it: $0 delete --profile $PROFILE --work-dir $WORK"
    finish_log || status=1
  else
    delete_cluster
    delete_private_files || status=1
  fi
  [ -z "$PUBLIC_LOG" ] || tell "Log for the pull request: $PUBLIC_LOG"
  exit "$status"
}

delete_command() {
  require_commands git make kubectl minikube docker jq python3
  existing_work_directory
  FINISHED=yes
  start_guarding
  require_local_docker
  if [ -z "$(recall cluster_id)" ]; then
    tell_how_to_delete
    refuse 'this run has no cluster with its marker.'
  fi
  [ "$(recall cluster_id)" != deleted ] || refuse 'the cluster and the private files of this run are deleted already.'
  if cluster_is_gone; then
    delete_records_of_gone_cluster
  else
    if minikube_has_no_profile; then
      tell "Minikube does not list the profile, but Docker does not say that nothing of it is left. Look for $PROFILE in:"
      tell '  docker ps -a; docker volume ls; docker network ls'
    fi
    restore_image_record || refuse 'the record of the images cannot be put back.'
    delete_cluster
  fi
  delete_private_files || exit 1
}

main() {
  umask 077
  parse_arguments "$@"
  case "$COMMAND" in
    run) run_command ;;
    delete) delete_command ;;
  esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
