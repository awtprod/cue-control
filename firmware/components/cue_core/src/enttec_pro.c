#include "cue/enttec_pro.h"

#include <string.h>

typedef enum {
    STEP_MORE = 0, /* byte consumed, nothing complete yet */
    STEP_MESSAGE,  /* a complete message is in p->raw */
    STEP_ERROR,    /* framing error; p->raw holds the rejected bytes */
} step_result_t;

void enttec_parser_init(enttec_parser_t *p)
{
    memset(p, 0, sizeof(*p));
}

static step_result_t step(enttec_parser_t *p, uint8_t b)
{
    if (p->raw_len == 0) {
        if (b == ENTTEC_SOM) {
            p->raw[0] = b;
            p->raw_len = 1;
        } else {
            p->bytes_skipped++;
        }
        return STEP_MORE;
    }

    p->raw[p->raw_len++] = b;

    if (p->raw_len == 4) {
        p->data_len = (uint16_t)(p->raw[2] | ((uint16_t)p->raw[3] << 8));
        if (p->data_len > ENTTEC_MAX_DATA) {
            return STEP_ERROR;
        }
        return STEP_MORE;
    }
    if (p->raw_len < 4) {
        return STEP_MORE;
    }
    /* raw = SOM, label, lsb, msb, data[data_len], EOM */
    if (p->raw_len == (uint16_t)(p->data_len + 5u)) {
        return b == ENTTEC_EOM ? STEP_MESSAGE : STEP_ERROR;
    }
    return STEP_MORE;
}

/* Puts raw[1..raw_len) in front of the pending bytes so parsing resumes at the
 * byte after the rejected start delimiter. */
static void requeue_after_error(enttec_parser_t *p)
{
    size_t replay = p->raw_len > 0 ? (size_t)p->raw_len - 1u : 0u;
    size_t keep = p->pending_len;
    if (replay + keep > ENTTEC_MAX_FRAME) {
        /* Cannot happen: raw + pending always spans at most one maximum frame
         * of the input stream. Drop the oldest bytes rather than overflow. */
        size_t excess = replay + keep - ENTTEC_MAX_FRAME;
        p->bytes_dropped += (uint32_t)excess;
        if (excess >= replay) {
            excess -= replay;
            replay = 0;
            p->pending_head = (uint16_t)(p->pending_head + excess);
            keep -= excess;
        } else {
            memmove(p->raw + 1, p->raw + 1 + excess, replay - excess);
            replay -= excess;
        }
    }
    memcpy(p->scratch, p->raw + 1, replay);
    memcpy(p->scratch + replay, p->pending + p->pending_head, keep);
    memcpy(p->pending, p->scratch, replay + keep);
    p->pending_head = 0;
    p->pending_len = (uint16_t)(replay + keep);
    p->raw_len = 0;
    p->data_len = 0;
}

size_t enttec_parser_feed(enttec_parser_t *p, const uint8_t *buf, size_t len, enttec_msg_fn fn, void *ctx)
{
    size_t delivered = 0;
    for (size_t i = 0; i < len; i++) {
        /* pending is empty here: every iteration below drains it. */
        p->pending[0] = buf[i];
        p->pending_head = 0;
        p->pending_len = 1;
        while (p->pending_len > 0) {
            uint8_t b = p->pending[p->pending_head++];
            p->pending_len--;
            switch (step(p, b)) {
            case STEP_MORE:
                break;
            case STEP_MESSAGE:
                p->frames_ok++;
                delivered++;
                if (fn != NULL) {
                    fn(ctx, p->raw[1], p->raw + 4, p->data_len);
                }
                p->raw_len = 0;
                p->data_len = 0;
                break;
            case STEP_ERROR:
                p->frames_bad++;
                requeue_after_error(p);
                break;
            }
        }
    }
    return delivered;
}

size_t enttec_encode(uint8_t label, const uint8_t *data, uint16_t len, uint8_t *out, size_t cap)
{
    if (len > ENTTEC_MAX_DATA || out == NULL || cap < (size_t)len + 5u || (len > 0 && data == NULL)) {
        return 0;
    }
    out[0] = ENTTEC_SOM;
    out[1] = label;
    out[2] = (uint8_t)(len & 0xFFu);
    out[3] = (uint8_t)(len >> 8);
    if (len > 0) {
        memcpy(out + 4, data, len);
    }
    out[4u + len] = ENTTEC_EOM;
    return (size_t)len + 5u;
}

void enttec_serial_to_bcd(uint32_t serial, uint8_t out[4])
{
    serial %= 100000000u;
    for (int i = 0; i < 4; i++) {
        uint8_t ones = (uint8_t)(serial % 10u);
        serial /= 10u;
        uint8_t tens = (uint8_t)(serial % 10u);
        serial /= 10u;
        out[i] = (uint8_t)((tens << 4) | ones);
    }
}

enttec_action_t enttec_handle(const enttec_identity_t *id, uint8_t label, const uint8_t *data, uint16_t len,
                              uint8_t *reply, size_t reply_cap)
{
    enttec_action_t act = {.kind = ENTTEC_ACTION_NONE, .slots = NULL, .slot_count = 0, .reply_len = 0};
    if (len > 0 && data == NULL) {
        return act;
    }

    switch (label) {
    case ENTTEC_LABEL_SEND_DMX:
        /* The API specifies 25..513 bytes; shorter universes are accepted too
         * (the start code alone means "all zeros"). */
        if (len >= 1 && len <= ENTTEC_MAX_DMX_DATA && data[0] == 0x00u) {
            act.kind = ENTTEC_ACTION_DMX;
            act.slots = data + 1;
            act.slot_count = (uint16_t)(len - 1u);
        }
        return act;

    case ENTTEC_LABEL_GET_WIDGET_PARAMS: {
        if (id == NULL || reply == NULL) {
            return act;
        }
        uint16_t user = 0;
        if (len >= 2) {
            user = (uint16_t)(data[0] | ((uint16_t)data[1] << 8));
        }
        if (user > ENTTEC_MAX_USER_CONFIG) {
            user = ENTTEC_MAX_USER_CONFIG;
        }
        uint8_t body[5u + ENTTEC_MAX_USER_CONFIG];
        memset(body, 0, sizeof(body));
        body[0] = id->firmware_lsb;
        body[1] = id->firmware_msb;
        body[2] = id->break_units;
        body[3] = id->mab_units;
        body[4] = id->rate_pps;
        size_t n = enttec_encode(ENTTEC_LABEL_GET_WIDGET_PARAMS, body, (uint16_t)(5u + user), reply, reply_cap);
        if (n > 0) {
            act.kind = ENTTEC_ACTION_REPLY;
            act.reply_len = n;
        }
        return act;
    }

    case ENTTEC_LABEL_GET_SERIAL: {
        if (id == NULL || reply == NULL) {
            return act;
        }
        uint8_t bcd[4];
        enttec_serial_to_bcd(id->serial, bcd);
        size_t n = enttec_encode(ENTTEC_LABEL_GET_SERIAL, bcd, sizeof(bcd), reply, reply_cap);
        if (n > 0) {
            act.kind = ENTTEC_ACTION_REPLY;
            act.reply_len = n;
        }
        return act;
    }

    default:
        /* Includes label 4 (Set Widget Parameters): timing is fixed by this firmware. */
        return act;
    }
}
