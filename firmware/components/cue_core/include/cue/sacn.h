/*
 * ANSI E1.31 (sACN) data packet receiver.
 *
 * Layout of an E1.31 data packet (offsets in bytes):
 *   Root layer     0  preamble size 0x0010     2  post-amble size 0x0000
 *                  4  ACN packet identifier "ASC-E1.17\0\0\0"
 *                 16  flags+length (0x7 << 12 | length from here)
 *                 18  vector VECTOR_ROOT_E131_DATA = 0x00000004
 *                 22  CID (16)
 *   Framing layer 38  flags+length            40  vector VECTOR_E131_DATA_PACKET = 0x00000002
 *                 44  source name (64)       108  priority (0..200)
 *                109  sync address           111  sequence number
 *                112  options (bit 7 preview data, bit 6 stream terminated)
 *                113  universe (1..63999)
 *   DMP layer    115  flags+length           117  vector VECTOR_DMP_SET_PROPERTY = 0x02
 *                118  address/data type 0xA1 119  first property address 0x0000
 *                121  address increment 0x0001
 *                123  property value count (1..513)
 *                125  start code, then slots
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SACN_UDP_PORT 5568u
#define SACN_MIN_UNIVERSE 1u
#define SACN_MAX_UNIVERSE 63999u
#define SACN_MAX_PRIORITY 200u
#define SACN_DATA_HEADER_LEN 126u /* up to and including the start code */
#define SACN_MAX_PACKET_LEN (SACN_DATA_HEADER_LEN + 512u)

#define SACN_OPT_PREVIEW 0x80u
#define SACN_OPT_TERMINATED 0x40u

typedef enum {
    SACN_INVALID = 0,  /* not E1.31, or malformed */
    SACN_IGNORED,      /* well-formed but not for output: preview data, non-zero start code,
                          or an E1.31 extended (sync/discovery) packet */
    SACN_DATA,         /* DMX data for `universe` */
    SACN_TERMINATED,   /* stream terminated by its source; its data must not be used */
} sacn_kind_t;

typedef struct {
    sacn_kind_t kind;
    uint8_t cid[16];
    uint16_t universe;
    uint8_t priority;
    uint8_t sequence;
    uint8_t options;
    const uint8_t *slots; /* SACN_DATA only; points into the packet */
    uint16_t slot_count;  /* 0..512 */
} sacn_packet_t;

sacn_kind_t sacn_parse(const uint8_t *buf, size_t len, sacn_packet_t *out);

/* E1.31 section 6.7.2: a packet is out of order if (new - last), as a signed
 * 8-bit difference, is in (-20, 0]. Returns true if `seq` should be accepted. */
bool sacn_sequence_is_newer(uint8_t last, uint8_t seq);

/* Multicast group 239.255.<hi>.<lo> for a universe, as a host-order IPv4
 * address (0 for an invalid universe). */
uint32_t sacn_multicast_group(uint16_t universe);

#ifdef __cplusplus
}
#endif
