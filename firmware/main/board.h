/*
 * Every GPIO assignment of the firmware lives in this file.
 *
 * Select the board with `idf.py menuconfig` -> "Cue DMX dongle" -> "Board",
 * or build with the matching boards/<name>.defaults file (see README.md).
 */
#pragma once

#include "sdkconfig.h"

#if defined(CONFIG_CUE_BOARD_WAVESHARE_S3_ETH)

/*
 * Waveshare ESP32-S3-ETH. Sources: Waveshare schematic
 * "ESP32-S3-ETH-Schematic.pdf" (dated 2024/12/21) and the Waveshare wiki page
 * "ESP32-S3-ETH" (ETH_DHCP and RGB_LED sections, FAQ).
 *   - W5500: RSTn GP9, INTn GP10, MOSI GP11, MISO GP12, SCLK GP13, SCSn GP14
 *     (schematic W5500 block, through 20R series resistors; wiki ETH_DHCP table)
 *   - USB-C D+/D- -> GP20/GP19 through 30R: the S3's native USB, no bridge chip
 *   - WS2812B "RGB" LED DIN: GP21 through R15 ("NC/0R") or GP4 through R13
 *     ("0R/NC"), a fit option; wiki RGB_LED demo uses GPIO21. The GPIO is the
 *     Kconfig option CUE_LED_GPIO (default 21) so the other fit is a
 *     menuconfig change.
 *   - GP16 is also a camera fit option: R29 ("NC/0R") links it to the camera
 *     VSYNC net (R19 "0R/NC" links VSYNC to GP1 instead). Do not fit a camera.
 *   - Header H1 (20 pins): 1 VBUS (5 V), 2 VSYS, 3 GND, 4 3V3_EN, 5 3V3,
 *     6 GP21, 7 GP17 (DMX TX), 8 GND, 9 GP16 (DE), 10 GP18, 11 CHP_UP,
 *     12 GP15, 13 GND, 14 GP3, 15 GP2, 16 GP1, 17 GP0 (BOOT strap: never
 *     ground it), 18 GND, 19 U0RXD (GPIO44), 20 U0TXD (GPIO43).
 */
#define BOARD_NAME "Waveshare ESP32-S3-ETH"
#define BOARD_W5500_MOSI_GPIO 11
#define BOARD_W5500_MISO_GPIO 12
#define BOARD_W5500_SCLK_GPIO 13
#define BOARD_W5500_CS_GPIO 14
#define BOARD_W5500_INT_GPIO 10
#define BOARD_W5500_RST_GPIO 9
#define BOARD_DMX_TX_GPIO 17
#define BOARD_DMX_DE_GPIO 16

#elif defined(CONFIG_CUE_BOARD_DEVKIT_W5500)

/*
 * Generic ESP32-S3 devkit (e.g. ESP32-S3-DevKitC-1) wired to an external W5500
 * module. The W5500 uses the FSPI IO-MUX pins (GPIO10..13). GPIO26..32 (flash)
 * and GPIO33..37 (octal PSRAM on R8 modules) are avoided.
 * ESP32-S3-DevKitC-1 user guide (Espressif): the RGB LED is GPIO38 on v1.1 and
 * GPIO48 on the initial version; set CONFIG_CUE_LED_GPIO for an old board.
 * Use the devkit's "USB" (native, GPIO19/20) port for the Enttec protocol; its
 * "UART" port is the USB-to-UART bridge on UART0, which carries the log.
 */
#define BOARD_NAME "ESP32-S3 devkit + W5500"
#define BOARD_W5500_MOSI_GPIO 11
#define BOARD_W5500_MISO_GPIO 13
#define BOARD_W5500_SCLK_GPIO 12
#define BOARD_W5500_CS_GPIO 10
#define BOARD_W5500_INT_GPIO 4
#define BOARD_W5500_RST_GPIO 5
#define BOARD_DMX_TX_GPIO 17
#define BOARD_DMX_DE_GPIO 16

#else
#error "No board selected: set CONFIG_CUE_BOARD_* (see boards/*.defaults)"
#endif

/* Status LED data pin: per-board default in Kconfig (CUE_LED_GPIO), because
 * the Waveshare board has two possible resistor fits for it. */
#define BOARD_LED_WS2812_GPIO CONFIG_CUE_LED_GPIO

/* Common to both boards. */
#define BOARD_W5500_SPI_HOST SPI2_HOST
#define BOARD_W5500_PHY_ADDR 1
#define BOARD_DMX_UART UART_NUM_1
