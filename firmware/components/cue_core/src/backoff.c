#include "cue/backoff.h"

bool cue_backoff_due(const cue_backoff_t *b, uint32_t now, uint32_t interval)
{
    return !b->waiting || (uint32_t)(now - b->failed_at) >= interval;
}

void cue_backoff_result(cue_backoff_t *b, bool ok, uint32_t now)
{
    b->waiting = !ok;
    b->failed_at = now;
}
