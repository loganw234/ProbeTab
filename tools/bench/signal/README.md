# tools/bench/signal/

A square wave for the bench, from a Raspberry Pi RP2040 board. It was the signal
on CH1 in the real-time rate ladder of 2026-12-01
([protocol/REFERENCE.md](../../../protocol/REFERENCE.md), Getting data). It
builds for an RP2350 too, but only the RP2040 build has run.

- **The wave:** a pin is held high for 200 ms and low for 200 ms, timed by the
  chip's own timer.
- **Why a wave:** a sample the LabPro skips shows as a break in the pattern, and
  its time can be checked against the wave's.

## The files

- **[ladder_signal.c](ladder_signal.c)** drives GP22 and GP29 together, and
  nothing else.
  - **Why two pins:** "pin 29" names GP22 on a Pico's header (physical pin 29,
    beside a GND), and GP29 on boards that print GPIO numbers. Either carries the
    wave.
  - **Its USB product name** is set to `ProbeTab-signal-2.5Hz-GP22-GP29`. On
    2026-12-01 macOS showed it cut to 19 characters. The board's interfaces
    gave `ProbeTab-signal-2.5`, and the device itself `ProbeTab_signal_2_5`,
    with underscores.
  - **Reflashing:** it keeps the Pico SDK's USB serial. By the SDK's default,
    setting 1200 baud on that serial port puts the board in BOOTSEL mode. That was
    not tried on this program.
- **[CMakeLists.txt](CMakeLists.txt)** builds it with the Pico SDK 2.3.1. Its
  first line names an RP2350 board, which is its default, `pico2`.
  `-DPICO_BOARD=pico` picks the RP2040, as on 2026-12-01.

## Building

With `PICO_SDK_PATH` set, and picotool where the SDK can find it. If it cannot,
pass `-Dpicotool_DIR=<the folder holding picotool's CMake config>`:

    cmake -S tools/bench/signal -B <build folder> -G Ninja -DPICO_BOARD=pico
    cmake --build <build folder>

The UF2 to copy onto the board's BOOTSEL drive is `ladder_signal.uf2`, in the
build folder. Built UF2s are not kept here.

## Wiring

- The pin goes through a resistor to the voltage probe's red clip, and a GND pin
  goes to its black clip.
- Power the board from the same computer as the LabPro, so that the two share
  one ground.

## On 2026-12-01

- The board was an RP2040, built for `pico`, and the resistor was 100 kΩ.
- Run by run, CH1's highs averaged +2.97 to +2.99 V, and its lows -0.01 to -0.03
  V. No sample fell between 0.3 and 2.7 V.
- With 100 kΩ in series, a high of about 3.0 V from a 3.3 V pin would fit a
  probe input near 1 MΩ. The probe's input was not measured.

Its licence is the one the folder table in [README.md](../../../README.md) gives
`tools/`.
