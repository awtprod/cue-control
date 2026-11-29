# Host unit tests for the portable protocol core (no ESP-IDF needed).
#   firmware/test/run.sh
cmake_minimum_required(VERSION 3.16)
project(cue_core_tests C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)

option(CUE_SANITIZE "Build tests with AddressSanitizer and UBSan" ON)

add_compile_options(-Wall -Wextra -Werror -Wshadow -Wconversion -Wno-sign-conversion)
if(CUE_SANITIZE)
    add_compile_options(-fsanitize=address,undefined -fno-omit-frame-pointer -fno-sanitize-recover=all)
    add_link_options(-fsanitize=address,undefined)
endif()

add_subdirectory(${CMAKE_CURRENT_LIST_DIR}/../components/cue_core ${CMAKE_BINARY_DIR}/cue_core)

add_executable(cue_core_tests
    main.c
    test_arbiter.c
    test_artnet.c
    test_backoff.c
    test_enttec.c
    test_sacn.c
    test_status.c
)
target_link_libraries(cue_core_tests PRIVATE cue_core)

enable_testing()
add_test(NAME cue_core_tests COMMAND cue_core_tests)
