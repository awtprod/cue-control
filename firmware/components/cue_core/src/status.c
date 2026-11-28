#include "cue/status.h"

cue_led_state_t cue_led_select(bool link_up, cue_owner_t owner)
{
    if (owner == CUE_OWNER_USB) {
        return CUE_LED_USB;
    }
    if (!link_up) {
        return CUE_LED_NO_LINK;
    }
    if (owner == CUE_OWNER_NETWORK) {
        return CUE_LED_NETWORK;
    }
    return CUE_LED_IDLE;
}

cue_rgb_t cue_led_color(cue_led_state_t state, uint32_t now_ms)
{
    cue_rgb_t c = {0, 0, 0};
    switch (state) {
    case CUE_LED_NO_LINK:
        if ((now_ms / 500u) % 2u == 0u) {
            c.r = 48;
        }
        break;
    case CUE_LED_IDLE:
        c.r = 10;
        c.g = 10;
        c.b = 10;
        break;
    case CUE_LED_NETWORK:
        c.g = 48;
        break;
    case CUE_LED_USB:
        c.b = 64;
        break;
    }
    return c;
}

const char *cue_led_state_name(cue_led_state_t state)
{
    switch (state) {
    case CUE_LED_NO_LINK:
        return "no link";
    case CUE_LED_IDLE:
        return "idle";
    case CUE_LED_NETWORK:
        return "network";
    case CUE_LED_USB:
        return "usb";
    }
    return "?";
}
