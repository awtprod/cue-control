# Portable protocol core. Built as an ESP-IDF component by the firmware and as a
# plain static library by the host tests (firmware/test). It must not include
# any ESP-IDF header.
set(CUE_CORE_SRCS
    src/arbiter.c
    src/artnet.c
    src/backoff.c
    src/enttec_pro.c
    src/sacn.c
    src/status.c
)

if(ESP_PLATFORM)
    idf_component_register(SRCS ${CUE_CORE_SRCS} INCLUDE_DIRS include)
else()
    add_library(cue_core STATIC ${CUE_CORE_SRCS})
    target_include_directories(cue_core PUBLIC include)
    set_target_properties(cue_core PROPERTIES C_STANDARD 11 C_STANDARD_REQUIRED ON)
endif()
