#include <stdint.h>

#include "cue/arbiter.h"
#include "harness.h"

static cue_arbiter_t arb;
static uint8_t out[CUE_DMX_SLOTS];
static uint8_t zeros[CUE_DMX_SLOTS];

static cue_src_id_t artnet_src(uint8_t last_octet)
{
    cue_src_id_t s;
    memset(&s, 0, sizeof(s));
    s.kind = CUE_SRC_ARTNET;
    s.id[0] = 192;
    s.id[1] = 168;
    s.id[2] = 1;
    s.id[3] = last_octet;
    return s;
}

static cue_src_id_t sacn_src(uint8_t cid0)
{
    cue_src_id_t s;
    memset(&s, 0, sizeof(s));
    s.kind = CUE_SRC_SACN;
    s.id[0] = cid0;
    return s;
}

static void fill(uint8_t *b, size_t n, uint8_t v)
{
    memset(b, v, n);
}

/* Resolves at `now` and checks every slot equals `v`. */
static int look_is(uint32_t now, uint8_t v)
{
    cue_arb_resolve(&arb, now, out);
    for (size_t i = 0; i < CUE_DMX_SLOTS; i++) {
        if (out[i] != v) {
            return 0;
        }
    }
    return 1;
}

static void test_initial_output_is_zero(void)
{
    cue_arb_init(&arb);
    memset(out, 0xAA, sizeof(out));
    CHECK_EQ(cue_arb_resolve(&arb, 1000, out), CUE_OWNER_NONE);
    CHECK_MEM(out, zeros, CUE_DMX_SLOTS);
    CHECK_EQ(cue_arb_owner(&arb, 999999), CUE_OWNER_NONE);
}

static void test_short_frames_zero_fill(void)
{
    uint8_t d[CUE_DMX_SLOTS];
    cue_arb_init(&arb);
    fill(d, sizeof(d), 0x55);
    cue_arb_usb_frame(&arb, d, 512, 0);
    CHECK(look_is(1, 0x55));
    fill(d, sizeof(d), 0x22);
    cue_arb_usb_frame(&arb, d, 24, 10);
    cue_arb_resolve(&arb, 11, out);
    CHECK_EQ(out[0], 0x22);
    CHECK_EQ(out[23], 0x22);
    CHECK_EQ(out[24], 0); /* not the 0x55 from the previous frame */
    CHECK_EQ(out[511], 0);
    /* same for network frames, and for zero-slot frames */
    cue_src_id_t a = artnet_src(1);
    cue_arb_init(&arb);
    CHECK(cue_arb_net_frame(&arb, &a, d, 512, -1, 0));
    CHECK(cue_arb_net_frame(&arb, &a, d, 3, -1, 5));
    cue_arb_resolve(&arb, 6, out);
    CHECK_EQ(out[2], 0x22);
    CHECK_EQ(out[3], 0);
    CHECK(cue_arb_net_frame(&arb, &a, d, 0, -1, 7));
    CHECK(look_is(8, 0));
    /* oversize input is truncated, not overflowed */
    uint8_t big[600];
    fill(big, sizeof(big), 9);
    cue_arb_usb_frame(&arb, big, sizeof(big), 9);
    CHECK(look_is(10, 9));
}

static void test_usb_freshness_boundary(void)
{
    uint8_t d[CUE_DMX_SLOTS];
    cue_arb_init(&arb);
    fill(d, sizeof(d), 7);
    cue_arb_usb_frame(&arb, d, 512, 1000);
    CHECK_EQ(cue_arb_owner(&arb, 1000 + 2499), CUE_OWNER_USB);
    CHECK_EQ(cue_arb_owner(&arb, 1000 + 2500), CUE_OWNER_HOLD);
    /* hold keeps the USB look */
    CHECK(look_is(1000 + 10000, 7));
}

static void test_usb_overrides_network(void)
{
    uint8_t n[CUE_DMX_SLOTS], u[CUE_DMX_SLOTS];
    fill(n, sizeof(n), 0x10);
    fill(u, sizeof(u), 0x20);
    cue_src_id_t a = artnet_src(5);
    cue_arb_init(&arb);
    CHECK(cue_arb_net_frame(&arb, &a, n, 512, -1, 0));
    CHECK_EQ(cue_arb_resolve(&arb, 1, out), CUE_OWNER_NETWORK);
    CHECK_EQ(out[0], 0x10);
    cue_arb_usb_frame(&arb, u, 512, 100);
    CHECK_EQ(cue_arb_resolve(&arb, 101, out), CUE_OWNER_USB);
    CHECK_EQ(out[0], 0x20);
    /* network keeps sending while USB owns: accepted, but USB still wins */
    CHECK(cue_arb_net_frame(&arb, &a, n, 512, -1, 2000));
    CHECK_EQ(cue_arb_resolve(&arb, 2001, out), CUE_OWNER_USB);
    CHECK_EQ(out[0], 0x20);
    /* USB goes stale while the network is fresh: network takes the output */
    CHECK(cue_arb_net_frame(&arb, &a, n, 512, -1, 2590));
    CHECK_EQ(cue_arb_resolve(&arb, 2600, out), CUE_OWNER_NETWORK);
    CHECK_EQ(out[0], 0x10);
    /* USB comes back: immediately owns again */
    cue_arb_usb_frame(&arb, u, 512, 2700);
    CHECK_EQ(cue_arb_resolve(&arb, 2700, out), CUE_OWNER_USB);
}

static void test_network_takeover_needs_silence(void)
{
    uint8_t d1[CUE_DMX_SLOTS], d2[CUE_DMX_SLOTS];
    fill(d1, sizeof(d1), 1);
    fill(d2, sizeof(d2), 2);
    cue_src_id_t a = artnet_src(1);
    cue_src_id_t b = sacn_src(9);
    cue_arb_init(&arb);
    CHECK(cue_arb_net_frame(&arb, &a, d1, 512, -1, 0));
    /* b is rejected while a is fresh, right up to 2499 ms of silence */
    CHECK(!cue_arb_net_frame(&arb, &b, d2, 512, 1, 100));
    CHECK(!cue_arb_net_frame(&arb, &b, d2, 512, 2, 2499));
    CHECK_EQ(cue_arb_net_kind(&arb, 2499), CUE_SRC_ARTNET);
    CHECK(look_is(2499, 1));
    /* a keeps refreshing, which extends its hold */
    CHECK(cue_arb_net_frame(&arb, &a, d1, 512, -1, 2000));
    CHECK(!cue_arb_net_frame(&arb, &b, d2, 512, 3, 4499));
    /* after 2500 ms of silence from a, b takes over */
    CHECK(cue_arb_net_frame(&arb, &b, d2, 512, 4, 4500));
    CHECK_EQ(cue_arb_net_kind(&arb, 4500), CUE_SRC_SACN);
    CHECK(look_is(4500, 2));
    /* and now a is the one locked out */
    CHECK(!cue_arb_net_frame(&arb, &a, d1, 512, -1, 4600));
    CHECK(look_is(4600, 2));
}

static void test_same_address_different_protocol_is_different_source(void)
{
    uint8_t d[CUE_DMX_SLOTS] = {0};
    cue_src_id_t a = artnet_src(1);
    cue_src_id_t s = a;
    s.kind = CUE_SRC_SACN;
    cue_arb_init(&arb);
    CHECK(cue_arb_net_frame(&arb, &a, d, 512, -1, 0));
    CHECK(!cue_arb_net_frame(&arb, &s, d, 512, 0, 10));
    cue_src_id_t usb = {.kind = CUE_SRC_USB};
    CHECK(!cue_arb_net_frame(&arb, &usb, d, 512, -1, 10));
}

static void test_terminate_releases_and_holds(void)
{
    uint8_t d1[CUE_DMX_SLOTS], d2[CUE_DMX_SLOTS];
    fill(d1, sizeof(d1), 0x31);
    fill(d2, sizeof(d2), 0x32);
    cue_src_id_t s = sacn_src(1);
    cue_src_id_t other = sacn_src(2);
    cue_arb_init(&arb);
    CHECK(cue_arb_net_frame(&arb, &s, d1, 512, 10, 0));
    /* a non-holder's terminate changes nothing */
    CHECK(!cue_arb_net_terminate(&arb, &other, 50));
    CHECK_EQ(cue_arb_owner(&arb, 60), CUE_OWNER_NETWORK);
    /* the holder terminates: output holds the last look */
    CHECK(cue_arb_net_terminate(&arb, &s, 100));
    CHECK_EQ(cue_arb_resolve(&arb, 101, out), CUE_OWNER_HOLD);
    CHECK_EQ(out[0], 0x31);
    /* another source may take over immediately, without the 2.5 s wait */
    CHECK(cue_arb_net_frame(&arb, &other, d2, 512, 0, 150));
    CHECK(look_is(150, 0x32));
}

static void test_hold_after_total_loss(void)
{
    uint8_t d[CUE_DMX_SLOTS];
    fill(d, sizeof(d), 0x77);
    cue_src_id_t a = artnet_src(3);
    cue_arb_init(&arb);
    CHECK(cue_arb_net_frame(&arb, &a, d, 512, -1, 0));
    CHECK_EQ(cue_arb_resolve(&arb, 2499, out), CUE_OWNER_NETWORK);
    CHECK_EQ(cue_arb_resolve(&arb, 2500, out), CUE_OWNER_HOLD);
    CHECK(look_is(60000, 0x77));
    CHECK_EQ(cue_arb_net_kind(&arb, 2500), CUE_SRC_NONE);
    /* the silent holder may resume (nobody else took over) */
    fill(d, sizeof(d), 0x78);
    CHECK(cue_arb_net_frame(&arb, &a, d, 512, -1, 70000));
    CHECK(look_is(70000, 0x78));
}

static void test_hold_keeps_most_recent_owner_look(void)
{
    /* Network output, then USB output, then everything stops: the held look
     * is the USB one (the last thing transmitted), not the older network one. */
    uint8_t n[CUE_DMX_SLOTS], u[CUE_DMX_SLOTS];
    fill(n, sizeof(n), 0x01);
    fill(u, sizeof(u), 0x02);
    cue_src_id_t a = artnet_src(4);
    cue_arb_init(&arb);
    CHECK(cue_arb_net_frame(&arb, &a, n, 512, -1, 0));
    CHECK(look_is(0, 0x01));
    cue_arb_usb_frame(&arb, u, 512, 1000);
    CHECK(look_is(1000, 0x02));
    /* at 3500 USB is stale and the network has been silent since 0 */
    CHECK_EQ(cue_arb_resolve(&arb, 3500, out), CUE_OWNER_HOLD);
    CHECK_EQ(out[0], 0x02);
}

static void test_sequence_checks(void)
{
    uint8_t d[CUE_DMX_SLOTS];
    fill(d, sizeof(d), 5);
    cue_src_id_t s = sacn_src(1);
    cue_src_id_t t = sacn_src(2);
    cue_arb_init(&arb);
    CHECK(cue_arb_net_frame(&arb, &s, d, 512, 100, 0));
    CHECK(cue_arb_net_frame(&arb, &s, d, 512, 101, 10));
    /* duplicate and late packets are dropped and do not refresh the holder */
    CHECK(!cue_arb_net_frame(&arb, &s, d, 512, 101, 2000));
    CHECK(!cue_arb_net_frame(&arb, &s, d, 512, 95, 2005));
    CHECK_EQ(cue_arb_owner(&arb, 2509), CUE_OWNER_NETWORK);
    CHECK_EQ(cue_arb_owner(&arb, 2510), CUE_OWNER_HOLD);
    /* a new holder starts with no sequence history */
    CHECK(cue_arb_net_frame(&arb, &t, d, 512, 3, 2510));
    CHECK(cue_arb_net_frame(&arb, &t, d, 512, 4, 2520));
    /* a large jump forward is a newer packet */
    CHECK(cue_arb_net_frame(&arb, &t, d, 512, 200, 2530));
    /* s, silent but no longer the holder, is locked out while t is fresh */
    CHECK(!cue_arb_net_frame(&arb, &s, d, 512, 102, 2540));
}

/* Art-Net: the look that stays on the output is the newest one sent, whatever
 * order the datagrams arrive in. */
static void test_artnet_late_frame_cannot_undo_newer_look(void)
{
    uint8_t old_look[CUE_DMX_SLOTS], new_look[CUE_DMX_SLOTS];
    fill(old_look, sizeof(old_look), 0xFF);
    fill(new_look, sizeof(new_look), 0x00);
    cue_src_id_t a = artnet_src(1);
    cue_arb_init(&arb);
    /* normal order */
    CHECK(cue_arb_net_frame(&arb, &a, old_look, 512, 9, 0));
    CHECK(cue_arb_net_frame(&arb, &a, old_look, 512, 10, 25));
    /* 11 (old look) and 12 (new look) are delivered reversed; 11 is the last
     * packet to arrive and nothing follows it */
    CHECK(cue_arb_net_frame(&arb, &a, new_look, 512, 12, 50));
    CHECK(!cue_arb_net_frame(&arb, &a, old_look, 512, 11, 51));
    CHECK(look_is(60, 0x00));
    /* ... so the held look is the new one, and the late packet did not
     * extend the holder's 2.5 s */
    CHECK_EQ(cue_arb_resolve(&arb, 2550, out), CUE_OWNER_HOLD);
    CHECK_EQ(out[0], 0x00);
}

static void test_artnet_sequence_wrap(void)
{
    uint8_t x[CUE_DMX_SLOTS], y[CUE_DMX_SLOTS];
    fill(x, sizeof(x), 1);
    fill(y, sizeof(y), 2);
    cue_src_id_t a = artnet_src(1);
    cue_arb_init(&arb);
    /* a full trip round the sequence, as the app sends it: 1..255, 1, 2 */
    uint32_t now = 0;
    for (int seq = 1; seq <= 255; seq++) {
        CHECK(cue_arb_net_frame(&arb, &a, x, 512, seq, now += 25));
    }
    CHECK(cue_arb_net_frame(&arb, &a, x, 512, 1, now += 25));
    CHECK(cue_arb_net_frame(&arb, &a, x, 512, 2, now += 25));
    /* reversed delivery across the wrap: 254 (x), then 1 (y) before 255 (x) */
    cue_arb_init(&arb);
    CHECK(cue_arb_net_frame(&arb, &a, x, 512, 254, 0));
    CHECK(cue_arb_net_frame(&arb, &a, y, 512, 1, 25));
    CHECK(!cue_arb_net_frame(&arb, &a, x, 512, 255, 26));
    CHECK(look_is(30, 2));
}

static void test_artnet_sequence_disabled(void)
{
    uint8_t x[CUE_DMX_SLOTS], y[CUE_DMX_SLOTS];
    fill(x, sizeof(x), 1);
    fill(y, sizeof(y), 2);
    cue_src_id_t a = artnet_src(1);
    cue_arb_init(&arb);
    /* sequence 0 on every packet: all accepted, last arrival wins */
    for (uint32_t i = 0; i < 300; i++) {
        CHECK(cue_arb_net_frame(&arb, &a, (i & 1) ? y : x, 512, 0, i * 25));
    }
    CHECK(look_is(300 * 25, 2));
    /* a sender that turns sequencing off and on again is not compared with
     * the numbers it used before */
    cue_arb_init(&arb);
    CHECK(cue_arb_net_frame(&arb, &a, x, 512, 50, 0));
    CHECK(cue_arb_net_frame(&arb, &a, x, 512, 0, 25));
    CHECK(cue_arb_net_frame(&arb, &a, y, 512, 45, 50));
    CHECK(!cue_arb_net_frame(&arb, &a, x, 512, 44, 75));
    CHECK(look_is(80, 2));
    /* sACN sequence 0 is an ordinary number: 255 -> 0 is in order, 0 after 1 is late */
    cue_src_id_t s = sacn_src(1);
    cue_arb_init(&arb);
    CHECK(cue_arb_net_frame(&arb, &s, x, 512, 255, 0));
    CHECK(cue_arb_net_frame(&arb, &s, x, 512, 0, 25));
    CHECK(cue_arb_net_frame(&arb, &s, x, 512, 1, 50));
    CHECK(!cue_arb_net_frame(&arb, &s, x, 512, 0, 75));
}

static void test_artnet_restart_and_repeats(void)
{
    uint8_t x[CUE_DMX_SLOTS], y[CUE_DMX_SLOTS];
    fill(x, sizeof(x), 1);
    fill(y, sizeof(y), 2);
    cue_src_id_t a = artnet_src(1);
    cue_src_id_t b = artnet_src(2);
    cue_arb_init(&arb);
    /* a repeated sequence number is accepted */
    CHECK(cue_arb_net_frame(&arb, &a, x, 512, 7, 0));
    CHECK(cue_arb_net_frame(&arb, &a, y, 512, 7, 25));
    CHECK(look_is(30, 2));
    /* the app restarts and counts from 1 again while the dongle remembers 7:
     * its first packets look late, but they do not keep the slot alive, so
     * after 2.5 s without an accepted packet the sender is taken as new */
    CHECK(!cue_arb_net_frame(&arb, &a, x, 512, 1, 50));
    CHECK(!cue_arb_net_frame(&arb, &a, x, 512, 6, 175));
    CHECK(cue_arb_net_frame(&arb, &a, x, 512, 8, 225)); /* caught up after 7 packets */
    cue_arb_init(&arb);
    CHECK(cue_arb_net_frame(&arb, &a, y, 512, 7, 0));
    CHECK(!cue_arb_net_frame(&arb, &a, x, 512, 3, 2499));
    CHECK(cue_arb_net_frame(&arb, &a, x, 512, 3, 2500));
    CHECK(look_is(2500, 1));
    /* another controller taking a stale slot starts with no history */
    CHECK(cue_arb_net_frame(&arb, &b, y, 512, 2, 5000));
}

#define MS_2POW32 ((uint64_t)1 << 32) /* 49.7 days of milliseconds */

static void test_times_across_2pow32_ms(void)
{
    uint8_t d[CUE_DMX_SLOTS] = {0};
    cue_src_id_t a = artnet_src(1);
    cue_src_id_t b = artnet_src(2);
    cue_arb_init(&arb);
    uint64_t t0 = MS_2POW32 - 1024u; /* 1024 ms before a 32-bit clock would wrap */
    cue_arb_usb_frame(&arb, d, 512, t0);
    CHECK(cue_arb_net_frame(&arb, &a, d, 512, -1, t0));
    uint64_t t1 = t0 + 2000u; /* past 2^32 */
    CHECK(t1 > MS_2POW32);
    CHECK_EQ(cue_arb_owner(&arb, t1), CUE_OWNER_USB);
    CHECK(!cue_arb_net_frame(&arb, &b, d, 512, -1, t1));
    CHECK_EQ(cue_arb_owner(&arb, t0 + 2499u), CUE_OWNER_USB);
    CHECK_EQ(cue_arb_owner(&arb, t0 + 2500u), CUE_OWNER_HOLD);
    CHECK(cue_arb_net_frame(&arb, &b, d, 512, -1, t0 + 2500u));
}

static void test_stale_usb_stays_stale_after_2pow32_ms(void)
{
    /* USB sent once, long ago. Exactly 2^32 ms (+500) later a network source
     * is live. A 32-bit millisecond clock would see the USB frame as 500 ms
     * old and let it override the network for 2 s; it must stay stale. */
    uint8_t u[CUE_DMX_SLOTS], n[CUE_DMX_SLOTS];
    fill(u, sizeof(u), 0xAA);
    fill(n, sizeof(n), 0x55);
    cue_src_id_t a = artnet_src(7);
    cue_arb_init(&arb);
    cue_arb_usb_frame(&arb, u, 512, 1000);
    uint64_t later = MS_2POW32 + 1000u;
    CHECK(cue_arb_net_frame(&arb, &a, n, 512, -1, later));
    CHECK_EQ(cue_arb_resolve(&arb, later + 500u, out), CUE_OWNER_NETWORK);
    CHECK_EQ(out[0], 0x55);
    /* and a network holder stale for 2^32 ms cannot block a newcomer either */
    cue_src_id_t b = artnet_src(8);
    CHECK(cue_arb_net_frame(&arb, &b, n, 512, -1, later + MS_2POW32 + 100u));
}

const test_case_t arbiter_tests[] = {
    {"initial_output_is_zero", test_initial_output_is_zero},
    {"short_frames_zero_fill", test_short_frames_zero_fill},
    {"usb_freshness_boundary", test_usb_freshness_boundary},
    {"usb_overrides_network", test_usb_overrides_network},
    {"network_takeover_needs_silence", test_network_takeover_needs_silence},
    {"same_address_different_protocol", test_same_address_different_protocol_is_different_source},
    {"terminate_releases_and_holds", test_terminate_releases_and_holds},
    {"hold_after_total_loss", test_hold_after_total_loss},
    {"hold_keeps_most_recent_owner_look", test_hold_keeps_most_recent_owner_look},
    {"sequence_checks", test_sequence_checks},
    {"artnet_late_frame_cannot_undo_newer_look", test_artnet_late_frame_cannot_undo_newer_look},
    {"artnet_sequence_wrap", test_artnet_sequence_wrap},
    {"artnet_sequence_disabled", test_artnet_sequence_disabled},
    {"artnet_restart_and_repeats", test_artnet_restart_and_repeats},
    {"times_across_2pow32_ms", test_times_across_2pow32_ms},
    {"stale_usb_stays_stale_after_2pow32_ms", test_stale_usb_stays_stale_after_2pow32_ms},
    {NULL, NULL},
};
