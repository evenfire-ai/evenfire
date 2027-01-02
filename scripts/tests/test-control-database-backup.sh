#!/usr/bin/env bash
# Backup and restore drill for the control database. The dump and the restore
# are real: the source is a postgres:16-alpine container, `kubectl exec` is a
# stub that runs in it, and `docker` is the real one behind a recording wrapper.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKUP="$ROOT/deploy/scripts/backup-control-postgres.sh"
VERIFY="$ROOT/deploy/scripts/verify-backup-control-postgres.sh"
[ -f "$BACKUP" ] || { printf 'FAIL: script not found: %s\n' "$BACKUP" >&2; exit 1; }
[ -f "$VERIFY" ] || { printf 'FAIL: script not found: %s\n' "$VERIFY" >&2; exit 1; }

REAL_DOCKER="$(command -v docker)" || { echo 'FAIL: docker is required' >&2; exit 1; }
export REAL_DOCKER
IMAGE=postgres:16-alpine
TMP="$(mktemp -d)"
TMP="$(cd -P -- "$TMP" && pwd -P)"
SRC="control-db-backup-test-$$-$RANDOM"
TENANT_SRC="$SRC-tenant"
TARGET="$SRC-restored"
BIN="$TMP/bin"
mkdir -p "$BIN"

cleanup() {
  local log name
  "$REAL_DOCKER" rm -f -v "$SRC" "$TENANT_SRC" "$TARGET" >/dev/null 2>&1 || true
  # A failing script under test may leave its container: remove those too.
  for log in "$TMP"/*.docker; do
    [ -f "$log" ] || continue
    name="$(sed -n 's/^run .*--name \([^ ]*\).*/\1/p' "$log")"
    [ -z "$name" ] || "$REAL_DOCKER" rm -f -v "$name" >/dev/null 2>&1 || true
  done
  rm -rf "$TMP"
}
trap cleanup EXIT

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  [ ! -s "$TMP/out" ] || { printf -- '--- output ---\n' >&2; cat "$TMP/out" >&2; }
  exit 1
}
pass() { printf 'PASS: %s\n' "$*"; }

cat >"$BIN/kubectl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
expected="--context=fixture-context -n $POD_NAMESPACE exec -i deployment/control-postgres"
if [ "$1 $2 $3 $4 $5 $6" != "$expected" ]; then
  echo "unexpected kubectl call: $*" >&2
  exit 64
fi
shift 6
if [ "$1" = -c ]; then
  if [ "$2" != "$POD_CONTAINER" ]; then
    echo "error: container $2 is not valid for pod control-postgres" >&2
    exit 1
  fi
  shift 2
fi
[ "$1" = -- ] || { echo "unexpected kubectl call: $*" >&2; exit 64; }
shift
in_pod() { "$REAL_DOCKER" exec -i "$SRC" "$@"; }
[ -z "${KUBECTL_PIDS:-}" ] || echo "$$" >>"$KUBECTL_PIDS"
case "${KUBECTL_HOOK:-}:$*" in
  hung-dump:*'pg_dump '*)
    "$REAL_DOCKER" exec -i \
      -e PATH=/tmp/hanging:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin "$SRC" "$@"
    exit
    ;;
  hung-kubectl:*'pg_dump '*)
    exec sleep 300
    ;;
  lingering-session:*'psql '*' -f -'*)
    # A connection that stays open after the remote command ends.
    in_pod "$@"
    exec sleep 300
    ;;
  slow-session-end:*pg_terminate_backend*)
    : >"$KUBECTL_PIDS.ending"
    sleep 2
    in_pod "$@"
    : >"$KUBECTL_PIDS.ended"
    exit
    ;;
  write-during-backup:*'pg_dump '*)
    "$REAL_DOCKER" exec "$SRC" psql -Xq -v ON_ERROR_STOP=1 -U fixture_admin -d profiles \
      -c "INSERT INTO users (email, password_hash) VALUES ('late@example.com', 'synthetic-late')"
    ;;
  failing-dump:*'pg_dump '*)
    "$REAL_DOCKER" exec -i \
      -e PATH=/tmp/failing:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin "$SRC" "$@"
    exit
    ;;
  cut-dump:*'pg_dump '* | cut-roles:*pg_dumpall*)
    # A stream cut in transit: fewer bytes arrive and the exit status is 0.
    set +o pipefail
    in_pod "$@" | head -c 300
    exit 0
    ;;
esac
in_pod "$@"
STUB

cat >"$BIN/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$DOCKER_LOG"
case "$1" in
  rm)
    name="${!#}"
    "$REAL_DOCKER" inspect -f '{{range .Mounts}}{{.Name}}{{end}}' "$name" >>"$DOCKER_LOG.volumes"
    if [ -n "${INSPECT_SQL:-}" ]; then
      "$REAL_DOCKER" exec -i "$name" psql -XAtq -U fixture_admin -d profiles -f - \
        <"$INSPECT_SQL" >"$DOCKER_LOG.inspect" 2>&1 ||
        true # the assertions read the captured error; the removal must still run
    fi
    ;;
  exec)
    if [ -n "${INTERRUPT_RESTORE:-}" ] && [[ "$*" == *pg_restore* ]]; then
      kill -TERM "$PPID"
      exit 0
    fi
    ;;
esac
exec "$REAL_DOCKER" "$@"
STUB
chmod 755 "$BIN/kubectl" "$BIN/docker"
# The pod of deploy/base; the tenant case below overrides all three.
export SRC POD_NAMESPACE=fixture-namespace POD_CONTAINER=postgres PATH="$BIN:$PATH"

# ── the restore guide keeps the old volume ─────────────────────────────────
# Step 2 of the guide, run as written over a stub cluster in which a claim in
# deletion goes with its last pod, and its volume with it unless that is Retain.
GUIDE="$ROOT/docs/deploy/control-database-backup.md"
# Steps 4, 5 and 7 of the restore send the reader to this page.
AFTER_GUIDE="$ROOT/docs/deploy/control-database-daily-backup.md"
guide_block() { # <text only this block contains>
  ruby -e '
    blocks = File.read(ARGV[0]).scan(/^( *)```bash\n(.*?)^\1```$/m)
    found = blocks.select { |_, body| body.include?(ARGV[1]) }
    abort("#{found.size} blocks of the guide contain #{ARGV[1]}") unless found.size == 1
    File.write(ARGV[2], "#{File.basename(ARGV[0])} #{blocks.index(found[0])}\n", mode: "a")
    puts found[0][1].gsub(/^#{found[0][0]}/, "")
  ' "$GUIDE" "$1" "$TMP/used-blocks"
}
KEEP_BLOCK="$(guide_block '"persistentVolumeReclaimPolicy":"Retain"')"
STOP_BLOCK="$(guide_block '>claim.new')"
DELETE_BLOCK="$(guide_block 'delete pvc control-postgres-data')"
RESUME_BLOCK="$(guide_block 'NEW_CLAIM=no')"
# People paste the blocks one by one, so each has to be complete. macOS bash 3.2 reads a
# paste through a terminal queue of 1024 bytes and loses the rest of a longer block.
# Copied from the file, a block has its indentation. An interactive zsh, the default on
# macOS, takes a # behind a command as a word. An assignment before it is lost, and the
# block goes on without it.
unfit="$(ruby -ropen3 -e '
  shell = ARGV.shift
  ARGV.each do |file|
    blocks = File.read(file, encoding: "UTF-8").scan(/^( *)```bash\n(.*?)^\1```$/m)
    puts "#{file} has no blocks" if blocks.empty?
    blocks.each do |indent, body|
      name = "#{File.basename(file)}: #{body.strip.lines.first(2).join.inspect}"
      puts "#{name} has #{body.bytesize} bytes, and a terminal can cut it off" if body.bytesize >= 1024
      puts "#{name} has a comment behind a command" if body.lines.any?(/\S[ \t]+#[ \t]/)
      _, error, status = Open3.capture3(shell, "-n", stdin_data: body.gsub(/^#{indent}/, ""))
      puts "#{name} is not complete: #{error}" unless status.success?
    end
  end
' "$BASH" "$GUIDE" "$AFTER_GUIDE")"
[ -z "$unfit" ] || fail "blocks of the restore guides that cannot be pasted: $unfit"

mkdir "$TMP/cluster-bin"
cat >"$TMP/cluster-bin/kubectl" <<'STUB'
#!/usr/bin/env bash
# State in $CLUSTER: replicas, pod, claim ("volume=<pv> deleting=<time>") and
# one file per volume that holds its reclaim policy. stop-<step> fails a step.
set -euo pipefail
cd "$CLUSTER"
echo "$*" >>calls
[ "$1 $2" = '--context fixture-context' ] || { echo "unexpected kubectl call: $*" >&2; exit 64; }
shift 2
[ "$1" != -n ] || shift 2
stops() { [ ! -e "stop-$1" ] || { echo "Error from server: $1 failed" >&2; exit 1; }; }
claim_volume() { sed 's/^volume=//; s/ .*//' claim; }
settle() {
  local volume
  [ "$(cat replicas)" != 0 ] || [ -e stop-pod ] || rm -f pod
  if [ -e claim ] && [ ! -e pod ] && grep -q 'deleting=.' claim; then
    volume="$(claim_volume)"
    rm claim
    [ "$(cat "$volume")" = Retain ] || rm "$volume"
  fi
  if [ "$(cat replicas)" = 1 ] && [ ! -e pod ] && [ -e claim ]; then
    [ -n "$(claim_volume)" ] || { echo Delete >pv-new; echo 'volume=pv-new deleting=' >claim; }
    : >pod
  fi
}
settle
case "$*" in
  'get pvc control-postgres-data '*)
    if [ ! -e claim ]; then
      [[ "$*" == *--ignore-not-found* ]] && exit 0
      echo 'Error from server (NotFound): persistentvolumeclaims "control-postgres-data" not found' >&2
      exit 1
    fi
    case "$*" in
      *'-o json') printf '{"apiVersion":"v1","kind":"PersistentVolumeClaim","metadata":{"name":"control-postgres-data","namespace":"control-plane","uid":"u"},"spec":{"accessModes":["ReadWriteOnce"],"volumeName":"%s"},"status":{"phase":"Bound"}}' "$(claim_volume)" ;;
      *'jsonpath={.spec.volumeName}') printf '%s' "$(claim_volume)" ;;
      *) printf '%s' "$(cat claim)" ;;
    esac
    ;;
  'patch pv '*)
    stops patch
    [ -e "$3" ] || { echo "Error from server (NotFound): persistentvolumes \"$3\" not found" >&2; exit 1; }
    [ -e stop-policy ] || echo Retain >"$3"
    ;;
  'get pv '*) [ -n "$3" ] && [ -e "$3" ] && printf '%s' "$(cat "$3")" ;;
  'scale --replicas='*) stops scale; echo "${2#--replicas=}" >replicas; settle ;;
  'wait --for=delete pod '*) [ ! -e pod ] || { echo 'error: timed out waiting for the condition' >&2; exit 1; } ;;
  'get pods '*) [ ! -e pod ] || echo pod/control-postgres-0 ;;
  'delete pvc control-postgres-data --ignore-not-found')
    [ -e claim ] || exit 0
    sed -i.bak 's/deleting=$/deleting=now/' claim
    settle
    [ ! -e claim ] || { echo 'error: the claim is still in use' >&2; exit 1; }
    ;;
  'create -f '*)
    stops create
    [ ! -e claim ] || { echo 'Error from server (AlreadyExists)' >&2; exit 1; }
    ruby -rjson -e '
      claim = JSON.parse(File.read(ARGV[0]))
      ok = claim["kind"] == "PersistentVolumeClaim" && claim["metadata"].keys == %w[name namespace] &&
        claim["spec"] == { "accessModes" => ["ReadWriteOnce"] } && !claim.key?("status")
      abort("the saved claim is not a new claim: #{claim}") unless ok
    ' "$OLDPWD/$3"
    echo 'volume= deleting=' >claim
    ;;
  'rollout status '*) [ -e pod ] || { echo 'error: timed out waiting for the condition' >&2; exit 1; } ;;
  *) echo "unexpected kubectl call: $*" >&2; exit 64 ;;
esac
STUB
chmod 755 "$TMP/cluster-bin/kubectl"

# keep_volume <bound|deleting> <none|patch|policy|scale|pod|create>: the state of the
# claim at the start, and the step that fails on the first run.
keep_volume() {
  local name="restore guide, claim $1, failing step $2" dir="$TMP/guide-$1-$2" first=''
  mkdir -p "$dir/cluster" "$dir/work"
  echo 1 >"$dir/cluster/replicas"
  : >"$dir/cluster/pod"
  echo Delete >"$dir/cluster/pv-old"
  echo 'volume=pv-old deleting=' >"$dir/cluster/claim"
  [ "$1" = bound ] || echo 'volume=pv-old deleting=2026-12-29T10:00:00Z' >"$dir/cluster/claim"
  if [ "$2" != none ]; then
    : >"$dir/cluster/stop-$2"
    # The reader pastes the next blocks all the same, repairs, and starts again.
    first="$KEEP_BLOCK
$STOP_BLOCK
$DELETE_BLOCK
cp -R \"\$CLUSTER\" ../stopped
rm \"\$CLUSTER/stop-$2\"
echo '--- second run ---'"
  fi
  (
    cd "$dir/work"
    PATH="$TMP/cluster-bin:$PATH" CLUSTER="$dir/cluster" KCTX=fixture-context NS=control-plane \
      "$BASH" -c "$first
$KEEP_BLOCK
$STOP_BLOCK
KCTX=other-context
$DELETE_BLOCK
KCTX=fixture-context
$DELETE_BLOCK
$DELETE_BLOCK
$RESUME_BLOCK
$STOP_BLOCK
$DELETE_BLOCK"
  ) >"$TMP/out" 2>&1 || true # the state below is what counts, not the last status
  [ "$(cat "$dir/cluster/pv-old" 2>/dev/null)" = Retain ] || fail "$name: the old volume is lost"
  if [ "$2" != none ] && [ "$2" != create ]; then
    sed '/^--- second run ---$/,$d' "$TMP/out" | grep -q '^STOP' || fail "$name: the first run does not say STOP"
    ! grep -q 'delete pvc' "$dir/stopped/calls" || fail "$name: the claim was deleted after a STOP"
    case "$2" in
      patch | policy)
        [ -e "$dir/stopped/pod" ] && ! grep -q scale "$dir/stopped/calls" ||
          fail "$name: Postgres was stopped although its volume is not kept"
        ;;
    esac
  fi
  ! grep -q -- '--context other-context' "$dir/cluster/calls" ||
    fail "$name: the claim of another cluster was deleted"
  # The delete block ran twice in a row, and the last two blocks again at the end.
  [ "$(grep -c 'delete pvc' "$dir/cluster/calls")" -le 1 ] || fail "$name: the new claim was deleted"
  [ -s "$dir/work/control-postgres-claim.json" ] || fail "$name: the saved claim is empty"
  [ -e "$dir/cluster/pod" ] && [ "$(cat "$dir/cluster/claim")" = 'volume=pv-new deleting=' ] ||
    fail "$name: Postgres does not run on a new volume at the end"
}
for claim in bound deleting; do
  for step in none patch policy scale pod create; do keep_volume "$claim" "$step"; done
done
pass 'the restore guide keeps the old volume from every start and after every stop'

# ── the whole restore guide on one cluster ─────────────────────────────────
# A model of what the guide relies on: a volume with the policy Delete goes with
# its claim, a claim gets a volume that names it by its present id or by none, the
# provider rounds a new volume up, and an apply cannot make a claim smaller.
mkdir "$TMP/model-bin"
cat >"$TMP/model-bin/kubectl" <<'STUB'
#!/usr/bin/env python3
import json, os, re, sys

model = os.environ["CLUSTER_MODEL"]
state = json.load(open(model))
args = sys.argv[1:]
if args[:2] != ["--context", "fixture-context"]:
    sys.exit("unexpected kubectl context: " + " ".join(args[:2]))
args = args[2:]
namespace = None
if args[0] == "-n":
    namespace, args = args[1], args[2:]
line = " ".join(args)
state["calls"].append(line)
volumes = state["volumes"]
CLAIM = "control-postgres-data"


def size(text):
    return int(text[:-2])


def done(text="", code=0, error=""):
    settle()
    json.dump(state, open(model, "w"))
    sys.stdout.write(text)
    sys.stderr.write(error + "\n" if error else "")
    sys.exit(code)


def bind(claim, volume):
    claim["spec"]["volumeName"] = volume["metadata"]["name"]
    claim["status"] = {"phase": "Bound"}
    volume["spec"]["claimRef"] = {"namespace": "control-plane", "name": CLAIM, "uid": claim["metadata"]["uid"]}
    volume["status"]["phase"] = "Bound"


def settle():
    claim = state["claim"]
    if claim and claim["status"]["phase"] == "Pending":
        wanted = claim["spec"].get("volumeName")
        for volume in volumes.values():
            ref = volume["spec"].get("claimRef") or {}
            mine = ref.get("name") == CLAIM and ref.get("uid") in (None, claim["metadata"]["uid"])
            if wanted not in (None, volume["metadata"]["name"]) or not mine:
                continue
            request = claim["spec"]["resources"]["requests"]["storage"]
            if size(request) <= size(volume["spec"]["capacity"]["storage"]):
                bind(claim, volume)
                break
        else:
            if wanted is None and state["replicas"]["control-postgres"]:
                state["next"] += 1
                name = "pv-new-%d" % state["next"]
                rounded = "%dGi" % max(10, size(claim["spec"]["resources"]["requests"]["storage"]))
                volumes[name] = {
                    "metadata": {"name": name, "creationTimestamp": "2026-12-30T10:00:0%dZ" % state["next"]},
                    "spec": {
                        "capacity": {"storage": rounded},
                        "accessModes": ["ReadWriteOnce"],
                        "volumeMode": "Filesystem",
                        "storageClassName": "fixture-class",
                        "persistentVolumeReclaimPolicy": "Delete",
                        "csi": {"volumeHandle": state["place"] or "disk-of-" + name},
                    },
                    "status": {"phase": "Available"},
                }
                bind(claim, volumes[name])
    for name in [n for n, v in volumes.items() if v["status"]["phase"] == "Released"]:
        if volumes[name]["spec"]["persistentVolumeReclaimPolicy"] == "Delete":
            if os.environ.get("MODEL_KEEPS_DISK"):
                volumes[name]["status"]["phase"] = "Failed"
            else:
                del volumes[name]


def pick(document, template):
    def value(match):
        found = document
        for key in match.group(1).strip(".").split("."):
            found = (found or {}).get(key)
        return "" if found is None else str(found)

    return re.sub(r"\{([^}]*)\}", value, template)


def output(document):
    kind = args[args.index("-o") + 1]
    done(json.dumps(document) if kind == "json" else pick(document, kind.split("=", 1)[1]))


settle()
verb, what = args[0], args[1] if len(args) > 1 else ""
bound = lambda: state["claim"] and state["claim"]["status"]["phase"] == "Bound"


def running(name):
    return state["replicas"].get(name, 0) and (name != "control-postgres" or bound())



if what == "workflowrecipes.clerum.io" and verb == "get":
    done("".join("%s\n" % name for name in state["recipes"]))
if verb == "port-forward":
    state["after"].append([namespace] + args)
    done()
if verb == "exec":
    if not running(args[2].split("/")[1]) or "GUIDE_PG" not in os.environ:
        done(code=1, error="error: unable to upgrade connection: no pod")
    settle()
    json.dump(state, open(model, "w"))
    sys.stdout.flush()
    docker = os.environ["REAL_DOCKER"]
    os.execv(docker, [docker, "exec", "-i", os.environ["GUIDE_PG"]] + args[4:])
if verb == "scale":
    for target in args[2:]:
        state["replicas"][target.split("/")[1]] = int(what.split("=")[1])
    done()
if verb == "rollout":
    name = args[2].split("/")[1]
    done("successfully rolled out\n") if running(name) else done(code=1, error="error: timed out waiting")
if verb == "wait" and what == "--for=delete":
    done(code=1, error="error: timed out waiting") if running(args[4].split("=")[1]) else done()
if verb == "wait":
    done() if bound() else done(code=1, error="error: timed out waiting for the claim")
if verb == "get" and what == "pods":
    name = args[3].split("=")[1]
    done("pod/%s-0\n" % name if running(name) else "")
if verb == "get" and what == "deployment":
    done("".join("%s %d\n" % (name, state["replicas"][name]) for name in args[2:]))
if verb == "get" and what == "pvc":
    if state["claim"] is None:
        done() if "--ignore-not-found" in args else done(code=1, error="Error from server (NotFound)")
    output(state["claim"])
if "configmap" in args[:2] and args[2] == "control-api-release-floor":
    output(state["floor"]) if state.get("floor") else done()
if verb == "delete" and CLAIM in line:
    if state["claim"] is None:
        done()
    if running("control-postgres"):
        done(code=1, error="error: the claim is still in use")
    volume = volumes.get(state["claim"]["spec"].get("volumeName"))
    if volume and bound():
        volume["status"]["phase"] = "Released"
    state["claim"] = None
    done()
if verb == "delete" and what == "pv":
    del volumes[args[2]]
    done()
if verb == "create" and json.load(open(args[2]))["kind"] == "ConfigMap":
    floor = json.load(open(args[2]))
    if state.get("floor") or floor["metadata"] != {"name": "control-api-release-floor", "namespace": "control-plane"}:
        done(code=1, error="this is not a new release floor: " + json.dumps(floor))
    state["floor"] = floor
    done()
if verb == "create":
    if state["claim"]:
        done(code=1, error="Error from server (AlreadyExists)")
    claim = json.load(open(args[2]))
    if claim["kind"] != "PersistentVolumeClaim" or "status" in claim or "uid" in claim["metadata"]:
        done(code=1, error="this is not a new claim: " + json.dumps(claim))
    state["next"] += 1
    claim["metadata"]["uid"] = "uid-%d" % state["next"]
    claim["status"] = {"phase": "Pending"}
    state["claim"] = claim
    done()
if verb == "get" and what == "pv":
    names = [arg for arg in args[2:4] if arg in volumes]
    if "--sort-by=.metadata.creationTimestamp" in args:
        rows = sorted(volumes.values(), key=lambda v: v["metadata"]["creationTimestamp"])
        template = "{.metadata.name}   {.metadata.creationTimestamp}   {.status.phase}   "
        template += "{.spec.claimRef.namespace}   {.spec.claimRef.name}\n"
        done("NAME   CREATED   STATUS   NS   CLAIM\n" + "".join(pick(v, template) for v in rows))
    if args[2] == "-o":
        output({"items": list(volumes.values())})
    if len(names) != args.index("-o") - 2:
        done(code=1, error="Error from server (NotFound): " + line)
    output(volumes[names[0]] if len(names) == 1 else {"items": [volumes[n] for n in names]})
if verb == "patch" and what == "pv":
    if os.environ.get("MODEL_IGNORES_PATCH"):
        done()
    spec = json.loads(args[args.index("-p") + 1])["spec"]
    volume = volumes[args[2]]
    if "claimRef" in spec:
        for key, value in spec.pop("claimRef").items():
            volume["spec"]["claimRef"].pop(key, None) if value is None else done(code=64)
        volume["status"]["phase"] = "Available"
    volume["spec"].update(spec)
    done()
if verb == "label" and what == "pv":
    key, value = args[3].split("=")
    volumes[args[2]]["metadata"].setdefault("labels", {})[key] = value
    done()
if verb == "apply":
    # The overlay asks for 5Gi.
    if state["claim"] is None:
        spec = {"accessModes": ["ReadWriteOnce"], "resources": {"requests": {"storage": "5Gi"}}}
        state["claim"] = {"metadata": {"name": CLAIM, "uid": "uid-overlay"}, "spec": spec, "status": {"phase": "Pending"}}
        state["replicas"]["control-postgres"] = 1
        done()
    if state["claim"] and size(state["claim"]["spec"]["resources"]["requests"]["storage"]) > 5:
        done(code=1, error="The PersistentVolumeClaim is invalid: field can not be less than status.capacity")
    done()
sys.exit("unexpected kubectl call: " + line)
STUB
chmod 755 "$TMP/model-bin/kubectl"

new_cluster() { # <name>: a running platform on an old volume of 10Gi, asked for as 5Gi
  export CLUSTER_MODEL="$TMP/model-$1.json"
  WORK_DIR="$TMP/work-$1"
  mkdir "$WORK_DIR"
  echo 'KCTX=fixture-context NS=control-plane' >"$WORK_DIR/shell"
  python3 - "$CLUSTER_MODEL" <<'PY'
import json, sys

metadata = {"name": "control-postgres-data", "namespace": "control-plane", "labels": {"app": "control-postgres"}}
spec = {"accessModes": ["ReadWriteOnce"], "volumeMode": "Filesystem", "storageClassName": "fixture-class"}
claim = {
    "apiVersion": "v1",
    "kind": "PersistentVolumeClaim",
    "metadata": dict(metadata, uid="uid-old"),
    "spec": dict(spec, resources={"requests": {"storage": "5Gi"}}, volumeName="pv-old"),
    "status": {"phase": "Bound"},
}
old = {
    "metadata": {"name": "pv-old", "creationTimestamp": "2026-01-01T00:00:00Z"},
    "spec": dict(
        spec,
        capacity={"storage": "10Gi"},
        persistentVolumeReclaimPolicy="Delete",
        csi={"volumeHandle": "disk-of-pv-old"},
        claimRef={"namespace": "control-plane", "name": "control-postgres-data", "uid": "uid-old"},
    ),
    "status": {"phase": "Bound"},
}
names = "host-context-controller control-api workflow-recipes trace-maintenance-worker gfsc-writer gfsc-reader"
state = {"volumes": {"pv-old": old}, "claim": claim, "calls": [], "next": 0, "place": None}
state["recipes"], state["after"] = [], []
state["replicas"] = dict.fromkeys(names.split() + ["control-postgres"], 1)
json.dump(state, open(sys.argv[1], "w"))
PY
}
# One terminal: what a block sets is there for the next one.
paste() { # <block> [<placeholder>=<value>...]
  local block="$1" pair
  shift
  for pair in "$@"; do block="${block//"${pair%%=*}"/${pair#*=}}"; done
  printf '%s\n' "$block" >"$WORK_DIR/block"
  (
    cd "$WORK_DIR"
    PATH="$TMP/model-bin:$PATH" "$BASH" -c '
      . ./shell
      . ./block
      rc=$?
      { set | grep -E "^(KCTX|NS|BACKUP|OLD_[A-Z_]*|ROLES_RESTORED|DB_RESTORED|CLAIM_FREE|OWN_PLACE|GO_BACK[A-Z_]*|NEW_GONE|DELETE_PV|DEPLOYMENT|REASON|SCHEDULE|SCHEDULE_NS)="; declare -f pg || true; } >shell
      exit $rc'
  ) >"$TMP/out" 2>&1
}
model() { # <ruby expression over s>
  ruby -rjson -e 's = JSON.parse(File.read(ENV["CLUSTER_MODEL"])); puts eval(ARGV[0])' "$1"
}
shows() { grep -q "$1" "$TMP/out" || fail "$2"; }
set_model() { # <ruby statement over s>
  ruby -rjson -e 's = JSON.parse(File.read(ENV["CLUSTER_MODEL"])); eval(ARGV[0]); File.write(ENV["CLUSTER_MODEL"], s.to_json)' "$1"
}

PLACE_BLOCK="$(guide_block 'SAME PLACE as')"
VOLUMES_BLOCK="$(guide_block 'get pv --sort-by')"
GO_BACK_NAME_BLOCK="$(guide_block "GO_BACK_PV='<name of the old volume>'")"
GO_BACK_SIZE_BLOCK="$(guide_block 'GO_BACK_SIZE=$(')"
GO_BACK_CLAIM_BLOCK="$(guide_block 'mv -f old.new control-postgres-old-claim.json')"
GO_BACK_STOP_BLOCK="$(guide_block 'NEW_GONE=no')"
GO_BACK_START_BLOCK="$(guide_block '{"spec": {"claimRef": {"uid": null}}}')"

new_volume() { # step 2 on a new cluster
  new_cluster "$1"
  paste "$KEEP_BLOCK" && paste "$STOP_BLOCK" && paste "$DELETE_BLOCK" || fail "$1: step 2 failed"
  [ "$(model 's["claim"]["spec"]["volumeName"]')" = pv-new-2 ] || fail "$1: Postgres is not on a new volume"
}
new_volume back
paste "$VOLUMES_BLOCK" && shows 'pv-old .*Released' 'the list does not show the old volume'
paste "$GO_BACK_NAME_BLOCK" "<name of the old volume>=pv-old"
paste "$GO_BACK_SIZE_BLOCK" && shows "^Size: '5Gi'" 'the size of the first claim is not read'
paste "$GO_BACK_CLAIM_BLOCK" && shows '^OK: pv-old' 'no claim was written for the old volume'
paste "$GO_BACK_STOP_BLOCK" && shows '^OK' 'the new claim was not deleted'
paste "$GO_BACK_START_BLOCK" && shows '^OK: Postgres runs on pv-old' 'Postgres does not run on the old volume'
[ "$(model 's["volumes"].keys.sort.join(" ")')" = 'pv-new-2 pv-old' ] || fail 'going back lost a volume'
[ "$(model 's["claim"]["spec"]["resources"]["requests"]["storage"]')" = 5Gi ] ||
  fail 'the claim of the old volume does not ask for the size of the first claim'
paste 'kubectl --context "$KCTX" apply -k overlay' || fail 'the overlay cannot be applied after going back'

# Without the saved claim there is no size, and the next block does not guess.
new_volume no-size
rm "$WORK_DIR/control-postgres-claim.json"
paste "$GO_BACK_NAME_BLOCK" "<name of the old volume>=pv-old"
paste "$GO_BACK_SIZE_BLOCK" || true # the next block says what is missing
! paste "$GO_BACK_CLAIM_BLOCK" || fail 'a claim without a size was accepted'
shows 'GO_BACK_SIZE: set it first' 'the missing size is not named'
[ ! -e "$WORK_DIR/control-postgres-old-claim.json" ] || fail 'a claim without a size was written'
pass 'the way back gives the old volume a claim with the size of the first one'

# All keys of the recorded floor are kept next to the backup and created in a new
# cluster. Without the identity keys control-api would close administration there.
READ_FLOOR_BLOCK="$(guide_block 'get configmap control-api-release-floor')"
CREATE_FLOOR_BLOCK="$(guide_block 'create -f "$BACKUP/release-floor.json"')"
new_cluster floor
echo "BACKUP='$WORK_DIR'" >>"$WORK_DIR/shell"
! paste "$READ_FLOOR_BLOCK" '<kube-context>=other-context' || fail 'a cluster that does not answer gives no error'
[ ! -e "$WORK_DIR/release-floor.json" ] || fail 'a floor that could not be read was saved'
paste "$READ_FLOOR_BLOCK" '<kube-context>=fixture-context' || fail 'a cluster without a floor gives an error'
[ ! -s "$TMP/out" ] && [ ! -s "$WORK_DIR/release-floor.json" ] || fail 'a floor is shown although none is recorded'
set_model 's["floor"] = { "apiVersion" => "v1", "kind" => "ConfigMap",
  "metadata" => { "name" => "control-api-release-floor", "namespace" => "control-plane", "uid" => "u-1", "resourceVersion" => "7" },
  "data" => { "requiredCapabilities" => "control-api:identity-foundation", "identityAuthority" => "canonical",
    "deploymentId" => "fixture-1", "identityReceiptId" => "fixture-receipt" } }'
recorded="$(model 's["floor"]["data"].sort')"
paste "$READ_FLOOR_BLOCK" '<kube-context>=fixture-context' || fail 'the floor cannot be read'
[ "$(cat "$TMP/out")" = "$(printf '%s\n' deploymentId identityAuthority identityReceiptId requiredCapabilities)" ] ||
  fail 'not every key of the floor is named'
set_model 's["floor"] = nil'
paste "$CREATE_FLOOR_BLOCK" '<new-context>=fixture-context' || fail 'the floor cannot be created'
[ "$(model 's["floor"]["data"].sort')" = "$recorded" ] || fail 'the floor of the new cluster is another one'

# The scripts of the checkout have tests of their own. Here each one only writes down how
# the guide calls it.
script_stand_ins() {
  local script
  mkdir -p "$WORK_DIR/deploy/scripts"
  for script in run-control-api-db-migration provision-control-api-runtime-roles run-control-api-owner-command; do
    printf '#!/bin/sh\necho "%s $CONTEXT $ALLOWED_CONTEXTS $*" >>scripts.log\nexit ${SCRIPT_FAILS:-0}\n' "$script" \
      >"$WORK_DIR/deploy/scripts/$script.sh"
    chmod 755 "$WORK_DIR/deploy/scripts/$script.sh"
  done
}
scripts_ran() { # <what> <line>...: exactly these calls, and forgets them
  local what="$1"
  shift
  [ "$(cat "$WORK_DIR/scripts.log" 2>/dev/null)" = "$(printf '%s\n' "$@")" ] ||
    fail "$what calls the scripts in another way: $(cat "$WORK_DIR/scripts.log" 2>/dev/null)"
  rm -f "$WORK_DIR/scripts.log"
}

# Step 1 stops the services with the script.
TARGET_BLOCK="$(guide_block "export KCTX='<kube-context>'")"
STOP_SERVICES_BLOCK="$(guide_block '--command stop')"
OVERLAY_BLOCK="$(guide_block "apply -k '<your-overlay>'")"
new_cluster walk
script_stand_ins
: >"$WORK_DIR/shell"
! paste "$STOP_SERVICES_BLOCK" || fail 'the services were stopped without a target'
shows 'KCTX: set it as in step 1' 'a new terminal is not told to set the target'
[ ! -e "$WORK_DIR/scripts.log" ] || fail 'a block without a target reached the cluster'
paste "$TARGET_BLOCK" '<kube-context>=fixture-context' "<backup directory>=$TMP/good" || fail 'the target cannot be set'
paste "$STOP_SERVICES_BLOCK" || fail 'the services cannot be stopped'
scripts_ran 'step 1' 'run-control-api-owner-command   --context fixture-context --command stop'
set_model 's["replicas"].each_key { |n| s["replicas"][n] = 0 unless n == "control-postgres" }'

# The claim is gone before step 2 could save it.
set_model 's["claim"] = nil; s["volumes"]["pv-old"]["status"]["phase"] = "Released"
  s["volumes"]["pv-old"]["spec"]["persistentVolumeReclaimPolicy"] = "Retain"'
paste "$OVERLAY_BLOCK" '<your-overlay>=overlay' && shows 'successfully rolled out' 'Postgres does not run from the overlay'
[ "$(model 's["volumes"].keys.join(" ")')" = 'pv-old pv-new-1' ] || fail 'the overlay did not give Postgres a new volume'
[ "$(model 's["replicas"].select { |_, n| n > 0 }.keys')" = control-postgres ] || fail 'the overlay started a service'
pass 'step 1 of the restore guide stops the services, and a claim that is gone is replaced'

# The new volume may be the old directory, and a volume is deleted only when it
# certainly is another one.
DELETE_NAME_BLOCK="$(guide_block "DELETE_PV='<name of the volume to delete>'")"
DELETE_VOLUME_BLOCK="$(guide_block 'never seen empty')"
DELETE_FAILED_BLOCK="$(guide_block 'delete pv "$DELETE_PV"')"
new_cluster same-place
set_model 's["place"] = "disk-of-pv-old"'
paste "$KEEP_BLOCK" && paste "$STOP_BLOCK" && paste "$DELETE_BLOCK" || fail 'step 2 failed'
paste "$PLACE_BLOCK" || true # the lines below judge it
shows 'SAME PLACE as pv-old' 'the old directory is not recognized'
shows '^STOP' 'the old directory under a new name is accepted'

delete_refused() { # <what the block says> <case>
  paste "$DELETE_VOLUME_BLOCK" || true # the lines below judge it
  shows "$1" "$2: the refusal does not say why"
  shows '^STOP: nothing was changed' "$2: the volume was not kept"
  [ "$(model 's["volumes"].size')" = 2 ] || fail "$2: a volume was deleted"
}
paste "$DELETE_NAME_BLOCK" '<name of the volume to delete>=pv-old'
set_model 's["volumes"]["pv-new-2"]["metadata"]["labels"] = { "clerum.io/seen-empty" => "yes" }'
delete_refused 'Own place: no' 'a volume in the place of the one in use'
# The database stays on that storage, so its volume must outlive the claim.
KEEP_NEW_BLOCK="$(guide_block "STOP: volume '\$PV'")"
MODEL_IGNORES_PATCH=yes paste "$KEEP_NEW_BLOCK" || true # the line below judges it
shows "^STOP: volume 'pv-new-2', reclaim policy: 'Delete'" 'a volume that is still deleted with its claim is not reported'
paste "$KEEP_NEW_BLOCK" && shows '^OK: volume pv-new-2 will be kept' 'the volume with the old database is not kept'
[ "$(model 's["volumes"].values.map { |v| v["spec"]["persistentVolumeReclaimPolicy"] }.uniq')" = Retain ] ||
  fail 'a volume of the old directory can go with its claim'

new_volume delete
paste "$DELETE_NAME_BLOCK" '<name of the volume to delete>=pv-old'
set_model 's["volumes"]["pv-new-2"]["metadata"]["labels"] = { "clerum.io/seen-empty" => "yes" }'
delete_refused 'Own place: $' 'a terminal without the place check'
paste "$PLACE_BLOCK" && shows '^OK: volume pv-new-2 has its own place' 'a volume of its own is not accepted'
set_model 's["volumes"]["pv-new-2"]["metadata"].delete("labels")'
delete_refused 'never seen empty: pv-new-2' 'a new volume that was never seen empty'
set_model 's["volumes"]["pv-new-2"]["metadata"]["labels"] = { "clerum.io/seen-empty" => "yes" }'
paste "$DELETE_NAME_BLOCK" '<name of the volume to delete>=pv-new-2'
delete_refused 'not a Released volume of this claim' 'the volume in use'
paste "$DELETE_NAME_BLOCK" '<name of the volume to delete>=pv-old'
MODEL_KEEPS_DISK=yes paste "$DELETE_VOLUME_BLOCK" && shows 'Its disk: .*disk-of-pv-old' 'the disk of the volume is not shown'
paste "$DELETE_FAILED_BLOCK" || fail 'a volume whose disk stayed cannot be deleted'
[ "$(model 's["volumes"].keys')" = pv-new-2 ] || fail 'the wrong volume was deleted'
new_volume not-failed
paste "$DELETE_NAME_BLOCK" '<name of the volume to delete>=pv-old'
paste "$DELETE_FAILED_BLOCK" && shows "^STOP: nothing deleted: 'Released'" 'a volume that did not fail was deleted'
[ "$(model 's["volumes"].size')" = 2 ] || fail 'a volume that did not fail was deleted'
pass 'the guide deletes only a released volume that is certainly another one'

# Steps 4 to 7 hand the target to the scripts of the checkout.
MIGRATE_BLOCK="$(guide_block "run-control-api-db-migration.sh --overlay '<your-overlay>'")"
ROLES_LOGIN_BLOCK="$(guide_block 'provision-control-api-runtime-roles.sh')"
START_BLOCK="$(guide_block $'--command start\n')"
CONTROL_UI_BLOCK="$(guide_block 'port-forward')"
OLD_DATABASE_BLOCK="$(guide_block $'--command start --old-database\n')"
OLD_ID_BLOCK="$(guide_block "DEPLOYMENT='<id of the installation>'")"
OLD_DATABASE_ID_BLOCK="$(guide_block '--deployment "${DEPLOYMENT:?}"')"
new_volume scripts
script_stand_ins
paste "$MIGRATE_BLOCK" '<your-overlay>=overlay' || fail 'step 4 does not run the migration script'
scripts_ran 'step 4' 'run-control-api-db-migration fixture-context fixture-context --overlay overlay'
paste "$ROLES_LOGIN_BLOCK" && paste "$START_BLOCK" || fail 'step 5 does not run the scripts'
scripts_ran 'step 5' 'provision-control-api-runtime-roles fixture-context fixture-context ' \
  'run-control-api-owner-command   --context fixture-context --command start'
! SCRIPT_FAILS=1 paste "$ROLES_LOGIN_BLOCK" || fail 'a failure of the roles script is hidden'
rm "$WORK_DIR/scripts.log"
paste "$CONTROL_UI_BLOCK" || fail 'step 7 opens no way to Control UI'
[ "$(model 's["after"].map { |call| call.join(" ") }')" = \
  'control-plane port-forward --address 127.0.0.1 service/control-ui 13080:3000' ] ||
  fail 'step 7 opens another way, or one for other computers too'
paste "$OLD_DATABASE_BLOCK" || fail 'the way back does not start the services'
! paste "$OLD_DATABASE_ID_BLOCK" || fail 'the way back with an id runs without the id'
paste "$OLD_ID_BLOCK" '<id of the installation>=fixture-id' && paste "$OLD_DATABASE_ID_BLOCK" || fail 'the way back cannot name the installation'
scripts_ran 'the way back' 'run-control-api-owner-command   --context fixture-context --command start --old-database' \
  'run-control-api-owner-command   --context fixture-context --command start --old-database --deployment fixture-id'
pass 'steps 4 to 7 of the restore guide run for the target of step 1'

# ── the restore guide gives the GFS roles their login back ─────────────────
# Step 6 with the real provision-gfs-db.sh over a model of the two Secrets, the
# two database roles and the two Deployments.
PG_FUNCTION="$(guide_block 'pg() {')"
GFS_NOLOGIN_BLOCK="$(guide_block 'ALTER ROLE gfs_controller NOLOGIN')"
GFS_PASSWORD_BLOCK="$(guide_block 'LOGIN PASSWORD')"
# What the script of step 5 has done when it asks for step 6.
GFS_START='kubectl --context "$KCTX" -n gfs scale --replicas=1 deployment/gfsc-writer &&
  kubectl --context "$KCTX" -n gfs scale --replicas=1 deployment/gfsc-reader'
GFS_LOGIN_BLOCK="$(guide_block 'provision-gfs-db.sh stage-writer')"

mkdir "$TMP/gfs-bin"
cat >"$TMP/gfs-bin/kubectl" <<'STUB'
#!/usr/bin/env python3
# State in $GFS_MODEL. While the file $GFS_MODEL.slow exists, a rollout times out.
import base64, json, os, re, sys
from datetime import datetime, timezone


def utc_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def mark_pods_born(deployment):
    # Scale-up and rollout restart create pods at the real time of this run.
    state.setdefault("created", {})[deployment] = utc_now()
    state["ready"] = [name for name in state["ready"] if name != deployment]


def mark_pods_gone(deployment):
    state.setdefault("created", {}).pop(deployment, None)
    state["ready"] = [name for name in state["ready"] if name != deployment]

model = os.environ["GFS_MODEL"]
state = json.load(open(model))
args = sys.argv[1:]
if args[0] == "--context":
    args[:2] = ["--context=" + args[1]]
if args[0] != "--context=fixture-context":
    sys.exit("unexpected kubectl context: " + args[0])
line = " ".join(args[3:])


def done(text="", code=0):
    json.dump(state, open(model, "w"))
    sys.stdout.write(text)
    sys.exit(code)


def alter(sql):
    for role in re.findall(r"ALTER ROLE (\w+) NOLOGIN", sql):
        state["roles"][role]["login"] = False
    for role, value in re.findall(r"ALTER ROLE (\w+) LOGIN PASSWORD '([0-9a-f]{48})'", sql):
        state["roles"][role].update(login=True, password=value)


def password(dsn):
    return re.search(r"//\w+:([0-9a-f]+)@", dsn).group(1)


if line.startswith("exec -i deployment/control-postgres -- sh -c "):
    if "GUIDE_PG" in os.environ:
        docker = os.environ["REAL_DOCKER"]
        os.execv(docker, [docker, "exec", "-i", os.environ["GUIDE_PG"]] + args[7:])
    alter(line + sys.stdin.read())
    done()
if line.startswith("exec -i deploy/control-postgres -- psql"):
    sql = sys.stdin.read()
    if "role_secret" in sql:
        role = state["roles"][re.search(r"\\set role_name (\w+)", sql).group(1)]
        role.update(login=True, password=re.search(r"\\set role_secret (\w+)", sql).group(1))
        done()
    if "role_ok" in sql:
        role = state["roles"][re.search(r"role_name=(\w+)", line).group(1)]
        done(code=0 if role["login"] == ("login_required=true" in line) else 3)
    if sql.startswith("SELECT rolcanlogin"):
        done("t" if state["roles"][re.search(r"role_name=(\w+)", line).group(1)]["login"] else "f")
    alter(sql)
    done()
if line.startswith("exec -i deploy/control-api "):
    dsn = sys.stdin.read()
    name = re.search(r"//(\w+):", dsn).group(1)
    role = state["roles"][name]
    if role["login"] and role["password"] == password(dsn):
        done(name)
    done("GFS_DSN_AUTH_REJECTED", 41)
if line.startswith("exec -i gfsc-"):
    done()

match = re.match(r"get secret (\S+) -o (.*)", line)
if match:
    secret, output = state["secrets"][match.group(1)], match.group(2)
    annotations = secret["metadata"]["annotations"]
    if output == "json":
        done(json.dumps(secret))
    for text, value in (
        ("gfs-dsn-state", annotations.get("clerum.io/gfs-dsn-state", "")),
        ("gfs-dsn-rotated-at", annotations.get("clerum.io/gfs-dsn-rotated-at", "")),
        ("resourceVersion", secret["metadata"]["resourceVersion"]),
        ("pending-connection-string", secret["data"].get("pending-connection-string", "")),
        ("connection-string", secret["data"].get("connection-string", "")),
    ):
        if text in output:
            done(value)
match = re.match(r"patch secret (\S+) --type=merge", line)
if match:
    secret = state["secrets"][match.group(1)]
    secret["metadata"]["annotations"].update(json.load(sys.stdin)["metadata"]["annotations"])
    secret["metadata"]["resourceVersion"] += "1"
    done()
match = re.match(r"patch secret (\S+) --type=json", line)
if match:
    secret = state["secrets"][match.group(1)]
    for op in json.load(sys.stdin):
        *path, key = [part.replace("~1", "/") for part in op["path"].split("/")[1:]]
        target = secret
        for part in path:
            target = target[part]
        if op["op"] == "test" and target.get(key) != op["value"]:
            sys.exit("the server rejected our request: test failed")
        if op["op"] in ("add", "replace"):
            target[key] = op["value"]
        if op["op"] == "remove":
            del target[key]
    secret["metadata"]["resourceVersion"] += "1"
    done()

match = re.match(r"scale --replicas=(\d+) deployment/(\S+)", line)
if match:
    replicas, deployment = int(match.group(1)), match.group(2)
    previous = state["deployments"].get(deployment, 0)
    state["deployments"][deployment] = replicas
    if replicas == 0:
        mark_pods_gone(deployment)
    elif previous == 0 or deployment not in state.get("created", {}):
        mark_pods_born(deployment)
    done()
match = re.match(r"get deployment (\S+) -o (.*)", line)
if match:
    if "secretKeyRef" in match.group(2):
        done({"gfsc-writer": "gfs-controller-db", "gfsc-reader": "gfs-controller-reader-db"}[match.group(1)])
    done("1")
if line.startswith("get rs "):
    done("1")
if line.startswith("get pods "):
    rows = ""
    for name in ("gfsc-writer", "gfsc-reader"):
        role = name.split("-")[1]
        if state["deployments"][name] and ("gfsc-role" not in line or "gfsc-role=" + role in line):
            # Creation time is recorded when the pods start or a rollout recreates them,
            # so a rotation after that moment sees them as old until the restart.
            created = state.get("created", {}).get(name)
            if not created:
                sys.exit("pod has no creation time: " + name)
            ready = "True" if name in state["ready"] else "False"
            fields = [name + "-rs", created, ready, ""]
            rows += "|".join([name + "-pod"] + fields[1:] + fields[:1] if "gfsc-role" in line else fields) + "\n"
    done(rows)
match = re.match(r"rollout restart deployment/(\S+)", line)
if match:
    deployment = match.group(1)
    if state["deployments"].get(deployment):
        mark_pods_born(deployment)
    done()
match = re.match(r"rollout status deployment/(\S+)", line)
if match:
    if os.path.exists(model + ".slow"):
        print("error: timed out waiting for the condition", file=sys.stderr)
        done(code=1)
    state["ready"].append(match.group(1))
    done()
sys.exit("unexpected kubectl call: " + line)
STUB
chmod 755 "$TMP/gfs-bin/kubectl"

export GFS_MODEL="$TMP/gfs-model.json"
# After the restore the roles have a login and no password.
python3 - "$GFS_MODEL" "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" <<'PY'
import base64, json, sys

roles, secrets = {}, {}
for role, secret, value in zip(
    ("gfs_controller", "gfs_controller_reader"), ("gfs-controller-db", "gfs-controller-reader-db"), sys.argv[2:]
):
    dsn = "postgresql:" + f"//{role}:{value}@control-postgres.control-plane.svc.cluster.local:5432/profiles"
    roles[role] = {"login": True, "password": None}
    secrets[secret] = {
        "metadata": {
            "resourceVersion": "1",
            "annotations": {
                "clerum.io/gfs-dsn-state": "ready",
                "clerum.io/gfs-dsn-rotated-at": "2026-12-01T00:00:00Z",
            },
        },
        "data": {"connection-string": base64.b64encode(dsn.encode()).decode()},
    }
deployments = {"gfsc-writer": 0, "gfsc-reader": 0}
json.dump({"roles": roles, "secrets": secrets, "deployments": deployments, "ready": [], "created": {}}, open(sys.argv[1], "w"))
PY
paste_gfs() { # <block>
  (cd "$ROOT" && PATH="$TMP/gfs-bin:$PATH" KCTX=fixture-context NS=control-plane \
    "$BASH" -c "$PG_FUNCTION
$1") >>"$TMP/out" 2>&1
}
gfs_roles() {
  ruby -rjson -e 'puts JSON.parse(File.read(ARGV[0]))["roles"].to_json' "$GFS_MODEL"
}
gfs_states() {
  ruby -rjson -e 'puts JSON.parse(File.read(ARGV[0]))["secrets"].values.map { |s| s["metadata"]["annotations"]["clerum.io/gfs-dsn-state"] }.join(" ")' "$GFS_MODEL"
}
: >"$TMP/out"
: >"$GFS_MODEL.slow"
paste_gfs "$GFS_NOLOGIN_BLOCK" || true # judged by what the next blocks can do
paste_gfs "$GFS_START" || true
! paste_gfs "$GFS_LOGIN_BLOCK" || fail 'a rollout that timed out was reported as success'
[ "$(gfs_states)" = 'rollout-running ready' ] || fail "the first run left the Secrets in: $(gfs_states)"
before="$(gfs_roles)"
paste_gfs "$GFS_NOLOGIN_BLOCK" || true # the line below judges it
[ "$(gfs_roles)" = "$before" ] || fail 'a login is taken away again after the script has started'
! paste_gfs "$GFS_LOGIN_BLOCK" || fail 'a second rollout that timed out was reported as success'
rm "$GFS_MODEL.slow"
paste_gfs "$GFS_LOGIN_BLOCK" || fail 'the GFS block does not work after a rollout that timed out'
[ "$(gfs_states)" = 'ready ready' ] || fail "the GFS block left the Secrets in: $(gfs_states)"
paste_gfs "$GFS_LOGIN_BLOCK" || fail 'the GFS block does not work a second time'
[ "$(grep -c 'Restored .* LOGIN from its unchanged committed DSN' "$TMP/out")" = 2 ] ||
  fail 'the GFS roles did not get their login back exactly once'
pass 'the GFS block of the restore guide works again after a rollout that timed out'

# Step 6 a second time. The Secrets are as an interrupted run left them, and the
# database behind them is another one.
gfs_model() { # <Ruby that changes s>
  ruby -rjson -rbase64 -rsecurerandom -e '
    s = JSON.parse(File.read(ARGV[0]))
    eval(ARGV[1])
    File.write(ARGV[0], JSON.generate(s))
  ' "$GFS_MODEL" "$1"
}
behind_the_secrets() { # <restored|old>: no controller runs, and no role was changed yet
  gfs_model '
    s["deployments"].transform_values! { 0 }
    s["ready"] = []
    s["created"] = {}
    s["roles"].each { |name, role| role.update("login" => true, "password" => nil) }
  '
  [ "$1" = restored ] || gfs_model 's["roles"].each { |name, role| role["password"] = s["committed"][name] }'
}
secret_state() { # <state, or - for a Secret from before the states>
  gfs_model '
    s["secrets"].zip(s["committed"]) do |(secret, value), (role, password)|
      note = value["metadata"]["annotations"]
      note["clerum.io/gfs-dsn-state"] = "'"$1"'"
      note.delete("clerum.io/gfs-dsn-state") if "'"$1"'" == "-"
      dsn = "postgresql:" + "//#{role}:%s@control-postgres.control-plane.svc.cluster.local:5432/profiles"
      value["data"] = { "connection-string" => Base64.strict_encode64(dsn % password) }
      value["data"]["pending-connection-string"] = Base64.strict_encode64(dsn % SecureRandom.hex(24)) if %w[pending applying].include?("'"$1"'")
    end
  '
}
gfs_model 's["committed"] = s["roles"].transform_values { |role| role["password"] }'

for state in rollout-running pending applying -; do
  secret_state "$state"
  behind_the_secrets restored
  before="$(gfs_roles)"
  : >"$TMP/out"
  paste_gfs "$GFS_NOLOGIN_BLOCK" || true # the lines below judge it
  grep -q '^STOP: the Secrets say: ' "$TMP/out" || fail "Secret $state: the block takes a login that the script cannot give back"
  [ "$(gfs_roles)" = "$before" ] || fail "Secret $state: the block stopped and changed a role"
  : >"$TMP/out"
  paste_gfs "$GFS_PASSWORD_BLOCK" || true # the line below judges it
  [ "$(cat "$TMP/out")" = OK ] || fail "Secret $state: the block with the passwords shows something else than OK"
  paste_gfs "$GFS_START" || fail "Secret $state: the controllers cannot be started"
  paste_gfs "$GFS_LOGIN_BLOCK" || fail "Secret $state: the script does not go on after the block with the passwords"
  [ "$(gfs_states)" = 'ready ready' ] || fail "Secret $state: the script left the Secrets in: $(gfs_states)"
done
pass 'a second restore gives the GFS roles their login back from every state of their Secrets'

# On the old volume the guide leaves both blocks out.
secret_state rollout-running
behind_the_secrets old
: >"$TMP/out"
paste_gfs "$GFS_START" && paste_gfs "$GFS_LOGIN_BLOCK" || fail 'the script does not go on with the old database'
[ "$(gfs_states)" = 'ready ready' ] || fail "the old database leaves the Secrets in: $(gfs_states)"
# A Secret that was rotated since then does not fit the old database.
gfs_model 's["committed"].transform_values! { SecureRandom.hex(24) }'
behind_the_secrets restored
secret_state ready
: >"$TMP/out"
paste_gfs "$GFS_START"
! paste_gfs "$GFS_LOGIN_BLOCK" || fail 'expected a login that is rejected'
grep -q 'authentication rejected' "$TMP/out" || fail 'the script does not say what the guide waits for'
paste_gfs "$GFS_PASSWORD_BLOCK" && paste_gfs "$GFS_LOGIN_BLOCK" || fail 'the way out of a rejected login does not work'

# A Secret that cannot be read or used changes nothing.
gfs_model 's["secrets"]["gfs-controller-reader-db"]["data"] = {}'
before="$(gfs_roles)"
: >"$TMP/out"
paste_gfs "$GFS_PASSWORD_BLOCK" || true # the lines below judge it
grep -q '^No valid connection string in gfs-controller-reader-db$' "$TMP/out" && grep -q '^STOP' "$TMP/out" ||
  fail 'a Secret without a password is not named'
[ "$(gfs_roles)" = "$before" ] || fail 'one role was changed although the other Secret has no password'
pass 'step 6 on the old volume needs no login block, and a rejected login has a way out'

# ── the verification restores on this machine only ─────────────────────────
# The real client says where its daemon is; the stub starts nothing.
mkdir "$TMP/client-bin" "$TMP/docker-config" "$TMP/anywhere"
cat >"$TMP/client-bin/docker" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$DOCKER_LOG"
[ "$1" = context ] || { echo "synthetic failure: docker $1" >&2; exit 1; }
exec "$REAL_DOCKER" "$@"
STUB
chmod 755 "$TMP/client-bin/docker"
DOCKER_CONFIG="$TMP/docker-config" "$REAL_DOCKER" context create elsewhere \
  --docker host=tcp://192.0.2.1:2376 >/dev/null 2>&1
echo fixture >"$TMP/anywhere/database.dump"
echo fixture >"$TMP/anywhere/roles.sql"
digest="$(source "$ROOT/deploy/scripts/lib/control-db-backup.sh" && sha256_of "$TMP/anywhere/roles.sql")"
printf '%s\n' "dump_sha256=$digest" "roles_sha256=$digest" database=profiles superuser=fixture_admin \
  server_version=16.0 >"$TMP/anywhere/manifest.txt"
verify_from() { # <variable=value that selects the daemon>
  : >"$TMP/anywhere.docker"
  ! env -u DOCKER_HOST -u DOCKER_CONTEXT PATH="$TMP/client-bin:$PATH" DOCKER_LOG="$TMP/anywhere.docker" \
    DOCKER_CONFIG="$TMP/docker-config" "$1" "$BASH" "$VERIFY" --backup-dir "$TMP/anywhere" >"$TMP/out" 2>&1 ||
    fail "$1: the verification reported success without a database"
}
for daemon in DOCKER_HOST=tcp://192.0.2.1:2376 DOCKER_HOST=ssh://build.example.test \
  DOCKER_CONTEXT=elsewhere DOCKER_CONTEXT=no-such-context; do
  verify_from "$daemon"
  ! grep -qv '^context ' "$TMP/anywhere.docker" || fail "$daemon: a daemon that is not local was used"
  grep -q 'ERROR: .*on this machine' "$TMP/out" || fail "$daemon: the refusal does not say why"
done
verify_from "DOCKER_HOST=unix://$TMP/fixture.sock"
grep -q '^run ' "$TMP/anywhere.docker" || fail 'a local daemon is refused'
pass 'the verification refuses a docker daemon that is not on this machine'

# ── source database ────────────────────────────────────────────────────────
"$REAL_DOCKER" image inspect "$IMAGE" >/dev/null 2>&1 || "$REAL_DOCKER" pull -q "$IMAGE" >/dev/null
start_source() { # <name> <superuser> <database>
  "$REAL_DOCKER" run -d --name "$1" --network none -e POSTGRES_USER="$2" \
    -e POSTGRES_DB="$3" -e POSTGRES_HOST_AUTH_METHOD=trust "$IMAGE" >/dev/null
}
wait_for_source() { # <name> <superuser> <database>
  for _ in $(seq 1 240); do
    "$REAL_DOCKER" exec "$1" pg_isready -q -h localhost -U "$2" -d "$3" && return 0
    sleep 0.25
  done
  fail "$1 did not become ready"
}
start_source "$SRC" fixture_admin profiles
start_source "$TENANT_SRC" postgres tenant_profiles
start_source "$TARGET" fixture_admin profiles
wait_for_source "$SRC" fixture_admin profiles
wait_for_source "$TENANT_SRC" postgres tenant_profiles
wait_for_source "$TARGET" fixture_admin profiles
"$REAL_DOCKER" exec -i "$TENANT_SRC" psql -Xq -v ON_ERROR_STOP=1 -U postgres -d tenant_profiles -f - <<'SQL'
CREATE TABLE schema_migrations (version text PRIMARY KEY);
INSERT INTO schema_migrations VALUES ('0001_control_api_baseline');
CREATE TABLE users (id serial PRIMARY KEY);
INSERT INTO users DEFAULT VALUES;
CREATE TABLE control_admin_users (id serial PRIMARY KEY);
SQL

ROLE_SECRET="fixture-role-$RANDOM$RANDOM"
HASH_VALUE="fixture-hash-$RANDOM$RANDOM"
"$REAL_DOCKER" exec -i "$SRC" psql -Xq -v ON_ERROR_STOP=1 -U fixture_admin -d profiles -f - <<SQL >/dev/null
CREATE TABLE schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
INSERT INTO schema_migrations (version) VALUES ('0002_workflow_runs_audit_recipe_triggered_at_index'), ('0001_control_api_baseline');
CREATE TABLE users (id serial PRIMARY KEY, email text NOT NULL, password_hash text NOT NULL);
INSERT INTO users (email, password_hash)
  SELECT 'member' || n || '@example.com', '${HASH_VALUE}' FROM generate_series(1, 3) n;
CREATE TABLE control_admin_users (id serial PRIMARY KEY, status text NOT NULL, password_hash text);
INSERT INTO control_admin_users (status, password_hash) VALUES ('active', '${HASH_VALUE}'), ('active', NULL);
CREATE ROLE control_api_runtime LOGIN PASSWORD '${ROLE_SECRET}';
CREATE ROLE trace_maintenance_runtime LOGIN PASSWORD '${ROLE_SECRET}';
CREATE ROLE workflow_recipes_runtime LOGIN PASSWORD '${ROLE_SECRET}';
CREATE ROLE gfs_controller LOGIN NOINHERIT PASSWORD '${ROLE_SECRET}';
CREATE ROLE gfs_controller_reader LOGIN NOINHERIT PASSWORD '${ROLE_SECRET}';
GRANT SELECT, INSERT, UPDATE ON users TO control_api_runtime;
GRANT USAGE ON SEQUENCE users_id_seq TO control_api_runtime;
GRANT SELECT, DELETE ON schema_migrations TO trace_maintenance_runtime;
GRANT SELECT ON users TO workflow_recipes_runtime;
GRANT SELECT (id, status) ON control_admin_users TO gfs_controller, gfs_controller_reader;
REVOKE CONNECT ON DATABASE profiles FROM PUBLIC;
GRANT CONNECT ON DATABASE profiles TO control_api_runtime, gfs_controller, gfs_controller_reader;
ALTER DATABASE profiles SET statement_timeout = '41s';
ALTER ROLE control_api_runtime IN DATABASE profiles SET lock_timeout = '7s';
CREATE DATABASE fixture_extra;
SQL
"$REAL_DOCKER" exec -i "$SRC" sh -c 'mkdir /tmp/failing
printf "#!/bin/sh\nprintf partial\necho synthetic dump failure >&2\nexit 1\n" >/tmp/failing/pg_dump
chmod 755 /tmp/failing/pg_dump
mkdir /tmp/hanging
printf "#!/bin/sh\nexec sleep 300\n" >/tmp/hanging/pg_dump
chmod 755 /tmp/hanging/pg_dump'

# ── helpers ────────────────────────────────────────────────────────────────
backup() { # <output dir> [hook] [context]
  KUBECTL_HOOK="${2:-}" DOCKER_LOG="$TMP/backup-docker.log" "$BASH" "$BACKUP" \
    --context "${3:-fixture-context}" --namespace fixture-namespace --output-dir "$1" >"$TMP/out" 2>&1
}
assert_no_secrets() { # <file>...
  ! grep -aF -e "$ROLE_SECRET" -e "$HASH_VALUE" "$@" >/dev/null || fail "a secret or hash appears in $*"
}
assert_no_backup() { # <dir> <what>
  [ -z "$(find "$1" -mindepth 1 2>/dev/null)" ] || fail "$2 left files: $(find "$1" -mindepth 1)"
}

# ── backup ─────────────────────────────────────────────────────────────────
mkdir -p "$TMP/checkout/inner"
git init -q "$TMP/checkout"
ln -s "$TMP/checkout/inner" "$TMP/link-into-checkout"
for dir in "$TMP/checkout" "$TMP/checkout/inner" "$TMP/checkout/not/yet/there" "$TMP/link-into-checkout"; do
  ! backup "$dir" || fail "an output directory inside a git checkout was accepted: $dir"
  grep -q 'git checkout' "$TMP/out" || fail "refusal does not say why: $dir"
done
[ ! -e "$TMP/checkout/not" ] || fail 'a refused run created directories in the checkout'
[ -z "$(find "$TMP/checkout" -name '*.dump')" ] || fail 'a dump was written into a checkout'
pass 'an output directory inside a git checkout is refused'

for hook in failing-dump cut-dump cut-roles; do
  ! backup "$TMP/$hook" "$hook" || fail "$hook: the backup reported success"
  assert_no_backup "$TMP/$hook" "$hook"
  assert_no_secrets "$TMP/out"
  case "$hook" in
    failing-dump) grep -q 'synthetic dump failure' "$TMP/out" || fail 'the pg_dump error is hidden' ;;
    *) grep -q 'cut off' "$TMP/out" || fail "$hook: the failure does not name the cut stream" ;;
  esac
done
pass 'a failing or cut-off dump leaves no finished backup'

! backup "$TMP/wrong-context" '' other-context || fail 'a wrong context: the backup reported success'
assert_no_backup "$TMP/wrong-context" 'a wrong context'
grep -q 'unexpected kubectl call: --context=other-context' "$TMP/out" || fail 'the kubectl error is hidden'
grep -q 'the database could not be read' "$TMP/out" || fail 'a wrong context is not reported'
! grep -q 'WARNING' "$TMP/out" || fail 'a wrong context warns about sessions that never opened'
pass 'a database that was never reached gives its own error and nothing else'

GOOD="$TMP/good"
(umask 022 && backup "$GOOD" write-during-backup) || fail 'backup failed'
for file in database.dump roles.sql manifest.txt; do
  [ -s "$GOOD/$file" ] || fail "missing $file"
done
[ "$(find "$GOOD" -mindepth 1 | wc -l | tr -d ' ')" = 3 ] || fail "unexpected files in $GOOD"
[ -z "$(find "$GOOD" -type f ! -perm 600)" ] || fail 'a backup file is not mode 600'
pass 'files are created with mode 600'

for line in users_rows=3 control_admin_users_rows=2 schema_migrations_rows=2 \
  newest_migration=0002_workflow_runs_audit_recipe_triggered_at_index database=profiles superuser=fixture_admin \
  databases_not_backed_up=fixture_extra; do
  grep -qx "$line" "$GOOD/manifest.txt" || fail "manifest lacks $line"
done
grep -q '^server_version=16\.' "$GOOD/manifest.txt" || fail 'manifest lacks the server version'
[ "$(grep -Ec '^(dump|roles)_sha256=[0-9a-f]{64}$' "$GOOD/manifest.txt")" = 2 ] ||
  fail 'manifest lacks a SHA-256 for both files'
grep -q 'NOT in this backup: fixture_extra' "$TMP/out" || fail 'the terminal does not name the other database'
assert_no_secrets "$TMP/out" "$GOOD/roles.sql" "$GOOD/manifest.txt"
! grep -q 'PASSWORD' "$GOOD/roles.sql" || fail 'the roles file carries passwords'
pass 'the manifest describes the backup and no password is written or printed'

! backup "$GOOD" || fail 'an existing backup was overwritten'
grep -qx users_rows=3 "$GOOD/manifest.txt" || fail 'the existing backup changed'
pass 'an existing backup is not overwritten'

# ── step 3 of the restore guide, into a real and empty Postgres ────────────
export GUIDE_PG="$TARGET"
target_sql() { # SQL on the restored database
  "$REAL_DOCKER" exec "$TARGET" psql -XAtq -v ON_ERROR_STOP=1 -U fixture_admin -d profiles -c "$1"
}
ROLES_BLOCK="$(guide_block 'roles-complete')"
DATABASE_BLOCK="$(guide_block 'restore-complete')"
COMPARE_BLOCK="$(guide_block 'the database matches the manifest')"
LOOK_BLOCK="$(guide_block 'AS newest_migration')"

# A backup whose rows break a constraint when they are loaded: the function of the
# constraint reads a table that is still empty then.
cp -Rp "$GOOD" "$TMP/unrestorable"
"$REAL_DOCKER" exec -i "$TENANT_SRC" sh -c 'createuser -U postgres -s fixture_admin && createdb -U fixture_admin profiles &&
  psql -Xq -v ON_ERROR_STOP=1 -U fixture_admin -d profiles -f - >/dev/null && pg_dump -Fc -U fixture_admin profiles &&
  dropdb -U postgres profiles && dropuser -U postgres fixture_admin' >"$TMP/unrestorable/database.dump" <<SQL
CREATE TABLE known (address text);
CREATE FUNCTION is_known(text) RETURNS boolean LANGUAGE sql AS 'SELECT EXISTS (SELECT 1 FROM public.known WHERE address = \$1)';
INSERT INTO known VALUES ('member1@example.com');
CREATE TABLE accounts (email text CHECK (is_known(email)), password_hash text);
INSERT INTO accounts VALUES ('member1@example.com', '${HASH_VALUE}');
SQL

new_volume restore
mkdir -p "$WORK_DIR/deploy/scripts/lib"
cp "$ROOT/deploy/scripts/lib/control-db-backup.sh" "$WORK_DIR/deploy/scripts/lib/"
use_backup() { # <dir>
  paste "$TARGET_BLOCK" '<kube-context>=fixture-context' "<backup directory>=$1" || fail 'the backup cannot be selected'
}
use_backup "$TMP/unrestorable"
paste "$PG_FUNCTION" || fail 'pg cannot be defined'
paste "$PLACE_BLOCK" && shows '^OK' 'the new volume has no place of its own'

empty_database="$(target_sql 'SELECT oid FROM pg_database WHERE datname = current_database()')"
paste "$DATABASE_BLOCK" || true # the lines below judge it
shows '^STOP: the database is NOT restored' 'the database was restored before the roles'
[ "$(target_sql 'SELECT oid FROM pg_database WHERE datname = current_database()')" = "$empty_database" ] ||
  fail 'the database was dropped before the roles were restored'
# A role that cannot be created, and a roles file that ends before its last line.
for line in 'CREATE ROLE fixture_role IN ROLE fixture_missing;' '\q'; do
  printf '%s\n' "$line" >"$TMP/unrestorable/roles.sql"
  paste "$ROLES_BLOCK" || true # the line below judges it
  shows '^STOP: roles NOT restored' "a roles file is accepted that has: $line"
  [[ "$line" == '\q' ]] || shows 'role "fixture_missing" does not exist' 'the error of the roles is not shown'
done
cp -p "$GOOD/roles.sql" "$TMP/unrestorable/roles.sql"
paste "$ROLES_BLOCK" && shows '^OK: roles restored' 'the roles were not restored'
paste "$ROLES_BLOCK" && shows '^OK: already restored' 'a second paste of the roles does not say that they are there'
[ "$(model 's["volumes"]["pv-new-2"]["metadata"]["labels"]["clerum.io/seen-empty"]')" = yes ] ||
  fail 'the empty volume was not labeled'
[ "$(target_sql "SELECT count(*) FROM pg_roles WHERE rolname LIKE '%runtime' OR rolname LIKE 'gfs_controller%'")" = 5 ] ||
  fail 'a role is missing after step 3'

paste "$DATABASE_BLOCK" || true # the lines below judge it
shows '^STOP: the database is NOT restored' 'a restore that failed is reported as complete'
! grep -q '@example.com' "$TMP/out" || fail 'the terminal shows an account'
assert_no_secrets "$TMP/out"
RESTORE_LOG="$TMP/unrestorable/restore-error.log"
shows "$RESTORE_LOG" 'the terminal does not say where the error is'
grep -q 'violates check constraint' "$RESTORE_LOG" && grep -q 'member1@example.com' "$RESTORE_LOG" ||
  fail 'the error of the restore was not kept'
[ -z "$(find "$RESTORE_LOG" ! -perm 600)" ] || fail 'the error of the restore is not mode 600'

use_backup "$GOOD"
paste "$DATABASE_BLOCK" && shows '^OK: the database is restored' 'a second try with a good backup failed'
[ ! -e "$GOOD/restore-error.log" ] || fail 'a restore without an error leaves a log'
sed 's/^users_rows=.*/users_rows=4/' "$GOOD/manifest.txt" >"$TMP/unrestorable/manifest.txt"
use_backup "$TMP/unrestorable"
paste "$COMPARE_BLOCK" || true # the line below judges it
shows '^STOP: they differ' 'a database with other row counts is accepted'
use_backup "$GOOD"
paste "$COMPARE_BLOCK" && shows '^OK: the database matches' 'the restored database is not accepted'
paste "$LOOK_BLOCK" && shows '0002_workflow_runs_audit_recipe_triggered_at_index *| *3' 'the restored data is not shown'

# From here on a second paste only says that it is done, and a new terminal, which
# does not know that, stops. Neither changes the database or the label.
restored_database="$(target_sql 'SELECT oid FROM pg_database WHERE datname = current_database()')"
set_model 's["volumes"]["pv-new-2"]["metadata"].delete("labels")'
untouched() { # <what>
  [ "$(target_sql 'SELECT oid FROM pg_database WHERE datname = current_database()')" = "$restored_database" ] &&
    [ "$(target_sql 'SELECT count(*) FROM users')" = 3 ] || fail "$1 changed the restored database"
  [ -z "$(model 's["volumes"]["pv-new-2"]["metadata"]["labels"]')" ] || fail "$1 labels a volume with tables as seen empty"
}
paste "$DATABASE_BLOCK" && shows '^OK: already restored and compared' 'a second paste does not say that the database is there'
untouched 'a second paste of the database block'
paste "$ROLES_BLOCK" && shows '^OK: already restored' 'a second paste does not say that the roles are there'
untouched 'a second paste of the roles block'
sed -i.bak -E '/^(ROLES|DB)_RESTORED=/d' "$WORK_DIR/shell"
paste "$ROLES_BLOCK" || true # the lines below judge it
shows '^STOP: roles NOT restored. Volume pv-new-2, tables: 3' 'a volume with tables is taken for an empty one'
untouched 'the roles block in a new terminal'
paste "$DATABASE_BLOCK" || true # the lines below judge it
shows '^STOP: the database is NOT restored.*roles restored: no$' 'a new terminal can drop a restored database'
untouched 'the database block in a new terminal'
pass 'step 3 of the restore guide restores a backup, shows no account and never drops a finished restore'

# ── the steps after a restore, on the restored database ────────────────────
after_block() { GUIDE="$AFTER_GUIDE" guide_block "$1"; }
REASON_BLOCK="$(after_block "REASON='")"
REOPEN_BLOCK="$(after_block '--command prepare-reopen')"
REACTIVATION_BLOCK="$(after_block '--command prepare-reactivation')"
SCHEDULES_BLOCK="$(after_block 'SELECT recipe_namespace')"
RECIPES_BLOCK="$(after_block 'get workflowrecipes.clerum.io -A
')"
SCHEDULE_NAME_BLOCK="$(after_block "SCHEDULE='<recipe>'")"
DELETE_SCHEDULE_BLOCK="$(after_block 'DELETE FROM workflow_schedules')"

set_model 's["recipes"] = ["daily-report"]'
script_stand_ins
! paste "$REOPEN_BLOCK" || fail 'the command runs without a reason'
paste "$REASON_BLOCK" '<reason, 1 to 500 characters>=a fixture reason'
paste "$REOPEN_BLOCK" && paste "$REACTIVATION_BLOCK" || fail 'the commands for a restored database cannot be run'
scripts_ran 'the page about a restore' \
  'run-control-api-owner-command   --context fixture-context --command prepare-reopen --reason a fixture reason --list' \
  'run-control-api-owner-command   --context fixture-context --command prepare-reactivation'

target_sql "CREATE TABLE workflow_schedules (recipe_namespace text, recipe_name text);
  INSERT INTO workflow_schedules VALUES ('fixture-recipes', 'daily-report'), ('fixture-recipes', 'deleted-report')" >/dev/null
paste "$SCHEDULES_BLOCK" && shows 'fixture-recipes *| *daily-report' 'the schedules are not listed' &&
  shows 'fixture-recipes *| *deleted-report' 'the schedule of a deleted recipe is not listed'
paste "$RECIPES_BLOCK" && shows '^daily-report$' 'the recipes are not listed'
paste "$SCHEDULE_NAME_BLOCK" '<namespace>=fixture-recipes' '<recipe>=deleted-report'
paste "$DELETE_SCHEDULE_BLOCK" && shows '^DELETE 1$' 'the schedule of a deleted recipe is not deleted'
[ "$(target_sql 'SELECT recipe_name FROM workflow_schedules')" = daily-report ] || fail 'another schedule was deleted'
pass 'the steps after a restore call the script, and delete only the schedule that is named'

# ── step 6 of the restore guide, on the restored database ──────────────────
# The server asks for the password over TCP, as it does for the GFS controllers.
"$REAL_DOCKER" exec "$TARGET" sh -c \
  'printf "local all all trust\nhost all all all scram-sha-256\n" >"$PGDATA/pg_hba.conf"'
[ "$(target_sql 'SELECT pg_reload_conf()')" = t ] || fail 'the server did not read its new rules'
secret_password() { # <secret>
  ruby -rjson -rbase64 -ruri -e '
    puts URI(Base64.decode64(JSON.parse(File.read(ARGV[0]))["secrets"][ARGV[1]]["data"]["connection-string"])).password
  ' "$GFS_MODEL" "$1"
}
gfs_login() { # <role> <secret>: log in with the password of the Secret, and say how the server checked it
  # shellcheck disable=SC2016
  secret_password "$2" | "$REAL_DOCKER" exec -i "$TARGET" sh -c 'IFS= read -r PGPASSWORD; export PGPASSWORD
    exec psql -XAtqw -h 127.0.0.1 -U "$1" -d profiles -c "SELECT current_user, system_user"' sh "$1" >"$TMP/login" 2>&1
}
both_refused() { # <error of the server> <what>
  local pair
  for pair in gfs_controller:gfs-controller-db gfs_controller_reader:gfs-controller-reader-db; do
    ! gfs_login "${pair%:*}" "${pair#*:}" || fail "$2: ${pair%:*} can log in"
    grep -q "$1" "$TMP/login" || { cp "$TMP/login" "$TMP/out"; fail "$2: ${pair%:*} was refused for another reason"; }
  done
}
both_log_in() { # <what>
  local pair role
  for pair in gfs_controller:gfs-controller-db gfs_controller_reader:gfs-controller-reader-db; do
    role="${pair%:*}"
    gfs_login "$role" "${pair#*:}" && [ "$(cat "$TMP/login")" = "$role|scram-sha-256:$role" ] ||
      { cp "$TMP/login" "$TMP/out"; fail "$1: $role cannot log in with the password of its Secret"; }
  done
}
no_password_in() { # <file>...
  local secret
  for secret in gfs-controller-db gfs-controller-reader-db; do
    [ -n "$(secret_password "$secret")" ] || fail "no password in $secret"
    ! secret_password "$secret" | grep -qF -f - -- "$@" || fail "the password of $secret appears in: $*"
  done
}
gfs_model 's["committed"].transform_values! { SecureRandom.hex(24) }'
secret_state rollout-running
for _ in $(seq 1 100); do
  gfs_login gfs_controller gfs-controller-db || break # the new rules are in force
  sleep 0.1
done
both_refused 'password authentication failed' 'after the restore'

# The statements wait for a lock while the process lists are read.
"$REAL_DOCKER" exec "$TARGET" psql -Xq -U fixture_admin -d profiles \
  -c 'BEGIN; LOCK TABLE pg_authid IN SHARE MODE; SELECT pg_sleep(60)' >"$TMP/holder.out" 2>&1 &
holder=$!
on_pg_authid() { # <true|false>: is a lock granted, or waited for?
  for _ in $(seq 1 100); do
    [ "$(target_sql "SELECT count(*) FROM pg_locks WHERE relation = 'pg_authid'::regclass
      AND mode IN ('ShareLock', 'RowExclusiveLock') AND granted = $1")" = 0 ] || return 0
    sleep 0.1
  done
  return 1
}
on_pg_authid true || { cp "$TMP/holder.out" "$TMP/out"; fail 'the lock was not taken'; }
: >"$TMP/out"
paste_gfs "$GFS_PASSWORD_BLOCK" &
pasted=$!
on_pg_authid false || fail 'the block with the passwords does not reach the server'
ps -axww -o command >"$TMP/processes-here"
"$REAL_DOCKER" exec "$TARGET" sh -c 'for p in /proc/[0-9]*; do tr "\0" " " <"$p/cmdline"; echo; done' \
  >"$TMP/processes-pod" 2>/dev/null || true # the next lines see whether the list has the command
grep -q "exec -i $TARGET sh -c psql -Xq" "$TMP/processes-here" && grep -q '^psql -Xq -v ON_ERROR_STOP=1' "$TMP/processes-pod" ||
  fail 'the process lists were read too early or too late'
target_sql "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE '%pg_sleep(60)' AND pid <> pg_backend_pid()" >/dev/null
wait "$holder" || true # its session was ended
wait "$pasted" || true # the line below judges it
[ "$(cat "$TMP/out")" = OK ] || fail 'the block with the passwords shows something else than OK'
no_password_in "$TMP/processes-here" "$TMP/processes-pod"
both_log_in 'after the block with the passwords'

secret_state ready
: >"$TMP/out"
paste_gfs "$GFS_NOLOGIN_BLOCK" || true # the line below judges it
[ "$(tail -n 1 "$TMP/out")" = OK ] || fail 'the login of the roles was not taken away'
both_refused 'is not permitted to log in' 'after NOLOGIN'
secret_state rollout-running
: >"$TMP/out"
paste_gfs "$GFS_PASSWORD_BLOCK" || true # the line below judges it
[ "$(cat "$TMP/out")" = OK ] || fail 'a role without a login did not get its password'
both_log_in 'after NOLOGIN and the block with the passwords'
paste_gfs "$GFS_NOLOGIN_BLOCK" || true # the lines below judge it
grep -q '^STOP: the Secrets say: rollout-running rollout-running' "$TMP/out" || fail 'the state of the Secrets is not shown'
both_log_in 'after a NOLOGIN block that stopped'

# The server logs a statement that fails, and these have the passwords in them.
target_sql 'ALTER ROLE gfs_controller_reader RENAME TO fixture_renamed' >/dev/null
: >"$TMP/out"
paste_gfs "$GFS_PASSWORD_BLOCK" || true # the line below judges it
grep -q '^STOP: see above' "$TMP/out" && grep -q 'role "gfs_controller_reader" does not exist' "$TMP/out" ||
  fail 'a role that is missing is not named'
target_sql 'ALTER ROLE fixture_renamed RENAME TO gfs_controller_reader' >/dev/null
"$REAL_DOCKER" logs "$TARGET" >"$TMP/server.log" 2>&1
grep -q 'role "gfs_controller_reader" does not exist' "$TMP/server.log" || fail 'the log of the server was not read'
no_password_in "$TMP/out" "$TMP/server.log"
pass 'step 6 of the restore guide gives both GFS roles the password of their Secret and shows it nowhere'

# ── the first blocks of the guide ──────────────────────────────────────────
mkdir "$TMP/guide-backup"
block="$(guide_block 'BACKUP=/path/outside/any/git/checkout')"
block="${block//\/path\/outside\/any\/git\/checkout/$TMP/guide-backup}"
tenant_block="$(guide_block '--namespace control-plane-<slug>')"
(
  cd "$ROOT"
  POD_NAMESPACE=control-plane DOCKER_LOG="$TMP/guide-backup.docker" "$BASH" -c "${block//<kube-context>/fixture-context}"
) >"$TMP/out" 2>&1 || fail 'the first block of the guide failed'
shows 'Verified: the backup' 'the first block of the guide did not verify its backup'
tenant_block="${tenant_block//<slug>/fixture}"
(
  cd "$ROOT"
  SRC="$TENANT_SRC" POD_NAMESPACE=control-plane-fixture BACKUP="$TMP/guide-tenant" DOCKER_LOG="$TMP/guide-tenant.docker" \
    "$BASH" -c "${tenant_block//<kube-context>/fixture-context}"
) >"$TMP/out" 2>&1 || fail 'the tenant block of the guide failed'
[ -s "$TMP/guide-tenant/manifest.txt" ] || fail 'the tenant block of the guide wrote no backup'

# Every block has a test above, so a new one needs one too.
unused="$(ruby -e '
  used = File.readlines(ARGV.shift, chomp: true)
  ARGV.each do |file|
    File.read(file).scan(/^( *)```bash\n(.*?)^\1```$/m).each_with_index do |(_, body), index|
      puts body.strip.lines.first(2).join unless used.include?("#{File.basename(file)} #{index}")
    end
  end
' "$TMP/used-blocks" "$GUIDE" "$AFTER_GUIDE")"
[ -z "$unused" ] || fail "no test runs these blocks of the restore guides: $unused"
pass 'every block of the restore guides is run by a test'

# ── one moment for the facts and the dump ──────────────────────────────────
# A writer commits after the snapshot was exported and before the facts are read:
# it holds the table of the first fact until the backup waits for it.
before="$("$REAL_DOCKER" exec "$SRC" psql -XAtq -U fixture_admin -d profiles -c 'SELECT count(*) FROM users')"
"$REAL_DOCKER" exec -i "$SRC" psql -Xq -v ON_ERROR_STOP=1 -U fixture_admin -d profiles -f - >"$TMP/writer.out" 2>&1 <<'SQL' &
SET statement_timeout = '60s';
BEGIN;
LOCK TABLE schema_migrations;
INSERT INTO users (email, password_hash) VALUES ('between@example.com', 'synthetic-between');
DO $$ BEGIN
  WHILE NOT EXISTS (SELECT 1 FROM pg_locks WHERE relation = 'schema_migrations'::regclass AND NOT granted) LOOP
    PERFORM pg_sleep(0.05);
  END LOOP;
END $$;
COMMIT;
SQL
writer=$!
for _ in $(seq 1 100); do
  [ "$("$REAL_DOCKER" exec "$SRC" psql -XAtq -U fixture_admin -d profiles -c \
    "SELECT count(*) FROM pg_locks WHERE relation = 'schema_migrations'::regclass AND mode = 'AccessExclusiveLock' AND granted")" = 0 ] || break
  sleep 0.1
done
backup "$TMP/one-moment" || fail 'a backup beside a writer failed'
wait "$writer" || { cp "$TMP/writer.out" "$TMP/out"; fail 'the writer did not commit during the backup'; }
in_dump="$("$REAL_DOCKER" exec -i "$SRC" pg_restore --data-only -t users -f - <"$TMP/one-moment/database.dump" | grep -c '@example.com')"
[ "$in_dump" = "$before" ] || fail "the dump has $in_dump users, and there were $before at its snapshot"
grep -qx "users_rows=$before" "$TMP/one-moment/manifest.txt" ||
  fail "the manifest describes another moment than the dump: $(grep users_rows "$TMP/one-moment/manifest.txt"), dump: $in_dump"
pass 'the manifest and the dump describe one moment'

# ── a backup that hangs or is stopped ──────────────────────────────────────
src_sql() { # SQL on the source
  "$REAL_DOCKER" exec "$SRC" psql -XAtq -v ON_ERROR_STOP=1 -U fixture_admin -d profiles -c "$1"
}
wait_until() { # <seconds> <command...>
  local deadline=$((SECONDS + $1))
  shift
  until "$@"; do
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 0.2
  done
}
has_rows() { [ "$(src_sql "$1")" != 0 ]; }
no_sessions() {
  [ "$(src_sql "SELECT count(*) FROM pg_stat_activity WHERE datname = 'profiles'
    AND backend_type = 'client backend' AND pid <> pg_backend_pid()
    AND application_name <> 'fixture-blocker'")" = 0 ]
}
process_gone() { ! kill -0 "$1" 2>/dev/null; }
# A lock that pg_dump has to wait for: the dump hangs with its sessions open.
hold_lock() {
  src_sql 'CREATE TABLE held_table (id int)'
  "$REAL_DOCKER" exec -d -e PGAPPNAME=fixture-blocker "$SRC" psql -U fixture_admin -d profiles \
    -c 'BEGIN; LOCK TABLE held_table; SELECT pg_sleep(300)'
  wait_until 20 has_rows "SELECT count(*) FROM pg_locks WHERE mode = 'AccessExclusiveLock'
    AND relation = 'held_table'::regclass" || fail 'the blocking lock was not taken'
}
release_lock() {
  src_sql "SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE application_name = 'fixture-blocker'" >/dev/null
  src_sql 'DROP TABLE held_table'
}
BACKUP_PID=''
start_backup() { # <output dir> <limit seconds> [hook]
  : >"$TMP/kubectl.pids"
  CONTROL_DB_BACKUP_LIMIT_SECONDS="$2" KUBECTL_HOOK="${3:-}" KUBECTL_PIDS="$TMP/kubectl.pids" \
    "$BASH" "$BACKUP" --context fixture-context --namespace fixture-namespace \
    --output-dir "$1" >"$TMP/out" 2>&1 &
  BACKUP_PID=$!
}
assert_stopped() { # <what> <output dir>: the backup ends and leaves nothing
  local status=0 pid
  if ! wait_until 25 process_gone "$BACKUP_PID"; then
    kill -KILL "$BACKUP_PID"
    fail "$1: the backup is still running"
  fi
  wait "$BACKUP_PID" || status=$?
  STOPPED_STATUS=$status
  [ "$status" != 0 ] || fail "$1: the backup reported success"
  assert_no_backup "$2" "$1"
  wait_until 10 no_sessions || fail "$1: a database session is still open"
  src_sql "SET lock_timeout = '2s'; ALTER TABLE users ADD COLUMN probe int; ALTER TABLE users DROP COLUMN probe" ||
    fail "$1: a migration is still blocked"
  while read -r pid; do
    wait_until 5 process_gone "$pid" || { kill -KILL "$pid"; fail "$1: a kubectl process was left running"; }
  done <"$TMP/kubectl.pids"
}

start_backup "$TMP/hung-dump" 4 hung-dump
assert_stopped 'a hung dump' "$TMP/hung-dump"
grep -q 'exit 143; a command there is stopped after 4s' "$TMP/out" || fail 'the pod did not stop the hung dump'
pass 'a hung dump ends at the limit and leaves no files and no session'

start_backup "$TMP/hung-kubectl" 3 hung-kubectl
assert_stopped 'a hung kubectl' "$TMP/hung-kubectl"
grep -q 'did not finish within 3s' "$TMP/out" || fail 'a hung kubectl is not reported as a timeout'
pass 'a kubectl that hangs is stopped and leaves no files and no session'

hold_lock
start_backup "$TMP/terminated" 1800 lingering-session
wait_until 20 has_rows "SELECT count(*) FROM pg_stat_activity
  WHERE wait_event_type = 'Lock' AND query LIKE 'LOCK TABLE%'
  AND application_name <> 'fixture-blocker'" || fail 'the dump never waited for the lock'
kill -TERM "$BACKUP_PID"
assert_stopped 'SIGTERM during the dump' "$TMP/terminated"
[ "$STOPPED_STATUS" = 143 ] || fail "SIGTERM during the dump: exit status $STOPPED_STATUS"
release_lock
pass 'SIGTERM during the dump stops the backup at once and leaves no files and no session'

# An impatient second Ctrl-C, sent while the cleanup ends the sessions.
hold_lock
start_backup "$TMP/signalled-twice" 1800 slow-session-end
wait_until 20 has_rows "SELECT count(*) FROM pg_stat_activity
  WHERE wait_event_type = 'Lock' AND query LIKE 'LOCK TABLE%'
  AND application_name <> 'fixture-blocker'" || fail 'the dump never waited for the lock'
kill -TERM "$BACKUP_PID"
wait_until 20 test -e "$TMP/kubectl.pids.ending" || fail 'the cleanup never ended the sessions'
for signal in TERM INT HUP USR1; do kill "-$signal" "$BACKUP_PID"; done
wait_until 25 process_gone "$BACKUP_PID" || fail 'two signals: the backup is still running'
[ -e "$TMP/kubectl.pids.ended" ] || fail 'a second signal cut the cleanup short'
assert_stopped 'two signals' "$TMP/signalled-twice"
[ "$STOPPED_STATUS" = 143 ] || fail "two signals: exit status $STOPPED_STATUS"
! grep -q 'WARNING' "$TMP/out" || fail 'a second signal made the cleanup report a failure'
release_lock
pass 'a second signal does not cut the cleanup short'

# No cleanup can run here: the pod and the server have to end the sessions.
hold_lock
start_backup "$TMP/killed" 4
wait_until 20 has_rows "SELECT count(*) FROM pg_stat_activity
  WHERE wait_event_type = 'Lock' AND query LIKE 'LOCK TABLE%'
  AND application_name <> 'fixture-blocker'" || fail 'the dump never waited for the lock'
kill -KILL "$BACKUP_PID"
wait "$BACKUP_PID" 2>/dev/null || true # killed on purpose
wait_until 20 no_sessions || fail 'a killed backup left a database session open past the limit'
release_lock
pass 'the sessions of a killed backup end at the limit'

# A loop that reads its targets from stdin, as over a list of tenants.
printf 'first\nsecond\nthird\n' >"$TMP/targets"
while read -r target; do
  backup "$TMP/loop-$target" || fail "backup of $target failed"
done <"$TMP/targets"
for target in first second third; do
  [ -f "$TMP/loop-$target/manifest.txt" ] || fail "the loop stopped before $target: the backup read its input"
done
pass 'a backup leaves the standard input of its caller alone'

# A tenant: its own namespace, container name, superuser and database.
SRC="$TENANT_SRC" POD_NAMESPACE=control-plane-fixture POD_CONTAINER=control-postgres DOCKER_LOG="$TMP/backup-docker.log" \
  "$BASH" "$BACKUP" --context fixture-context --namespace control-plane-fixture \
  --output-dir "$TMP/tenant" >"$TMP/out" 2>&1 || fail 'backup of a tenant failed'
grep -qx database=tenant_profiles "$TMP/tenant/manifest.txt" || fail 'the tenant manifest names another database'
grep -qx superuser=postgres "$TMP/tenant/manifest.txt" || fail 'the tenant manifest names another superuser'

# ── verification ───────────────────────────────────────────────────────────
case_dir() { # <name>: a private copy of the good backup
  cp -Rp "$GOOD" "$TMP/$1"
}
set_manifest() { # <dir> <key> <value>
  sed "s|^$2=.*|$2=$3|" "$1/manifest.txt" >"$1/manifest.new"
  cat "$1/manifest.new" >"$1/manifest.txt"
  rm "$1/manifest.new"
}
digest() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum <"$1"; else shasum -a 256 <"$1"; fi | cut -d' ' -f1
}
verify() { # <case name>
  DOCKER_LOG="$TMP/$1.docker" "$BASH" "$VERIFY" --backup-dir "$TMP/$1" >"$TMP/$1.out" 2>&1
}
assert_removed() { # <case name>
  local log="$TMP/$1.docker" name volume
  name="$(sed -n 's/^run .*--name \([^ ]*\).*/\1/p' "$log")"
  [ -n "$name" ] || fail "$1: no container was started"
  ! "$REAL_DOCKER" inspect "$name" >/dev/null 2>&1 || fail "$1: container $name was left behind"
  volume="$(cat "$log.volumes")"
  [ -n "$volume" ] || fail "$1: the container volume was not recorded"
  ! "$REAL_DOCKER" volume inspect "$volume" >/dev/null 2>&1 || fail "$1: volume $volume was left behind"
}

cat >"$TMP/inspect.sql" <<'SQL'
SELECT 'roles=' || string_agg(rolname, ',' ORDER BY rolname) FROM pg_roles
  WHERE rolname LIKE '%runtime' OR rolname LIKE 'gfs_controller%';
SELECT 'table=' || has_table_privilege('control_api_runtime', 'users', 'INSERT')
  || has_sequence_privilege('control_api_runtime', 'users_id_seq', 'USAGE')
  || has_table_privilege('trace_maintenance_runtime', 'schema_migrations', 'DELETE')
  || has_table_privilege('workflow_recipes_runtime', 'users', 'SELECT')
  || has_column_privilege('gfs_controller', 'control_admin_users', 'status', 'SELECT')
  || has_column_privilege('gfs_controller_reader', 'control_admin_users', 'id', 'SELECT');
SELECT 'connect=' || has_database_privilege('control_api_runtime', 'profiles', 'CONNECT')
  || has_database_privilege('trace_maintenance_runtime', 'profiles', 'CONNECT');
SELECT 'database_setting=' || current_setting('statement_timeout');
SELECT 'role_setting=' || array_to_string(setconfig, ',') FROM pg_db_role_setting
  WHERE setrole = 'control_api_runtime'::regrole AND setdatabase <> 0;
SQL

case_dir success
for name in count truncated truncated-resealed no-roles empty-roles bad-roles version interrupted newer-tools newer-dump; do
  case_dir "$name"
done
set_manifest "$TMP/count" users_rows 4
head -c 2000 "$GOOD/database.dump" >"$TMP/truncated/database.dump"
# Truncated inside the table data, with a matching checksum: only the restore can tell.
size="$(wc -c <"$GOOD/database.dump")"
head -c "$((size - 200))" "$GOOD/database.dump" >"$TMP/truncated-resealed/database.dump"
set_manifest "$TMP/truncated-resealed" dump_sha256 "$(digest "$TMP/truncated-resealed/database.dump")"
rm "$TMP/no-roles/roles.sql"
printf -- '-- no roles\n' >"$TMP/empty-roles/roles.sql"
set_manifest "$TMP/empty-roles" roles_sha256 "$(digest "$TMP/empty-roles/roles.sql")"
printf 'CREATE ROLE control_api_runtime;\n' >>"$TMP/bad-roles/roles.sql"
set_manifest "$TMP/bad-roles" roles_sha256 "$(digest "$TMP/bad-roles/roles.sql")"
set_manifest "$TMP/version" server_version 15.8
# From a newer minor release than the local image: a command in the roles file that
# its psql does not know, and a dump that its pg_restore cannot read.
printf '\\fixture_command_of_a_newer_release\n' >>"$TMP/newer-tools/roles.sql"
set_manifest "$TMP/newer-tools" roles_sha256 "$(digest "$TMP/newer-tools/roles.sql")"
set_manifest "$TMP/newer-tools" server_version 16.999
cp "$TMP/truncated-resealed/database.dump" "$TMP/newer-dump/database.dump"
set_manifest "$TMP/newer-dump" dump_sha256 "$(digest "$TMP/newer-dump/database.dump")"
set_manifest "$TMP/newer-dump" server_version 16.999

# Containers start in parallel.
names='success tenant count truncated truncated-resealed no-roles empty-roles bad-roles version interrupted newer-tools newer-dump'
for name in $names; do
  (
    status=0
    case "$name" in
      success) INSPECT_SQL="$TMP/inspect.sql" verify "$name" || status=$? ;;
      tenant)
        # The same for verification: the next line must still be there after it.
        {
          verify "$name" || status=$?
          read -r next || next=''
        } <<<'next-target'
        [ "$next" = next-target ] || status=stdin-consumed
        ;;
      interrupted) INTERRUPT_RESTORE=1 verify "$name" || status=$? ;;
      *) verify "$name" || status=$? ;;
    esac
    echo "$status" >"$TMP/$name.status"
  ) &
done
wait
for name in $names; do
  cp "$TMP/$name.out" "$TMP/out"
  assert_no_secrets "$TMP/out"
  if [ "$name" = success ] || [ "$name" = tenant ]; then
    [ "$(cat "$TMP/$name.status")" = 0 ] || fail "$name: verification of a good backup failed"
  else
    [ "$(cat "$TMP/$name.status")" != 0 ] || fail "$name: verification reported success"
  fi
done
says() { # <case> <text>
  grep -qF -- "$2" "$TMP/$1.out" || { cp "$TMP/$1.out" "$TMP/out"; fail "$1: output lacks: $2"; }
}

says success 'Verified'
for line in \
  roles=control_api_runtime,gfs_controller,gfs_controller_reader,trace_maintenance_runtime,workflow_recipes_runtime \
  table=truetruetruetruetruetrue connect=truefalse database_setting=41s role_setting=lock_timeout=7s; do
  grep -qx "$line" "$TMP/success.docker.inspect" ||
    {
      [ ! -f "$TMP/success.docker.inspect" ] || cp "$TMP/success.docker.inspect" "$TMP/out"
      fail "restored database lacks $line"
    }
done
pass 'the restored database has every serving role, its grants and database-level settings'

run_line="$(grep '^run ' "$TMP/success.docker")"
[[ "$run_line" == *'--network none'* && "$run_line" != *' -p '* && "$run_line" != *--publish* ]] ||
  fail "the throwaway container is reachable: $run_line"
says count 'users_rows differs: manifest 4, restored 3'
says truncated 'database.dump does not match the manifest'
says truncated-resealed 'restore of the database failed'
says no-roles 'roles.sql is missing'
says empty-roles 'restore of the database failed'
says bad-roles 'role "control_api_runtime" already exists'
says version 'major version 15'
says newer-tools 'invalid command'
for name in newer-tools newer-dump; do
  says "$name" 'the backup is from Postgres 16.999'
  says "$name" 'docker pull postgres:16-alpine'
done
for name in truncated-resealed empty-roles bad-roles; do
  cp "$TMP/$name.out" "$TMP/out"
  ! grep -q 'docker pull' "$TMP/out" || fail "$name: an older image is blamed although it is not older"
done
! grep -q '^pull' "$TMP"/*.docker || fail 'the verification pulled an image'
pass 'a local image that is older than the backup is named when the restore fails'
pass 'a truncated dump fails verification'
pass 'a count mismatch fails and names the table'
pass 'a backup without the roles file fails verification'

for name in truncated no-roles; do
  ! grep -q '^run ' "$TMP/$name.docker" 2>/dev/null || fail "$name: a container was started"
done
says tenant 'Verified'
pass 'a tenant deployment is backed up and verified'
for name in success tenant count truncated-resealed empty-roles bad-roles version interrupted newer-tools newer-dump; do
  assert_removed "$name"
done
[ "$(cat "$TMP/interrupted.status")" = 143 ] || fail 'the interrupted run did not report the signal'
[ -z "$(find "$TMP/truncated-resealed" -name restore-error.log ! -perm 600)" ] || fail 'the restore log is not mode 600'
[ -s "$TMP/truncated-resealed/restore-error.log" ] || fail 'the restore error was not kept'
pass 'the container is removed after success, after failure and on interruption'

printf 'All control database backup tests passed.\n'
