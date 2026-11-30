#pragma once

#include "cue/status.h"
#include "esp_err.h"

/* WS2812-type RGB LED on BOARD_LED_WS2812_GPIO, driven by the RMT peripheral. */
esp_err_t status_led_init(void);
esp_err_t status_led_set(cue_rgb_t color);
