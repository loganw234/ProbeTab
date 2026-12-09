// The screen's words, kept in one place so that tests can hold them. None is a LabPro value:
// the power details are read from the facts and passed in, never typed here. The times in the
// settings are the person's choices, not facts.

import type { Settings } from "./types.ts";

/** Seconds, with the words a person reads. */
export const EVERY_CHOICES: readonly number[] = [1, 5, 10, 30, 60];
export const FOR_CHOICES: readonly number[] = [60, 120, 300, 600, 1200, 1800];
export const DEFAULT_SETTINGS: Settings = { everySeconds: 5, forSeconds: 120 };

export function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** 5 -> "5 seconds", 60 -> "1 minute", 70 -> "1 minute 10 seconds". */
export function duration(seconds: number): string {
  const whole = Math.round(seconds);
  if (whole < 60) {
    return plural(whole, "second", "seconds");
  }
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  const m = plural(minutes, "minute", "minutes");
  return rest === 0 ? m : `${m} ${plural(rest, "second", "seconds")}`;
}

/** A local date and time for the person: 2026-11-19 20:14. */
export function localStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return "an unknown time";
  }
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

export const POWER_SENTENCE =
  "Give the LabPro power: plug in its power supply, or put batteries in it. Then plug it into this computer with its USB cable.";
export const POWER_LEAD = "It takes:";

/** Beside the Connect button. It holds no figure: what the LabPro does is in the facts. */
export const CONNECT_NOTE =
  "Connecting works in Chrome or Edge, with the voltage probe for now. Or you can practise with made-up readings.";

/** While the browser's list of devices, and the first exchanges with the LabPro, are going. */
export const CONNECTING_MESSAGE = "Connecting to the LabPro. If the browser shows a list, choose the LabPro in it.";
export const CONNECTING_CHIP = "LabPro: connecting";
export const CONNECTED_CHIP = "LabPro: connected";
export const COLLECTING_LABPRO =
  "Collecting readings. Keep this tab open and in view. Press the red Stop button to end the run early.";

/** What the person is asked before the LabPro's held data is erased, so that a run can begin. */
export const DISCARD_QUESTION =
  "The LabPro holds readings that were never copied from it. Connecting erases them. Erase them and connect?";

/** The voltage probe's chip, for the channel the facts name. */
export function probeChip(channel: string): string {
  return `Voltage probe on ${channel}`;
}

export function readyLabPro(channel: string): string {
  return `Ready. Press Start to read the voltage on ${channel}.`;
}

// -- problems: plain words, a line break, then the technical reason ------------------------------------

/** Plain words for the person, then the technical reason on a line of its own. A reason may be absent. */
export function joinProblem(plain: string, reason: string | null): string {
  return reason === null ? plain : plain + "\n" + reason;
}

export function splitProblem(problem: string): { readonly plain: string; readonly reason: string | null } {
  const at = problem.indexOf("\n");
  return at < 0 ? { plain: problem, reason: null } : { plain: problem.slice(0, at), reason: problem.slice(at + 1) };
}

/** A problem in the words the person reads. Its message is joinProblem's. */
export class ScreenProblem extends Error {
  readonly plain: string;
  readonly reason: string | null;
  constructor(plain: string, reason: string | null) {
    super(joinProblem(plain, reason));
    this.name = "ScreenProblem";
    this.plain = plain;
    this.reason = reason;
  }
}

export function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/** Any error as words for the person: its own words if it has them, else a general sentence and the
 * error as the reason. */
export function problemOf(error: unknown): string {
  return error instanceof ScreenProblem
    ? error.message
    : joinProblem("Something went wrong, so the LabPro is not connected.", describeError(error));
}

/** The words as a ScreenProblem, for a place that throws it. */
export function screenProblem(words: string): ScreenProblem {
  const { plain, reason } = splitProblem(words);
  return new ScreenProblem(plain, reason);
}

export const NO_WEBUSB = joinProblem(
  "This browser cannot connect to a LabPro. Use Chrome or Edge on a computer.",
  "navigator.usb is missing: the browser offers no WebUSB on this page",
);
export const NO_CHOICE = joinProblem(
  "No LabPro was chosen, so nothing is connected. Press Connect and choose the LabPro in the list the browser shows.",
  "the browser's list of devices closed with nothing chosen",
);
/** `reason` is what the browser said. */
export function wontOpen(reason: string): string {
  return joinProblem(
    "The browser could not open the LabPro. Another tab or program may be using it: close it and try again. "
    + "On Windows, the LabPro may first need the WinUSB driver bound to it.",
    reason,
  );
}
export const UNPLUGGED = joinProblem(
  "The LabPro was unplugged. Readings already taken are kept. Plug it in and press Connect again.",
  "the browser reported the USB device disconnected",
);

export const PRACTICE_BANNER = "PRACTICE. Every reading on this page is made up. None was measured.";
export const MADE_UP_PILL = "made up";
export const MADE_UP_CAPTION = "Made-up readings: a cup of hot water cooling. Not a measurement.";

/** The first line of a practice run's file. It holds no comma, so it is one spreadsheet cell. */
export const PRACTICE_FILE_NOTE = "PRACTICE RUN: every reading in this file is made up. None was measured.";

export const SAVE_FIRST = "Save them before you collect another run.";

/**
 * The line shown after Save, for the file the page handed to the browser. It says no more than the
 * page knows: the page cannot tell where the browser put the file, or whether it asked first.
 */
export function sentToSaveLine(file: string): string {
  return `Sent to your browser to save: ${file}`;
}

export const REPLACE_QUESTION =
  "Replace the run kept in this browser? A run you have not saved as a spreadsheet will be lost.";
export const CLEAR_QUESTION =
  "Clear the run kept in this browser? A run you have not saved as a spreadsheet will be lost.";

export const CLEAR_NOTE =
  "The last run stays in this browser until you clear it. On a shared computer, the next person to open this page sees it.";

export const NO_STORAGE_LINE =
  "This browser is not keeping runs (a private window, or no room left), so closing this tab loses the run.";

export const NON_AFFILIATION =
  "ProbeTab is an independent project. It is not affiliated with, or endorsed by, Vernier or Texas Instruments.";
