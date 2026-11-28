#include <stdint.h>
#include <stdlib.h>

#include "cue/enttec_pro.h"
#include "harness.h"

#define MAX_MSGS 16

typedef struct {
    int count;
    uint8_t label[MAX_MSGS];
    uint16_t len[MAX_MSGS];
    uint8_t data[MAX_MSGS][ENTTEC_MAX_DATA];
} sink_t;

static void sink_fn(void *ctx, uint8_t label, const uint8_t *data, uint16_t len)
{
    sink_t *s = ctx;
    if (s->count < MAX_MSGS) {
        s->label[s->count] = label;
        s->len[s->count] = len;
        memcpy(s->data[s->count], data, len);
    }
    s->count++;
}

static enttec_parser_t parser;
static sink_t sink;

static void reset(void)
{
    enttec_parser_init(&parser);
    memset(&sink, 0, sizeof(sink));
}

static size_t feed(const uint8_t *b, size_t n)
{
    return enttec_parser_feed(&parser, b, n, sink_fn, &sink);
}

/* Builds a label 6 frame with start code 0 and `slots` ramp values. */
static size_t dmx_frame(uint8_t *out, uint16_t slots, uint8_t seed)
{
    uint8_t data[ENTTEC_MAX_DMX_DATA];
    data[0] = 0;
    for (uint16_t i = 0; i < slots; i++) {
        data[1 + i] = (uint8_t)(seed + i);
    }
    return enttec_encode(ENTTEC_LABEL_SEND_DMX, data, (uint16_t)(slots + 1), out, ENTTEC_MAX_FRAME);
}

static void test_valid_full_frame(void)
{
    reset();
    uint8_t f[ENTTEC_MAX_FRAME];
    size_t n = dmx_frame(f, 512, 3);
    CHECK_EQ(n, 518);
    CHECK_EQ(f[0], 0x7E);
    CHECK_EQ(f[1], 6);
    CHECK_EQ(f[2], 0x01); /* 513 = 0x0201 */
    CHECK_EQ(f[3], 0x02);
    CHECK_EQ(f[517], 0xE7);
    CHECK_EQ(feed(f, n), 1);
    CHECK_EQ(sink.count, 1);
    CHECK_EQ(sink.label[0], 6);
    CHECK_EQ(sink.len[0], 513);
    CHECK_MEM(sink.data[0], f + 4, 513);
    CHECK_EQ(parser.frames_ok, 1);
    CHECK_EQ(parser.frames_bad, 0);
}

static void test_frame_split_across_reads(void)
{
    uint8_t f[ENTTEC_MAX_FRAME];
    size_t n = dmx_frame(f, 512, 9);
    /* byte by byte */
    reset();
    for (size_t i = 0; i < n; i++) {
        CHECK_EQ(feed(f + i, 1), i == n - 1 ? 1 : 0);
    }
    CHECK_EQ(sink.count, 1);
    CHECK_MEM(sink.data[0], f + 4, 513);
    /* uneven chunks, splitting the header and the end delimiter */
    reset();
    size_t cuts[] = {1, 3, 4, 200, 517, 518};
    size_t prev = 0;
    for (size_t c = 0; c < sizeof(cuts) / sizeof(cuts[0]); c++) {
        feed(f + prev, cuts[c] - prev);
        prev = cuts[c];
    }
    CHECK_EQ(sink.count, 1);
    CHECK_EQ(sink.len[0], 513);
    CHECK_MEM(sink.data[0], f + 4, 513);
}

static void test_back_to_back_frames(void)
{
    reset();
    uint8_t buf[2 * ENTTEC_MAX_FRAME];
    size_t a = dmx_frame(buf, 24, 1);
    size_t b = dmx_frame(buf + a, 100, 50);
    CHECK_EQ(feed(buf, a + b), 2);
    CHECK_EQ(sink.len[0], 25);
    CHECK_EQ(sink.len[1], 101);
    CHECK_EQ(sink.data[1][1], 50);
}

static void test_zero_length_message(void)
{
    reset();
    uint8_t f[8];
    size_t n = enttec_encode(ENTTEC_LABEL_GET_SERIAL, NULL, 0, f, sizeof(f));
    CHECK_EQ(n, 5);
    const uint8_t expect[] = {0x7E, 10, 0, 0, 0xE7};
    CHECK_MEM(f, expect, 5);
    CHECK_EQ(feed(f, n), 1);
    CHECK_EQ(sink.label[0], 10);
    CHECK_EQ(sink.len[0], 0);
}

static void test_garbage_before_frame_is_skipped(void)
{
    reset();
    uint8_t buf[600];
    const uint8_t junk[] = {0x00, 0xFF, 0xE7, 0x12, 0x06, 0x01, 0x02};
    memcpy(buf, junk, sizeof(junk));
    size_t n = dmx_frame(buf + sizeof(junk), 30, 7);
    CHECK_EQ(feed(buf, sizeof(junk) + n), 1);
    CHECK_EQ(sink.len[0], 31);
    CHECK_EQ(parser.bytes_skipped, sizeof(junk));
}

static void test_oversized_length_rejected_and_resyncs(void)
{
    reset();
    /* 0x7E, label, length 601 */
    uint8_t buf[700];
    size_t k = 0;
    buf[k++] = 0x7E;
    buf[k++] = 6;
    buf[k++] = 0x59; /* 601 = 0x0259 */
    buf[k++] = 0x02;
    k += dmx_frame(buf + k, 12, 0);
    CHECK_EQ(feed(buf, k), 1);
    CHECK_EQ(parser.frames_bad, 1);
    CHECK_EQ(sink.count, 1);
    CHECK_EQ(sink.label[0], 6);
    CHECK_EQ(sink.len[0], 13);
}

static void test_som_inside_bad_header_is_recovered(void)
{
    reset();
    /* The fake SOM's "length" bytes are the start of the real frame:
     * 7E 99 [7E 06] -> length 0x067E, too large; parsing must resume at the
     * second 7E, not after it. */
    uint8_t buf[64];
    size_t k = 0;
    buf[k++] = 0x7E;
    buf[k++] = 0x99;
    k += dmx_frame(buf + k, 4, 0x40);
    CHECK_EQ(feed(buf, k), 1);
    CHECK_EQ(sink.label[0], 6);
    CHECK_EQ(sink.len[0], 5);
    CHECK_EQ(sink.data[0][1], 0x40);
}

static void test_real_frame_swallowed_by_fake_frame_is_recovered(void)
{
    reset();
    /* Fake header announces 8 data bytes; the real frame (7 bytes) plus the
     * first byte of a second real frame fill them; the byte where 0xE7 is
     * expected is not 0xE7, so the parser re-scans and finds both frames. */
    uint8_t buf[64];
    size_t k = 0;
    const uint8_t fake[] = {0x7E, 0x99, 0x08, 0x00};
    memcpy(buf, fake, sizeof(fake));
    k += sizeof(fake);
    const uint8_t real1[] = {0x7E, 0x06, 0x02, 0x00, 0x00, 0x05, 0xE7};
    const uint8_t real2[] = {0x7E, 0x06, 0x02, 0x00, 0x00, 0x07, 0xE7};
    memcpy(buf + k, real1, sizeof(real1));
    k += sizeof(real1);
    memcpy(buf + k, real2, sizeof(real2));
    k += sizeof(real2);
    CHECK_EQ(feed(buf, k), 2);
    CHECK_EQ(sink.count, 2);
    CHECK_EQ(sink.data[0][1], 0x05);
    CHECK_EQ(sink.data[1][1], 0x07);
    CHECK_EQ(parser.frames_bad, 1);
}

static void test_missing_end_delimiter(void)
{
    reset();
    uint8_t f[ENTTEC_MAX_FRAME];
    size_t n = dmx_frame(f, 10, 0);
    f[n - 1] = 0x00; /* corrupt EOM */
    CHECK_EQ(feed(f, n), 0);
    CHECK_EQ(parser.frames_bad, 1);
    /* The next good frame still parses. */
    n = dmx_frame(f, 10, 0);
    CHECK_EQ(feed(f, n), 1);
}

static void test_max_length_boundary(void)
{
    reset();
    uint8_t data[ENTTEC_MAX_DATA];
    memset(data, 0xAB, sizeof(data));
    uint8_t f[ENTTEC_MAX_FRAME + 1];
    CHECK_EQ(enttec_encode(42, data, ENTTEC_MAX_DATA, f, sizeof(f)), 605);
    CHECK_EQ(feed(f, 605), 1);
    CHECK_EQ(sink.len[0], 600);
    /* Encoder refuses oversize payloads and short buffers. */
    uint8_t big[ENTTEC_MAX_DATA + 1] = {0};
    CHECK_EQ(enttec_encode(42, big, ENTTEC_MAX_DATA + 1, f, sizeof(f)), 0);
    CHECK_EQ(enttec_encode(42, data, 10, f, 14), 0);
}

static void test_random_garbage_never_breaks_stream(void)
{
    reset();
    uint32_t x = 12345u;
    uint8_t junk[4096];
    for (size_t i = 0; i < sizeof(junk); i++) {
        x = x * 1103515245u + 12345u;
        junk[i] = (uint8_t)(x >> 16);
        if (i % 97 == 0) {
            junk[i] = 0x7E; /* plenty of false starts */
        }
    }
    feed(junk, sizeof(junk));
    int before = sink.count;
    /* A false start can swallow at most one maximum frame (605 bytes) before
     * its missing end delimiter forces a re-scan, so after three real frames
     * (1554 bytes) at least two of them must have been delivered. */
    uint8_t f[ENTTEC_MAX_FRAME];
    size_t n = dmx_frame(f, 512, 77);
    int real = 0;
    for (int r = 0; r < 3; r++) {
        sink.count = 0;
        feed(f, n);
        for (int i = 0; i < sink.count && i < MAX_MSGS; i++) {
            if (sink.label[i] == 6 && sink.len[i] == 513 && memcmp(sink.data[i], f + 4, 513) == 0) {
                real++;
            }
        }
    }
    (void)before;
    CHECK(real >= 2);
    CHECK_EQ(parser.bytes_dropped, 0);
    CHECK(parser.pending_len == 0);
}

static const enttec_identity_t ID = {
    .firmware_lsb = 2, .firmware_msb = 1, .break_units = 16, .mab_units = 2, .rate_pps = 40, .serial = 12345678u};

static void test_handle_dmx(void)
{
    uint8_t reply[ENTTEC_MAX_REPLY];
    uint8_t data[ENTTEC_MAX_DMX_DATA + 1];
    memset(data, 0x11, sizeof(data));
    data[0] = 0;
    enttec_action_t a = enttec_handle(&ID, 6, data, 513, reply, sizeof(reply));
    CHECK_EQ(a.kind, ENTTEC_ACTION_DMX);
    CHECK_EQ(a.slot_count, 512);
    CHECK(a.slots == data + 1);
    /* short universe */
    a = enttec_handle(&ID, 6, data, 25, reply, sizeof(reply));
    CHECK_EQ(a.kind, ENTTEC_ACTION_DMX);
    CHECK_EQ(a.slot_count, 24);
    /* start code only */
    a = enttec_handle(&ID, 6, data, 1, reply, sizeof(reply));
    CHECK_EQ(a.kind, ENTTEC_ACTION_DMX);
    CHECK_EQ(a.slot_count, 0);
    /* too long, empty, non-zero start code */
    CHECK_EQ(enttec_handle(&ID, 6, data, 514, reply, sizeof(reply)).kind, ENTTEC_ACTION_NONE);
    CHECK_EQ(enttec_handle(&ID, 6, data, 0, reply, sizeof(reply)).kind, ENTTEC_ACTION_NONE);
    data[0] = 0xCC;
    CHECK_EQ(enttec_handle(&ID, 6, data, 513, reply, sizeof(reply)).kind, ENTTEC_ACTION_NONE);
    /* set widget parameters and unknown labels are ignored */
    CHECK_EQ(enttec_handle(&ID, 4, data, 5, reply, sizeof(reply)).kind, ENTTEC_ACTION_NONE);
    CHECK_EQ(enttec_handle(&ID, 7, data, 5, reply, sizeof(reply)).kind, ENTTEC_ACTION_NONE);
}

static void test_handle_get_widget_parameters(void)
{
    uint8_t reply[ENTTEC_MAX_REPLY];
    const uint8_t req0[] = {0x00, 0x00};
    enttec_action_t a = enttec_handle(&ID, 3, req0, 2, reply, sizeof(reply));
    CHECK_EQ(a.kind, ENTTEC_ACTION_REPLY);
    const uint8_t expect[] = {0x7E, 3, 5, 0, 2, 1, 16, 2, 40, 0xE7};
    CHECK_EQ(a.reply_len, sizeof(expect));
    CHECK_MEM(reply, expect, sizeof(expect));

    /* user configuration bytes are returned zero filled */
    const uint8_t req3[] = {0x03, 0x00};
    a = enttec_handle(&ID, 3, req3, 2, reply, sizeof(reply));
    CHECK_EQ(a.reply_len, 5 + 8);
    CHECK_EQ(reply[2], 8);
    CHECK_EQ(reply[9] | reply[10] | reply[11], 0);
    CHECK_EQ(reply[12], 0xE7);

    /* oversize request is clamped to 508 */
    const uint8_t req_big[] = {0x58, 0x02}; /* 600 */
    a = enttec_handle(&ID, 3, req_big, 2, reply, sizeof(reply));
    CHECK_EQ(a.reply_len, 5 + 5 + 508);
    CHECK_EQ(reply[2] | (reply[3] << 8), 513);

    /* request without the size field counts as size 0 */
    a = enttec_handle(&ID, 3, NULL, 0, reply, sizeof(reply));
    CHECK_EQ(a.reply_len, 10);

    /* reply buffer too small -> no reply rather than overflow */
    a = enttec_handle(&ID, 3, req0, 2, reply, 9);
    CHECK_EQ(a.kind, ENTTEC_ACTION_NONE);
}

static void test_handle_serial_number(void)
{
    uint8_t reply[ENTTEC_MAX_REPLY];
    enttec_action_t a = enttec_handle(&ID, 10, NULL, 0, reply, sizeof(reply));
    CHECK_EQ(a.kind, ENTTEC_ACTION_REPLY);
    const uint8_t expect[] = {0x7E, 10, 4, 0, 0x78, 0x56, 0x34, 0x12, 0xE7};
    CHECK_EQ(a.reply_len, sizeof(expect));
    CHECK_MEM(reply, expect, sizeof(expect));

    uint8_t bcd[4];
    enttec_serial_to_bcd(123456789u, bcd); /* only 8 digits fit */
    const uint8_t e2[] = {0x89, 0x67, 0x45, 0x23};
    CHECK_MEM(bcd, e2, 4);
    enttec_serial_to_bcd(7u, bcd);
    const uint8_t e3[] = {0x07, 0x00, 0x00, 0x00};
    CHECK_MEM(bcd, e3, 4);
}

const test_case_t enttec_tests[] = {
    {"valid_full_frame", test_valid_full_frame},
    {"frame_split_across_reads", test_frame_split_across_reads},
    {"back_to_back_frames", test_back_to_back_frames},
    {"zero_length_message", test_zero_length_message},
    {"garbage_before_frame_is_skipped", test_garbage_before_frame_is_skipped},
    {"oversized_length_rejected_and_resyncs", test_oversized_length_rejected_and_resyncs},
    {"som_inside_bad_header_is_recovered", test_som_inside_bad_header_is_recovered},
    {"real_frame_swallowed_by_fake_frame_is_recovered", test_real_frame_swallowed_by_fake_frame_is_recovered},
    {"missing_end_delimiter", test_missing_end_delimiter},
    {"max_length_boundary", test_max_length_boundary},
    {"random_garbage_never_breaks_stream", test_random_garbage_never_breaks_stream},
    {"handle_dmx", test_handle_dmx},
    {"handle_get_widget_parameters", test_handle_get_widget_parameters},
    {"handle_serial_number", test_handle_serial_number},
    {NULL, NULL},
};
