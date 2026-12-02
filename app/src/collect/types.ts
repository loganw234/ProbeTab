// The shapes the classroom screen shares. None is a fact about the LabPro.

/** The unit a temperature is shown in. Readings are never stored in it: see KeptRun. A reading in
 * volts is never shown in either: see StoredUnit. */
export type Unit = "C" | "F";

/** The unit a reading is stored in, as its source gave it: degrees Celsius (the practice source) or
 * volts (the LabPro's voltage probe). A volt is never converted. */
export type StoredUnit = "C" | "V";

/** One reading: the seconds since the run began, and the value exactly as the source gave it,
 * in the source's own unit (a KeptRun's storedUnit: degrees Celsius for the practice source, volts for
 * the LabPro's). */
export interface Reading {
  readonly t: number;
  readonly v: number;
}

/** The two choices a person makes before a run. They are not facts about the LabPro. */
export interface Settings {
  readonly everySeconds: number;
  readonly forSeconds: number;
}

/** How a kept run ended: "open" when it was last saved mid-run, "done" when it reached its
 * length, "stopped" when Stop was pressed. */
export type End = "open" | "done" | "stopped";

/** The last run, as the browser keeps it. Its readings are as the source gave them, in
 * storedUnit, whatever unit the page shows. */
export interface KeptRun {
  readonly version: 1;
  readonly practice: boolean;
  readonly storedUnit: StoredUnit;
  readonly startedAt: string;
  readonly settings: Settings;
  readonly end: End;
  readonly readings: readonly Reading[];
}

/** Where readings come from. A source starts with the choices, gives each reading's time and
 * value, says when it is done, and can be stopped. */
export interface ReadingSource {
  /** True when the readings are made up. */
  readonly practice: boolean;
  /** The unit its readings are in. */
  readonly unit: StoredUnit;
  /** True from start() until the run is over, its exit path included, and while a later run waits
   * for it. A source that has no such work leaves it out. The page asks before it lets a tab go. */
  readonly busy?: boolean;
  /**
   * onEnd(null) says the run reached its own end. onEnd(words) says it ended with a problem, in
   * words for the person (plain words, then a line break, then the technical reason). It may also
   * come after the run has ended, for trouble in what the source did after it: the collector then
   * shows it as a notice.
   */
  start(settings: Settings, onReading: (reading: Reading) => void, onEnd: (problem: string | null) => void): void;
  stop(): void;
}
