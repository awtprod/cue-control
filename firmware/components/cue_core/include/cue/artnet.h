/*
 * Art-Net 4 node: ArtDmx / ArtPoll parsing and ArtPollReply building.
 *
 * Reference: Art-Net 4 Protocol Release V1.4 (Artistic Licence), packet
 * definitions for ArtPoll, ArtPollReply and ArtDmx.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define ARTNET_UDP_PORT 6454u
#define ARTNET_OP_POLL 0x2000u
#define ARTNET_OP_POLL_REPLY 0x2100u
#define ARTNET_OP_DMX 0x5000u
#define ARTNET_PROTOCOL_VERSION 14u
#define ARTNET_MAX_PORT_ADDRESS 0x7FFFu
#define ARTNET_POLL_REPLY_LEN 239u
#define ARTNET_DMX_HEADER_LEN 18u
#define ARTNET_POLL_MIN_LEN 14u

typedef enum {
    ARTNET_INVALID = 0, /* not Art-Net, or malformed */
    ARTNET_IGNORED,     /* well-formed Art-Net with an opcode this node does not handle */
    ARTNET_DMX,
    ARTNET_POLL,
} artnet_kind_t;

typedef struct {
    artnet_kind_t kind;
    /* ARTNET_DMX */
    uint16_t port_address; /* 15-bit Net:SubUni */
    uint8_t sequence;      /* 0: sequencing disabled */
    const uint8_t *slots; /* points into the packet */
    uint16_t slot_count;  /* 1..512 */
    /* ARTNET_POLL */
    bool targeted;
    uint16_t target_bottom;
    uint16_t target_top;
} artnet_packet_t;

/* Shape-checks and decodes one UDP payload. On anything other than ARTNET_DMX
 * or ARTNET_POLL the contents of *out are unspecified. */
artnet_kind_t artnet_parse(const uint8_t *buf, size_t len, artnet_packet_t *out);

/* ArtDmx Sequence runs 1..255 and wraps from 255 to 1; 0 means the sender does
 * not sequence its packets (callers must not pass 0 here). Returns false if
 * `seq` is 1 to 19 behind `last`, i.e. a late, reordered packet. A repeat of
 * `last` is accepted: a duplicated datagram carries the same look, and a
 * sender that never advances a non-zero sequence must not be locked out. */
bool artnet_sequence_is_newer(uint8_t last, uint8_t seq);

/* True if this node must answer the given ArtPoll (honours Targeted Mode). */
bool artnet_poll_wants_reply(const artnet_packet_t *poll, uint16_t my_port_address);

typedef struct {
    uint8_t ip[4]; /* most significant byte first */
    uint8_t mac[6];
    uint16_t port_address;
    uint16_t firmware_version;
    bool ip_from_dhcp;
    bool output_active;  /* network data is currently being output */
    bool output_is_sacn; /* the active network source is sACN */
    uint16_t reply_count; /* 0..9999, shown in NodeReport */
    const char *short_name; /* <= 17 chars */
    const char *long_name;  /* <= 63 chars */
} artnet_node_info_t;

/* Builds an ArtPollReply. Returns ARTNET_POLL_REPLY_LEN, or 0 if cap is too
 * small or the port address is out of range. */
size_t artnet_build_poll_reply(const artnet_node_info_t *info, uint8_t *out, size_t cap);

#ifdef __cplusplus
}
#endif
