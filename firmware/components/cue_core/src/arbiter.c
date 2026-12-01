#include "cue/arbiter.h"

#include <string.h>

#include "cue/artnet.h"
#include "cue/sacn.h"

/* 64-bit milliseconds do not wrap (5.8e8 years). A timestamp in the future
 * (clock misuse) counts as stale rather than fresh. */
static bool fresh(uint64_t last_ms, uint64_t now_ms)
{
    return now_ms >= last_ms && now_ms - last_ms < CUE_SOURCE_TIMEOUT_MS;
}

static void store(uint8_t dst[CUE_DMX_SLOTS], const uint8_t *slots, size_t n)
{
    if (n > CUE_DMX_SLOTS) {
        n = CUE_DMX_SLOTS;
    }
    if (n > 0 && slots != NULL) {
        memcpy(dst, slots, n);
    } else {
        n = 0;
    }
    memset(dst + n, 0, CUE_DMX_SLOTS - n);
}

bool cue_src_equal(const cue_src_id_t *x, const cue_src_id_t *y)
{
    return x->kind == y->kind && memcmp(x->id, y->id, sizeof(x->id)) == 0;
}

void cue_arb_init(cue_arbiter_t *a)
{
    memset(a, 0, sizeof(*a));
}

void cue_arb_usb_frame(cue_arbiter_t *a, const uint8_t *slots, size_t n, uint64_t now_ms)
{
    store(a->usb, slots, n);
    a->usb_seen = true;
    a->usb_last_ms = now_ms;
    a->any_data = true;
    /* USB always owns the output while it sends. */
    memcpy(a->out, a->usb, CUE_DMX_SLOTS);
}

static bool net_holder_fresh(const cue_arbiter_t *a, uint64_t now_ms)
{
    return a->net_held && fresh(a->net_last_ms, now_ms);
}

static bool seq_is_newer(cue_src_kind_t kind, uint8_t last, uint8_t seq)
{
    return kind == CUE_SRC_ARTNET ? artnet_sequence_is_newer(last, seq) : sacn_sequence_is_newer(last, seq);
}

bool cue_arb_net_frame(cue_arbiter_t *a, const cue_src_id_t *src, const uint8_t *slots, size_t n, int seq,
                       uint64_t now_ms)
{
    if (src == NULL || src->kind == CUE_SRC_NONE || src->kind == CUE_SRC_USB) {
        return false;
    }
    if (src->kind == CUE_SRC_ARTNET && seq == 0) {
        seq = -1; /* ArtDmx Sequence 0: the sender does not sequence */
    }
    bool holder = a->net_held && cue_src_equal(&a->net_id, src);
    if (holder && fresh(a->net_last_ms, now_ms)) {
        if (seq >= 0 && a->net_seq_valid && !seq_is_newer(src->kind, a->net_seq, (uint8_t)seq)) {
            return false;
        }
    } else if (!holder && net_holder_fresh(a, now_ms)) {
        return false; /* another source holds the slot */
    }
    /* Accept: the holder continues, or a source takes over a free/stale slot.
     * A stale holder coming back also starts a fresh sequence. */
    if (!holder || !fresh(a->net_last_ms, now_ms)) {
        a->net_id = *src;
        a->net_held = true;
        a->net_seq_valid = false;
    }
    /* An unsequenced frame leaves no history to compare the next one with. */
    a->net_seq_valid = seq >= 0;
    if (seq >= 0) {
        a->net_seq = (uint8_t)seq;
    }
    a->net_last_ms = now_ms;
    store(a->net, slots, n);
    a->any_data = true;
    if (!(a->usb_seen && fresh(a->usb_last_ms, now_ms))) {
        /* This frame is what goes out now; it is also the look to hold if
         * every source stops, however rarely the output is resolved. */
        memcpy(a->out, a->net, CUE_DMX_SLOTS);
    }
    return true;
}

bool cue_arb_net_terminate(cue_arbiter_t *a, const cue_src_id_t *src, uint64_t now_ms)
{
    (void)now_ms;
    if (src == NULL || !a->net_held || !cue_src_equal(&a->net_id, src)) {
        return false;
    }
    a->net_held = false;
    a->net_seq_valid = false;
    return true;
}

cue_owner_t cue_arb_owner(const cue_arbiter_t *a, uint64_t now_ms)
{
    if (a->usb_seen && fresh(a->usb_last_ms, now_ms)) {
        return CUE_OWNER_USB;
    }
    if (net_holder_fresh(a, now_ms)) {
        return CUE_OWNER_NETWORK;
    }
    return a->any_data ? CUE_OWNER_HOLD : CUE_OWNER_NONE;
}

cue_src_kind_t cue_arb_net_kind(const cue_arbiter_t *a, uint64_t now_ms)
{
    return net_holder_fresh(a, now_ms) ? a->net_id.kind : CUE_SRC_NONE;
}

cue_owner_t cue_arb_resolve(cue_arbiter_t *a, uint64_t now_ms, uint8_t out[CUE_DMX_SLOTS])
{
    cue_owner_t owner = cue_arb_owner(a, now_ms);
    if (owner == CUE_OWNER_USB) {
        memcpy(a->out, a->usb, CUE_DMX_SLOTS);
    } else if (owner == CUE_OWNER_NETWORK) {
        memcpy(a->out, a->net, CUE_DMX_SLOTS);
    }
    /* CUE_OWNER_HOLD / CUE_OWNER_NONE: a->out keeps the last look that an
     * owner sent (zeros initially). */
    memcpy(out, a->out, CUE_DMX_SLOTS);
    return owner;
}
