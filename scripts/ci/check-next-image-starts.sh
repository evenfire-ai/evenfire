#!/usr/bin/env bash
# Starts a Next.js runtime image the way the cluster runs it and checks that it
# serves. The image runs with its own ENTRYPOINT and CMD, as uid and gid 10001,
# with every capability dropped and no privilege escalation (the securityContext
# in deploy/base). It passes when / answers 2xx or 3xx before the timeout and
# npm is not in the image. It fails when the container exits, when / never
# answers, or when npm is present (the runtime stage removes it). Once / has
# answered, three more requests must each answer within 1 s, the probes'
# timeoutSeconds.
#
# It runs without the pods' environment and secrets, so it shows the image
# starts and serves /, not that it starts with the cluster's configuration.
#
# Usage: scripts/ci/check-next-image-starts.sh <image> [timeout-seconds]
# The port is the one TCP port the image EXPOSEs (the pod's containerPort),
# published on a free loopback port of the host.
set -euo pipefail

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: $0 <image> [timeout-seconds]" >&2
  exit 2
fi
image=$1
timeout_s=${2:-90}
name="next-image-start-check-$$"

exposed=$(docker image inspect --format '{{range $p, $_ := .Config.ExposedPorts}}{{$p}} {{end}}' "$image")
read -r -a ports <<<"$exposed"
if [ "${#ports[@]}" -ne 1 ] || [ "${ports[0]%/tcp}" = "${ports[0]}" ]; then
  echo "check-next-image-starts: $image must EXPOSE exactly one TCP port, found: ${exposed:-none}" >&2
  exit 1
fi
port=${ports[0]%/tcp}

cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run --detach --name "$name" \
  --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges \
  --publish "127.0.0.1::${port}" "$image" >/dev/null
# Empty when the container has already exited; the loop below reports that.
host=$(docker port "$name" "${port}/tcp" 2>/dev/null | head -n 1 || true)

status=''
for _ in $(seq 1 "$timeout_s"); do
  if [ "$(docker inspect --format '{{.State.Running}}' "$name")" != true ]; then
    docker logs "$name" >&2 || true
    echo "check-next-image-starts: $image exited before serving /" >&2
    exit 1
  fi
  status=$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 5 \
    "http://${host}/" || true)
  case "$status" in
    2?? | 3??) break ;;
  esac
  sleep 1
done

case "$status" in
  2?? | 3??) ;;
  *)
    docker logs "$name" >&2 || true
    echo "check-next-image-starts: $image did not answer / with 2xx or 3xx within ${timeout_s}s (last status: ${status:-none})" >&2
    exit 1
    ;;
esac

# The readiness and liveness probes in deploy/base give each request 1 s.
for _ in 1 2 3; do
  probe=$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 1 \
    "http://${host}/" || true)
  case "$probe" in
    2?? | 3??) ;;
    *)
      docker logs "$name" >&2 || true
      echo "check-next-image-starts: $image did not answer / within 1 s once up, as the probes require (status: ${probe:-none})" >&2
      exit 1
      ;;
  esac
done

if docker exec "$name" sh -c 'command -v npm || command -v npx' >/dev/null 2>&1; then
  echo "check-next-image-starts: $image still has npm or npx" >&2
  exit 1
fi

echo "check-next-image-starts: $image served / with HTTP $status, as uid 10001, without npm"
