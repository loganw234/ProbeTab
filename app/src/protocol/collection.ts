// The LabPro's own collection on CH1, in its two modes: a stored run of POINTS points at sample
// time S, fetched with the data request g, and a real-time run, whose samples are read as they
// stream, for SECONDS. This is the bench script's --stored and --realtime
// (tools/bench/labpro_bench.py: Stream, Collection and the input checks), written again over the
// Transport interface, with the same commands, bounds, refusals and exit path.
//
// A run starts at Command 3. Everything before it, the guard, the reset and Command 1, is in
// bench/session.ts and holds as the bench script's guard holds: nothing here is sent until it has
// passed. From the moment Command 3 is attempted, whole or in part, the run is this page's own, and
// every way out of it takes the exit path: the abort, a bounded drain, Command 7, a reset if the
// unit is not idle, and the owner's recovery named if it still is not.
//
// Every value about the LabPro comes from the facts. The constants are the bench script's own
// choices, and tools/bench/test_browser.py holds each copy to the script's. This file imports from
// protocol/ and transport/ only, never from bench/.

import { cite, count, text } from "./facts.ts";
import {
  NoReply, StatusRefused, command, decodeState, parseStatus, valuesOf, type Form, type State, type StateName,
} from "./status.ts";
import { TransportTimeout, type Transport } from "../transport/transport.ts";

/** How often Command 7 is read again while the unit initializes or self-tests, in the exit path. */
export const RETRIES = 5;
/** How long the exit path waits before each of those reads, in milliseconds. */
export const RETRY_MS = 1000;
/** How long the exit path listens for anything after the reset, in milliseconds. */
export const QUIET_MS = 300;
/** The longest run, 10 minutes: this project's bound, not the LabPro's. */
export const MAX_RUN_SECONDS = 600;
/** The longest wait for Command 7's reply after Command 3: it came about 0.4 s after in every
 * recording, so this is some 12 times that. */
export const STATUS_SECONDS = 5;
/** The most packets read while waiting for it: its reply is 4 packets, and the rest is room for
 * what comes first or between (a real-time sample, one to a packet). */
export const STATUS_PACKETS = 64;
/** The drain ends after this long with nothing: the abort drew nothing in 2.1 to 2.2 s in each
 * recording that went quiet. */
export const DRAIN_QUIET_SECONDS = 2;
/** The drain also ends after this long in all. */
export const DRAIN_SECONDS = 10;
/** The drain also ends after this many packets, whichever comes first. */
export const DRAIN_PACKETS = 64;
/** Seconds added to POINTS x S before the data request. In trial-stored the request went 0.88 s
 * past POINTS x S and was answered in 16 ms; no recording shows a run longer than 1.1 s, so beyond
 * that the margin is a guess, and a reply that has not begun within one read's wait is refused. */
export const STORED_MARGIN = 1;
/** A stored reply's time bound: this, plus PACKET_SECONDS for each packet it should hold. */
export const REPLY_BASE_SECONDS = 5;
/** The packets of one reply came at most 16 ms apart, 13 ms in the middle (tools/bench/README.md);
 * this allows 100 ms for each. */
export const PACKET_SECONDS = 0.1;
/** A stored reply's packet bound is the packets its values need, plus these. */
export const REPLY_SLACK_PACKETS = 4;
/** Room for a stored reply's braces, end and the zero fill after it, in bytes. */
export const REPLY_FRAME_BYTES = 16;
/** A real-time run's packet bound is twice what S allows in SECONDS, plus these: Command 7's reply,
 * and any sample that comes early or late. */
export const REALTIME_SLACK_PACKETS = 16;
/** Whatever S is, a real-time run reads no more packets than this: 6.4 MB read. S may go down to
 * 0.00002 s, where SECONDS / S bounds nothing. */
export const REALTIME_PACKET_CEILING = 100000;
/** A real-time sample's values: CH1's, then the time since the sample before
 * (2026-11-27-trial-realtime.trace; no fact holds this count). */
export const SAMPLE_VALUES = 2;
/** The most characters a typed sample time may hold. */
export const NUMBER_LENGTH = 12;
/** A plain number as typed: an optional minus sign, digits, and optionally a point and more digits. */
export const NUMBER = /^-?[0-9]+(?:\.[0-9]+)?$/;
/** A whole number as typed, ASCII digits only. */
export const WHOLE = /^[0-9]+$/;
/** The states Command 7 is read again in, before the exit path decides anything. */
export const STARTING: readonly StateName[] = ["status.state_initializing", "status.state_self_test"];
/** How often a real-time run's log takes the samples it has gathered, in milliseconds: the page's
 * log is not touched for each sample, since at 0.002 s about 59 a second come. */
export const LOG_BATCH_MS = 1000;
/** What the owner does when the exit path leaves the unit not idle. */
export const OWNER_RECOVERY = "hold Start/Stop down for 5 seconds (page 79), or power-cycle the unit";

/** Every fact a run and its exit path read, looked up before anything is sent, so that none can be
 * missing inside the exit path. */
const COLLECTION_FACTS: readonly string[] = [
  "command.open", "command.close", "command.separator", "command.prefix", "command.serial_terminator",
  "command.reset", "command.request_system_status", "command.data_collection_setup", "command.system_setup",
  "system_setup.abort_sampling", "collection.realtime_points", "collection.trigger_immediate",
  "collection.sample_time_min", "collection.sample_time_max", "collection.max_points", "buffer.points",
  "data.get_request", "data.ascii_number_format", "reply.terminator", "usb.packet_size",
  "usb.in_transfer_multiple", "status.register_count", "status.check_value", "status.check_value_position",
  "status.error_position", "status.system_state_position", "status.unretrieved_data_flag",
  "status.quicksetup_flag", "status.software_id_position", "status.state_idle", "status.state_armed",
  "status.state_busy", "status.state_done", "status.state_self_test", "status.state_initializing",
];

/** A stored run: POINTS and the sample time, both as typed. */
export interface StoredRun {
  readonly kind: "stored";
  readonly points: string;
  readonly sampleTime: string;
}

/** A real-time run: the sample time as typed, and the seconds it lasts. */
export interface RealtimeRun {
  readonly kind: "realtime";
  readonly sampleTime: string;
  readonly seconds: number;
}

export type CollectionRun = StoredRun | RealtimeRun;

/** The run's bounds and clock, which default to the bench script's. Tests give shorter ones. */
export interface Bounds {
  readonly statusSeconds?: number;
  readonly statusPackets?: number;
  readonly drainQuietSeconds?: number;
  readonly drainSeconds?: number;
  readonly drainPackets?: number;
  readonly storedMarginSeconds?: number;
  readonly replyBaseSeconds?: number;
  readonly packetSeconds?: number;
  readonly packetCeiling?: number;
  readonly retries?: number;
  readonly retryMs?: number;
  readonly quietMs?: number;
  readonly logBatchMs?: number;
  /** The clock, in milliseconds. */
  readonly now?: () => number;
}

/** What a run is given. The transport is the one every transfer is recorded through. */
export interface Context {
  readonly transport: Transport;
  /** The session's framing, which a run takes as s-cr only. */
  readonly form: Form;
  /** How long one read waits at most. */
  readonly timeoutMs: number;
  readonly findings: string[];
  readonly say: (line: string) => void;
  /** Stop. A run stops at its next step, or within one read's timeout, and takes the exit path. */
  readonly signal?: AbortSignal | undefined;
  readonly bounds?: Bounds;
  /** A longest run of the caller's own, in seconds, in place of MAX_RUN_SECONDS: the classroom screen
   * runs up to 30 minutes. The bench page and script give none, and keep MAX_RUN_SECONDS. */
  readonly maxSeconds?: number | undefined;
  /** Called with each real-time sample that is kept, after it is kept. It only observes: a throw
   * from it ends the run as a refusal, through the exit path, as any throw inside a run does. The
   * caller ends a run by its own signal, never through this. */
  readonly onSample?: ((sample: RealtimeSample) => void) | undefined;
}

/** What every run gives back. A run whose Command 3 was attempted always ends by the exit path. */
interface Outcome {
  /** Whether Command 3 was attempted: false when Stop came first. */
  readonly ran: boolean;
  /** Whether Stop ended the run. */
  readonly stopped: boolean;
  /** What ended the run before its end, in words, or null. */
  readonly refusal: string | null;
  /** What went wrong in the exit path, which it recorded and went on past. */
  readonly trouble: readonly string[];
  /** Whether the unit was idle when the exit path ended. */
  readonly idle: boolean;
  /** The records the drain read after the abort, as text. */
  readonly drained: readonly string[];
}

export interface StoredResult extends Outcome {
  readonly kind: "stored";
  readonly values: readonly string[];
}

/** One real-time sample. */
export interface RealtimeSample {
  readonly value: string;
  /** The time since the one before, as the LabPro sent it. */
  readonly sinceBefore: string;
  /** Seconds after Command 3 that the sample's last packet came. */
  readonly arrivalSeconds: number;
  /** The time since the one before divided by S, rounded: 1 when no sample was skipped. */
  readonly k: number;
  /** The samples the LabPro skipped before this one, k - 1 and not below 0. */
  readonly skipped: number;
}

export interface RealtimeResult extends Outcome {
  readonly kind: "realtime";
  readonly samples: readonly RealtimeSample[];
  /** The samples skipped in all. */
  readonly skipped: number;
  /** Samples a second on arrival, between the first sample and the last, or null for fewer than two. */
  readonly ratePerSecond: number | null;
}

export type CollectionResult = StoredResult | RealtimeResult;

// -- the input checks -----------------------------------------------------------------------------

/** A decimal as typed: digits over ten to the scale, so that no check goes through a float. */
interface Decimal {
  readonly negative: boolean;
  readonly digits: bigint;
  readonly scale: number;
}

/** The decimal a text writes, or null: an optional sign, digits, optionally a point and more
 * digits, optionally an exponent, as JavaScript writes a number that String has made. */
function decimalOf(written: string): Decimal | null {
  const found = /^(-?)([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(written);
  if (found === null) {
    return null;
  }
  const fraction = found[3] ?? "";
  let digits = BigInt((found[2] ?? "") + fraction);
  let scale = fraction.length - Number(found[4] ?? "0");
  if (scale < 0) {
    digits *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { negative: found[1] === "-" && digits !== 0n, digits, scale };
}

/** -1, 0 or 1: whether a is below, equal to or above b. */
function compare(a: Decimal, b: Decimal): number {
  const scale = Math.max(a.scale, b.scale);
  const signed = (d: Decimal): bigint => (d.negative ? -1n : 1n) * d.digits * 10n ** BigInt(scale - d.scale);
  const left = signed(a);
  const right = signed(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

function must(written: string): Decimal {
  const found = decimalOf(written);
  if (found === null) {
    throw new TypeError(`${written} is not a decimal`);
  }
  return found;
}

/**
 * Refuses a run that would not be safe or that the LabPro would refuse, before anything is sent:
 * a framing other than s-cr, a timeout under 1 ms, a sample time or points out of range, and a run
 * of more than maxSeconds (MAX_RUN_SECONDS unless the caller gives its own), compared on the typed
 * digits and not on floats.
 */
export function checkRun(run: CollectionRun, form: Form, timeoutMs: number,
  maxSeconds: number = MAX_RUN_SECONDS): void {
  lookUp();
  if (!(Number.isFinite(maxSeconds) && maxSeconds > 0)) {
    throw new StatusRefused(`a longest run of ${maxSeconds} seconds is not a number of seconds above 0`);
  }
  const mode = run.kind === "stored" ? "a stored run" : "a real-time run";
  if (form !== "s-cr") {
    throw new StatusRefused(`${mode} goes only with the framing s-cr, the only framing recorded for Command 3 and `
      + `the abort; the session's is ${form}`);
  }
  if (!(Number.isFinite(timeoutMs) && timeoutMs >= 1)) {
    throw new StatusRefused(`${mode} needs a timeout of at least 1 ms, not ${timeoutMs}: a read with none waits `
      + `for ever`);
  }
  const typed = run.sampleTime;
  if (typeof typed !== "string" || typed.length > NUMBER_LENGTH || !NUMBER.test(typed)) {
    throw new StatusRefused(`${JSON.stringify(typed)} is not a plain number of seconds: an optional minus sign, `
      + `digits, and optionally a point and more digits, at most ${NUMBER_LENGTH} characters`);
  }
  const sample = must(typed);
  let points: number | null = null;
  if (run.kind === "stored") {
    const limit = Math.min(count("buffer.points"), count("collection.max_points"));
    const given = run.points;
    if (typeof given !== "string" || !WHOLE.test(given) || !(Number(given) >= 1 && Number(given) <= limit)) {
      throw new StatusRefused(`a stored run takes a whole number of points from 1 to ${limit}, the lower of `
        + `${cite("buffer.points")} and ${cite("collection.max_points")}; ${JSON.stringify(given)} is not`);
    }
    points = Number(given);
  } else if (!(Number.isFinite(run.seconds) && run.seconds > 0)) {
    throw new StatusRefused(`${run.seconds} is not a number of seconds above 0 for a real-time run`);
  }
  const low = count("collection.sample_time_min");
  const high = count("collection.sample_time_max");
  if (compare(sample, must(String(low))) < 0 || compare(sample, must(String(high))) > 0) {
    throw new StatusRefused(`a sample time of ${typed} is outside ${low} to ${high} seconds `
      + `(${cite("collection.sample_time_min")}; ${cite("collection.sample_time_max")})`);
  }
  // The words name the ceiling used: MAX_RUN_SECONDS by name, or the caller's own by its number.
  const ceiling = maxSeconds === MAX_RUN_SECONDS ? "MAX_RUN_SECONDS" : `the caller's own ceiling of ${maxSeconds} seconds`;
  const longest = must(String(maxSeconds));
  if (run.kind === "stored" && points !== null) {
    if (sample.digits * BigInt(points) * 10n ** BigInt(longest.scale)
      > longest.digits * 10n ** BigInt(sample.scale)) {
      throw new StatusRefused(`a run of ${points} points of ${typed} s is longer than ${maxSeconds} seconds, `
        + `the most the page runs (${ceiling})`);
    }
  } else if (run.kind === "realtime" && compare(must(String(run.seconds)), longest) > 0) {
    throw new StatusRefused(`a run of ${run.seconds} seconds is longer than ${maxSeconds}, the most the page `
      + `runs (${ceiling})`);
  }
}

// -- what a run reads from the facts ---------------------------------------------------------------

interface Lookups {
  readonly setup: number;
  readonly trigger: number;
  readonly realtimePoints: number;
  readonly abort: readonly [number, number];
  readonly getRequest: Uint8Array;
  readonly reset: number;
  readonly status: number;
  readonly errorPlace: number;
  readonly registerCount: number;
  readonly terminator: Uint8Array;
  readonly multiple: number;
  readonly size: number;
  readonly width: number;
}

/** Every fact the run and its exit path read, or an Error naming the one that is missing. */
function lookUp(): Lookups {
  for (const name of COLLECTION_FACTS) {
    cite(name);
  }
  const encoder = new TextEncoder();
  return {
    setup: count("command.data_collection_setup"),
    trigger: count("collection.trigger_immediate"),
    realtimePoints: count("collection.realtime_points"),
    abort: [count("command.system_setup"), count("system_setup.abort_sampling")],
    getRequest: encoder.encode(text("data.get_request") + text("command.serial_terminator")),
    reset: count("command.reset"),
    status: count("command.request_system_status"),
    errorPlace: count("status.error_position"),
    registerCount: count("status.register_count"),
    terminator: encoder.encode(text("reply.terminator")),
    multiple: count("usb.in_transfer_multiple"),
    size: count("usb.packet_size"),
    width: text("data.ascii_number_format").length + text("command.separator").length + 1,
  };
}

/** The most packets a stored reply of points values may take: the bytes its values need, as the
 * number form, the separator and a space give them, and its braces and end, in packets, and some
 * slack. */
export function replyPackets(points: number, slack: number = REPLY_SLACK_PACKETS): number {
  const facts = lookUp();
  return Math.ceil((points * facts.width + REPLY_FRAME_BYTES) / facts.size) + slack;
}

/** The most packets a real-time run reads, and whether the ceiling is what sets it: twice what S
 * allows in seconds, and some slack, but never more than the ceiling. */
export function realtimeBound(seconds: number, sample: number, ceiling: number = REALTIME_PACKET_CEILING):
  readonly [number, boolean] {
  const allowed = 2 * Math.ceil(seconds / sample) + REALTIME_SLACK_PACKETS;
  return allowed >= ceiling ? [ceiling, true] : [allowed, false];
}

// -- the stream reader -------------------------------------------------------------------------------

/** One record of a stream: the bytes before its end, and when its last packet came, in seconds
 * since the stream's origin (Command 3). */
interface Rec {
  readonly body: Uint8Array;
  readonly at: number;
}

/** Why a read ended. */
type Reason = "handled" | "time" | "packets" | "quiet" | "timeout" | "stopped";

/** The operator's Stop, taken between a run's steps. */
class RunStopped extends Error {
  constructor() {
    super("stopped by the operator");
    this.name = "RunStopped";
  }
}

function find(haystack: Uint8Array, needle: Uint8Array): number {
  for (let at = 0; at + needle.length <= haystack.length; at++) {
    if (needle.every((byte, offset) => haystack[at + offset] === byte)) {
      return at;
    }
  }
  return -1;
}

/** The bytes without any leading line feed or zero byte: what follows a carriage return, to the
 * end of its packet. (String.trim does not remove a zero byte.) */
function stripped(data: Uint8Array): Uint8Array {
  let at = 0;
  while (at < data.length && (data[at] === 0x0a || data[at] === 0x00)) {
    at++;
  }
  return data.subarray(at);
}

function joined(first: Uint8Array, second: Uint8Array): Uint8Array {
  const all = new Uint8Array(first.length + second.length);
  all.set(first, 0);
  all.set(second, first.length);
  return all;
}

function hex(data: Uint8Array): string {
  return [...data].map((byte) => byte.toString(16).padStart(2, "0")).join(" ");
}

function shown(data: Uint8Array): string {
  return JSON.stringify(new TextDecoder().decode(data));
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/** Waits ms, or less when signal aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

/** What the run reads and writes through: the transport, each write checked for the count it took,
 * each packet read checked against the multiple that transfers to the host come in. */
class Wire {
  readonly findings: string[];
  readonly facts: Lookups;
  readonly now: () => number;
  readonly timeoutMs: number;
  readonly #transport: Transport;

  constructor(transport: Transport, facts: Lookups, findings: string[], timeoutMs: number, now: () => number) {
    this.#transport = transport;
    this.facts = facts;
    this.findings = findings;
    this.timeoutMs = timeoutMs;
    this.now = now;
  }

  /** Writes message, and says whether all of it was taken. */
  async write(message: Uint8Array, what: string): Promise<boolean> {
    const taken = await this.#transport.write(message);
    if (taken !== message.length) {
      this.findings.push(`only ${taken} of ${what}'s ${message.length} bytes were taken`);
      return false;
    }
    return true;
  }

  /** A numbered command, with the sample time and the rest as given, in the framing s-cr. */
  send(number: number, parameters: readonly (number | string)[] = []): Promise<boolean> {
    return this.write(command(number, parameters, "s-cr"), `Command ${number}`);
  }

  /** One packet, held to the multiple that transfers to the host come in. */
  async read(timeoutMs: number): Promise<Uint8Array> {
    const packet = await this.#transport.read(timeoutMs);
    if (packet.length % this.facts.multiple) {
      this.findings.push(`a packet of ${packet.length} bytes, where transfers to the host come in multiples of `
        + `${this.facts.multiple} (${cite("usb.in_transfer_multiple")})`);
    }
    return packet;
  }

  /** How long one read waits, in milliseconds: at most what its phase has left, never longer than
   * the session's timeout, and never less than 1. */
  wait(ms: number): number {
    return Math.max(1, Math.min(this.timeoutMs, Math.floor(ms)));
  }
}

/**
 * What comes after Command 3: packets read as they come, joined, and cut at reply.terminator, each
 * cut keeping what follows it for the next record. The line feed and the zero bytes that follow a
 * carriage return, to the end of its packet, are dropped. Every reading is bounded in seconds and in
 * packets by its caller, and never waits longer than a read may.
 */
class Stream {
  /** Command 3's time in milliseconds; the run sets it again just before Command 3. */
  origin: number;
  /** When the last packet came, in seconds since the origin. */
  latest = 0;
  buffer: Uint8Array = new Uint8Array(0);
  packets = 0;
  readonly #wire: Wire;

  constructor(wire: Wire) {
    this.#wire = wire;
    this.origin = wire.now();
  }

  /** Hands each finished record in the buffer to handle; true once handle says to stop. */
  cut(handle?: (record: Rec) => boolean): boolean {
    const end = this.#wire.facts.terminator;
    this.buffer = stripped(this.buffer);
    for (let at = find(this.buffer, end); at >= 0; at = find(this.buffer, end)) {
      const body = this.buffer.slice(0, at);
      this.buffer = stripped(this.buffer.subarray(at + end.length));
      if (handle !== undefined && handle({ body, at: this.latest })) {
        return true;
      }
    }
    return false;
  }

  /** What is held of a record with no end yet, taken out. */
  leftover(): Uint8Array {
    const data = this.buffer;
    this.buffer = new Uint8Array(0);
    return data;
  }

  /**
   * Reads for at most seconds and packets packets, and hands each record to handle, which says
   * whether to stop. Returns why it ended: handled, time, packets, quiet (quietSeconds with
   * nothing), timeout (a read timed out, with stopOnTimeout) or stopped (the signal fired, which
   * takes effect within one read's timeout, since a pending read ends only on a packet or its timeout).
   */
  async read(seconds: number, packets: number, handle?: (record: Rec) => boolean,
    options: {
      readonly quietSeconds?: number; readonly stopOnTimeout?: boolean; readonly signal?: AbortSignal | undefined;
    } = {},
  ): Promise<Reason> {
    const wire = this.#wire;
    if (this.cut(handle)) {
      return "handled";
    }
    const began = wire.now();
    let last = began;
    let used = 0;
    for (;;) {
      if (options.signal?.aborted === true) {
        return "stopped";
      }
      const now = wire.now();
      const left = seconds * 1000 - (now - began);
      if (left <= 0) {
        return "time";
      }
      if (used >= packets) {
        return "packets";
      }
      let wait = left;
      if (options.quietSeconds !== undefined) {
        const idle = now - last;
        if (idle >= options.quietSeconds * 1000) {
          return "quiet";
        }
        wait = Math.min(wait, options.quietSeconds * 1000 - idle);
      }
      let packet: Uint8Array;
      try {
        packet = await wire.read(wire.wait(wait));
      } catch (error) {
        if (error instanceof TransportTimeout) {
          if (options.stopOnTimeout === true) {
            return "timeout";
          }
          continue;
        }
        throw error;
      }
      used += 1;
      this.packets += 1;
      last = wire.now();
      this.latest = (last - this.origin) / 1000;
      this.buffer = joined(this.buffer, packet);
      if (this.cut(handle)) {
        return "handled";
      }
    }
  }
}

/** Command 7's values if the record is its reply, null if it is something else, or StatusRefused
 * if it holds that many values and is not a reply (a wrong check value). valuesOf throws on a record
 * that is no list of numbers, and parseStatus on a wrong count, so each is asked only what it can
 * answer. */
function statusFrom(record: Rec, registerCount: number): readonly string[] | null {
  let values: string[];
  try {
    values = valuesOf(record.body);
  } catch {
    return null;
  }
  if (values.length !== registerCount) {
    return null;
  }
  return parseStatus(record.body).values;
}

const idleName: StateName = "status.state_idle";

function label(name: StateName): string {
  return name.replace("status.state_", "").replaceAll("_", "-");
}

function stateLine(state: State): string {
  return `state: ${label(state.name)}; QuickSetup flag ${state.quickSetup ? "set" : "clear"}; `
    + `unretrieved-data flag ${state.unretrieved ? "set" : "clear"}`;
}

// -- the run -------------------------------------------------------------------------------------------

class Collection {
  readonly #run: CollectionRun;
  readonly #context: Context;
  readonly #facts: Lookups;
  readonly #wire: Wire;
  readonly #stream: Stream;
  readonly #say: (line: string) => void;
  readonly #bounds: Required<Omit<Bounds, "now">>;
  readonly #sample: number;
  readonly #samples: RealtimeSample[] = [];
  readonly #pending: string[] = [];
  readonly #trouble: string[] = [];
  readonly #drained: string[] = [];
  #lastFlush: number;
  #attempted = false;
  #idle = false;
  #fast = 0;

  constructor(run: CollectionRun, context: Context) {
    this.#run = run;
    this.#context = context;
    this.#facts = lookUp();
    const given = context.bounds ?? {};
    const now = given.now ?? (() => performance.now());
    this.#bounds = {
      statusSeconds: given.statusSeconds ?? STATUS_SECONDS,
      statusPackets: given.statusPackets ?? STATUS_PACKETS,
      drainQuietSeconds: given.drainQuietSeconds ?? DRAIN_QUIET_SECONDS,
      drainSeconds: given.drainSeconds ?? DRAIN_SECONDS,
      drainPackets: given.drainPackets ?? DRAIN_PACKETS,
      storedMarginSeconds: given.storedMarginSeconds ?? STORED_MARGIN,
      replyBaseSeconds: given.replyBaseSeconds ?? REPLY_BASE_SECONDS,
      packetSeconds: given.packetSeconds ?? PACKET_SECONDS,
      packetCeiling: given.packetCeiling ?? REALTIME_PACKET_CEILING,
      retries: given.retries ?? RETRIES,
      retryMs: given.retryMs ?? RETRY_MS,
      quietMs: given.quietMs ?? QUIET_MS,
      logBatchMs: given.logBatchMs ?? LOG_BATCH_MS,
    };
    this.#wire = new Wire(context.transport, this.#facts, context.findings, context.timeoutMs, now);
    this.#stream = new Stream(this.#wire);
    this.#say = context.say;
    this.#sample = Number(run.sampleTime);
    this.#lastFlush = now();
  }

  /** Command 3 and the mode's steps, then the exit path, whatever ends them. A Stop that came before
   * Command 3 sends nothing: no run is the page's own. */
  async go(): Promise<CollectionResult> {
    if (this.#context.signal?.aborted === true) {
      return this.#result(false, true, null, []);
    }
    let stopped = false;
    let refusal: string | null = null;
    let values: readonly string[] = [];
    try {
      this.#attempted = true;
      if (this.#run.kind === "stored") {
        values = await this.#stored(this.#run);
      } else {
        await this.#realtime(this.#run);
      }
    } catch (error) {
      if (error instanceof RunStopped) {
        stopped = true;
      } else {
        refusal = error instanceof StatusRefused ? error.message : describe(error);
      }
    } finally {
      await this.#finish();
    }
    if (stopped) {
      this.#say("stopped by the operator; the exit path ran, and the transfers made so far are kept");
    }
    return this.#result(true, stopped, refusal, values);
  }

  #result(ran: boolean, stopped: boolean, refusal: string | null, values: readonly string[]): CollectionResult {
    const outcome = {
      ran, stopped, refusal, trouble: [...this.#trouble], idle: this.#idle, drained: [...this.#drained],
    };
    if (this.#run.kind === "stored") {
      return Object.freeze({ kind: "stored" as const, ...outcome, values });
    }
    const samples = [...this.#samples];
    const first = samples[0];
    const last = samples.at(-1);
    const span = first !== undefined && last !== undefined ? last.arrivalSeconds - first.arrivalSeconds : 0;
    return Object.freeze({
      kind: "realtime" as const, ...outcome, samples,
      skipped: samples.reduce((total, sample) => total + sample.skipped, 0),
      ratePerSecond: samples.length >= 2 && span > 0 ? (samples.length - 1) / span : null,
    });
  }

  #checkStop(): void {
    if (this.#context.signal?.aborted === true) {
      throw new RunStopped();
    }
  }

  /** Command 3 with the sample time as typed. From the moment it is attempted, the run is the page's own. */
  async #command3(points: number): Promise<void> {
    this.#stream.origin = this.#wire.now();
    const taken = await this.#wire.send(this.#facts.setup, [this.#run.sampleTime, points, this.#facts.trigger]);
    if (!taken) {
      throw new StatusRefused(`Command 3 was taken in part, so the unit may or may not hold a setup `
        + `(${cite("command.data_collection_setup")})`);
    }
  }

  /** What Command 7 showed after a step: a non-zero error register is a finding, and the run goes on;
   * the state is said. Never BenchSession.noErrors, which throws. */
  #look(values: readonly string[], after: string): void {
    const error = values[this.#facts.errorPlace - 1];
    if (error === undefined || Number(error) !== 0) {
      this.#context.findings.push(`the error register is ${error} after ${after} `
        + `(${cite("status.error_position")}); the run went on`);
    }
    this.#say(`after ${after}: error register ${error}; ${stateLine(decodeState(values))}`);
  }

  /** Command 7, its reply picked out by its form from whatever else comes, through the stream
   * reader. Every other record goes into others. NoReply when it does not come. */
  async #readStatus(others: Rec[], signal: AbortSignal | undefined): Promise<readonly string[]> {
    const found: (readonly string[])[] = [];
    const handle = (record: Rec): boolean => {
      const values = statusFrom(record, this.#facts.registerCount);
      if (values === null) {
        others.push(record);
        return false;
      }
      found.push(values);
      return true;
    };
    await this.#wire.send(this.#facts.status);
    const bounds = this.#bounds;
    const reason = await this.#stream.read(bounds.statusSeconds, bounds.statusPackets, handle, { signal });
    const first = found[0];
    if (first !== undefined) {
      return first;
    }
    if (reason === "stopped") {
      throw new RunStopped();
    }
    const why = reason === "time" ? `within ${bounds.statusSeconds} s`
      : reason === "packets" ? `within ${bounds.statusPackets} packets` : reason;
    throw new NoReply(`Command 7's reply did not come ${why}: ${others.length} other records came, and `
      + `${this.#stream.buffer.length} bytes are held with no end`);
  }

  #others(records: readonly Rec[], where: string): void {
    for (const record of records) {
      this.#say(`a record came with ${where}: ${shown(record.body)}`);
    }
  }

  async #stored(run: StoredRun): Promise<readonly string[]> {
    const facts = this.#facts;
    const points = Number(run.points);
    const bounds = this.#bounds;
    await this.#command3(points);
    this.#say(`Command 3 sent: ${points} points, sample time ${run.sampleTime} s, starting at once; the run is the `
      + `page's own from here`);
    this.#checkStop();
    let others: Rec[] = [];
    this.#look(await this.#readStatus(others, this.#context.signal), "Command 3");
    this.#others(others, "Command 3's Command 7");
    const wait = points * this.#sample + bounds.storedMarginSeconds;
    const left = wait * 1000 - (this.#wire.now() - this.#stream.origin);
    this.#say(`waiting ${(Math.max(left, 0) / 1000).toFixed(2)} s more: ${points} x ${run.sampleTime} s and a margin of `
      + `${bounds.storedMarginSeconds} s; the page does not wait for done`);
    if (left > 0) {
      await pause(left, this.#context.signal);
    }
    this.#checkStop();
    others = [];
    this.#look(await this.#readStatus(others, this.#context.signal), "the wait");
    this.#others(others, "the wait's Command 7");
    this.#checkStop(); // a Stop during that reply: the abort is the next write, never g
    if (!await this.#wire.write(facts.getRequest, "the data request")) {
      throw new StatusRefused("the data request was taken in part");
    }
    this.#say("sent the data request, g and a carriage return");
    const packets = replyPackets(points);
    const seconds = bounds.replyBaseSeconds + packets * bounds.packetSeconds;
    const found: Rec[] = [];
    const before = this.#stream.packets;
    const reason = await this.#stream.read(seconds, packets, (record) => {
      found.push(record);
      return true;
    }, { stopOnTimeout: true, signal: this.#context.signal });
    const first = found[0];
    if (first === undefined) {
      if (reason === "stopped") {
        throw new RunStopped();
      }
      if (reason === "timeout" && this.#stream.packets === before) {
        throw new StatusRefused(`no reply to the data request began within ${this.#context.timeoutMs} ms of waiting `
          + `${wait.toFixed(2)} s after Command 3; the run's points are lost when the exit path aborts it, and no `
          + `recording shows a run longer than 1.1 s`);
      }
      if (reason === "timeout") {
        throw new StatusRefused(`the reply to the data request stopped after ${this.#stream.buffer.length} bytes `
          + `without its end (${cite("reply.terminator")})`);
      }
      const bound = reason === "time" ? `${seconds.toFixed(0)} s` : `${packets} packets`;
      throw new StatusRefused(`no end of the reply to the data request within ${bound} (${cite("reply.terminator")})`);
    }
    let values: string[];
    try {
      values = valuesOf(first.body);
    } catch (why) {
      throw new StatusRefused(`the reply to the data request is not one list of values: `
        + `${why instanceof Error ? why.message : String(why)}`);
    }
    if (values.length !== points) {
      throw new StatusRefused(`the reply to the data request holds ${values.length} values, not the run's ${points}`);
    }
    const ends = values.length > 1 ? `${values[0]} to ${values.at(-1)}` : values[0];
    this.#say(`the data request returned ${values.length} values, ${ends}, whole in ${this.#stream.packets - before} `
      + `packets`);
    return values;
  }

  async #realtime(run: RealtimeRun): Promise<void> {
    const bounds = this.#bounds;
    const [bound, ceiling] = realtimeBound(run.seconds, this.#sample, bounds.packetCeiling);
    await this.#command3(this.#facts.realtimePoints);
    this.#say(`Command 3 sent: real time, sample time ${run.sampleTime} s, starting at once, for ${run.seconds} s; `
      + `the run is the page's own from here`);
    this.#checkStop();
    const before: Rec[] = [];
    let status: readonly string[] | null = null;
    try {
      status = await this.#readStatus(before, this.#context.signal);
    } finally {
      for (const record of before) { // whatever came first is a sample, kept as one
        this.#take(record);
      }
    }
    this.#look(status, "Command 3");
    const left = run.seconds * 1000 - (this.#wire.now() - this.#stream.origin);
    const reason = left > 0
      ? await this.#stream.read(left / 1000, bound - this.#stream.packets, (record) => this.#take(record),
        { signal: this.#context.signal })
      : "time";
    const held = this.#stream.leftover();
    if (reason === "stopped") {
      throw new RunStopped();
    }
    if (reason === "packets") {
      const what = ceiling
        ? `the ceiling of ${bounds.packetCeiling} packets (REALTIME_PACKET_CEILING), which holds whatever the sample `
          + `time is`
        : `${bound} packets, twice what a sample time of ${run.sampleTime} s allows in ${run.seconds} s, and `
          + `${REALTIME_SLACK_PACKETS} more`;
      throw new StatusRefused(`${this.#samples.length} samples came, and then ${what} were read before the `
        + `${run.seconds} s ended`);
    }
    if (held.length > 0) {
      throw new StatusRefused(`the reading ended inside a record: ${held.length} bytes with no end, ${hex(held)}`);
    }
    this.#flush();
    const skipped = this.#samples.reduce((total, sample) => total + sample.skipped, 0);
    this.#say(`${this.#samples.length} samples came in ${run.seconds} s since Command 3, in ${this.#stream.packets} `
      + `packets; the LabPro skipped ${skipped}`);
    if (this.#fast > 0) {
      this.#context.findings.push(`${this.#fast} samples came with a time since the one before of less than half the `
        + `sample time, ${run.sampleTime} s`);
    }
  }

  /** A real-time sample: one braced list of SAMPLE_VALUES values, CH1's and the time since the one
   * before. Kept with its arrival time, and its line held for the next batch. Never refuses a k above
   * 1: the LabPro skips samples at fast rates and counts what it skipped. Refused by name when the
   * record is anything else. */
  #take(record: Rec): boolean {
    let values: string[];
    try {
      values = valuesOf(record.body);
    } catch (why) {
      throw new StatusRefused(`a record that is no sample, ${shown(record.body)}: `
        + `${why instanceof Error ? why.message : String(why)}`);
    }
    const value = values[0];
    const since = values[1];
    if (values.length !== SAMPLE_VALUES || value === undefined || since === undefined) {
      throw new StatusRefused(`a record that is no sample, ${shown(record.body)}: it holds ${values.length} values, `
        + `not ${SAMPLE_VALUES}, CH1's and the time since the sample before`);
    }
    const k = Math.round(Number(since) / this.#sample);
    const first = this.#samples.length === 0;
    if (!first && k < 1) {
      this.#fast += 1;
    }
    const skipped = Math.max(k - 1, 0);
    const sample: RealtimeSample = Object.freeze({
      value, sinceBefore: since, arrivalSeconds: record.at, k, skipped,
    });
    this.#samples.push(sample);
    this.#pending.push(`${String(this.#samples.length).padStart(7)}  ${record.at.toFixed(3).padStart(9)} s  CH1 ${value}  `
      + `time since the one before ${since}  k ${k}` + (skipped > 0 ? `  ${skipped} skipped` : ""));
    if (this.#wire.now() - this.#lastFlush >= this.#bounds.logBatchMs) {
      this.#flush();
    }
    this.#context.onSample?.(sample); // last: it only observes, and a throw from it ends the run
    return false;
  }

  /** Says the lines held, as one call. The run's loop calls it once in each batch, never for a sample. */
  #flush(): void {
    this.#lastFlush = this.#wire.now();
    if (this.#pending.length > 0) {
      const lines = this.#pending.splice(0, this.#pending.length);
      this.#say(lines.join("\n"));
    }
  }

  // -- the exit path, taken by every way out of a run of the page's own ------------------------------------

  /** The abort, the drain, Command 7, Command 0 if the unit is not idle, Command 7 again, and the
   * owner's recovery named if the unit is still not idle. Nothing in it raises out of it. */
  async #finish(): Promise<void> {
    if (!this.#attempted) {
      return;
    }
    try {
      await this.#path();
    } catch (error) {
      try {
        this.#trouble.push(`the exit path met ${describe(error)}; recovery may be the owner's: ${OWNER_RECOVERY}`);
      } catch {
        // nothing more can be done
      }
    }
  }

  async #path(): Promise<void> {
    const facts = this.#facts;
    const bounds = this.#bounds;
    const wire = this.#wire;
    const trouble = this.#trouble;
    const say = (line: string): void => {
      try {
        this.#say(line);
      } catch {
        // the page's log must never stop the path
      }
    };
    let sent = false;
    try { // 1. the abort goes before anything is said
      sent = await wire.send(facts.abort[0], [facts.abort[1]]);
      if (!sent) {
        trouble.push("the abort was taken in part");
      }
    } catch (error) {
      trouble.push(`the abort was not sent: ${describe(error)}`);
    }
    try {
      this.#flush();
    } catch {
      // the samples are in the result and the record
    }
    say(sent ? "sent the abort, Command 6 with abort_sampling; draining" : "THE ABORT FAILED; draining anyway");
    try { // 2. the drain
      const drained: Rec[] = [];
      const reason = await this.#stream.read(bounds.drainSeconds, bounds.drainPackets, (record) => {
        drained.push(record);
        return false;
      }, { quietSeconds: bounds.drainQuietSeconds });
      const held = this.#stream.leftover();
      for (const record of drained) {
        this.#drained.push(new TextDecoder().decode(record.body));
      }
      say(`the drain ended by ${reason}: ${drained.length} records and ${held.length} bytes held with no end`);
      for (const record of drained.slice(0, 10)) {
        say(`  drained at ${record.at.toFixed(3)} s: ${shown(record.body)}`);
      }
      if (held.length > 0) {
        say(`  drained, no end: ${hex(held)}`);
      }
      if (reason === "time" || reason === "packets") {
        const limit = reason === "time" ? `${bounds.drainSeconds} s` : `${bounds.drainPackets} packets`;
        trouble.push(`the drain ended at its bound of ${limit}, not by falling quiet: the unit was still sending `
          + `after the abort`);
      }
    } catch (error) {
      trouble.push(`the drain met ${describe(error)}`);
    }
    let state = await this.#readState(say, "the abort"); // 3. Command 7
    if (state !== null && state.name === idleName && !state.unretrieved) {
      this.#idle = true;
      return;
    }
    const seen = state === null ? "could not be read"
      : label(state.name) + (state.unretrieved ? " with data not yet retrieved" : "");
    say(`the unit ${seen}; resetting it, Command 0 (the run is the page's own)`);
    try { // 4. Command 0
      await wire.send(facts.reset);
      const packets = this.#stream.packets;
      await this.#stream.read(bounds.quietMs / 1000, 1);
      if (this.#stream.packets > packets) {
        this.#context.findings.push("bytes came after Command 0 after the run");
      }
    } catch (error) {
      trouble.push(`the reset met ${describe(error)}`);
    }
    state = null;
    for (let attempt = 0; attempt <= bounds.retries; attempt++) { // 5. Command 7 again, as settled reads it
      if (attempt > 0) {
        await pause(bounds.retryMs);
      }
      state = await this.#readState(say, "the reset");
      if (state !== null && !STARTING.includes(state.name)) {
        break;
      }
    }
    if (state === null || state.name !== idleName) { // 6.
      say(`THE UNIT IS NOT IDLE after its own run's exit path. Recovery is the owner's: ${OWNER_RECOVERY}`);
      trouble.push(`the unit was not idle at the end of the exit path; ${OWNER_RECOVERY}`);
    } else {
      this.#idle = true;
    }
  }

  /** Command 7 through the stream reader, its state decoded: null when it could not be read or placed. */
  async #readState(say: (line: string) => void, after: string): Promise<State | null> {
    const others: Rec[] = [];
    let state: State | null;
    try {
      const values = await this.#readStatus(others, undefined);
      state = decodeState(values);
      say(`after ${after}: error register ${values[this.#facts.errorPlace - 1]}; ${stateLine(state)}`);
    } catch (error) {
      if (error instanceof StatusRefused) {
        say(`Command 7 after ${after} could not be read: ${error.message}`);
      } else {
        this.#trouble.push(`Command 7 after ${after} met ${describe(error)}`);
      }
      state = null;
    }
    for (const record of others) {
      say(`  a record came before Command 7's reply: ${shown(record.body)}`);
    }
    return state;
  }
}

/**
 * A run of the page's own, from Command 3 to the exit path, and its result. The guard, the reset and
 * Command 1 come before it, in bench/session.ts. Throws before anything is sent when an input check
 * or a fact fails. After Command 3 is attempted it never throws: what ended the run early is in the
 * result's refusal, and the exit path has run.
 */
export async function collect(run: CollectionRun, context: Context): Promise<CollectionResult> {
  checkRun(run, context.form, context.timeoutMs, context.maxSeconds);
  return new Collection(run, context).go();
}
