#!/usr/bin/env bash
# Builds the firmware for one board with an ESP-IDF environment already
# exported (". $IDF_PATH/export.sh").
#   firmware/tools/build.sh waveshare_s3_eth|devkit_w5500 [build-root]
# Output: <build-root>/<board>/ with cue_dmx.bin, bootloader, partition table,
# flash_args and cue_dmx-<board>-merged.bin (flash at offset 0x0).
set -euo pipefail
board="${1:?usage: build.sh <board> [build-root]}"
fw="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
defaults="$fw/boards/$board.defaults"
[[ -f "$defaults" ]] || { echo "unknown board '$board' (see $fw/boards)" >&2; exit 2; }
root="${2:-$fw/build}"
out="$root/$board"
mkdir -p "$out"
idf.py -C "$fw" -B "$out" \
    -D SDKCONFIG="$out/sdkconfig" \
    -D SDKCONFIG_DEFAULTS="$fw/sdkconfig.defaults;$defaults" \
    build
idf.py -C "$fw" -B "$out" -D SDKCONFIG="$out/sdkconfig" \
    -D SDKCONFIG_DEFAULTS="$fw/sdkconfig.defaults;$defaults" \
    merge-bin -o "cue_dmx-$board-merged.bin"
ls -l "$out"/cue_dmx.bin "$out"/bootloader/bootloader.bin "$out"/partition_table/partition-table.bin \
    "$out/cue_dmx-$board-merged.bin"
