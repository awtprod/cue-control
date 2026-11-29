/*
 * Source arbitration for the single DMX output.
 *
 * Rules (all times from an injected 64-bit millisecond clock, e.g. time since
 * boot; it must not run backwards and in practice never wraps):
 *  1. USB owns the output while its last frame is less than 2.5 s old.
 *  2. Otherwise the network source that currently holds the network slot owns
 *     the output while its last frame is less than 2.5 s old.
 *  3. A network source holds the slot until it has been silent for 2.5 s or it
 *     terminates its stream (sACN stream-terminated). Until then frames from
 *     any other network source are rejected. A network source is identified by
 *     protocol plus sender (Art-Net: source IPv4 address; sACN: CID).
 *  4. With no fresh owner the last look that was output is held and kept
 *     transmitting. Before any source has sent data the look is all zeros.
 *  5. A frame with fewer than 512 slots sets the remaining slots to zero.
 *
 * The arbiter is not thread safe; the firmware wraps it in a mutex.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "cue/dmx.h"

#ifdef __cplusplus
extern "C" {
#endif

#define CUE_SOURCE_TIMEOUT_MS 2500u

typedef enum {
    CUE_SRC_NONE = 0,
    CUE_SRC_USB,
    CUE_SRC_ARTNET,
    CUE_SRC_SACN,
} cue_src_kind_t;

typedef struct {
    cue_src_kind_t kind;
    uint8_t id[16]; /* Art-Net: IPv4 in id[0..3], rest zero. sACN: CID. */
} cue_src_id_t;

typedef enum {
    CUE_OWNER_NONE = 0, /* nothing received yet: output is all zeros */
    CUE_OWNER_USB,
    CUE_OWNER_NETWORK,
    CUE_OWNER_HOLD, /* no fresh source: holding the last look */
} cue_owner_t;

typedef struct {
    uint8_t usb[CUE_DMX_SLOTS];
    uint8_t net[CUE_DMX_SLOTS];
    uint8_t out[CUE_DMX_SLOTS];
    bool usb_seen;
    uint64_t usb_last_ms;
    bool net_held; /* a network source holds the network slot */
    cue_src_id_t net_id;
    uint64_t net_last_ms;
    bool net_seq_valid;
    uint8_t net_seq;
    bool any_data;
} cue_arbiter_t;

void cue_arb_init(cue_arbiter_t *a);

/* Records a USB frame. n > 512 is truncated to 512. */
void cue_arb_usb_frame(cue_arbiter_t *a, const uint8_t *slots, size_t n, uint64_t now_ms);

/*
 * Offers a network frame. `seq` is the packet's sequence number (sACN 0..255;
 * Art-Net 1..255, where 0 means the sender does not sequence), or -1 for no
 * sequence. Returns true if the frame was accepted (the source holds, or has
 * just taken, the network slot). A frame from the slot holder whose sequence
 * number is out of order (see sacn_sequence_is_newer and
 * artnet_sequence_is_newer) is rejected and does not refresh the holder.
 */
bool cue_arb_net_frame(cue_arbiter_t *a, const cue_src_id_t *src, const uint8_t *slots, size_t n, int seq,
                       uint64_t now_ms);

/* The source ended its stream. Releases the network slot if `src` holds it.
 * The look is held. Returns true if the slot was released. */
bool cue_arb_net_terminate(cue_arbiter_t *a, const cue_src_id_t *src, uint64_t now_ms);

/* Current owner without changing state. */
cue_owner_t cue_arb_owner(const cue_arbiter_t *a, uint64_t now_ms);

/* Kind of the source holding the network slot (CUE_SRC_NONE if none or stale). */
cue_src_kind_t cue_arb_net_kind(const cue_arbiter_t *a, uint64_t now_ms);

/* Resolves the look to transmit now, copies it to `out` (512 bytes) and
 * remembers it as the held look. Returns the owner. */
cue_owner_t cue_arb_resolve(cue_arbiter_t *a, uint64_t now_ms, uint8_t out[CUE_DMX_SLOTS]);

bool cue_src_equal(const cue_src_id_t *x, const cue_src_id_t *y);

#ifdef __cplusplus
}
#endif
