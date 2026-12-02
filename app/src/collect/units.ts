// Degrees Celsius and Fahrenheit, applied once, at the edge where a reading is shown or saved.
// Stored readings are never converted: they stay as the source gave them. A reading in volts is
// shown as it is, to 0.01 V, and the °F choice never touches it.

import type { StoredUnit, Unit } from "./types.ts";

/** F = C x 9/5 + 32, the definition of the scale. It is not a fact about the LabPro. */
export function toFahrenheit(celsius: number): number {
  return (celsius * 9) / 5 + 32;
}

/** A stored Celsius reading as a number in the unit asked for. */
export function inUnit(celsius: number, unit: Unit): number {
  return unit === "F" ? toFahrenheit(celsius) : celsius;
}

/** A stored Celsius reading as shown: converted once, then rounded to 0.1. */
export function formatTemp(celsius: number, unit: Unit): string {
  return (Math.round(inUnit(celsius, unit) * 10) / 10).toFixed(1);
}

export function unitLabel(unit: Unit): string {
  return unit === "F" ? "°F" : "°C";
}

/** A stored voltage as shown: rounded to 0.01 V. A volt is never converted to anything. */
export function formatVolts(volts: number): string {
  return (Math.round(volts * 100) / 100).toFixed(2);
}

/**
 * A stored reading as a number in the unit shown: a temperature in the unit chosen, converted once; a
 * voltage as it is. The °F choice is never applied to a voltage.
 */
export function inShownUnit(value: number, stored: StoredUnit, unit: Unit): number {
  return stored === "V" ? value : inUnit(value, unit);
}

/** A stored reading as shown: 0.01 V for a voltage, 0.1 of the unit chosen for a temperature. */
export function formatReading(value: number, stored: StoredUnit, unit: Unit): string {
  return stored === "V" ? formatVolts(value) : formatTemp(value, unit);
}

/** The unit's label as shown: "V" for a voltage, whatever the °F choice; °C or °F for a temperature. */
export function shownUnitLabel(stored: StoredUnit, unit: Unit): string {
  return stored === "V" ? "V" : unitLabel(unit);
}

/** What is measured, as the screen names it. */
export function quantityName(stored: StoredUnit): string {
  return stored === "V" ? "Voltage" : "Temperature";
}
