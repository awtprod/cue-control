#include "cue/artnet.h"

#include <stdio.h>
#include <string.h>

static const uint8_t ARTNET_ID[8] = {'A', 'r', 't', '-', 'N', 'e', 't', 0x00};

/* Not a registered OEM code: 0x00FF is the "unknown" code used by
 * unregistered products. ESTA 0x7FF0 lies in the block reserved for
 * prototypes. Register real codes before distributing hardware. */
#define CUE_ARTNET_OEM 0x00FFu
#define CUE_ESTA_MANUFACTURER 0x7FF0u

artnet_kind_t artnet_parse(const uint8_t *buf, size_t len, artnet_packet_t *out)
{
    if (buf == NULL || out == NULL || len < 10 || memcmp(buf, ARTNET_ID, sizeof(ARTNET_ID)) != 0) {
        return ARTNET_INVALID;
    }
    memset(out, 0, sizeof(*out));
    uint16_t opcode = (uint16_t)(buf[8] | ((uint16_t)buf[9] << 8));

    if (opcode == ARTNET_OP_DMX) {
        if (len < ARTNET_DMX_HEADER_LEN) {
            return ARTNET_INVALID;
        }
        uint16_t version = (uint16_t)(((uint16_t)buf[10] << 8) | buf[11]);
        if (version < ARTNET_PROTOCOL_VERSION) {
            return ARTNET_INVALID;
        }
        uint8_t sub_uni = buf[14];
        uint8_t net = buf[15];
        if (net & 0x80u) {
            return ARTNET_INVALID; /* Port-Address is 15 bits */
        }
        uint16_t length = (uint16_t)(((uint16_t)buf[16] << 8) | buf[17]);
        /* The spec asks senders for an even length 2..512; odd lengths are
         * accepted, zero and oversize are not. */
        if (length < 1 || length > 512 || len < (size_t)ARTNET_DMX_HEADER_LEN + length) {
            return ARTNET_INVALID;
        }
        out->kind = ARTNET_DMX;
        out->sequence = buf[12];
        out->port_address = (uint16_t)(((uint16_t)net << 8) | sub_uni);
        out->slots = buf + ARTNET_DMX_HEADER_LEN;
        out->slot_count = length;
        return ARTNET_DMX;
    }

    if (opcode == ARTNET_OP_POLL) {
        if (len < ARTNET_POLL_MIN_LEN) {
            return ARTNET_INVALID;
        }
        uint16_t version = (uint16_t)(((uint16_t)buf[10] << 8) | buf[11]);
        if (version < ARTNET_PROTOCOL_VERSION) {
            return ARTNET_INVALID;
        }
        uint8_t flags = buf[12];
        out->kind = ARTNET_POLL;
        if (flags & 0x20u) {
            /* Targeted Mode needs the range fields (offsets 14..17). */
            if (len < 18) {
                return ARTNET_INVALID;
            }
            out->targeted = true;
            out->target_top = (uint16_t)(((uint16_t)buf[14] << 8) | buf[15]);
            out->target_bottom = (uint16_t)(((uint16_t)buf[16] << 8) | buf[17]);
        }
        return ARTNET_POLL;
    }

    return ARTNET_IGNORED;
}

bool artnet_poll_wants_reply(const artnet_packet_t *poll, uint16_t my_port_address)
{
    if (poll == NULL || poll->kind != ARTNET_POLL) {
        return false;
    }
    if (!poll->targeted) {
        return true;
    }
    return my_port_address >= poll->target_bottom && my_port_address <= poll->target_top;
}

static void put_string(uint8_t *dst, size_t field, const char *s)
{
    memset(dst, 0, field);
    if (s == NULL) {
        return;
    }
    size_t n = strlen(s);
    if (n > field - 1) {
        n = field - 1; /* keep the terminating null */
    }
    memcpy(dst, s, n);
}

size_t artnet_build_poll_reply(const artnet_node_info_t *info, uint8_t *out, size_t cap)
{
    if (info == NULL || out == NULL || cap < ARTNET_POLL_REPLY_LEN || info->port_address > ARTNET_MAX_PORT_ADDRESS) {
        return 0;
    }
    uint8_t *p = out;
    memset(p, 0, ARTNET_POLL_REPLY_LEN);

    memcpy(p + 0, ARTNET_ID, 8);
    p[8] = (uint8_t)(ARTNET_OP_POLL_REPLY & 0xFFu);
    p[9] = (uint8_t)(ARTNET_OP_POLL_REPLY >> 8);
    memcpy(p + 10, info->ip, 4);
    p[14] = (uint8_t)(ARTNET_UDP_PORT & 0xFFu); /* 0x1936, low byte first */
    p[15] = (uint8_t)(ARTNET_UDP_PORT >> 8);
    p[16] = (uint8_t)(info->firmware_version >> 8);
    p[17] = (uint8_t)(info->firmware_version & 0xFFu);
    p[18] = (uint8_t)((info->port_address >> 8) & 0x7Fu); /* NetSwitch */
    p[19] = (uint8_t)((info->port_address >> 4) & 0x0Fu); /* SubSwitch */
    p[20] = (uint8_t)(CUE_ARTNET_OEM >> 8);
    p[21] = (uint8_t)(CUE_ARTNET_OEM & 0xFFu);
    p[22] = 0; /* UBEA version */
    /* Status1: indicators normal (11), Port-Address set by front panel /
     * firmware configuration (01). */
    p[23] = 0xD0u;
    p[24] = (uint8_t)(CUE_ESTA_MANUFACTURER & 0xFFu);
    p[25] = (uint8_t)(CUE_ESTA_MANUFACTURER >> 8);
    put_string(p + 26, 18, info->short_name);
    put_string(p + 44, 64, info->long_name);

    char report[64];
    int n = snprintf(report, sizeof(report), "#0001 [%04u] %s", (unsigned)(info->reply_count % 10000u),
                     info->output_active ? "Output active" : "Idle");
    if (n < 0) {
        report[0] = '\0';
    }
    put_string(p + 108, 64, report);

    p[172] = 0; /* NumPortsHi */
    p[173] = 1; /* NumPortsLo */
    p[174] = 0x80u; /* PortTypes[0]: outputs DMX512 from the network */
    /* GoodInput[0..3] at 178: no inputs. */
    p[182] = (uint8_t)((info->output_active ? 0x80u : 0x00u) | (info->output_is_sacn ? 0x01u : 0x00u));
    /* SwIn[4] at 186 */
    p[190] = (uint8_t)(info->port_address & 0x0Fu); /* SwOut[0] */
    /* AcnPriority 194, SwMacro 195, SwRemote 196, Spare 197..199 */
    p[200] = 0x00u; /* Style: StNode */
    memcpy(p + 201, info->mac, 6);
    memcpy(p + 207, info->ip, 4); /* BindIp: root device */
    p[211] = 1;                   /* BindIndex */
    /* Status2: 15-bit Port-Address (bit 3), DHCP capable (bit 2), DHCP configured (bit 1). */
    p[212] = (uint8_t)(0x08u | 0x04u | (info->ip_from_dhcp ? 0x02u : 0x00u));
    /* GoodOutputB[0]: RDM disabled (bit 7), continuous output (bit 6). */
    p[213] = 0xC0u;
    /* Status3 at 217: failsafe "hold last state" (00). DefaultRespUID 218..223,
     * User 224..225. */
    p[226] = 0; /* RefreshRate: 0..44 means standard DMX512 rate */
    p[227] = 44;
    /* BackgroundQueuePolicy 228, Filler 229..238 */
    return ARTNET_POLL_REPLY_LEN;
}

bool artnet_sequence_is_newer(uint8_t last, uint8_t seq)
{
    /* Distance behind `last` on the 255-value ring 1..255. */
    unsigned behind = ((unsigned)last + 255u - (unsigned)seq) % 255u;
    return !(behind >= 1u && behind < 20u);
}
