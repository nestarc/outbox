#!/bin/sh
# Use fresh, loopback-only servers. Never read a developer's DATABASE_URL.
set -eu
cd "$(dirname "$0")/../../.."
unset O01_SCHEMA

if [ "$#" -eq 0 ]; then
  suite=verification/o01/postgres/replay.integration.mjs
elif [ "$#" -eq 1 ] && [ "$1" = "--paths" ]; then
  suite=verification/o01/paths/postgres.integration.mjs
elif [ "$#" -eq 1 ] && [ "$1" = "--rounds" ]; then
  suite=verification/o01/rounds/postgres.integration.mjs
elif [ "$#" -eq 1 ] && [ "$1" = "--crash" ]; then
  suite=verification/o01/crash/postgres.integration.mjs
elif [ "$#" -eq 1 ] && [ "$1" = "--retention" ]; then
  suite=verification/o01/retention/postgres.integration.mjs
elif [ "$#" -eq 1 ] && [ "$1" = "--workflow" ]; then
  suite=verification/o01/workflow/postgres.integration.mjs
elif [ "$#" -eq 1 ] && [ "$1" = "--progress" ]; then
  suite=verification/o01/progress/postgres.integration.mjs
elif [ "$#" -eq 1 ] && [ "$1" = "--frozen" ]; then
  suite=frozen
  if [ -n "${O01_TRACE_FILE:-}${O01_FULL_TRACE_FILE:-}${O01_RESULTS_FILE:-}" ]; then
    echo 'Use O01_OUTPUT_DIR for --frozen instead of single-suite output files' >&2
    exit 2
  fi
else
  echo 'Usage: sh verification/o01/postgres/run.sh [--frozen|--paths|--rounds|--crash|--retention|--workflow|--progress]' >&2
  exit 2
fi

sender=
receiver=
cleanup() {
  if [ -n "$receiver" ]; then
    docker rm -f "$sender" "$receiver" >/dev/null
  elif [ -n "$sender" ]; then
    docker rm -f "$sender" >/dev/null
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

POSTGRES_PASSWORD=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')
export POSTGRES_PASSWORD
start_postgres() {
  docker run --rm --detach --publish 127.0.0.1::5432 \
    --tmpfs /var/lib/postgresql/data --env POSTGRES_PASSWORD \
    --env POSTGRES_USER=o01 --env POSTGRES_DB="o01_$1" postgres:16-alpine
}
sender=$(start_postgres sender)
receiver=$(start_postgres receiver)
for container in "$sender" "$receiver"; do
  tries=0
  until docker exec "$container" pg_isready -h 127.0.0.1 -U o01 -d postgres >/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -ge 45 ]; then
      echo 'PostgreSQL did not become ready' >&2
      exit 1
    fi
    sleep 1
  done
  docker inspect --format '{{.Id}} {{.Image}}' "$container"
done
sender_address=$(docker port "$sender" 5432/tcp)
receiver_address=$(docker port "$receiver" 5432/tcp)
export O01_SENDER_PORT="${sender_address#127.0.0.1:}"
export O01_RECEIVER_PORT="${receiver_address#127.0.0.1:}"
if [ "$suite" = frozen ]; then
  for stage in paths rounds crash; do
    export O01_SCHEMA="o01_$stage"
    if [ -n "${O01_OUTPUT_DIR:-}" ]; then
      dest="$O01_OUTPUT_DIR/$stage"
      mkdir "$dest"
      export O01_TRACE_FILE="$dest/observed.jsonl"
      export O01_FULL_TRACE_FILE="$dest/full.jsonl"
      export O01_RESULTS_FILE="$dest/results.json"
    fi
    node --test "verification/o01/$stage/postgres.integration.mjs"
  done
else
  node --test "$suite"
fi
