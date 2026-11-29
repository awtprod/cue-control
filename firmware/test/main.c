#include "harness.h"

int g_failures = 0;
int g_checks = 0;

static int run_table(const char *suite, const test_case_t *t)
{
    int ran = 0;
    for (; t->name != NULL; t++) {
        int before = g_failures;
        t->fn();
        printf("%-4s %s/%s\n", g_failures == before ? "ok" : "FAIL", suite, t->name);
        ran++;
    }
    return ran;
}

int main(void)
{
    int tests = 0;
    tests += run_table("enttec", enttec_tests);
    tests += run_table("artnet", artnet_tests);
    tests += run_table("backoff", backoff_tests);
    tests += run_table("sacn", sacn_tests);
    tests += run_table("arbiter", arbiter_tests);
    tests += run_table("status", status_tests);
    printf("\n%d tests, %d checks, %d failures\n", tests, g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
