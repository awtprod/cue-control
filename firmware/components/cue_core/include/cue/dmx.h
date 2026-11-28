/*
 * Common DMX512 constants shared by the portable protocol code.
 *
 * Everything under components/cue_core is plain C11 with no ESP-IDF includes so
 * that it compiles and is unit tested on the host (see firmware/test).
 */
#pragma once

#define CUE_DMX_SLOTS 512u           /* slots per universe, not counting the start code */
#define CUE_DMX_NULL_START_CODE 0x00u /* the only start code this dongle outputs */
