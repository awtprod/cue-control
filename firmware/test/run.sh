#!/usr/bin/env bash
# Builds and runs the host unit tests for the portable protocol core.
# Usage: firmware/test/run.sh [build-dir]
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
build="${1:-$here/../build/host-tests}"
cmake -S "$here" -B "$build" -DCMAKE_BUILD_TYPE=Debug
cmake --build "$build" --parallel
ctest --test-dir "$build" --output-on-failure
