#include "cue/status.h"
#include "harness.h"

static int same(cue_rgb_t a, cue_rgb_t b)
{
    return a.r == b.r && a.g == b.g && a.b == b.b;
}

static void test_select(void)
{
    CHECK_EQ(cue_led_select(false, CUE_OWNER_NONE), CUE_LED_NO_LINK);
    CHECK_EQ(cue_led_select(false, CUE_OWNER_HOLD), CUE_LED_NO_LINK);
    /* USB works without Ethernet */
    CHECK_EQ(cue_led_select(false, CUE_OWNER_USB), CUE_LED_USB);
    CHECK_EQ(cue_led_select(true, CUE_OWNER_USB), CUE_LED_USB);
    CHECK_EQ(cue_led_select(true, CUE_OWNER_NONE), CUE_LED_IDLE);
    CHECK_EQ(cue_led_select(true, CUE_OWNER_HOLD), CUE_LED_IDLE);
    CHECK_EQ(cue_led_select(true, CUE_OWNER_NETWORK), CUE_LED_NETWORK);
    /* link dropped while the network source is still "fresh": show no link */
    CHECK_EQ(cue_led_select(false, CUE_OWNER_NETWORK), CUE_LED_NO_LINK);
}

static void test_colors_are_distinct(void)
{
    cue_rgb_t nolink = cue_led_color(CUE_LED_NO_LINK, 0);
    cue_rgb_t idle = cue_led_color(CUE_LED_IDLE, 0);
    cue_rgb_t net = cue_led_color(CUE_LED_NETWORK, 0);
    cue_rgb_t usb = cue_led_color(CUE_LED_USB, 0);
    CHECK(!same(nolink, idle));
    CHECK(!same(nolink, net));
    CHECK(!same(nolink, usb));
    CHECK(!same(idle, net));
    CHECK(!same(idle, usb));
    CHECK(!same(net, usb));
    /* no-link blinks at 1 Hz; the others are steady */
    cue_rgb_t off = cue_led_color(CUE_LED_NO_LINK, 500);
    CHECK_EQ(off.r + off.g + off.b, 0);
    CHECK(same(cue_led_color(CUE_LED_NO_LINK, 1000), nolink));
    CHECK(same(cue_led_color(CUE_LED_NETWORK, 500), net));
    CHECK(same(cue_led_color(CUE_LED_USB, 777), usb));
}

const test_case_t status_tests[] = {
    {"select", test_select},
    {"colors_are_distinct", test_colors_are_distinct},
    {NULL, NULL},
};
