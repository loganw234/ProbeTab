// The run, and what the buttons do to it. Plain logic with its dependencies handed in, so that
// Node tests it without a browser. page.ts only wires it to the page.
//
// The four states are the mockup's: before connecting, ready, collecting, finished. Connecting is a
// flag inside the first of them: while it is set, nothing else can begin.
// A kept run is never discarded without the question, every time, from Start, Collect another
// run and Clear alike. Nothing tracks whether a file was saved: the page cannot tell. The one
// exception is a run with no reading at all, which holds nothing to lose: it is not kept, and the
// person agreed at Start to replace the last.
//
// What a source says when it ends a run with a problem is shown as words, in plain words and then the
// technical reason. A problem that comes after the run is finished, from what the source did after it
// (its exit path), is shown as a notice and never changes the kept run.

import { History } from "./history.ts";
import { CLEAR_QUESTION, EVERY_CHOICES, FOR_CHOICES, REPLACE_QUESTION, UNPLUGGED, problemOf } from "./words.ts";
import type { End, KeptRun, Reading, ReadingSource, Settings, Unit } from "./types.ts";

export type Phase = "before" | "ready" | "collecting" | "finished";

export interface CollectorDeps {
  readonly history: History;
  /** Asks the person a yes-or-no question. True is yes. */
  readonly confirm: (question: string) => boolean;
  readonly makePractice: () => ReadingSource;
  /** Connects a LabPro and gives its source, or throws, in words for the person (words.ts's
   * ScreenProblem). The page builds it. Without it, connectLabPro() does nothing. */
  readonly connectLabPro?: () => Promise<ReadingSource>;
  readonly now: () => Date;
}

export function validSettings(settings: Settings): boolean {
  return (
    EVERY_CHOICES.includes(settings.everySeconds) &&
    FOR_CHOICES.includes(settings.forSeconds) &&
    settings.everySeconds <= settings.forSeconds
  );
}

export class Collector {
  phase: Phase = "before";
  /** The run on show, while collecting or finished. */
  run: KeptRun | null = null;
  /** True while the run on show came from the browser's storage, not from this page's own run. */
  restored = false;
  unit: Unit;
  /** False once the browser would not keep a run, until a save works again. */
  storageOk: boolean;
  /** The source the page is connected to, once it is. */
  source: ReadingSource | null = null;
  /** True while a LabPro is being connected, from the click until it is connected or has failed. */
  connecting = false;
  /** The words of the last problem (plain words, a line break, the reason), until the next Start or
   * Connect: a refused Connect, a run that ended with a problem, or trouble that came after a run. */
  problem: string | null = null;

  private readonly deps: CollectorDeps;
  private readonly listeners: (() => void)[] = [];
  /** Which Start the callbacks belong to. */
  private token = 0;

  constructor(deps: CollectorDeps) {
    this.deps = deps;
    this.unit = deps.history.loadUnit();
    this.storageOk = deps.history.available();
    const kept = this.kept();
    if (kept !== null) {
      this.run = kept;
      this.restored = true;
      this.phase = "finished";
    }
  }

  /** True while the connected source is at work, its exit path included: the page asks before a tab goes. */
  get busy(): boolean {
    return this.source !== null && this.source.busy === true;
  }

  subscribe(listener: () => void): void {
    this.listeners.push(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private persist(): void {
    if (this.run !== null) {
      this.storageOk = this.deps.history.saveRun(this.run);
    }
  }

  /** The run kept in the browser, or null: none, or one with no reading, which is no run. */
  private kept(): KeptRun | null {
    const found = this.deps.history.loadRun();
    return found !== null && found.readings.length > 0 ? found : null;
  }

  /** Before connecting: take the practice source. */
  connectPractice(): boolean {
    if (this.phase !== "before" || this.connecting) {
      return false;
    }
    this.problem = null;
    this.source = this.deps.makePractice();
    this.phase = "ready";
    this.changed();
    return true;
  }

  /**
   * Before connecting: connect a LabPro, by what the page hands in. True when it is connected, and the
   * screen is ready. False when it did not begin (no way to connect, not before, or already
   * connecting) or when it failed, in which case the screen stays before, with the words in `problem`.
   */
  async connectLabPro(): Promise<boolean> {
    const connect = this.deps.connectLabPro;
    if (connect === undefined || this.phase !== "before" || this.connecting) {
      return false;
    }
    this.connecting = true;
    this.problem = null;
    this.changed();
    let source: ReadingSource;
    try {
      source = await connect();
    } catch (error) {
      this.connecting = false;
      this.problem = problemOf(error);
      this.changed();
      return false;
    }
    this.connecting = false;
    this.source = source;
    this.phase = "ready";
    this.changed();
    return true;
  }

  /** Ready: begin a run. Asks first when the browser holds a kept run. False when nothing began. */
  start(settings: Settings): boolean {
    const source = this.source;
    if (this.phase !== "ready" || source === null || !validSettings(settings)) {
      return false;
    }
    if (this.kept() !== null && !this.deps.confirm(REPLACE_QUESTION)) {
      return false;
    }
    this.run = {
      version: 1,
      practice: source.practice,
      storedUnit: source.unit,
      startedAt: this.deps.now().toISOString(),
      settings: { everySeconds: settings.everySeconds, forSeconds: settings.forSeconds },
      end: "open",
      readings: [],
    };
    this.restored = false;
    this.problem = null;
    this.phase = "collecting";
    const token = ++this.token;
    this.persist();
    this.changed();
    // The source may give its first reading before start() returns, so everything is set first.
    source.start(
      this.run.settings,
      (reading) => this.onReading(source, token, reading),
      (problem) => this.onEnd(source, token, problem),
    );
    return true;
  }

  /** Whether the callbacks of Start number `token` of `source` still belong to the run being collected. */
  private current(source: ReadingSource, token: number): boolean {
    return this.phase === "collecting" && this.source === source && this.token === token && this.run !== null;
  }

  private onReading(source: ReadingSource, token: number, reading: Reading): void {
    if (!this.current(source, token) || this.run === null) {
      return;
    }
    this.run = { ...this.run, readings: [...this.run.readings, reading] };
    this.persist();
    this.changed();
  }

  /** A source's end: null is its own end; words end the run as stopped, or, after the run is over,
   * are shown as a notice. */
  private onEnd(source: ReadingSource, token: number, problem: string | null): void {
    if (problem === null) {
      if (this.current(source, token)) {
        this.finish(source, "done");
      }
      return;
    }
    if (this.current(source, token)) {
      this.problem = problem;
      this.finish(source, "stopped");
    } else if (this.source === source || this.source === null) {
      this.problem = problem;
      this.changed();
    }
  }

  private finish(source: ReadingSource, end: End): void {
    if (this.phase !== "collecting" || this.source !== source || this.run === null) {
      return;
    }
    if (this.run.readings.length === 0) {
      // Nothing was read, so there is nothing to keep, and nothing to lose.
      this.deps.history.clearRun();
      this.run = null;
      this.restored = false;
      this.phase = "ready";
      this.changed();
      return;
    }
    this.run = { ...this.run, end };
    this.phase = "finished";
    this.persist();
    this.changed();
  }

  /** Collecting: end the run early. The readings so far are kept. */
  stop(): boolean {
    const source = this.source;
    if (this.phase !== "collecting" || source === null) {
      return false;
    }
    source.stop();
    this.finish(source, "stopped");
    return true;
  }

  /** The LabPro was unplugged, as the page learns it. The source is dropped. Ready goes back to before,
   * a run being collected ends as stopped with the words, and a finished run stays on show: Collect
   * another run then leads to before. */
  disconnected(): void {
    const source = this.source;
    if (source === null || source.practice) {
      return;
    }
    this.problem = UNPLUGGED;
    if (this.phase === "collecting") {
      source.stop();
      this.finish(source, "stopped");
    }
    this.source = null;
    if (this.phase === "ready") {
      this.phase = "before";
    }
    this.changed();
  }

  /** Finished: clear the kept run, after asking, and go back to the step before it. */
  private discard(question: string): boolean {
    if (this.phase !== "finished" || !this.deps.confirm(question)) {
      return false;
    }
    this.deps.history.clearRun();
    this.run = null;
    this.restored = false;
    this.phase = this.source === null ? "before" : "ready";
    this.changed();
    return true;
  }

  /** Finished: begin again, after asking. */
  another(): boolean {
    return this.discard(REPLACE_QUESTION);
  }

  /** Finished: remove the kept run, after asking. */
  clear(): boolean {
    return this.discard(CLEAR_QUESTION);
  }

  /** The °F toggle. It changes what is shown and saved, never what is stored. */
  setUnit(unit: Unit): void {
    this.unit = unit;
    this.deps.history.saveUnit(unit);
    this.changed();
  }
}
