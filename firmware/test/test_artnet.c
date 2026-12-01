#include <stdint.h>

#include "cue/artnet.h"
#include "harness.h"

static size_t art_dmx(uint8_t *b, uint8_t net, uint8_t subuni, uint16_t length, size_t payload)
{
    memset(b, 0, ARTNET_DMX_HEADER_LEN + payload);
    memcpy(b, "Art-Net", 8);
    b[8] = 0x00;
    b[9] = 0x50;
    b[10] = 0;
    b[11] = 14;
    b[12] = 7; /* sequence */
    b[13] = 0;
    b[14] = subuni;
    b[15] = net;
    b[16] = (uint8_t)(length >> 8);
    b[17] = (uint8_t)(length & 0xFF);
    for (size_t i = 0; i < payload; i++) {
        b[ARTNET_DMX_HEADER_LEN + i] = (uint8_t)(i * 3);
    }
    return ARTNET_DMX_HEADER_LEN + payload;
}

static void test_valid_artdmx(void)
{
    uint8_t b[600];
    size_t n = art_dmx(b, 0, 0, 512, 512);
    artnet_packet_t p;
    CHECK_EQ(artnet_parse(b, n, &p), ARTNET_DMX);
    CHECK_EQ(p.port_address, 0);
    CHECK_EQ(p.slot_count, 512);
    CHECK_EQ(p.sequence, 7);
    CHECK(p.slots == b + 18);
    CHECK_EQ(p.slots[100], (uint8_t)300);

    n = art_dmx(b, 0x12, 0x34, 2, 2);
    CHECK_EQ(artnet_parse(b, n, &p), ARTNET_DMX);
    CHECK_EQ(p.port_address, 0x1234);
    CHECK_EQ(p.slot_count, 2);

    /* odd length is tolerated */
    n = art_dmx(b, 0, 1, 3, 3);
    CHECK_EQ(artnet_parse(b, n, &p), ARTNET_DMX);
    CHECK_EQ(p.slot_count, 3);
    CHECK_EQ(p.port_address, 1);
}

static void test_truncated_artdmx(void)
{
    uint8_t b[600];
    artnet_packet_t p;
    size_t n = art_dmx(b, 0, 0, 512, 512);
    CHECK_EQ(artnet_parse(b, n - 1, &p), ARTNET_INVALID); /* length claims more than present */
    CHECK_EQ(artnet_parse(b, 17, &p), ARTNET_INVALID);    /* header cut */
    CHECK_EQ(artnet_parse(b, 9, &p), ARTNET_INVALID);     /* opcode cut */
    CHECK_EQ(artnet_parse(b, 0, &p), ARTNET_INVALID);
    CHECK_EQ(artnet_parse(NULL, n, &p), ARTNET_INVALID);
}

static void test_bad_artdmx_fields(void)
{
    uint8_t b[600];
    artnet_packet_t p;
    size_t n = art_dmx(b, 0, 0, 512, 512);
    b[6] = 'x'; /* "Art-Nex" */
    CHECK_EQ(artnet_parse(b, n, &p), ARTNET_INVALID);

    n = art_dmx(b, 0, 0, 0, 0);
    CHECK_EQ(artnet_parse(b, n, &p), ARTNET_INVALID); /* zero length */

    n = art_dmx(b, 0, 0, 513, 513);
    CHECK_EQ(artnet_parse(b, n, &p), ARTNET_INVALID); /* oversize */

    n = art_dmx(b, 0, 0, 512, 512);
    b[11] = 13;
    CHECK_EQ(artnet_parse(b, n, &p), ARTNET_INVALID); /* protocol version < 14 */

    n = art_dmx(b, 0x80, 0, 512, 512);
    CHECK_EQ(artnet_parse(b, n, &p), ARTNET_INVALID); /* Net uses only 7 bits */
}

static void test_other_opcodes_ignored(void)
{
    uint8_t b[600];
    artnet_packet_t p;
    size_t n = art_dmx(b, 0, 0, 512, 512);
    b[8] = 0x00;
    b[9] = 0x60; /* ArtAddress */
    CHECK_EQ(artnet_parse(b, n, &p), ARTNET_IGNORED);
    b[9] = 0x21; /* another node's ArtPollReply */
    CHECK_EQ(artnet_parse(b, n, &p), ARTNET_IGNORED);
}

static size_t art_poll(uint8_t *b, uint8_t flags, uint16_t top, uint16_t bottom)
{
    memset(b, 0, 22);
    memcpy(b, "Art-Net", 8);
    b[8] = 0x00;
    b[9] = 0x20;
    b[11] = 14;
    b[12] = flags;
    b[14] = (uint8_t)(top >> 8);
    b[15] = (uint8_t)top;
    b[16] = (uint8_t)(bottom >> 8);
    b[17] = (uint8_t)bottom;
    return 22;
}

static void test_artpoll(void)
{
    uint8_t b[32];
    artnet_packet_t p;
    art_poll(b, 0, 0, 0);
    CHECK_EQ(artnet_parse(b, 14, &p), ARTNET_POLL);
    CHECK(!p.targeted);
    CHECK(artnet_poll_wants_reply(&p, 0));
    CHECK(artnet_poll_wants_reply(&p, 0x7FFF));

    CHECK_EQ(artnet_parse(b, 13, &p), ARTNET_INVALID);

    art_poll(b, 0x20, 20, 10);
    CHECK_EQ(artnet_parse(b, 22, &p), ARTNET_POLL);
    CHECK(p.targeted);
    CHECK(artnet_poll_wants_reply(&p, 10));
    CHECK(artnet_poll_wants_reply(&p, 20));
    CHECK(!artnet_poll_wants_reply(&p, 9));
    CHECK(!artnet_poll_wants_reply(&p, 21));
    /* targeted flag without the range fields */
    CHECK_EQ(artnet_parse(b, 17, &p), ARTNET_INVALID);

    art_poll(b, 0, 0, 0);
    b[11] = 10;
    CHECK_EQ(artnet_parse(b, 14, &p), ARTNET_INVALID);
}

static void test_poll_reply(void)
{
    artnet_node_info_t info = {
        .ip = {169, 254, 10, 20},
        .mac = {0x10, 0x20, 0x30, 0x40, 0x50, 0x60},
        .port_address = 0x1234,
        .firmware_version = 0x0102,
        .ip_from_dhcp = false,
        .output_active = true,
        .output_is_sacn = true,
        .reply_count = 7,
        .short_name = "Cue DMX",
        .long_name = "Cue Control DMX dongle",
    };
    uint8_t r[300];
    memset(r, 0xEE, sizeof(r));
    CHECK_EQ(artnet_build_poll_reply(&info, r, sizeof(r)), 239);
    CHECK_MEM(r, "Art-Net\0", 8);
    CHECK_EQ(r[8], 0x00);
    CHECK_EQ(r[9], 0x21);
    const uint8_t ip[] = {169, 254, 10, 20};
    CHECK_MEM(r + 10, ip, 4);
    CHECK_EQ(r[14], 0x36);
    CHECK_EQ(r[15], 0x19);
    CHECK_EQ(r[16], 0x01);
    CHECK_EQ(r[17], 0x02);
    CHECK_EQ(r[18], 0x12); /* NetSwitch */
    CHECK_EQ(r[19], 0x03); /* SubSwitch */
    CHECK_EQ(r[190], 0x04); /* SwOut[0] */
    CHECK_MEM(r + 26, "Cue DMX\0", 8);
    CHECK_EQ(r[26 + 17], 0);
    CHECK_MEM(r + 44, "Cue Control DMX dongle", 22);
    CHECK_EQ(memcmp(r + 108, "#0001 [0007] ", 13), 0);
    CHECK_EQ(r[173], 1);    /* one port */
    CHECK_EQ(r[174], 0x80); /* DMX512 output */
    CHECK_EQ(r[182], 0x81); /* data output, from sACN */
    CHECK_EQ(r[200], 0x00); /* StNode */
    CHECK_MEM(r + 201, info.mac, 6);
    CHECK_MEM(r + 207, ip, 4);
    CHECK_EQ(r[212], 0x0C); /* 15-bit, DHCP capable, not DHCP configured */
    CHECK_EQ(r[239], 0xEE); /* nothing written past the packet */

    info.ip_from_dhcp = true;
    info.output_active = false;
    info.output_is_sacn = false;
    info.reply_count = 12345; /* rolls over at 9999 */
    CHECK_EQ(artnet_build_poll_reply(&info, r, sizeof(r)), 239);
    CHECK_EQ(r[212], 0x0E);
    CHECK_EQ(r[182], 0x00);
    CHECK_EQ(memcmp(r + 108, "#0001 [2345] ", 13), 0);
}

static void test_poll_reply_limits(void)
{
    char long_name[100];
    memset(long_name, 'x', sizeof(long_name) - 1);
    long_name[99] = 0;
    artnet_node_info_t info = {.short_name = "a-very-long-short-name-indeed", .long_name = long_name};
    uint8_t r[239];
    CHECK_EQ(artnet_build_poll_reply(&info, r, sizeof(r)), 239);
    CHECK_EQ(r[26 + 16], 't'); /* "a-very-long-short": 17 characters kept */
    CHECK_EQ(r[26 + 17], 0);
    CHECK_EQ(r[44 + 62], 'x');
    CHECK_EQ(r[44 + 63], 0);
    CHECK_EQ(artnet_build_poll_reply(&info, r, 238), 0);
    info.port_address = 0x8000;
    CHECK_EQ(artnet_build_poll_reply(&info, r, sizeof(r)), 0);
}

static void test_sequence_order(void)
{
    /* normal order, including the 255 -> 1 wrap (0 is never a sequence) */
    CHECK(artnet_sequence_is_newer(1, 2));
    CHECK(artnet_sequence_is_newer(254, 255));
    CHECK(artnet_sequence_is_newer(255, 1));
    CHECK(artnet_sequence_is_newer(250, 5));
    /* late packets: 1 to 19 behind, also across the wrap */
    CHECK(!artnet_sequence_is_newer(2, 1));
    CHECK(!artnet_sequence_is_newer(1, 255));
    CHECK(!artnet_sequence_is_newer(5, 250));
    CHECK(!artnet_sequence_is_newer(100, 81));
    CHECK(!artnet_sequence_is_newer(10, 246)); /* 19 behind across the wrap */
    /* 20 or more behind is a restarted sender, not a late packet */
    CHECK(artnet_sequence_is_newer(100, 80));
    CHECK(artnet_sequence_is_newer(10, 245));
    /* a repeat is accepted */
    CHECK(artnet_sequence_is_newer(7, 7));
    /* every pair: exactly the 19 values behind `last` are refused */
    for (unsigned last = 1; last <= 255; last++) {
        unsigned refused = 0;
        for (unsigned seq = 1; seq <= 255; seq++) {
            if (!artnet_sequence_is_newer((uint8_t)last, (uint8_t)seq)) {
                refused++;
            }
        }
        CHECK_EQ(refused, 19);
    }
}

const test_case_t artnet_tests[] = {
    {"sequence_order", test_sequence_order},
    {"valid_artdmx", test_valid_artdmx},
    {"truncated_artdmx", test_truncated_artdmx},
    {"bad_artdmx_fields", test_bad_artdmx_fields},
    {"other_opcodes_ignored", test_other_opcodes_ignored},
    {"artpoll", test_artpoll},
    {"poll_reply", test_poll_reply},
    {"poll_reply_limits", test_poll_reply_limits},
    {NULL, NULL},
};
