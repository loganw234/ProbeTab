// ProbeTab's ladder signal, for the LabPro's real-time rate ladder.
//
// GP22 and GP29 are driven together, high for 200 ms and low for 200 ms: a
// 2.5 Hz square wave, timed by the chip's own timer. Nothing else is driven.
// Two pins, because the owner asked for "pin 29": on a Pico's header that is
// physical pin 29, GP22, beside a GND at pin 28; on a board whose silkscreen
// gives GPIO numbers, it is GP29. Either carries the wave.
//
// Wire the pin through a resistor to the voltage probe's red clip, and a GND
// pin to its black clip, with the board on the same computer's USB as the
// LabPro, so that the two share one ground.
//
// The USB product name, set in CMakeLists.txt, says which program a board
// runs. The SDK's USB serial stays, so a host that sets 1200 baud on the
// board's serial port puts it in BOOTSEL mode for the next flash.

#include <stdio.h>

#include "pico/stdlib.h"

#define SIGNAL_MASK ((1u << 22) | (1u << 29))
#define HALF_PERIOD_US 200000

static bool toggle(repeating_timer_t *timer) {
    (void)timer;
    gpio_xor_mask(SIGNAL_MASK);
    return true;  // keep repeating
}

int main(void) {
    stdio_init_all();
    gpio_init_mask(SIGNAL_MASK);
    gpio_clr_mask(SIGNAL_MASK);
    gpio_set_dir_out_masked(SIGNAL_MASK);

    // A negative delay times each call from the start of the one before, so
    // the period does not grow by the callback's own time (pico/time.h).
    static repeating_timer_t timer;
    if (!add_repeating_timer_us(-HALF_PERIOD_US, toggle, NULL, &timer)) {
        while (true) {
            tight_loop_contents();  // no timer: the pins stay low
        }
    }
    while (true) {
        printf("ProbeTab signal: GP22 and GP29, %d us high, %d us low\n", HALF_PERIOD_US, HALF_PERIOD_US);
        sleep_ms(1000);
    }
}
