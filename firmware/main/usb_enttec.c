/*
 * Enttec DMX USB Pro emulation on the ESP32-S3's built-in USB-Serial-JTAG
 * controller (a USB CDC-ACM serial port on the native USB pins GPIO19/20).
 *
 * The console is on UART0 and the secondary console is disabled
 * (sdkconfig.defaults), so nothing but this protocol is written to the CDC
 * port by the application. The baud rate a host opens the port with is
 * ignored by the USB-Serial-JTAG controller, as with the real widget's FTDI
 * chip.
 */
#include "usb_enttec.h"

#include <stdatomic.h>

#include "cue/enttec_pro.h"
#include "driver/usb_serial_jtag.h"
#include "dmx_output.h"
#include "esp_check.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "shared_state.h"
#include "version.h"

static const char *TAG = "usb";

static enttec_parser_t s_parser;
static enttec_identity_t s_identity;
static uint8_t s_reply[ENTTEC_MAX_REPLY];
static uint8_t s_rx[512];

static atomic_uint s_frames_ok, s_frames_bad, s_skipped, s_dmx, s_replies, s_reply_fail;

usb_enttec_stats_t usb_enttec_stats(void)
{
    usb_enttec_stats_t s = {
        .frames_ok = atomic_load(&s_frames_ok),
        .frames_bad = atomic_load(&s_frames_bad),
        .bytes_skipped = atomic_load(&s_skipped),
        .dmx_frames = atomic_load(&s_dmx),
        .replies = atomic_load(&s_replies),
        .reply_failures = atomic_load(&s_reply_fail),
    };
    return s;
}

static void on_message(void *ctx, uint8_t label, const uint8_t *data, uint16_t len)
{
    (void)ctx;
    enttec_action_t act = enttec_handle(&s_identity, label, data, len, s_reply, sizeof(s_reply));
    switch (act.kind) {
    case ENTTEC_ACTION_DMX:
        shared_usb_frame(act.slots, act.slot_count);
        atomic_fetch_add(&s_dmx, 1);
        break;
    case ENTTEC_ACTION_REPLY: {
        /* Bounded wait: if the host stops reading, drop the reply rather than
         * stall the protocol task. */
        int w = usb_serial_jtag_write_bytes(s_reply, act.reply_len, pdMS_TO_TICKS(20));
        if (w == (int)act.reply_len) {
            atomic_fetch_add(&s_replies, 1);
        } else {
            unsigned n = atomic_fetch_add(&s_reply_fail, 1) + 1;
            if (n < 10 || n % 100 == 0) {
                ESP_LOGW(TAG, "reply to label %u: wrote %d of %u bytes", label, w, (unsigned)act.reply_len);
            }
        }
        break;
    }
    case ENTTEC_ACTION_NONE:
        ESP_LOGD(TAG, "ignored label %u (%u bytes)", label, len);
        break;
    }
}

static void usb_task(void *arg)
{
    (void)arg;
    for (;;) {
        int n = usb_serial_jtag_read_bytes(s_rx, sizeof(s_rx), pdMS_TO_TICKS(100));
        if (n < 0) {
            ESP_LOGE(TAG, "usb_serial_jtag_read_bytes returned %d", n);
            vTaskDelay(pdMS_TO_TICKS(100));
            continue;
        }
        if (n > 0) {
            enttec_parser_feed(&s_parser, s_rx, (size_t)n, on_message, NULL);
            atomic_store(&s_frames_ok, s_parser.frames_ok);
            atomic_store(&s_frames_bad, s_parser.frames_bad);
            atomic_store(&s_skipped, s_parser.bytes_skipped);
        }
    }
}

esp_err_t usb_enttec_start(uint32_t serial)
{
    enttec_parser_init(&s_parser);
    s_identity = (enttec_identity_t){
        .firmware_lsb = CUE_FW_VERSION_MINOR,
        .firmware_msb = 1, /* "normal DMX firmware" variety in the Enttec API */
        /* Report the real timing in the API's 10.67 us units, rounded. */
        .break_units = (uint8_t)((DMX_BREAK_US * 100 + 533) / 1067),
        .mab_units = (uint8_t)((DMX_MAB_MIN_US * 100 + 533) / 1067),
        .rate_pps = 40, /* the API's maximum; actual output is ~44 packets/s */
        .serial = serial,
    };

    usb_serial_jtag_driver_config_t cfg = {
        .rx_buffer_size = 4096,
        .tx_buffer_size = 1024,
    };
    ESP_RETURN_ON_ERROR(usb_serial_jtag_driver_install(&cfg), TAG, "usb_serial_jtag_driver_install");
    BaseType_t ok = xTaskCreatePinnedToCore(usb_task, "usb_enttec", 4096, NULL, 6, NULL, 0);
    if (ok != pdPASS) {
        ESP_LOGE(TAG, "cannot create USB task");
        esp_err_t err = usb_serial_jtag_driver_uninstall();
        if (err != ESP_OK) {
            ESP_LOGE(TAG, "usb_serial_jtag_driver_uninstall: %s", esp_err_to_name(err));
        }
        return ESP_ERR_NO_MEM;
    }
    ESP_LOGI(TAG, "Enttec DMX USB Pro protocol on native USB (USB-Serial-JTAG CDC), serial %08lu",
             (unsigned long)(serial % 100000000u));
    return ESP_OK;
}
