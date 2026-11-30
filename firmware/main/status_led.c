#include "status_led.h"

#include "board.h"
#include "driver/rmt_encoder.h"
#include "driver/rmt_tx.h"
#include "esp_check.h"
#include "freertos/FreeRTOS.h"

static const char *TAG = "led";

#define LED_RMT_RESOLUTION_HZ (10 * 1000 * 1000) /* 0.1 us per tick */

static rmt_channel_handle_t s_chan;
static rmt_encoder_handle_t s_encoder;

esp_err_t status_led_init(void)
{
    rmt_tx_channel_config_t chan_cfg = {
        .gpio_num = BOARD_LED_WS2812_GPIO,
        .clk_src = RMT_CLK_SRC_DEFAULT,
        .resolution_hz = LED_RMT_RESOLUTION_HZ,
        .mem_block_symbols = 48,
        .trans_queue_depth = 2,
    };
    ESP_RETURN_ON_ERROR(rmt_new_tx_channel(&chan_cfg, &s_chan), TAG, "rmt_new_tx_channel");

    /* WS2812 bit timing: 0 = 0.3 us high + 0.9 us low, 1 = 0.9 us high + 0.3 us low. */
    rmt_bytes_encoder_config_t enc_cfg = {
        .bit0 = {.level0 = 1, .duration0 = 3, .level1 = 0, .duration1 = 9},
        .bit1 = {.level0 = 1, .duration0 = 9, .level1 = 0, .duration1 = 3},
        .flags.msb_first = 1,
    };
    esp_err_t err = rmt_new_bytes_encoder(&enc_cfg, &s_encoder);
    if (err == ESP_OK) {
        err = rmt_enable(s_chan);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "LED init failed: %s", esp_err_to_name(err));
        if (s_encoder != NULL) {
            esp_err_t e2 = rmt_del_encoder(s_encoder);
            if (e2 != ESP_OK) {
                ESP_LOGE(TAG, "rmt_del_encoder: %s", esp_err_to_name(e2));
            }
            s_encoder = NULL;
        }
        esp_err_t e3 = rmt_del_channel(s_chan);
        if (e3 != ESP_OK) {
            ESP_LOGE(TAG, "rmt_del_channel: %s", esp_err_to_name(e3));
        }
        s_chan = NULL;
        return err;
    }
    return status_led_set((cue_rgb_t){0, 0, 0});
}

esp_err_t status_led_set(cue_rgb_t c)
{
    if (s_chan == NULL || s_encoder == NULL) {
        return ESP_ERR_INVALID_STATE;
    }
    static uint8_t grb[3]; /* must stay valid until the transmission ends */
    grb[0] = c.g;
    grb[1] = c.r;
    grb[2] = c.b;
    rmt_transmit_config_t tx = {.loop_count = 0};
    ESP_RETURN_ON_ERROR(rmt_transmit(s_chan, s_encoder, grb, sizeof(grb), &tx), TAG, "rmt_transmit");
    /* The line idles low afterwards, which is the WS2812 latch (> 50 us);
     * updates are at least 50 ms apart. */
    return rmt_tx_wait_all_done(s_chan, pdMS_TO_TICKS(50));
}
