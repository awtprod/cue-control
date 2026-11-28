/*
 * Status LED state selection (portable part).
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "cue/arbiter.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    CUE_LED_NO_LINK = 0, /* no Ethernet link and nothing on USB: red, blinking 1 Hz */
    CUE_LED_IDLE,        /* link up, no fresh source (zeros or held look): dim white */
    CUE_LED_NETWORK,     /* Art-Net or sACN owns the output: green */
    CUE_LED_USB,         /* USB owns the output: blue */
} cue_led_state_t;

typedef struct {
    uint8_t r, g, b;
} cue_rgb_t;

cue_led_state_t cue_led_select(bool link_up, cue_owner_t owner);
cue_rgb_t cue_led_color(cue_led_state_t state, uint32_t now_ms);
const char *cue_led_state_name(cue_led_state_t state);

#ifdef __cplusplus
}
#endif
