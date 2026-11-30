#include "cue/sacn.h"

#include <string.h>

static const uint8_t ACN_PACKET_ID[12] = {0x41, 0x53, 0x43, 0x2d, 0x45, 0x31, 0x2e, 0x31, 0x37, 0x00, 0x00, 0x00};

#define VECTOR_ROOT_E131_DATA 0x00000004u
#define VECTOR_ROOT_E131_EXTENDED 0x00000008u
#define VECTOR_E131_DATA_PACKET 0x00000002u
#define VECTOR_DMP_SET_PROPERTY 0x02u

static uint16_t be16(const uint8_t *p)
{
    return (uint16_t)(((uint16_t)p[0] << 8) | p[1]);
}

static uint32_t be32(const uint8_t *p)
{
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | p[3];
}

/* Flags must be 0x7; returns the PDU length or -1. */
static int pdu_length(const uint8_t *p)
{
    uint16_t v = be16(p);
    if ((v & 0xF000u) != 0x7000u) {
        return -1;
    }
    return (int)(v & 0x0FFFu);
}

sacn_kind_t sacn_parse(const uint8_t *buf, size_t len, sacn_packet_t *out)
{
    if (buf == NULL || out == NULL || len < 38) {
        return SACN_INVALID;
    }
    memset(out, 0, sizeof(*out));

    /* Root layer */
    if (be16(buf + 0) != 0x0010u || be16(buf + 2) != 0x0000u || memcmp(buf + 4, ACN_PACKET_ID, 12) != 0) {
        return SACN_INVALID;
    }
    int root_len = pdu_length(buf + 16);
    if (root_len < 0 || (size_t)root_len + 16u > len) {
        return SACN_INVALID;
    }
    uint32_t root_vector = be32(buf + 18);
    if (root_vector == VECTOR_ROOT_E131_EXTENDED) {
        return SACN_IGNORED; /* synchronization / universe discovery */
    }
    if (root_vector != VECTOR_ROOT_E131_DATA || len < SACN_DATA_HEADER_LEN) {
        return SACN_INVALID;
    }
    memcpy(out->cid, buf + 22, 16);

    /* Framing layer */
    int frame_len = pdu_length(buf + 38);
    if (frame_len < 0 || be32(buf + 40) != VECTOR_E131_DATA_PACKET) {
        return SACN_INVALID;
    }
    out->priority = buf[108];
    out->sequence = buf[111];
    out->options = buf[112];
    out->universe = be16(buf + 113);
    if (out->priority > SACN_MAX_PRIORITY || out->universe < SACN_MIN_UNIVERSE ||
        out->universe > SACN_MAX_UNIVERSE) {
        return SACN_INVALID;
    }

    /* DMP layer */
    int dmp_len = pdu_length(buf + 115);
    if (dmp_len < 0 || buf[117] != VECTOR_DMP_SET_PROPERTY || buf[118] != 0xA1u || be16(buf + 119) != 0x0000u ||
        be16(buf + 121) != 0x0001u) {
        return SACN_INVALID;
    }
    uint16_t count = be16(buf + 123); /* start code + slots */
    if (count < 1 || count > 513) {
        return SACN_INVALID;
    }
    size_t total = 125u + count;
    if (total > len || (size_t)root_len != total - 16u || (size_t)frame_len != total - 38u ||
        (size_t)dmp_len != total - 115u) {
        return SACN_INVALID;
    }

    if (out->options & SACN_OPT_PREVIEW) {
        out->kind = SACN_IGNORED;
        return SACN_IGNORED;
    }
    if (out->options & SACN_OPT_TERMINATED) {
        out->kind = SACN_TERMINATED;
        return SACN_TERMINATED;
    }
    if (buf[125] != 0x00u) {
        out->kind = SACN_IGNORED; /* e.g. 0xDD per-address priority */
        return SACN_IGNORED;
    }
    out->kind = SACN_DATA;
    out->slots = buf + 126;
    out->slot_count = (uint16_t)(count - 1u);
    return SACN_DATA;
}

bool sacn_sequence_is_newer(uint8_t last, uint8_t seq)
{
    int8_t diff = (int8_t)(uint8_t)(seq - last);
    return !(diff <= 0 && diff > -20);
}

uint32_t sacn_multicast_group(uint16_t universe)
{
    if (universe < SACN_MIN_UNIVERSE || universe > SACN_MAX_UNIVERSE) {
        return 0;
    }
    return (239u << 24) | (255u << 16) | ((uint32_t)(universe >> 8) << 8) | (universe & 0xFFu);
}
