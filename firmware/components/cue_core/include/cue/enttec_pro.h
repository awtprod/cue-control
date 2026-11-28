/*
 * Enttec DMX USB Pro widget protocol (device side).
 *
 * Reference: ENTTEC "DMX USB Pro Widget API Specification 1.44".
 *
 *   0x7E | label | length LSB | length MSB | data[length] | 0xE7
 *
 * The specification bounds the data length to 0..600. Labels used here:
 *    3  Get Widget Parameters request / reply
 *    4  Set Widget Parameters request (accepted and ignored)
 *    6  Output Only Send DMX Packet request (start code + 24..512 slots)
 *   10  Get Widget Serial Number request / reply (4 bytes BCD, LSB first)
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define ENTTEC_SOM 0x7Eu
#define ENTTEC_EOM 0xE7u
#define ENTTEC_MAX_DATA 600u
/* SOM + label + 2 length bytes + data + EOM */
#define ENTTEC_MAX_FRAME (ENTTEC_MAX_DATA + 5u)

#define ENTTEC_LABEL_GET_WIDGET_PARAMS 3u
#define ENTTEC_LABEL_SET_WIDGET_PARAMS 4u
#define ENTTEC_LABEL_SEND_DMX 6u
#define ENTTEC_LABEL_GET_SERIAL 10u

/* Maximum user configuration size a Get Widget Parameters request may ask for. */
#define ENTTEC_MAX_USER_CONFIG 508u
/* Largest DMX payload in a label 6 message: start code + 512 slots. */
#define ENTTEC_MAX_DMX_DATA 513u

/* Called once for every complete, well-framed message. `data` is only valid
 * for the duration of the call. */
typedef void (*enttec_msg_fn)(void *ctx, uint8_t label, const uint8_t *data, uint16_t len);

typedef struct {
    /* Bytes of the frame being assembled, starting with its SOM. */
    uint8_t raw[ENTTEC_MAX_FRAME];
    uint16_t raw_len;
    uint16_t data_len; /* from the header, valid once raw_len >= 4 */
    /* Bytes waiting to be (re)parsed after a framing error. */
    uint8_t pending[ENTTEC_MAX_FRAME];
    uint16_t pending_head;
    uint16_t pending_len;
    uint8_t scratch[ENTTEC_MAX_FRAME];
    /* Statistics. */
    uint32_t frames_ok;
    uint32_t frames_bad;    /* bad length or missing end delimiter */
    uint32_t bytes_skipped; /* bytes discarded while hunting for a SOM */
    uint32_t bytes_dropped; /* replay overflow; cannot happen, counted defensively */
} enttec_parser_t;

void enttec_parser_init(enttec_parser_t *p);

/*
 * Feeds raw bytes from the serial stream. Never blocks, never allocates and
 * accepts any byte sequence: on a framing error it resumes the search for a
 * start delimiter at the byte after the rejected one, so a real frame that
 * follows (or is embedded in) garbage is recovered. A frame may be split across
 * any number of calls. Returns the number of messages delivered.
 */
size_t enttec_parser_feed(enttec_parser_t *p, const uint8_t *buf, size_t len, enttec_msg_fn fn, void *ctx);

/* Encodes one message. Returns the encoded size, or 0 if len > ENTTEC_MAX_DATA
 * or the output buffer is too small. */
size_t enttec_encode(uint8_t label, const uint8_t *data, uint16_t len, uint8_t *out, size_t cap);

/* Identity reported to hosts. */
typedef struct {
    uint8_t firmware_lsb;
    uint8_t firmware_msb; /* 1 = "normal DMX firmware" in the Enttec API */
    uint8_t break_units;  /* DMX break in 10.67 us units, 9..127 */
    uint8_t mab_units;    /* mark-after-break in 10.67 us units, 1..127 */
    uint8_t rate_pps;     /* 1..40 */
    uint32_t serial;      /* decimal serial number, reported as 8 BCD digits */
} enttec_identity_t;

typedef enum {
    ENTTEC_ACTION_NONE = 0, /* message ignored */
    ENTTEC_ACTION_DMX,      /* new DMX look: slots/slot_count */
    ENTTEC_ACTION_REPLY,    /* send reply[0..reply_len) back to the host */
} enttec_action_kind_t;

typedef struct {
    enttec_action_kind_t kind;
    const uint8_t *slots; /* points into the message data, after the start code */
    uint16_t slot_count;  /* 0..512 */
    size_t reply_len;
} enttec_action_t;

/* Worst-case reply size: Get Widget Parameters with 508 bytes of user config. */
#define ENTTEC_MAX_REPLY (5u + 5u + ENTTEC_MAX_USER_CONFIG)

/*
 * Decides what to do with one parsed message.
 *  - label 6 with 1..513 data bytes and start code 0 -> ENTTEC_ACTION_DMX
 *  - label 3 -> reply with widget parameters (user config zero filled, size as
 *    requested, clamped to 508)
 *  - label 10 -> reply with the serial number
 *  - anything else (including label 6 with a non-zero start code or an
 *    out-of-range length) -> ENTTEC_ACTION_NONE
 */
enttec_action_t enttec_handle(const enttec_identity_t *id, uint8_t label, const uint8_t *data, uint16_t len,
                              uint8_t *reply, size_t reply_cap);

/* Writes `serial % 100000000` as 4 packed-BCD bytes, least significant first. */
void enttec_serial_to_bcd(uint32_t serial, uint8_t out[4]);

#ifdef __cplusplus
}
#endif
