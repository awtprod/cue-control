/* Minimal test harness: every test is a function registered in main.c. */
#pragma once

#include <stdio.h>
#include <string.h>

extern int g_failures;
extern int g_checks;

#define CHECK(cond)                                                                                                    \
    do {                                                                                                               \
        g_checks++;                                                                                                    \
        if (!(cond)) {                                                                                                 \
            g_failures++;                                                                                              \
            fprintf(stderr, "  FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);                                          \
        }                                                                                                              \
    } while (0)

#define CHECK_EQ(a, b)                                                                                                 \
    do {                                                                                                               \
        long long _a = (long long)(a), _b = (long long)(b);                                                            \
        g_checks++;                                                                                                    \
        if (_a != _b) {                                                                                                \
            g_failures++;                                                                                              \
            fprintf(stderr, "  FAIL %s:%d: %s == %s (%lld != %lld)\n", __FILE__, __LINE__, #a, #b, _a, _b);           \
        }                                                                                                              \
    } while (0)

#define CHECK_MEM(a, b, n)                                                                                             \
    do {                                                                                                               \
        g_checks++;                                                                                                    \
        if (memcmp((a), (b), (n)) != 0) {                                                                              \
            g_failures++;                                                                                              \
            fprintf(stderr, "  FAIL %s:%d: memcmp(%s, %s, %s)\n", __FILE__, __LINE__, #a, #b, #n);                    \
        }                                                                                                              \
    } while (0)

typedef void (*test_fn)(void);
typedef struct {
    const char *name;
    test_fn fn;
} test_case_t;

/* Each test file exports a NULL-terminated table. */
extern const test_case_t enttec_tests[];
extern const test_case_t artnet_tests[];
extern const test_case_t backoff_tests[];
extern const test_case_t sacn_tests[];
extern const test_case_t arbiter_tests[];
extern const test_case_t status_tests[];
