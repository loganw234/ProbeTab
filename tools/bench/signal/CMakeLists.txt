# ProbeTab's ladder signal: a 2.5 Hz square wave on GP22 and GP29 of an RP2350 board.
# Built with the Pico SDK 2.3.1. See ladder_signal.c.
cmake_minimum_required(VERSION 3.13)

set(PICO_BOARD pico2 CACHE STRING "the board: an RP2350A")
if (NOT PICO_SDK_PATH)
    file(TO_CMAKE_PATH "$ENV{PICO_SDK_PATH}" PICO_SDK_PATH)
endif ()
include(${PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(ladder_signal C CXX ASM)
set(CMAKE_C_STANDARD 11)
pico_sdk_init()

add_executable(ladder_signal ladder_signal.c)
target_link_libraries(ladder_signal pico_stdlib)
# The USB product name says which program a board runs.
target_compile_definitions(ladder_signal PRIVATE USBD_PRODUCT="ProbeTab-signal-2.5Hz-GP22-GP29")
pico_enable_stdio_usb(ladder_signal 1)
pico_enable_stdio_uart(ladder_signal 0)
pico_add_extra_outputs(ladder_signal)
