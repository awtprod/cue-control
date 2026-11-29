#include <stdint.h>

#include "cue/backoff.h"
#include "harness.h"

static void test_first_attempt_is_immediate(void)
{
    cue_backoff_t b = {0};
    CHECK(cue_backoff_due(&b, 0, 1000));
    CHECK(cue_backoff_due(&b, 123456, 1000));
}

static void test_failure_waits_one_interval(void)
{
    cue_backoff_t b = {0};
    cue_backoff_result(&b, false, 500);
    CHECK(!cue_backoff_due(&b, 500, 1000));
    CHECK(!cue_backoff_due(&b, 1499, 1000));
    CHECK(cue_backoff_due(&b, 1500, 1000));
    /* each failure restarts the wait from its own attempt */
    cue_backoff_result(&b, false, 1500);
    CHECK(!cue_backoff_due(&b, 2499, 1000));
    CHECK(cue_backoff_due(&b, 2500, 1000));
}

static void test_success_clears_the_wait(void)
{
    cue_backoff_t b = {0};
    cue_backoff_result(&b, false, 100);
    cue_backoff_result(&b, true, 1100);
    /* the socket later dies: reopening is not delayed by the old failure */
    CHECK(cue_backoff_due(&b, 1101, 1000));
}

static void test_counter_wrap(void)
{
    cue_backoff_t b = {0};
    cue_backoff_result(&b, false, UINT32_MAX - 99u);
    CHECK(!cue_backoff_due(&b, UINT32_MAX, 1000));
    CHECK(!cue_backoff_due(&b, 899, 1000)); /* 999 counts later, past the wrap */
    CHECK(cue_backoff_due(&b, 900, 1000));
}

/* The shape of the firmware receive loop with one socket that never opens:
 * the loop must turn once per packet on the healthy socket, and the broken
 * one must be retried once per interval, not once per turn. */
static void test_failed_socket_does_not_pace_the_loop(void)
{
    cue_backoff_t broken = {0};
    unsigned attempts = 0, serviced = 0;
    for (uint32_t now = 0; now < 10000; now += 25) { /* 40 packets per second for 10 s */
        if (cue_backoff_due(&broken, now, 1000)) {
            attempts++;
            cue_backoff_result(&broken, false, now);
        }
        serviced++; /* no sleep on this path */
    }
    CHECK_EQ(serviced, 400);
    CHECK_EQ(attempts, 10);
}

const test_case_t backoff_tests[] = {
    {"first_attempt_is_immediate", test_first_attempt_is_immediate},
    {"failure_waits_one_interval", test_failure_waits_one_interval},
    {"success_clears_the_wait", test_success_clears_the_wait},
    {"counter_wrap", test_counter_wrap},
    {"failed_socket_does_not_pace_the_loop", test_failed_socket_does_not_pace_the_loop},
    {NULL, NULL},
};
