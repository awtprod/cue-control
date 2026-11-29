/*
 * Retry timer for one resource that failed to open (e.g. a UDP socket).
 *
 * The caller keeps polling its other work and asks cue_backoff_due() before
 * each retry, instead of sleeping. Times are from any free-running unsigned
 * 32-bit counter (milliseconds or RTOS ticks); wrap-around is handled as long
 * as the caller asks at least once per 2^32 counts.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    bool waiting; /* the last attempt failed */
    uint32_t failed_at;
} cue_backoff_t;

/* True if an attempt may be made now: nothing has failed yet, or at least
 * `interval` counts have passed since the last failure. */
bool cue_backoff_due(const cue_backoff_t *b, uint32_t now, uint32_t interval);

/* Records the result of the attempt made at `now`. */
void cue_backoff_result(cue_backoff_t *b, bool ok, uint32_t now);

#ifdef __cplusplus
}
#endif
