// Held here: the classroom screen's LabPro source (src/collect/labpro.ts), against a scripted LabPro on
// MemoryTransport's device end, which is the lead's model and never evidence; the probe's name read
// out of Command 116's reply (src/protocol/names.ts); and the two additions to the collection module
// that the source builds on (a run's onSample, and a ceiling of the caller's own).
//
//   - Connect: the guard first (nothing is sent after the Command 7 that finds an armed or busy unit),
//     the name next, and exactly seven writes for an idle unit;
//   - Start: the guard and the name again before every Command 3, Stop reaching the steps before it,
//     one run at a time on the transport, each reading at t = K x S from the LabPro's count, the run's
//     own end told from the person's Stop, and trouble in the exit path always reaching the person;
//   - the generation count that shuts an earlier run out.
//
// Node runs the files of app/test/ at the same time, so no test asserts how long anything took: each
// asserts the order of the writes and the counts of what came. Every wait is given a short bound of its
// own; the screen's defaults are the page's. One test waits for a run's time bound (4 s).
//
// Not held: that any of it runs against a LabPro, or in a browser; that the probe's readings are volts
// (INFERRED from its name and page 76, and compared with no meter); real time at an interval above
// 1 s, which no recording holds; a sample whose value is not a finite number (the number form refuses
// one before the source sees it).
//
// Controls (planted by hand in the code, seen to fail, restored to the file's hash) are recorded in the
// ledger's parcel-collect-labpro.md, not here.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { count, text } from "../src/protocol/facts.ts";
import { StatusRefused } from "../src/protocol/status.ts";
import {
  MAX_RUN_SECONDS, OWNER_RECOVERY, checkRun, collect, type Bounds, type RealtimeResult, type RealtimeSample,
} from "../src/protocol/collection.ts";
import { quotedName } from "../src/protocol/names.ts";
import { BenchSession, checkCollection } from "../src/bench/session.ts";
import {
  END_MARGIN_SECONDS, SCREEN_CEILING_SECONDS, channelLabel, connectLabPro, type LabProOptions, type LabProSource,
} from "../src/collect/labpro.ts";
import { DISCARD_QUESTION, EVERY_CHOICES, FOR_CHOICES, ScreenProblem, splitProblem } from "../src/collect/words.ts";
import type { Reading, Settings } from "../src/collect/types.ts";
import { MemoryTransport } from "../src/transport/memory.ts";

// -- the stand-in LabPro's words, written here without the protocol code's help ------------------------

const SIZE = count("usb.packet_size");

/** A number as page 21 writes it, sm.dddddEsee. */
function written(value: number): string {
  const [mantissa = "", power = "0"] = value.toExponential(5).split("e");
  const exponent = Number(power);
  return `${value < 0 ? "-" : "+"}${mantissa.replace("-", "")}E${exponent < 0 ? "-" : "+"}`
    + String(Math.abs(exponent)).padStart(2, "0");
}

/** Bytes as whole packets, padded with zero bytes as USB pads a reply's last packet. */
function padded(data: Uint8Array): Uint8Array[] {
  const whole = new Uint8Array(Math.max(1, Math.ceil(data.length / SIZE)) * SIZE);
  whole.set(data);
  const found: Uint8Array[] = [];
  for (let at = 0; at < whole.length; at += SIZE) {
    found.push(whole.slice(at, at + SIZE));
  }
  return found;
}

const encode = (words: string): Uint8Array => new TextEncoder().encode(words);

/** A reply of values: a list in braces, then a carriage return and a line feed, in whole packets. */
function reply(values: readonly string[]): Uint8Array[] {
  return padded(encode(`{  ${values.join(", ")} }\r\n`));
}

/** Command 7's reply in the given system state and error register. */
function status(state: number, error = 0): Uint8Array[] {
  const values = Array.from({ length: count("status.register_count") }, () => written(0));
  values[count("status.software_id_position") - 1] = written(6.0627);
  values[count("status.error_position") - 1] = written(error);
  values[count("status.check_value_position") - 1] = written(count("status.check_value"));
  values[count("status.system_state_position") - 1] = written(state);
  return reply(values);
}

/** One real-time sample, in a packet of its own: CH1's value, then the time since the one before. */
function sample(value: number, since: number): Uint8Array {
  return reply([written(value), written(since)])[0] as Uint8Array;
}

/** Two samples in one transfer, as a LabPro might send them close together. */
function pair(first: [number, number], second: [number, number]): Uint8Array {
  const whole = new Uint8Array(2 * SIZE);
  const one = encode(`{  ${written(first[0])}, ${written(first[1])} }\r\n`);
  const two = encode(`{  ${written(second[0])}, ${written(second[1])} }\r\n`);
  whole.set(one, 0);
  whole.set(two, one.length);
  return whole;
}

/** Command 116's reply: one string in double quotes, then the end and what USB pads after it. */
function nameReply(words: string, tail = "\r\n"): Uint8Array[] {
  return padded(encode(`"${words}"${tail}`));
}

const NAME = text("sensor_name.voltage_10v");
const IDLE = count("status.state_idle");
const BUSY = count("status.state_busy");
const DONE = count("status.state_done");
const ARMED = count("status.state_armed");
const UNRETRIEVED = count("status.unretrieved_data_flag");

const SEVEN = "s{7}\r";
const RESET = "s{0}\r";
const SETUP = "s{1,1,1}\r";
const NAME_REQUEST = "s{116,1}\r";
const ABORT = "s{6,2}\r";

/** What an idle unit is written, from Connect's first Command 7 to its last. */
const CONNECT_WRITES = [SEVEN, RESET, SEVEN, SETUP, SEVEN, NAME_REQUEST, SEVEN];
/** What a Start writes before Command 3, the same steps. */
const GUARD_WRITES = CONNECT_WRITES;

// -- the scripted device ---------------------------------------------------------------------------------

interface Lab {
  /** The state Command 7 reports before Command 3, with its flags. */
  readonly state?: number;
  /** Command 116's answer: the name in double quotes, or packets of its own. */
  readonly name?: string | readonly Uint8Array[];
  /** Packets that answer the first Command 7 in place of its status. */
  readonly firstSeven?: readonly Uint8Array[];
  /** Packets written right after the status that follows Command 3. */
  readonly samples?: readonly Uint8Array[];
  /** The first Command 7 after Command 3 draws samples and no status. */
  readonly noStatusAfterThree?: boolean;
  /** The state the abort and the reset leave, however often it is reset. */
  readonly stays?: number;
  /** Called with each write the host made, before the device answers it, which waits for it. */
  readonly hook?: (message: string) => void | Promise<void>;
}

interface Device {
  /** The text of each write the host made, in order. */
  readonly writes: string[];
  /** The writes, and what the test's own callbacks saw, in the order they happened. */
  readonly log: string[];
  setName(name: string): void;
  setState(state: number): void;
  readonly stop: () => Promise<void>;
}

/**
 * What the tests started and must stop: each device's loop, and each source, whose run may read until
 * its time bound, which at the screen's ceiling is half an hour. A test that fails before its own
 * stop() would leave either going, and this file would never end: node, the gate and CI would wait on
 * it, not report the failure. The hook after the last test stops each, whatever happened.
 */
const atEnd: (() => void | Promise<void>)[] = [];
after(async () => {
  for (const stop of atEnd.reverse()) { // each source before its device, the last started first
    await stop();
  }
});

/** Starts the device on link's device end. */
function lab(link: MemoryTransport, options: Lab = {}): Device {
  const writes: string[] = [];
  const log: string[] = [];
  let state = options.state ?? IDLE;
  let name: string | readonly Uint8Array[] = options.name ?? NAME;
  let threed = false;
  let aborted = false;
  let sevens = 0;
  let sevenAfterThree = 0;
  let noStatusUsed = false;
  let stopped = false;
  const put = (packets: readonly Uint8Array[]): void => {
    for (const packet of packets) {
      link.device.write(packet);
    }
  };
  const loop = (async () => {
    while (!stopped) {
      let sent: Uint8Array;
      try {
        sent = await link.device.read(20);
      } catch {
        continue;
      }
      const message = new TextDecoder().decode(sent);
      writes.push(message);
      log.push(`W ${message.replace("\r", "")}`);
      await options.hook?.(message);
      if (message.startsWith("s{3,")) {
        threed = true;
        aborted = false;
        sevenAfterThree = 0;
        state = BUSY;
      } else if (message === SEVEN) {
        sevens += 1;
        if (options.firstSeven !== undefined && sevens === 1) {
          put(options.firstSeven);
          continue;
        }
        const firstAfterThree = threed && !aborted && ++sevenAfterThree === 1;
        if (options.noStatusAfterThree === true && !noStatusUsed && firstAfterThree) {
          noStatusUsed = true;
          put(options.samples ?? []);
          continue;
        }
        put(status(state));
        if (firstAfterThree && options.samples !== undefined) {
          put(options.samples);
        }
      } else if (message === ABORT) {
        aborted = true;
        state = options.stays ?? DONE;
      } else if (message === RESET) {
        state = aborted ? options.stays ?? IDLE : IDLE;
      } else if (message === NAME_REQUEST) {
        put(typeof name === "string" ? nameReply(name) : name);
      }
    }
  })();
  const stop = async (): Promise<void> => {
    stopped = true;
    await loop;
  };
  atEnd.push(stop);
  return {
    writes, log,
    setName: (next) => {
      name = next;
    },
    setState: (next) => {
      state = next;
    },
    stop,
  };
}

/** The short bounds the tests give a run, in place of the screen's. */
const FAST: Bounds = {
  statusSeconds: 0.3, drainQuietSeconds: 0.05, drainSeconds: 0.5, retries: 1, retryMs: 0, quietMs: 20,
  logBatchMs: 600000,
};

interface Rig {
  readonly link: MemoryTransport;
  readonly device: Device;
  readonly said: string[];
  readonly asked: string[];
}

async function rig(options: Lab = {}): Promise<Rig> {
  const link = new MemoryTransport();
  await link.open();
  return { link, device: lab(link, options), said: [], asked: [] };
}

function optionsFor(r: Rig, answers: boolean[] = []): LabProOptions {
  return {
    timeoutMs: 100, quietMs: 10, retryMs: 0, bounds: FAST,
    confirm: (question) => {
      r.asked.push(question);
      return answers.shift() ?? false;
    },
    say: (line) => r.said.push(line),
  };
}

async function connected(options: Lab = {}, answers: boolean[] = []): Promise<Rig & { source: LabProSource }> {
  const r = await rig(options);
  const source = await connectLabPro(r.link, optionsFor(r, answers));
  atEnd.push(() => source.stop());
  return { ...r, source };
}

async function until(done: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 1000; tries += 1) {
    if (done()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`never came: ${what}`);
}

/** What a run's callbacks saw, in order, in the device's log too. */
function watch(device: Device) {
  const readings: Reading[] = [];
  const ends: (string | null)[] = [];
  return {
    readings, ends,
    onReading: (reading: Reading): void => {
      readings.push(reading);
      device.log.push(`R t=${reading.t} v=${reading.v}`);
    },
    onEnd: (problem: string | null): void => {
      ends.push(problem);
      device.log.push(problem === null ? "E null" : "E words");
    },
  };
}

const SET: Settings = { everySeconds: 1, forSeconds: 3 };

/** The error a connect refuses with, in its words. */
async function refusal(r: Rig): Promise<ScreenProblem> {
  try {
    await connectLabPro(r.link, optionsFor(r));
  } catch (error) {
    assert.ok(error instanceof ScreenProblem, String(error));
    return error;
  }
  assert.fail("the connect was not refused");
}

// -- the probe's name -----------------------------------------------------------------------------------------

function flat(packets: readonly Uint8Array[]): Uint8Array {
  const whole = new Uint8Array(packets.reduce((total, packet) => total + packet.length, 0));
  let at = 0;
  for (const packet of packets) {
    whole.set(packet, at);
    at += packet.length;
  }
  return whole;
}

test("the name is the text between the quotes, as the recording shows it", () => {
  assert.equal(quotedName(flat(nameReply(NAME))), NAME);
  assert.equal(NAME.length, 20, "the 20 characters the probe gave");
});

test("a padded name loses its trailing spaces, and only those", () => {
  assert.equal(quotedName(flat(nameReply("VOLTAGE(V)          "))), "VOLTAGE(V)");
  assert.equal(quotedName(flat(nameReply("  A B  "))), "  A B");
});

test("a reply that is not one quoted string is refused by name, with the fact it rests on", () => {
  const cases: [string, Uint8Array][] = [
    ["no end", encode(`"${NAME}"`)],
    ["no quotes", flat(padded(encode(`${NAME}\r\n`)))],
    ["two strings", flat(padded(encode(`"A""B"\r\n`)))],
    ["a quote inside", flat(padded(encode(`"A"B"\r\n`)))],
    ["text outside the quotes", flat(padded(encode(`x"A"\r\n`)))],
    ["a braced list", flat(reply([written(1)]))],
    ["bytes that are not ASCII", new Uint8Array([0x22, 0xc3, 0xa9, 0x22, 0x0d, 0x0a])],
    ["a control byte", new Uint8Array([0x22, 0x07, 0x22, 0x0d, 0x0a])],
    ["text after the end", flat(padded(encode(`"A"\r\nmore`)))],
    ["an empty reply", new Uint8Array(0)],
  ];
  for (const [what, bytes] of cases) {
    assert.throws(() => quotedName(bytes), (error: unknown) =>
      error instanceof StatusRefused && error.message.includes("command.request_long_sensor_name")
      && error.message.includes(`page ${61}`), what);
  }
  assert.equal(quotedName(flat(padded(encode(`""\r\n`)))), "", "an empty name is a name");
});

test("the source's own words type no name and no channel", () => {
  for (const file of ["labpro.ts", "collector.ts", "view.ts", "words.ts", "page.ts"]) {
    const source = readFileSync(new URL(`../src/collect/${file}`, import.meta.url), "utf8");
    assert.ok(!source.includes(NAME), `${file} types the probe's name`);
    assert.ok(!source.includes("VOLTAGE -10"), `${file} types a part of it`);
  }
});

// -- Connect ----------------------------------------------------------------------------------------------------

test("Connect, for an idle unit, writes exactly seven commands in order, and is ready in volts", async () => {
  const r = await connected();
  assert.deepEqual(r.device.writes, CONNECT_WRITES);
  assert.equal(r.source.unit, "V");
  assert.equal(r.source.practice, false);
  assert.equal(r.source.name, NAME);
  assert.equal(r.source.busy, false);
  assert.deepEqual(r.asked, []);
  assert.equal(channelLabel(), `CH${count("channel.ch1")}`);
  await r.device.stop();
});

test("an armed unit and a busy unit are refused with nothing written after the Command 7 that found them", async () => {
  for (const [what, state] of [["armed", ARMED], ["busy", BUSY]] as const) {
    const r = await rig({ state });
    const problem = await refusal(r);
    assert.deepEqual(r.device.writes, [SEVEN], what);
    assert.ok(problem.plain.includes(OWNER_RECOVERY), `${what}: the owner's recovery is in the words`);
    assert.match(problem.plain, /may still be collecting, perhaps for a page that was closed/);
    assert.match(problem.reason ?? "", new RegExp(`status\\.state_${what}`));
    await r.device.stop();
  }
});

test("a sample where Command 7's reply should be gets the words with the recovery, and nothing more is written", async () => {
  const r = await rig({ firstSeven: [sample(1.5, 0)] });
  const problem = await refusal(r);
  assert.deepEqual(r.device.writes, [SEVEN]);
  assert.ok(problem.plain.includes(OWNER_RECOVERY));
  assert.match(problem.plain, /perhaps for a page that was closed/);
  await r.device.stop();
});

test("a Command 7 that draws no reply gets the same words", async () => {
  const r = await rig({ firstSeven: [] });
  const problem = await refusal(r);
  assert.deepEqual(r.device.writes.slice(0, 1), [SEVEN]);
  assert.ok(problem.plain.includes(OWNER_RECOVERY));
  await r.device.stop();
});

test("data held on the unit: the question is asked, a no writes no reset, a yes resets", async () => {
  const no = await rig({ state: IDLE + UNRETRIEVED });
  const problem = await refusal(no);
  assert.deepEqual(no.asked, [DISCARD_QUESTION]);
  assert.deepEqual(no.device.writes, [SEVEN], "a no: nothing more was sent, no reset");
  assert.match(problem.plain, /never copied from it/);
  await no.device.stop();

  const yes = await connected({ state: IDLE + UNRETRIEVED }, [true]);
  assert.deepEqual(yes.asked, [DISCARD_QUESTION]);
  assert.deepEqual(yes.device.writes, CONNECT_WRITES, "a yes: the guard's reset, and the rest");
  await yes.device.stop();
});

test("a wrong name is refused, shown as text, and Command 3 is never written", async () => {
  const markup = '<img src=x onerror=alert(1)>';
  const r = await rig({ name: markup });
  const problem = await refusal(r);
  assert.ok((problem.reason ?? "").includes(markup), "the name the probe gave is shown");
  assert.match(problem.plain, /not the voltage probe/);
  assert.ok(!r.device.writes.some((message) => message.startsWith("s{3,")));
  assert.equal(r.device.writes.at(-1), SEVEN, "it stopped after reading the name, its error register read");
  await r.device.stop();
});

test("a Command 116 reply that is not one quoted string is refused", async () => {
  for (const [what, packets] of [
    ["a braced list", reply([written(1)])],
    ["no quotes", padded(encode(`${NAME}\r\n`))],
    ["text after the end", padded(encode(`"${NAME}"\r\nmore`))],
  ] as const) {
    const r = await rig({ name: packets });
    const problem = await refusal(r);
    assert.match(problem.reason ?? "", /Command 116/, what);
    assert.ok(!r.device.writes.some((message) => message.startsWith("s{3,")), what);
    await r.device.stop();
  }
});

test("the words of every refusal are plain words, then a reason", async () => {
  const r = await rig({ state: ARMED });
  const problem = await refusal(r);
  const { plain, reason } = splitProblem(problem.message);
  assert.equal(plain, problem.plain);
  assert.equal(reason, problem.reason);
  assert.ok(plain.length > 0 && (reason ?? "").length > 0);
  await r.device.stop();
});

// -- a run ------------------------------------------------------------------------------------------------------

test("a run writes the guard and the name first, then Command 3 with the sample time as typed", async () => {
  const r = await connected({ samples: [sample(1, 0), sample(1, 1)] });
  const seen = watch(r.device);
  const before = r.device.writes.length;
  r.source.start({ everySeconds: 5, forSeconds: 60 }, (reading) => {
    seen.onReading(reading);
    r.source.stop();
  }, seen.onEnd);
  await until(() => !r.source.busy, "the run to end");
  assert.deepEqual(r.device.writes.slice(before, before + GUARD_WRITES.length + 2),
    [...GUARD_WRITES, `s{3,${String(5)},-1,0}\r`, SEVEN]);
  assert.equal(r.device.writes[before + GUARD_WRITES.length + 2], ABORT, "after the first reading's Stop, the abort");
  await r.device.stop();
});

test("each reading is at t = K x S from the LabPro's count, never the clock, and its value is a number", async () => {
  const r = await connected({ samples: [sample(2.5, 0), sample(2.75, 5), sample(-0.5, 5), sample(0, 5)], noStatusAfterThree: false });
  const seen = watch(r.device);
  r.source.start({ everySeconds: 5, forSeconds: 60 }, (reading) => {
    seen.onReading(reading);
    if (seen.readings.length === 4) {
      r.source.stop();
    }
  }, seen.onEnd);
  await until(() => !r.source.busy, "the run to end");
  assert.deepEqual(seen.readings, [{ t: 0, v: 2.5 }, { t: 5, v: 2.75 }, { t: 10, v: -0.5 }, { t: 15, v: 0 }]);
  assert.ok(seen.readings.every((reading) => typeof reading.v === "number"));
  await r.device.stop();
});

test("a skipped sample, a time since the one before of 2 x S, moves t by 2 x S", async () => {
  const r = await connected({ samples: [sample(1, 0), sample(2, 5), sample(3, 10), sample(4, 5)] });
  const seen = watch(r.device);
  r.source.start({ everySeconds: 5, forSeconds: 60 }, (reading) => {
    seen.onReading(reading);
    if (seen.readings.length === 4) {
      r.source.stop();
    }
  }, seen.onEnd);
  await until(() => !r.source.busy, "the run to end");
  assert.deepEqual(seen.readings.map((reading) => reading.t), [0, 5, 15, 20]);
  await r.device.stop();
});

test("the run's own end: the last reading at t = F, then onEnd(null), then the abort is the next write", async () => {
  const r = await connected({ samples: [sample(1, 0), sample(2, 1), sample(3, 1), sample(4, 1), sample(5, 1)] });
  const seen = watch(r.device);
  const mark = r.device.log.length;
  r.source.start(SET, seen.onReading, seen.onEnd);
  await until(() => !r.source.busy, "the run to end");
  assert.deepEqual(seen.readings.map((reading) => reading.t), [0, 1, 2, 3], "no reading after t = F");
  assert.deepEqual(seen.ends, [null], "its own end, once, and no words after it");
  const log = r.device.log.slice(mark);
  const at = log.indexOf("R t=3 v=4");
  assert.ok(at >= 0, log.join(" | "));
  assert.deepEqual(log.slice(at, at + 3), ["R t=3 v=4", "E null", `W ${ABORT.replace("\r", "")}`],
    "onEnd(null) is at the last reading, before the abort is written, and the abort is the next write");
  const exit = r.device.writes.slice(r.device.writes.indexOf(ABORT));
  assert.equal(exit[0], ABORT);
  assert.equal(exit.at(-1), SEVEN, "the exit path read the state at its end");
  await r.device.stop();
});

test("a sample whose time since the last is 0 repeats t, and one that jumps past F gives no reading at that t", async () => {
  const repeated = await connected({ samples: [sample(1, 0), sample(2, 0), sample(3, 1), sample(4, 1), sample(5, 1)] });
  const one = watch(repeated.device);
  repeated.source.start(SET, one.onReading, one.onEnd);
  await until(() => !repeated.source.busy, "the run to end");
  assert.deepEqual(one.readings.map((reading) => reading.t), [0, 0, 1, 2, 3], "kept as the LabPro gave it");
  assert.deepEqual(one.ends, [null]);
  await repeated.device.stop();

  const jumped = await connected({ samples: [sample(1, 0), sample(2, 1), sample(3, 5)] });
  const two = watch(jumped.device);
  jumped.source.start(SET, two.onReading, two.onEnd);
  await until(() => !jumped.source.busy, "the run to end");
  assert.deepEqual(two.readings.map((reading) => reading.t), [0, 1], "none at t = 6");
  assert.deepEqual(two.ends, [null], "and the run is still done");
  await jumped.device.stop();
});

test("no reading reaches the screen after the source's own end, though the LabPro sent one in the same transfer", async () => {
  const r = await connected({ samples: [sample(1, 0), sample(2, 1), sample(3, 1), pair([4, 1], [5, 0]), sample(6, 1)] });
  const seen = watch(r.device);
  r.source.start(SET, seen.onReading, seen.onEnd);
  await until(() => !r.source.busy, "the run to end");
  assert.deepEqual(seen.readings.map((reading) => reading.t), [0, 1, 2, 3], "the repeat of t = 3 is shut out");
  assert.deepEqual(seen.ends, [null]);
  await r.device.stop();
});

test("Stop mid-run: the abort is the first write after it, and no reading after it reaches the screen", async () => {
  const r = await connected({ samples: [sample(1, 0), pair([2, 1], [3, 1]), sample(4, 1)] });
  const seen = watch(r.device);
  const mark = r.device.writes.length;
  r.source.start({ everySeconds: 1, forSeconds: 60 }, (reading) => {
    seen.onReading(reading);
    if (reading.t === 1) {
      r.source.stop(); // the next reading is in this very transfer
    }
  }, seen.onEnd);
  await until(() => !r.source.busy, "the run to end");
  assert.deepEqual(seen.readings.map((reading) => reading.t), [0, 1], "t = 2, in the same transfer, is shut out");
  assert.deepEqual(seen.ends, [], "no word of the run reaches the screen after the person's Stop");
  const writes = r.device.writes.slice(mark);
  const three = writes.findIndex((message) => message.startsWith("s{3,"));
  assert.equal(writes[three + 1], SEVEN);
  assert.equal(writes[three + 2], ABORT, "the abort is the first write after Stop");
  await r.device.stop();
});

test("Stop during the guard, before Command 3: nothing more is written, Command 3 never is, and no trouble words appear", async () => {
  let stop: (() => void) | null = null;
  const r = await connected({
    hook: (message) => {
      if (message === RESET && stop !== null && r.device.writes.length > CONNECT_WRITES.length) {
        stop();
      }
    },
  });
  const seen = watch(r.device);
  const mark = r.device.writes.length;
  stop = () => r.source.stop();
  r.source.start(SET, seen.onReading, seen.onEnd);
  await until(() => !r.source.busy, "the run to end");
  const writes = r.device.writes.slice(mark);
  assert.deepEqual(writes, [SEVEN, RESET], "nothing after the step that was going");
  assert.ok(!r.device.writes.some((message) => message.startsWith("s{3,")));
  assert.deepEqual(seen.readings, []);
  assert.deepEqual(seen.ends, [], "a run that never ran gives no trouble words, and says nothing at its end");
  await r.device.stop();
});

test("Stop at the name step, before Command 3: Command 3 is never written, nothing is aborted, and no trouble words appear", async () => {
  let stop: (() => void) | null = null;
  const r = await connected({
    hook: (message) => {
      if (message === NAME_REQUEST && stop !== null) {
        stop();
      }
    },
  });
  const seen = watch(r.device);
  const mark = r.device.writes.length;
  stop = () => r.source.stop();
  r.source.start(SET, seen.onReading, seen.onEnd);
  await until(() => !r.source.busy, "the run to end");
  assert.deepEqual(r.device.writes.slice(mark), GUARD_WRITES, "the name step finished, and nothing came after it");
  assert.ok(!r.device.writes.includes(ABORT), "no run was the screen's own, so nothing was aborted");
  assert.deepEqual(seen.ends, [], "a run that never ran gives no trouble words, and says nothing at its end");
  await r.device.stop();
});

test("Stop, then an exit path that leaves the unit not idle: the words with the recovery reach the screen", async () => {
  const r = await connected({ samples: [sample(1, 0), sample(2, 1)], stays: BUSY });
  const seen = watch(r.device);
  r.source.start({ everySeconds: 1, forSeconds: 60 }, (reading) => {
    seen.onReading(reading);
    r.source.stop();
  }, seen.onEnd);
  await until(() => !r.source.busy, "the run and its exit path to end");
  assert.equal(seen.ends.length, 1, "once");
  const words = seen.ends[0];
  assert.ok(typeof words === "string" && words.includes(OWNER_RECOVERY), String(words));
  assert.match(words ?? "", /may still be collecting/);
  assert.deepEqual(seen.readings.map((reading) => reading.t), [0]);
  assert.equal(r.device.log.at(-1), "E words", "after the exit path's last write");
  await r.device.stop();
});

test("trouble in the exit path reaches the screen after the source's own end as well", async () => {
  const r = await connected({ samples: [sample(1, 0), sample(2, 1), sample(3, 1), sample(4, 1)], stays: BUSY });
  const seen = watch(r.device);
  r.source.start(SET, seen.onReading, seen.onEnd);
  await until(() => !r.source.busy, "the run and its exit path to end");
  assert.equal(seen.ends[0], null, "its own end first, at the last reading");
  assert.ok(typeof seen.ends[1] === "string" && seen.ends[1].includes(OWNER_RECOVERY), "then the trouble, late");
  assert.equal(seen.ends.length, 2);
  await r.device.stop();
});

test("a second run started while the first's exit path is going writes nothing before that path's last write", async () => {
  const r = await connected({ samples: [sample(1, 0), sample(2, 1)] });
  const first = watch(r.device);
  const second = watch(r.device);
  r.source.start({ everySeconds: 1, forSeconds: 60 }, (reading) => {
    first.onReading(reading);
    r.source.stop();
    r.source.start({ everySeconds: 1, forSeconds: 60 }, (next) => {
      second.onReading(next);
      r.source.stop();
    }, second.onEnd);
    assert.equal(r.source.busy, true, "busy while a later run waits");
  }, first.onEnd);
  await until(() => !r.source.busy, "both runs and their exit paths to end");
  const writes = r.device.writes;
  const abort = writes.indexOf(ABORT);
  const afterFirst = writes.slice(abort);
  assert.deepEqual(afterFirst.slice(0, 4), [ABORT, SEVEN, RESET, SEVEN], "the first run's exit path, whole");
  assert.deepEqual(afterFirst.slice(4, 4 + GUARD_WRITES.length), GUARD_WRITES, "then the second run's guard");
  assert.equal(writes.filter((message) => message === ABORT).length, 2, "and the second run's own exit path");
  assert.ok(second.readings.length >= 1, "the second run ran");
  await r.device.stop();
});

test("Stop, then a second Start at once, then an exit path that leaves the unit not idle: the second run writes nothing and ends with the words", async () => {
  const r = await connected({ samples: [sample(1, 0), sample(2, 1)], stays: BUSY });
  const first = watch(r.device);
  const second = watch(r.device);
  r.source.start({ everySeconds: 1, forSeconds: 60 }, (reading) => {
    first.onReading(reading);
    r.source.stop();
    r.source.start({ everySeconds: 1, forSeconds: 60 }, second.onReading, second.onEnd);
  }, first.onEnd);
  await until(() => !r.source.busy, "both runs to end");
  const writes = r.device.writes;
  const abort = writes.indexOf(ABORT);
  assert.deepEqual(writes.slice(abort, abort + 4), [ABORT, SEVEN, RESET, SEVEN]);
  assert.equal(writes.filter((message) => message === ABORT).length, 1, "no second run's exit path: it never ran");
  assert.equal(writes.filter((message) => message.startsWith("s{3,")).length, 1, "no second Command 3");
  assert.equal(writes.length - abort, 4, "and nothing at all after the first run's exit path");
  assert.equal(second.ends.length, 1);
  assert.ok(String(second.ends[0]).includes(OWNER_RECOVERY), "the second run ends with the trouble words");
  assert.deepEqual(second.readings, []);
  assert.deepEqual(first.ends, [], "the words are not shown twice: the newer run has them");
  await r.device.stop();
});

test("a probe swapped between Connect and Start is refused before Command 3", async () => {
  const r = await connected();
  const seen = watch(r.device);
  r.device.setName("SOMETHING ELSE");
  const mark = r.device.writes.length;
  r.source.start(SET, seen.onReading, seen.onEnd);
  await until(() => !r.source.busy, "the run to end");
  assert.deepEqual(r.device.writes.slice(mark), GUARD_WRITES);
  assert.ok(!r.device.writes.some((message) => message.startsWith("s{3,")));
  assert.equal(seen.ends.length, 1);
  assert.match(String(seen.ends[0]), /SOMETHING ELSE/);
  assert.deepEqual(seen.readings, []);
  await r.device.stop();
});

test("Start's guard refuses an armed unit, with nothing sent after the Command 7 that found it", async () => {
  const r = await connected();
  const seen = watch(r.device);
  r.device.setState(ARMED);
  const mark = r.device.writes.length;
  r.source.start(SET, seen.onReading, seen.onEnd);
  await until(() => !r.source.busy, "the run to end");
  assert.deepEqual(r.device.writes.slice(mark), [SEVEN]);
  assert.equal(seen.ends.length, 1);
  assert.ok(String(seen.ends[0]).includes(OWNER_RECOVERY));
  await r.device.stop();
});

test("a refused record mid-run gives onEnd with words, after the exit path", async () => {
  const r = await connected({ samples: [sample(1, 0), reply([written(7)])[0] as Uint8Array, sample(3, 1)] });
  const seen = watch(r.device);
  r.source.start({ everySeconds: 1, forSeconds: 60 }, seen.onReading, seen.onEnd);
  await until(() => !r.source.busy, "the run to end");
  assert.deepEqual(seen.readings.map((reading) => reading.t), [0]);
  assert.equal(seen.ends.length, 1);
  assert.match(String(seen.ends[0]), /not as the screen expects/);
  assert.match(String(seen.ends[0]), /no sample/, "the reason is the refusal's own");
  const exit = r.device.writes.slice(r.device.writes.indexOf(ABORT));
  assert.deepEqual(exit, [ABORT, SEVEN, RESET, SEVEN], "the exit path ran");
  assert.deepEqual(r.device.log.slice(-2), ["W s{7}", "E words"], "and the words came after its last write");
  await r.device.stop();
});

test("the time bound reached before t = F gives words, after the exit path", async () => {
  const r = await connected({ samples: [sample(1, 0)] });
  const seen = watch(r.device);
  r.source.start({ everySeconds: 1, forSeconds: 1 }, seen.onReading, seen.onEnd);
  await until(() => !r.source.busy, "the run to end");
  assert.deepEqual(seen.readings.map((reading) => reading.t), [0]);
  assert.equal(seen.ends.length, 1);
  assert.match(String(seen.ends[0]), /stopped sending readings/);
  assert.equal(r.device.log.at(-1), "E words");
  await r.device.stop();
});

test("the screen's ceiling, through start(): 60 s for 30 minutes is written as s{3,60,-1,0}, and bench runs still stop at 600 s", async () => {
  assert.equal(SCREEN_CEILING_SECONDS, Math.max(...FOR_CHOICES) + Math.max(...EVERY_CHOICES) + END_MARGIN_SECONDS);
  assert.equal(SCREEN_CEILING_SECONDS, 1862);
  const r = await connected({ samples: [sample(1, 0)] });
  const seen = watch(r.device);
  r.source.start({ everySeconds: 60, forSeconds: 1800 }, (reading) => {
    seen.onReading(reading);
    r.source.stop();
  }, seen.onEnd);
  await until(() => !r.source.busy, "the run to end");
  assert.ok(r.device.writes.includes("s{3,60,-1,0}\r"), r.device.writes.join(" "));
  assert.deepEqual(seen.readings, [{ t: 0, v: 1 }]);
  assert.deepEqual(seen.ends, []);
  await r.device.stop();

  const bench = new BenchSession(new MemoryTransport(), { timeoutMs: 100 });
  assert.throws(() => checkCollection(bench, { kind: "realtime", sampleTime: "1", seconds: MAX_RUN_SECONDS + 1 }),
    (error: unknown) => error instanceof StatusRefused && error.message.includes("MAX_RUN_SECONDS"));
  checkCollection(bench, { kind: "realtime", sampleTime: "1", seconds: MAX_RUN_SECONDS });
});

test("a run longer than the screen's ceiling, or an interval that is not whole seconds, is refused before anything is written", async () => {
  const r = await connected();
  const mark = r.device.writes.length;
  const seen = watch(r.device);
  r.source.start({ everySeconds: 60, forSeconds: 1801 }, seen.onReading, seen.onEnd);
  await until(() => !r.source.busy, "the refusal");
  r.source.start({ everySeconds: 0.5, forSeconds: 60 }, seen.onReading, seen.onEnd);
  await until(() => !r.source.busy, "the second refusal");
  assert.equal(r.device.writes.length, mark, "nothing was written, not even Command 7");
  assert.equal(seen.ends.length, 2);
  assert.match(String(seen.ends[0]), /1861|1801|ceiling/);
  await r.device.stop();
});

test("an earlier run's reading is shut out by the generation count once a newer run has started", async () => {
  let again: (() => void) | null = null;
  const r = await connected({
    samples: [sample(7, 0), sample(8, 1)],
    noStatusAfterThree: true,
    hook: async (message) => {
      if (message === SEVEN && again !== null && r.device.writes.filter((m) => m.startsWith("s{3,")).length === 1) {
        const go = again;
        again = null;
        await new Promise((resolve) => setTimeout(resolve, 10)); // the earlier run's read is pending by now
        go(); // the newer run starts while the earlier one waits for Command 7's reply
      }
    },
  });
  const first = watch(r.device);
  const second = watch(r.device);
  again = () => r.source.start({ everySeconds: 1, forSeconds: 60 }, (reading) => {
    second.onReading(reading);
    r.source.stop();
  }, second.onEnd);
  r.source.start({ everySeconds: 1, forSeconds: 60 }, first.onReading, first.onEnd);
  await until(() => !r.source.busy, "both runs to end");
  assert.deepEqual(first.readings, [], "the earlier run's samples were taken by the collection and never given");
  assert.deepEqual(first.ends, [], "and none of its ends");
  await r.device.stop();
});

test("an earlier run's ordinary end is shut out once a newer run has started", async () => {
  const bad = reply([written(7)])[0] as Uint8Array;
  let again: (() => void) | null = null;
  const r = await connected({
    samples: [sample(1, 0), bad],
    hook: (message) => {
      if (message === ABORT && again !== null) {
        const go = again;
        again = null;
        go(); // the newer run starts while the earlier one's exit path is going
      }
    },
  });
  const first = watch(r.device);
  const second = watch(r.device);
  again = () => r.source.start({ everySeconds: 1, forSeconds: 60 }, (reading) => {
    second.onReading(reading);
    r.source.stop();
  }, second.onEnd);
  r.source.start({ everySeconds: 1, forSeconds: 60 }, first.onReading, first.onEnd);
  await until(() => !r.source.busy, "both runs to end");
  assert.deepEqual(first.readings.map((reading) => reading.t), [0]);
  assert.deepEqual(first.ends, [], "a refusal's words do not reach the screen from an earlier run");
  assert.ok(second.readings.length >= 1, "the newer run ran");
  await r.device.stop();
});

// -- the collection module's two additions ----------------------------------------------------------------------

async function plainCollect(lab_: Lab, extra: Partial<Parameters<typeof collect>[1]> = {}) {
  const link = new MemoryTransport();
  await link.open();
  const device = lab(link, lab_);
  const result = await collect({ kind: "realtime", sampleTime: "1", seconds: 0.3 }, {
    transport: link, form: "s-cr", timeoutMs: 100, findings: [], say: () => undefined, bounds: FAST, ...extra,
  });
  await device.stop();
  return { result: result as RealtimeResult, device };
}

test("onSample is called for each kept sample, in order, after it is kept", async () => {
  const seen: RealtimeSample[] = [];
  const { result } = await plainCollect({ samples: [sample(1, 0), sample(2, 1), sample(3, 1)] },
    { onSample: (one) => seen.push(one) });
  assert.equal(seen.length, 3);
  assert.deepEqual(seen.map((one) => one.value), result.samples.map((one) => one.value));
  assert.deepEqual(seen.map((one) => one.k), [0, 1, 1]);
});

test("a throw from onSample ends the run as a refusal, through the exit path", async () => {
  let calls = 0;
  const { result, device } = await plainCollect({ samples: [sample(1, 0), sample(2, 1), sample(3, 1)] }, {
    onSample: () => {
      calls += 1;
      if (calls === 2) {
        throw new Error("planted");
      }
    },
  });
  assert.equal(calls, 2, "the run ended at the throw");
  assert.match(result.refusal ?? "", /planted/);
  assert.ok(result.ran);
  assert.ok(device.writes.includes(ABORT), "the exit path ran");
  assert.ok(result.idle);
});

test("a run's signal fired inside onSample ends the reading at once, as stopped", async () => {
  const controller = new AbortController();
  const { result } = await plainCollect({ samples: [sample(1, 0), sample(2, 1), sample(3, 1)] }, {
    signal: controller.signal, onSample: () => controller.abort(),
  });
  assert.equal(result.samples.length, 1);
  assert.equal(result.stopped, true);
  assert.equal(result.refusal, null);
});

test("the ceiling of the caller's own is used, and named, and the default is MAX_RUN_SECONDS as before", () => {
  const run = { kind: "realtime", sampleTime: "60", seconds: 1862 } as const;
  assert.throws(() => checkRun(run, "s-cr", 100), (error: unknown) =>
    error instanceof StatusRefused && error.message.includes("MAX_RUN_SECONDS") && error.message.includes("600"));
  checkRun(run, "s-cr", 100, 1862);
  assert.throws(() => checkRun({ ...run, seconds: 1863 }, "s-cr", 100, 1862), (error: unknown) =>
    error instanceof StatusRefused && error.message.includes("1862") && !error.message.includes("(MAX_RUN_SECONDS)"));
  assert.throws(() => checkRun({ kind: "stored", points: "100", sampleTime: "20" }, "s-cr", 100, 1000), (error: unknown) =>
    error instanceof StatusRefused && error.message.includes("1000"));
  checkRun({ kind: "stored", points: "100", sampleTime: "10" }, "s-cr", 100, 1000);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => checkRun(run, "s-cr", 100, bad), StatusRefused, String(bad));
  }
  assert.equal(MAX_RUN_SECONDS, 600, "the bench page's own ceiling is unchanged");
});
