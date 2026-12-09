// The classroom screen's LabPro source: the voltage probe on CH1, read in volts through the LabPro's
// own real-time collection (protocol/collection.ts's collect), through any Transport.
//
// Connect reads the unit's state with nothing else sent, runs the bench page's guard on CH1, and
// reads the probe's long name with Command 116. Only the name in the fact sensor_name.voltage_10v is
// read as volts: that the probe's readings are volts is INFERRED from that name and page 76, which
// says no equation is loaded for this sensor. No meter has been compared with them; app/README.md
// says what the owner's runs of 2026-12-02 showed.
//
// Start checks the unit and the name again, since the probe may have been swapped, then runs the
// collection at the interval the person chose. Each reading is timed by the LabPro's own count, the
// running sum of each sample's k times the interval, never by when it arrived. A run ends in one of
// four ways, and every one of them takes piece 2's exit path (the abort, the drain, Command 7, a
// reset if the unit is not idle): the person's Stop, the run's own end at its length, a refusal, and
// the time bound.
//
// Every value about the LabPro comes from the facts: the constants here are this screen's own
// choices, each with its comment. This file imports from protocol/ and bench/session.ts, and nothing
// in protocol/ or bench/ imports from here.

import { BenchSession, prepareCh1 } from "../bench/session.ts";
import {
  OWNER_RECOVERY, checkRun, collect, type Bounds, type CollectionResult, type Context, type RealtimeRun,
  type RealtimeSample,
} from "../protocol/collection.ts";
import { cite, count, text } from "../protocol/facts.ts";
import { quotedName } from "../protocol/names.ts";
import { StatusRefused, type StateName } from "../protocol/status.ts";
import type { Transport } from "../transport/transport.ts";
import type { Reading, ReadingSource, Settings, StoredUnit } from "./types.ts";
import {
  EVERY_CHOICES, FOR_CHOICES, DISCARD_QUESTION, ScreenProblem, describeError, joinProblem,
} from "./words.ts";

/**
 * Seconds a run's collection lasts beyond its length, past the interval. The last reading comes after
 * its own time: at 1 s each reading came 0.85 to 0.90 s after its time on the LabPro's count, and in
 * every recording the first came about 0.85 s after Command 3 (2026-12-01-ladder-1000ms.trace). The
 * collection is asked for F + S + this, so that the reading at t = F is in. S + 2 also covers a LabPro
 * that waits one sample time before its first sample, which no recording shows. It is this screen's
 * choice, not a fact.
 */
export const END_MARGIN_SECONDS = 2;

/** The longest run this screen starts, in seconds: the longest of its lengths, plus the longest of its
 * intervals, plus END_MARGIN_SECONDS. Worked out from the screen's own choices and passed to the run's
 * checks as its ceiling. The bench page and script keep MAX_RUN_SECONDS. */
export const SCREEN_CEILING_SECONDS = Math.max(...FOR_CHOICES) + Math.max(...EVERY_CHOICES) + END_MARGIN_SECONDS;

/** The unit this source's readings are in. */
const UNIT: StoredUnit = "V";

/** The states in which the unit may still be collecting for someone else. */
const COLLECTING_STATES: readonly StateName[] = ["status.state_armed", "status.state_busy"];
/** The states that are read again until they pass. */
const STARTING_STATES: readonly StateName[] = ["status.state_initializing", "status.state_self_test"];

/** What the person is told to do for a unit that may still be collecting. */
function recovery(): string {
  return `To recover it, ${OWNER_RECOVERY}, then press Connect again.`;
}

/** The label of the channel the probe is on, from the facts: "CH1". */
export function channelLabel(): string {
  return `CH${count("channel.ch1")}`;
}

function shortName(name: string): string {
  return name.length > 60 ? `${name.slice(0, 60)}...` : name;
}

function wrongProbe(name: string, again: string): ScreenProblem {
  const channel = channelLabel();
  return new ScreenProblem(
    `The probe on ${channel} is not the voltage probe this screen reads. ${again}`,
    `Command 116 on ${channel} gave the name ${JSON.stringify(shortName(name))}; this screen reads only the name in `
      + `${cite("sensor_name.voltage_10v")}`,
  );
}

/** Where the options of a LabPro source go. Every one is optional; the page gives only confirm and say. */
export interface LabProOptions {
  /** Asked before data held on the unit is erased. True is yes. Without it, the answer is no. */
  readonly confirm?: (question: string) => boolean;
  /** Where the session's lines go: the page sends them to the browser's console. */
  readonly say?: (line: string) => void;
  /** For tests: how long one read waits, how long a brief listen lasts, and the wait between re-reads. */
  readonly timeoutMs?: number;
  readonly quietMs?: number;
  readonly retryMs?: number;
  /** For tests: the run's bounds, in place of the bench script's. */
  readonly bounds?: Bounds;
}

/** Command 116 for CH1, its reply read, and the quoted name in it; the error register after. */
async function readName(session: BenchSession): Promise<string> {
  await session.send(count("command.request_long_sensor_name"), count("channel.ch1"));
  const reply = await session.reply("Command 116");
  await session.quiet("Command 116's reply");
  const name = quotedName(reply);
  await session.noErrors("Command 116");
  return name;
}

/**
 * Connects the LabPro on `transport`, which is open, and reads its probe. Nothing is sent after the
 * first Command 7 if the unit is armed or busy, or if the person will not have its data erased. The
 * reset and Command 1 follow the bench page's guard exactly (prepareCh1). A refusal is a ScreenProblem,
 * in words for the person; the caller closes the transport.
 *
 * For an idle unit, it writes exactly: s{7}, s{0}, s{7}, s{1,1,1}, s{7}, s{116,1}, s{7}.
 */
export async function connectLabPro(transport: Transport, options: LabProOptions = {}): Promise<LabProSource> {
  const session = new BenchSession(transport, {
    ...(options.say === undefined ? {} : { say: options.say }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.quietMs === undefined ? {} : { quietMs: options.quietMs }),
    ...(options.retryMs === undefined ? {} : { retryMs: options.retryMs }),
  });
  const channel = channelLabel();
  try {
    let first: readonly string[];
    try {
      first = await session.status();
    } catch (error) {
      if (error instanceof StatusRefused) {
        // A unit still streaming from a page that was closed could send a sample where the reply
        // should be, which parseStatus refuses as a record of 2 values. That is INFERRED from the
        // code: no recording shows it.
        throw new ScreenProblem(
          `The LabPro did not answer as expected. It may still be collecting, perhaps for a page that was closed. `
            + `It was left as it is. ${recovery()}`,
          error.message,
        );
      }
      throw error;
    }
    const state = await session.settled(first);
    if (state === null) {
      throw new ScreenProblem(
        `The LabPro did not answer. It may still be collecting, perhaps for a page that was closed. It was left `
          + `as it is. ${recovery()}`,
        "Command 7 drew no reply on any of the re-reads",
      );
    }
    if (STARTING_STATES.includes(state.name)) {
      throw new ScreenProblem(
        "The LabPro is still starting up. Wait a moment and press Connect again.",
        `the unit stayed ${state.name.replace("status.state_", "")} through the re-reads of Command 7 (${cite(state.name)})`,
      );
    }
    if (COLLECTING_STATES.includes(state.name)) {
      throw new ScreenProblem(
        `The LabPro is busy: it may still be collecting, perhaps for a page that was closed. It was left as it is. `
          + recovery(),
        `the unit is ${state.name.replace("status.state_", "")} (${cite(state.name)}); the screen resets only an idle `
          + `or done unit, never an armed or busy one`,
      );
    }
    let discard = false;
    if (state.unretrieved) {
      if (options.confirm?.(DISCARD_QUESTION) !== true) {
        throw new ScreenProblem(
          "The LabPro holds readings that were never copied from it. You chose to keep them, so it is not "
            + "connected, and nothing was changed on it.",
          `the unit holds data not yet retrieved (${cite("status.unretrieved_data_flag")}); the screen did not erase it`,
        );
      }
      discard = true;
    }
    await prepareCh1(session, first, { discard });
    const name = await readName(session);
    if (name !== text("sensor_name.voltage_10v")) {
      throw wrongProbe(name, `Plug the voltage probe into ${channel} and press Connect again.`);
    }
    session.say(`connected: ${channel} gave the name ${JSON.stringify(name)}, which is read as volts`);
    return new LabProSource(session, options, name);
  } catch (error) {
    if (error instanceof ScreenProblem) {
      throw error;
    }
    if (error instanceof StatusRefused) {
      throw new ScreenProblem("The LabPro did not answer as the screen expects, so it is not connected.",
        error.message);
    }
    throw new ScreenProblem("The LabPro could not be reached, so it is not connected.", describeError(error));
  }
}

/** One Start's run: the flags that say who ended it, and what the next run waits for. */
interface Run {
  readonly id: number;
  readonly controller: AbortController;
  /** The person's Stop. */
  stopped: boolean;
  /** The run reached its own end: a reading at t = F. */
  ownEnd: boolean;
  /** Over, its exit path included. */
  finished: boolean;
  /** The time of the last reading the LabPro's count gave, in seconds. */
  lastT: number;
  /** Resolves, once the run is over, to the trouble words of its exit path, or null. */
  done: Promise<string | null>;
}

/** The words for an exit path that may have left the unit collecting. */
function troubleWords(result: CollectionResult): string {
  const lines = result.trouble.length > 0 ? result.trouble.join("; ") : "the unit was not idle at the end of the exit path";
  return joinProblem(
    "The LabPro may still be collecting. The screen tried to stop it and could not make sure it had. "
      + `Do not start another run until it is stopped. ${recovery()}`,
    lines,
  );
}

/** The words for a run that ended without the person's Stop or its own end. */
function endWords(result: CollectionResult, run: Run, seconds: number, length: number): string {
  if (result.refusal !== null) {
    return joinProblem(
      "The run ended early, because something the LabPro sent was not as the screen expects. "
        + "Readings already taken are kept.",
      result.refusal,
    );
  }
  return joinProblem(
    "The LabPro stopped sending readings before the run was due to finish. Readings already taken are kept.",
    `the time bound of ${seconds} s was reached with the last reading at ${run.lastT} s, before ${length} s`,
  );
}

/** The words for a throw before Command 3 (a guard that refused, a name that changed, a read that failed). */
function startWords(error: unknown): string {
  if (error instanceof ScreenProblem) {
    return error.message;
  }
  if (error instanceof StatusRefused) {
    return joinProblem(
      "The run did not start: the LabPro was not ready, or did not answer as the screen expects. If it seems "
        + `stuck, ${recovery()}`,
      error.message,
    );
  }
  return joinProblem("The run did not start, because the LabPro could not be reached.", describeError(error));
}

export class LabProSource implements ReadingSource {
  readonly practice = false;
  readonly unit: StoredUnit = UNIT;
  /** The name the probe gave at Connect, as the LabPro gave it, with trailing spaces removed. */
  readonly name: string;
  readonly #session: BenchSession;
  readonly #bounds: Bounds | undefined;
  #generation = 0;
  #current: Run | null = null;
  #last: Run | null = null;
  #open = 0;
  #said = 0;

  constructor(session: BenchSession, options: LabProOptions, name: string) {
    this.#session = session;
    this.#bounds = options.bounds;
    this.name = name;
  }

  /** True from start() until the run is over, its exit path included, and while a later run waits for
   * it. The page asks before a tab goes. */
  get busy(): boolean {
    return this.#open > 0;
  }

  /** Whether the run is the newest, and neither the person's Stop nor its own end has closed it. */
  #live(run: Run): boolean {
    return this.#generation === run.id && !run.stopped && !run.ownEnd;
  }

  start(settings: Settings, onReading: (reading: Reading) => void, onEnd: (problem: string | null) => void): void {
    const earlier = this.#last !== null && !this.#last.finished ? this.#last : null;
    // A run still going when another starts is shut out by the generation count; its signal ends it.
    earlier?.controller.abort();
    const run: Run = {
      id: ++this.#generation, controller: new AbortController(), stopped: false, ownEnd: false, finished: false,
      lastT: 0, done: Promise.resolve(null),
    };
    this.#open += 1;
    this.#current = run;
    this.#last = run;
    run.done = this.#body(run, earlier === null ? null : earlier.done, settings, onReading, onEnd);
  }

  /** The person's Stop. */
  stop(): void {
    const run = this.#current;
    if (run === null || run.finished || run.stopped || run.ownEnd) {
      return;
    }
    run.stopped = true;
    run.controller.abort();
  }

  /** The session's findings that have not been said, to the log. */
  #report(): void {
    const found = this.#session.findings;
    while (this.#said < found.length) {
      this.#session.say(`finding: ${found[this.#said]}`);
      this.#said += 1;
    }
  }

  /** The whole of a run, which never rejects. It resolves to the trouble words of its exit path. */
  async #body(run: Run, earlier: Promise<string | null> | null, settings: Settings,
    onReading: (reading: Reading) => void, onEnd: (problem: string | null) => void): Promise<string | null> {
    let trouble: string | null = null;
    let words: string | null = null;
    try {
      if (earlier !== null) {
        // One run at a time on the transport: this one writes nothing until the earlier is over. If
        // that ended in trouble, the unit may still be collecting, and this run ends with the words.
        trouble = await earlier;
      }
      if (trouble === null && !run.controller.signal.aborted) {
        const outcome = await this.#go(run, settings, onReading, onEnd);
        trouble = outcome.trouble;
        words = outcome.words;
      }
    } catch (error) {
      words = joinProblem("The run ended, because something went wrong in the screen.", describeError(error));
    }
    try {
      this.#report();
    } catch {
      // the log must never stop a run's end
    }
    run.finished = true;
    this.#open -= 1;
    try {
      if (trouble !== null) {
        // Always shown: as this run's late end, unless a newer run is waiting, which ends with it.
        if (this.#generation === run.id) {
          onEnd(trouble);
        }
      } else if (words !== null && this.#live(run)) {
        onEnd(words);
      }
    } catch (error) {
      this.#session.say(`the screen's own end of a run met ${describeError(error)}`);
    }
    return trouble;
  }

  /** Steps 2 to 5 of Start, in one try. `trouble` is the words of rule 1, `words` those of rule 3. */
  async #go(run: Run, settings: Settings, onReading: (reading: Reading) => void,
    onEnd: (problem: string | null) => void): Promise<{ trouble: string | null; words: string | null }> {
    const session = this.#session;
    const signal = run.controller.signal;
    const interval = settings.everySeconds;
    const length = settings.forSeconds;
    const spec: RealtimeRun = { kind: "realtime", sampleTime: String(interval), seconds: length + interval + END_MARGIN_SECONDS };
    let result: CollectionResult;
    try {
      if (!Number.isInteger(interval) || interval < 1) {
        throw new StatusRefused(`${interval} is not a whole number of seconds: each reading's time is a count of `
          + `intervals, and is exact only for whole seconds`);
      }
      checkRun(spec, session.form, session.timeoutMs, SCREEN_CEILING_SECONDS);
      const first = await session.status();
      if (!await prepareCh1(session, first, { signal })) {
        return { trouble: null, words: null };
      }
      if (signal.aborted) {
        return { trouble: null, words: null };
      }
      const name = await readName(session);
      if (name !== text("sensor_name.voltage_10v")) {
        throw wrongProbe(name, "It may have been swapped since Connect. Plug the voltage probe back into "
          + `${channelLabel()}, then press Connect again.`);
      }
      if (signal.aborted) {
        return { trouble: null, words: null };
      }
      let k = 0;
      const onSample = (sample: RealtimeSample): void => {
        if (!this.#live(run)) {
          return;
        }
        const volts = Number(sample.value);
        if (!Number.isFinite(volts)) {
          throw new StatusRefused(`a sample's value, ${JSON.stringify(sample.value)}, is not a finite number`);
        }
        k += sample.k;
        const t = k * interval; // the LabPro's own count, never the clock
        run.lastT = t;
        if (t <= length) {
          onReading({ t, v: volts });
        }
        if (t >= length) {
          run.ownEnd = true;
          run.controller.abort(); // the run's own end: the exit path follows, as after a Stop
          onEnd(null);
        }
      };
      const context: Context = {
        transport: session.transport, form: session.form, timeoutMs: session.timeoutMs, findings: session.findings,
        say: session.say, signal, maxSeconds: SCREEN_CEILING_SECONDS, onSample,
        ...(this.#bounds === undefined ? {} : { bounds: this.#bounds }),
      };
      result = await collect(spec, context);
    } catch (error) {
      return { trouble: null, words: run.stopped ? null : startWords(error) };
    }
    if (result.ran && (!result.idle || result.trouble.length > 0)) {
      return { trouble: troubleWords(result), words: null }; // first, whatever ended the run
    }
    if (run.stopped || run.ownEnd || result.stopped) {
      return { trouble: null, words: null };
    }
    return { trouble: null, words: endWords(result, run, spec.seconds, length) };
  }
}
