/*
 * DMX512 transmitter on a hardware UART.
 *
 * Each iteration hands one packet (start code 0 + 512 slots) to
 * uart_write_bytes_with_break(). The driver is installed with no TX ring
 * buffer, so that call runs in this task: it fills the 128-byte hardware FIFO,
 * enables the TX-FIFO-empty interrupt (threshold 10 bytes) and blocks; the ISR
 * only gives a semaphore, and this task wakes and writes the next chunk. A
 * late refill can only leave the line idle (mark) between two slots, which
 * DMX512 permits; the 10 bytes left (440 us) normally cover the wake-up.
 * After the last chunk the driver sets UART_TXD_BRK with TX_BRK_NUM = 44: the
 * UART itself drives the line low for exactly 44 bit times (176 us) once the
 * last stop bit has left the shift register, and raises TX_BRK_DONE when the
 * break ends. The call returns after that interrupt. The mark-after-break is
 * the idle (high) line from that moment until the next start bit; a busy-wait
 * of DMX_MAB_MIN_US guarantees its minimum. Task scheduling can only lengthen
 * the MAB (DMX512-A allows up to 1 s), never shorten it, and it cannot touch
 * the 4 us bit timing, which is the UART's. Packets go out back to back:
 * 513 x 11 bits x 4 us = 22.57 ms + break + MAB, about 44 packets per second.
 *
 * The first packet after power-up is not preceded by a break; receivers ignore
 * it and lock on from the first break.
 */
#include "dmx_output.h"

#include <stdatomic.h>

#include "board.h"
#include "driver/gpio.h"
#include "driver/uart.h"
#include "esp_check.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "esp_task_wdt.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "shared_state.h"

static const char *TAG = "dmx";

static uint8_t s_packet[1 + CUE_DMX_SLOTS];
static atomic_uint s_frames;
static atomic_uint s_errors;

uint32_t dmx_output_frames(void)
{
    return atomic_load(&s_frames);
}

uint32_t dmx_output_errors(void)
{
    return atomic_load(&s_errors);
}

static void dmx_task(void *arg)
{
    (void)arg;
    esp_err_t err = esp_task_wdt_add(NULL);
    bool wdt = err == ESP_OK;
    if (!wdt) {
        ESP_LOGE(TAG, "esp_task_wdt_add failed: %s; DMX task runs unsupervised", esp_err_to_name(err));
    }

    for (;;) {
        s_packet[0] = CUE_DMX_NULL_START_CODE;
        (void)shared_resolve(s_packet + 1); /* owner only matters to the LED */
        int written = uart_write_bytes_with_break(BOARD_DMX_UART, s_packet, sizeof(s_packet), DMX_BREAK_BITS);
        if (written != (int)sizeof(s_packet)) {
            unsigned n = atomic_fetch_add(&s_errors, 1) + 1;
            if (n < 10 || n % 1000 == 0) {
                ESP_LOGE(TAG, "uart_write_bytes_with_break returned %d (error #%u)", written, n);
            }
            vTaskDelay(pdMS_TO_TICKS(10)); /* never spin on a persistent fault */
        } else {
            atomic_fetch_add(&s_frames, 1);
        }
        esp_rom_delay_us(DMX_MAB_MIN_US);
        if (wdt) {
            err = esp_task_wdt_reset();
            if (err != ESP_OK) {
                ESP_LOGE(TAG, "esp_task_wdt_reset failed: %s", esp_err_to_name(err));
            }
        }
    }
}

esp_err_t dmx_output_start(void)
{
    /* Keep the RS-485 driver disabled until the UART idles high. */
    gpio_config_t de = {
        .pin_bit_mask = 1ULL << BOARD_DMX_DE_GPIO,
        .mode = GPIO_MODE_OUTPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    ESP_RETURN_ON_ERROR(gpio_set_level(BOARD_DMX_DE_GPIO, 0), TAG, "DE low");
    ESP_RETURN_ON_ERROR(gpio_config(&de), TAG, "DE gpio_config");

    uart_config_t cfg = {
        .baud_rate = DMX_BAUD,
        .data_bits = UART_DATA_8_BITS,
        .parity = UART_PARITY_DISABLE,
        .stop_bits = UART_STOP_BITS_2,
        .flow_ctrl = UART_HW_FLOWCTRL_DISABLE,
        .source_clk = UART_SCLK_DEFAULT,
    };
    /* RX buffer must exceed the hardware FIFO even though RX is unused;
     * TX buffer 0 makes writes synchronous (see top of file). */
    ESP_RETURN_ON_ERROR(uart_driver_install(BOARD_DMX_UART, 256, 0, 0, NULL, 0), TAG, "uart_driver_install");
    ESP_RETURN_ON_ERROR(uart_param_config(BOARD_DMX_UART, &cfg), TAG, "uart_param_config");
    ESP_RETURN_ON_ERROR(
        uart_set_pin(BOARD_DMX_UART, BOARD_DMX_TX_GPIO, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE),
        TAG, "uart_set_pin");

    uint32_t actual = 0;
    ESP_RETURN_ON_ERROR(uart_get_baudrate(BOARD_DMX_UART, &actual), TAG, "uart_get_baudrate");
    /* DMX512-A allows 250 kbit/s +/- 2 %; the 80 MHz APB clock divides exactly. */
    if (actual < DMX_BAUD * 98 / 100 || actual > DMX_BAUD * 102 / 100) {
        ESP_LOGE(TAG, "UART baud rate is %lu, outside 250000 +/- 2%%", (unsigned long)actual);
        return ESP_ERR_INVALID_STATE;
    }

    ESP_RETURN_ON_ERROR(gpio_set_level(BOARD_DMX_DE_GPIO, 1), TAG, "DE high");

    BaseType_t ok = xTaskCreatePinnedToCore(dmx_task, "dmx_out", 4096, NULL, configMAX_PRIORITIES - 2, NULL, 1);
    if (ok != pdPASS) {
        ESP_LOGE(TAG, "cannot create DMX task");
        return ESP_ERR_NO_MEM;
    }
    ESP_LOGI(TAG, "DMX out: UART%d TX GPIO%d DE GPIO%d, %lu baud 8N2, break %d us, MAB >= %d us", BOARD_DMX_UART,
             BOARD_DMX_TX_GPIO, BOARD_DMX_DE_GPIO, (unsigned long)actual, DMX_BREAK_US, DMX_MAB_MIN_US);
    return ESP_OK;
}
