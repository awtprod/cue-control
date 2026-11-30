#pragma once

#include <stdint.h>

#include "esp_err.h"

typedef struct {
    uint32_t frames_ok;
    uint32_t frames_bad;
    uint32_t bytes_skipped;
    uint32_t dmx_frames;
    uint32_t replies;
    uint32_t reply_failures;
} usb_enttec_stats_t;

/* Installs the USB-Serial-JTAG driver and starts the Enttec DMX USB Pro
 * protocol task. `serial` is reported to hosts as the widget serial number. */
esp_err_t usb_enttec_start(uint32_t serial);
usb_enttec_stats_t usb_enttec_stats(void);
