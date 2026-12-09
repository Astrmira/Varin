#!/usr/bin/env bash
set -euo pipefail

name=$1
platform=${2:-linux/amd64}
: "${IMAGE_REF:?candidate image is required}" "${EXPECTED_RELEASE_ID:?candidate release identity is required}"
cleanup() {
  docker logs "$name" 2>/dev/null || true
  docker rm --force "$name" 2>/dev/null || true
}
trap cleanup EXIT

docker run --detach --name "$name" --platform "$platform" \
  --env VARIN_UI_PASSWORD=varin-ci-smoke-only \
  --publish 127.0.0.1::3000 "$IMAGE_REF"

health="http://$(docker port "$name" 3000/tcp)/health"
for attempt in $(seq 1 60); do
  if curl --fail --silent --max-time 3 "$health" | node -e '
    try {
      const body = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const ready = body.role === "resources" ? body.control === "ready" : body.status === "ok" && body.kernel?.ready === true;
      process.exitCode = Number(!ready || body.releaseId !== process.env.EXPECTED_RELEASE_ID ||
        (Object.hasOwn(process.env, "EXPECTED_VERSION") && body.varinVersion !== process.env.EXPECTED_VERSION));
    } catch { process.exitCode = 1; }
  '; then
    echo 'Varin container is ready.'
    exit 0
  fi
  if ! docker inspect --format '{{.State.Running}}' "$name" | grep -qx true; then
    echo 'Varin container exited before readiness.' >&2
    exit 1
  fi
  if [ "$attempt" -eq 60 ]; then
    echo 'Varin /health did not become ready.' >&2
    exit 1
  fi
  sleep 2
done
