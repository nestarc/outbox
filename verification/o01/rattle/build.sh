#!/bin/sh
# RATTLE_ROOT is the prepared Rattle workspace containing bootstrap.sh.
set -eu
crate=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
root=${RATTLE_ROOT:?Set RATTLE_ROOT to the bootstrapped rattle directory}
if [ ! -f "$root/bootstrap.sh" ] || [ ! -f "$root/bazel/rules.bzl" ]; then
  echo "Invalid Rattle workspace: $root" >&2
  exit 2
fi
CDPATH= cd "$root"

blocked=0
problem() {
  printf '%s\n' "$1" >&2
  blocked=1
}

host=$(uname -sm)
if [ "$host" != "Linux x86_64" ]; then
  problem "Rattle requires Linux x86_64 with AVX2. Found $host."
elif ! grep -qw avx2 /proc/cpuinfo; then
  problem 'AVX2 is missing from /proc/cpuinfo.'
else
  echo 'Linux x86_64 with AVX2'
fi

# Report the upstream build budget. Actual usage depends on the Bazel
# cache and concurrency. The larger compiler bootstrap is a separate task.
if [ -r /proc/meminfo ]; then
  memory=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
  for file in /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes; do
    if [ -r "$file" ]; then
      limit=$(cat "$file")
      if [ "$limit" != max ] && [ "$((limit / 1024))" -lt "$memory" ]; then
        memory=$((limit / 1024))
      fi
    fi
  done
  echo "Memory limit $memory KiB (upstream recommends 16 GiB)"
  if [ "$memory" -lt 16777216 ]; then
    echo 'Warning: below the recommended memory budget.' >&2
  fi
fi
space=$(df -Pk . | awk 'END {print $4}')
echo "Workspace free space $space KiB (upstream estimates 10 GB)"
if [ "$space" -lt 9765625 ]; then
  echo 'Warning: below the estimated disk budget.' >&2
fi
command -v gcc >/dev/null || problem 'Missing gcc.'
command -v bazel >/dev/null || problem 'Missing bazel (install Bazelisk as bazel).'
if [ ! -f build/rattle ] || [ ! -x build/rattle ]; then
  problem "Missing executable compiler: $PWD/build/rattle"
fi
if [ "$blocked" -ne 0 ]; then
  echo 'Preflight failed. Bazel was not started.' >&2
  exit 2
fi

scratch=$(mktemp -d "$PWD/o01_XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 1' HUP INT TERM
cp -R "$crate/BUILD.bazel" "$crate/src" "$crate/specs" "$crate/proofs" "$scratch/"
package=${scratch##*/}
sha256sum build/rattle "$scratch/BUILD.bazel" "$scratch/src/lib.rt" \
  "$scratch/specs/Lib.antt" "$scratch/proofs/Lib.antt"

# In bazel/checked.bzl, "off" disables reuse of shipped proof results.
# The ordinary library target checks the contracts, theorem and typing.
bazel build --define=checked=off "//$package:o01"
sha256sum "bazel-bin/$package/o01.typing" "bazel-bin/$package/o01.tests.theorem"
