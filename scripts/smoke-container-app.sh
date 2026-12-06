#!/usr/bin/env bash
set -euo pipefail

name=$1
variant=$2
: "${IMAGE_REF:?candidate image is required}" "${EXPECTED_RELEASE_ID:?candidate release identity is required}"
cleanup() {
  docker logs "$name" 2>/dev/null || true
  docker rm --force "$name" 2>/dev/null || true
}
trap cleanup EXIT

docker run --detach --name "$name" --platform linux/amd64 \
  --env VARIN_UI_PASSWORD=varin-ci-smoke-only \
  --publish 127.0.0.1:3000:3000 "$IMAGE_REF"

health=http://127.0.0.1:3000/health
for attempt in $(seq 1 60); do
  if curl --fail --silent --show-error "$health" >/dev/null; then break; fi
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

# Commit qualification checks version and source; tagged release checks source.
curl --fail --silent --show-error "$health" | node -e '
  const fs = require("node:fs");
  const health = JSON.parse(fs.readFileSync(0, "utf8"));
  if (health.releaseId !== process.env.EXPECTED_RELEASE_ID
    || (Object.hasOwn(process.env, "EXPECTED_VERSION") && health.varinVersion !== process.env.EXPECTED_VERSION)) {
    throw new Error(JSON.stringify(health));
  }
'
docker exec "$name" node verify-kernel.mjs packages/web
docker exec "$name" node verify-services.mjs
node scripts/smoke-container-stop.mjs "$name" "$variant"
