#!/usr/bin/env bash
# Builds and runs the host unit tests for the portable protocol core.
# Needs CMake >= 3.16 (with ctest) and a C compiler (gcc or clang).
# Usage: firmware/test/run.sh [build-dir]
set -euo pipefail
for tool in cmake ctest; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        echo "run.sh: '$tool' not found; install CMake >= 3.16 (e.g. 'apt install cmake' or 'brew install cmake')" >&2
        exit 127
    fi
done
if ! command -v "${CC:-cc}" >/dev/null 2>&1 && ! command -v gcc >/dev/null 2>&1 && ! command -v clang >/dev/null 2>&1; then
    echo "run.sh: no C compiler found (cc, gcc or clang); install one, e.g. 'apt install build-essential'" >&2
    exit 127
fi
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
build="${1:-$here/../build/host-tests}"
cmake -S "$here" -B "$build" -DCMAKE_BUILD_TYPE=Debug
cmake --build "$build" --parallel
ctest --test-dir "$build" --output-on-failure
