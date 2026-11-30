idf_component_register(
    SRCS
        dmx_output.c
        main.c
        network.c
        shared_state.c
        status_led.c
        usb_enttec.c
    INCLUDE_DIRS .
    REQUIRES
        cue_core
        esp_driver_gpio
        esp_driver_rmt
        esp_driver_spi
        esp_driver_uart
        esp_driver_usb_serial_jtag
        esp_eth
        esp_event
        esp_hw_support
        esp_netif
        esp_system
        esp_timer
        freertos
        log
        lwip
)
target_compile_options(${COMPONENT_LIB} PRIVATE -Wall -Wextra -Werror)
