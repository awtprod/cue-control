/*
 * Cue Control DMX dongle: one DMX512 universe out of an ESP32-S3, fed by
 * Art-Net / sACN over Ethernet (W5500) or by the Enttec DMX USB Pro protocol
 * over the native USB port. See firmware/README.md.
 */
#include <stdbool.h>
#include <stdlib.h>

#include "board.h"
#include "cue/status.h"
#include "dmx_output.h"
#include "esp_err.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "network.h"
#include "shared_state.h"
#include "status_led.h"
#include "usb_enttec.h"
#include "version.h"

static const char *TAG = "main";

static const char *reset_reason_name(esp_reset_reason_t r)
{
    switch (r) {
    case ESP_RST_POWERON:
        return "power-on";
    case ESP_RST_EXT:
        return "external pin";
    case ESP_RST_SW:
        return "software";
    case ESP_RST_PANIC:
        return "panic";
    case ESP_RST_INT_WDT:
        return "interrupt watchdog";
    case ESP_RST_TASK_WDT:
        return "task watchdog";
    case ESP_RST_WDT:
        return "other watchdog";
    case ESP_RST_BROWNOUT:
        return "brownout";
    case ESP_RST_USB:
        return "USB (USB-Serial-JTAG: host RTS/DTR or JTAG)";
    case ESP_RST_JTAG:
        return "JTAG";
    case ESP_RST_DEEPSLEEP:
        return "deep sleep";
    default:
        return "other";
    }
}

static void log_status(cue_led_state_t led)
{
    uint32_t ip = network_ip();
    const uint8_t *b = (const uint8_t *)&ip;
    network_stats_t n = network_stats();
    usb_enttec_stats_t u = usb_enttec_stats();
    ESP_LOGI(TAG, "uptime=%llus state=%s ip=%u.%u.%u.%u dmx_frames=%lu dmx_errors=%lu",
             (unsigned long long)(shared_now_ms() / 1000u), cue_led_state_name(led), b[0], b[1], b[2], b[3],
             (unsigned long)dmx_output_frames(), (unsigned long)dmx_output_errors());
    ESP_LOGI(TAG, "usb: msgs=%lu bad=%lu skipped=%lu dmx=%lu replies=%lu reply_fail=%lu", (unsigned long)u.frames_ok,
             (unsigned long)u.frames_bad, (unsigned long)u.bytes_skipped, (unsigned long)u.dmx_frames,
             (unsigned long)u.replies, (unsigned long)u.reply_failures);
    ESP_LOGI(TAG,
             "net: artdmx=%lu art_rej=%lu polls=%lu art_bad=%lu sacn=%lu sacn_rej=%lu sacn_term=%lu sacn_bad=%lu "
             "other_universe=%lu",
             (unsigned long)n.artnet_dmx, (unsigned long)n.artnet_rejected, (unsigned long)n.artnet_polls,
             (unsigned long)n.artnet_invalid, (unsigned long)n.sacn_data, (unsigned long)n.sacn_rejected,
             (unsigned long)n.sacn_terminated, (unsigned long)n.sacn_invalid, (unsigned long)n.other_universe);
}

void app_main(void)
{
    /* Default level is WARN (see sdkconfig.defaults); the firmware's own
     * messages go to the UART0 console at INFO. */
    static const char *const tags[] = {"main", "dmx", "usb", "net", "led"};
    for (size_t i = 0; i < sizeof(tags) / sizeof(tags[0]); i++) {
        esp_log_level_set(tags[i], ESP_LOG_INFO);
    }

    ESP_LOGI(TAG, "Cue DMX dongle firmware %d.%d on %s, reset reason %s", CUE_FW_VERSION_MAJOR, CUE_FW_VERSION_MINOR,
             BOARD_NAME, reset_reason_name(esp_reset_reason()));

    /* Without shared state or the DMX output there is nothing useful to do:
     * abort and let the system reboot. */
    ESP_ERROR_CHECK(shared_init());
    ESP_ERROR_CHECK(dmx_output_start());

    esp_err_t err = status_led_init();
    bool led_ok = err == ESP_OK;
    if (!led_ok) {
        ESP_LOGE(TAG, "status LED unavailable: %s", esp_err_to_name(err));
    }

    uint8_t mac[6] = {0};
    err = esp_read_mac(mac, ESP_MAC_ETH);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "esp_read_mac(ETH): %s; trying the base MAC", esp_err_to_name(err));
        err = esp_read_mac(mac, ESP_MAC_BASE);
        if (err != ESP_OK) {
            ESP_LOGE(TAG, "esp_read_mac(BASE): %s; serial number and MAC will be zero", esp_err_to_name(err));
        }
    }
    ESP_LOGI(TAG, "Ethernet MAC " MACSTR, MAC2STR(mac));

    /* USB first: it does not depend on the network stack. */
    uint32_t serial = ((uint32_t)mac[3] << 16) | ((uint32_t)mac[4] << 8) | mac[5];
    err = usb_enttec_start(serial);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "USB (Enttec) disabled: %s", esp_err_to_name(err));
    }

    err = esp_netif_init();
    if (err == ESP_OK) {
        err = esp_event_loop_create_default();
    }
    if (err == ESP_OK) {
        err = network_start(mac);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Ethernet disabled: %s (DMX and USB keep running)", esp_err_to_name(err));
    }

    cue_led_state_t last_state = (cue_led_state_t)-1;
    cue_rgb_t last_color = {1, 2, 3};
    TickType_t last_log = 0;
    for (;;) {
        uint32_t now = (uint32_t)shared_now_ms(); /* only drives the LED blink phase */
        cue_led_state_t state = cue_led_select(shared_link(), shared_owner());
        if (state != last_state) {
            ESP_LOGI(TAG, "status: %s", cue_led_state_name(state));
            last_state = state;
        }
        cue_rgb_t color = cue_led_color(state, now);
        if (led_ok && (color.r != last_color.r || color.g != last_color.g || color.b != last_color.b)) {
            err = status_led_set(color);
            if (err != ESP_OK) {
                ESP_LOGW(TAG, "status_led_set: %s", esp_err_to_name(err));
            } else {
                last_color = color;
            }
        }
        TickType_t t = xTaskGetTickCount();
        if (t - last_log >= pdMS_TO_TICKS(30000)) {
            last_log = t;
            log_status(state);
        }
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}
