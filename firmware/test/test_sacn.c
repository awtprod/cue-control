#include <stdint.h>

#include "cue/sacn.h"
#include "harness.h"

static const uint8_t CID[16] = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16};

static void put16(uint8_t *p, uint16_t v)
{
    p[0] = (uint8_t)(v >> 8);
    p[1] = (uint8_t)v;
}

/* Builds a well-formed E1.31 data packet with `slots` slots. */
static size_t e131(uint8_t *b, uint16_t universe, uint16_t slots, uint8_t options, uint8_t start_code)
{
    size_t total = 126u + slots;
    memset(b, 0, total);
    put16(b + 0, 0x0010);
    put16(b + 2, 0x0000);
    memcpy(b + 4, "ASC-E1.17\0\0\0", 12);
    put16(b + 16, (uint16_t)(0x7000 | (total - 16)));
    b[21] = 0x04;
    memcpy(b + 22, CID, 16);
    put16(b + 38, (uint16_t)(0x7000 | (total - 38)));
    b[43] = 0x02;
    memcpy(b + 44, "test source", 11);
    b[108] = 100;
    b[111] = 42;
    b[112] = options;
    put16(b + 113, universe);
    put16(b + 115, (uint16_t)(0x7000 | (total - 115)));
    b[117] = 0x02;
    b[118] = 0xA1;
    put16(b + 119, 0x0000);
    put16(b + 121, 0x0001);
    put16(b + 123, (uint16_t)(slots + 1));
    b[125] = start_code;
    for (uint16_t i = 0; i < slots; i++) {
        b[126 + i] = (uint8_t)(255 - i);
    }
    return total;
}

static void test_valid_data_packet(void)
{
    uint8_t b[SACN_MAX_PACKET_LEN];
    sacn_packet_t p;
    size_t n = e131(b, 1, 512, 0, 0);
    CHECK_EQ(n, 638);
    CHECK_EQ(sacn_parse(b, n, &p), SACN_DATA);
    CHECK_EQ(p.universe, 1);
    CHECK_EQ(p.priority, 100);
    CHECK_EQ(p.sequence, 42);
    CHECK_EQ(p.slot_count, 512);
    CHECK(p.slots == b + 126);
    CHECK_MEM(p.cid, CID, 16);

    n = e131(b, 63999, 10, 0, 0);
    CHECK_EQ(sacn_parse(b, n, &p), SACN_DATA);
    CHECK_EQ(p.universe, 63999);
    CHECK_EQ(p.slot_count, 10);
    CHECK_EQ(p.slots[9], 246);

    /* start code only */
    n = e131(b, 7, 0, 0, 0);
    CHECK_EQ(sacn_parse(b, n, &p), SACN_DATA);
    CHECK_EQ(p.slot_count, 0);
}

static void test_truncated(void)
{
    uint8_t b[SACN_MAX_PACKET_LEN];
    sacn_packet_t p;
    size_t n = e131(b, 1, 512, 0, 0);
    CHECK_EQ(sacn_parse(b, n - 1, &p), SACN_INVALID);
    CHECK_EQ(sacn_parse(b, 125, &p), SACN_INVALID);
    CHECK_EQ(sacn_parse(b, 37, &p), SACN_INVALID);
    CHECK_EQ(sacn_parse(NULL, n, &p), SACN_INVALID);
}

static void test_wrong_identifier_and_vectors(void)
{
    uint8_t b[SACN_MAX_PACKET_LEN];
    sacn_packet_t p;
    size_t n;

    n = e131(b, 1, 512, 0, 0);
    b[8] = 'X'; /* ACN packet identifier */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);

    n = e131(b, 1, 512, 0, 0);
    b[1] = 0x11; /* preamble size */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);

    n = e131(b, 1, 512, 0, 0);
    b[21] = 0x03; /* root vector */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);

    n = e131(b, 1, 512, 0, 0);
    b[21] = 0x08; /* VECTOR_ROOT_E131_EXTENDED (sync / discovery) */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_IGNORED);

    n = e131(b, 1, 512, 0, 0);
    b[43] = 0x01; /* framing vector */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);

    n = e131(b, 1, 512, 0, 0);
    b[117] = 0x01; /* DMP vector */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);

    n = e131(b, 1, 512, 0, 0);
    b[118] = 0xA0; /* address & data type */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);

    n = e131(b, 1, 512, 0, 0);
    b[120] = 0x01; /* first property address */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);

    n = e131(b, 1, 512, 0, 0);
    b[122] = 0x02; /* address increment */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);

    n = e131(b, 1, 512, 0, 0);
    b[16] = 0x60; /* flags nibble must be 0x7 */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);
}

static void test_lengths(void)
{
    uint8_t b[SACN_MAX_PACKET_LEN + 4];
    sacn_packet_t p;
    size_t n;

    n = e131(b, 1, 512, 0, 0);
    put16(b + 123, 514); /* property count above 513 */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);

    n = e131(b, 1, 512, 0, 0);
    put16(b + 123, 0);
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);

    n = e131(b, 1, 100, 0, 0);
    put16(b + 115, (uint16_t)(0x7000 | (n - 115 + 1))); /* DMP length disagrees */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);

    n = e131(b, 1, 100, 0, 0);
    put16(b + 38, (uint16_t)(0x7000 | (n - 38 - 1))); /* framing length disagrees */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);

    n = e131(b, 1, 100, 0, 0);
    put16(b + 16, (uint16_t)(0x7000 | 0x0FFF)); /* root length beyond datagram */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);

    /* count larger than the datagram */
    n = e131(b, 1, 100, 0, 0);
    put16(b + 123, 102);
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);
}

static void test_field_ranges(void)
{
    uint8_t b[SACN_MAX_PACKET_LEN];
    sacn_packet_t p;
    size_t n = e131(b, 0, 10, 0, 0);
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID); /* universe 0 */
    n = e131(b, 64000, 10, 0, 0);
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID);
    n = e131(b, 1, 10, 0, 0);
    b[108] = 201;
    CHECK_EQ(sacn_parse(b, n, &p), SACN_INVALID); /* priority > 200 */
}

static void test_options_and_start_code(void)
{
    uint8_t b[SACN_MAX_PACKET_LEN];
    sacn_packet_t p;
    size_t n = e131(b, 1, 512, SACN_OPT_PREVIEW, 0);
    CHECK_EQ(sacn_parse(b, n, &p), SACN_IGNORED);

    n = e131(b, 1, 512, SACN_OPT_TERMINATED, 0);
    CHECK_EQ(sacn_parse(b, n, &p), SACN_TERMINATED);
    CHECK_MEM(p.cid, CID, 16);
    CHECK(p.slots == NULL);

    n = e131(b, 1, 512, 0, 0xDD); /* per-address priority */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_IGNORED);

    n = e131(b, 1, 512, 0x20, 0); /* force-synchronization bit alone is still data */
    CHECK_EQ(sacn_parse(b, n, &p), SACN_DATA);
}

static void test_sequence(void)
{
    CHECK(sacn_sequence_is_newer(10, 11));
    CHECK(!sacn_sequence_is_newer(10, 10));
    CHECK(!sacn_sequence_is_newer(10, 9));
    CHECK(!sacn_sequence_is_newer(10, (uint8_t)(10 - 19)));
    CHECK(sacn_sequence_is_newer(10, (uint8_t)(10 - 20))); /* treated as a restart */
    CHECK(sacn_sequence_is_newer(250, 2));                 /* wrap-around */
    CHECK(!sacn_sequence_is_newer(2, 250));
}

static void test_multicast_group(void)
{
    CHECK_EQ(sacn_multicast_group(1), 0xEFFF0001u);
    CHECK_EQ(sacn_multicast_group(0x1234), 0xEFFF1234u);
    CHECK_EQ(sacn_multicast_group(63999), 0xEFFFF9FFu);
    CHECK_EQ(sacn_multicast_group(0), 0);
    CHECK_EQ(sacn_multicast_group(64000), 0);
}

const test_case_t sacn_tests[] = {
    {"valid_data_packet", test_valid_data_packet},
    {"truncated", test_truncated},
    {"wrong_identifier_and_vectors", test_wrong_identifier_and_vectors},
    {"lengths", test_lengths},
    {"field_ranges", test_field_ranges},
    {"options_and_start_code", test_options_and_start_code},
    {"sequence", test_sequence},
    {"multicast_group", test_multicast_group},
    {NULL, NULL},
};
