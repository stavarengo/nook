#!/bin/sh
# Starts the server image on one platform and waits until /healthz answers 200 with {"status":"ok"} and Docker reports the container healthy.
# Usage: smoke-image.sh <image> <platform>, for example smoke-image.sh nook:smoke linux/arm64
set -eu

image=$1
platform=$2
body=$(mktemp)

container=$(docker run -d --platform "$platform" -p 127.0.0.1::8080 \
    -e NOOK_PUBLIC_URL=https://nook.example.test \
    -e 'NOOK_APP_URL_TEMPLATE=https://{app}-nook.example.test' \
    -e NOOK_OWNER_LOGIN=smoke \
    -e "NOOK_OWNER_PASSWORD=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')" \
    "$image")
trap 'docker rm -fv "$container" >/dev/null; rm -f "$body"' EXIT
port=$(docker port "$container" 8080/tcp | head -n 1 | sed 's/.*://')

# Under emulation the server can take a while to start.
for _ in $(seq 240); do
    status=$(curl -sS --max-time 5 -o "$body" -w '%{http_code}' "http://127.0.0.1:$port/healthz" 2>/dev/null || true)
    health=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container")
    if [ "$status" = 200 ] && [ "$(cat "$body")" = '{"status":"ok"}' ] && [ "$health" = healthy ]; then
        arch=$(docker exec "$container" uname -m)
        case "$platform/$arch" in
            linux/amd64/x86_64 | linux/arm64/aarch64) ;;
            *) echo "Expected $platform, but the container runs on $arch." >&2; exit 1 ;;
        esac
        echo "$image on $platform answers /healthz with $(cat "$body") and is healthy."
        exit 0
    fi
    [ "$(docker inspect -f '{{.State.Running}}' "$container")" = true ] || break
    sleep 1
done
docker logs "$container" >&2
echo "$image on $platform never answered /healthz with 200 and {\"status\":\"ok\"} while healthy. Last answer: ${status:-none}, health: ${health:-none}." >&2
exit 1
