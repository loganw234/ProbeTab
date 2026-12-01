// The LabPro's own collection on CH1: the stored and real-time runs, their guard, their bounds and
// their exit path. Two kinds of device stand in for the LabPro, and both are the lead's models and
// never evidence:
//
//   - fake-labpro.ts replaying the generated copies of protocol/fixtures/stored-run.trace and
//     realtime-run.trace, which say what the bench script sends and reads in the same two runs;
//   - the timed device built here, on MemoryTransport's device end, which writes packets on cue
//     (a burst after Command 3, a flood after the abort, a silence where Command 7's reply should
//     be) so that every way out of a run can be reached. The plan's "the app's fake gains a timed
//     device end" is made here and not in fake-labpro.ts, which this piece does not own.
//
// Node runs the files of app/test/ at the same time, so no test asserts how long anything took: each
// asserts the order of the writes and the counts of what was read. Each wait is given a short bound
// of its own; the defaults are the bench script's, and tools/bench/test_browser.py holds them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeLabPro } from "./fake-labpro.ts";
import { FIXTURES } from "./generated/fixtures.ts";
import { count, text } from "../src/protocol/facts.ts";
import { StatusRefused } from "../src/protocol/status.ts";
import {
  DRAIN_PACKETS, DRAIN_QUIET_SECONDS, DRAIN_SECONDS, MAX_RUN_SECONDS, NUMBER_LENGTH, PACKET_SECONDS, QUIET_MS,
  REALTIME_PACKET_CEILING, REPLY_BASE_SECONDS, REPLY_FRAME_BYTES, REPLY_SLACK_PACKETS, REALTIME_SLACK_PACKETS,
  RETRIES, RETRY_MS, SAMPLE_VALUES, STATUS_PACKETS, STATUS_SECONDS, STORED_MARGIN, STARTING, checkRun, realtimeBound,
  replyPackets, type Bounds, type CollectionResult, type CollectionRun, type RealtimeResult, type StoredResult,
} from "../src/protocol/collection.ts";
import { BenchSession, checkCollection, runCollection } from "../src/bench/session.ts";
import { RecordingTransport } from "../src/bench/record.ts";
import { MemoryTransport } from "../src/transport/memory.ts";
import type { Transport } from "../src/transport/transport.ts";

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

/** A reply of values: a list in braces, then a carriage return and a line feed, in whole packets. */
function reply(values: readonly string[]): Uint8Array[] {
  return padded(new TextEncoder().encode(`{  ${values.join(", ")} }\r\n`));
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

const IDLE = count("status.state_idle");
const BUSY = count("status.state_busy");
const DONE = count("status.state_done");
const ARMED = count("status.state_armed");
const INITIALIZING = count("status.state_initializing");
const UNRETRIEVED = count("status.unretrieved_data_flag");

const ABORT = "s{6,2}\r";
const SEVEN = "s{7}\r";
const RESET = "s{0}\r";
const GET = "g\r";

// -- the timed device ---------------------------------------------------------------------------------------

/** What the stand-in LabPro does. */
interface Lab {
  /** The state Command 7 reports before Command 3. */
  readonly initial?: number;
  /** Packets written the moment Command 3 arrives, before the Command 7 that follows it. */
  readonly burst?: readonly Uint8Array[];
  /** Packets written right after the reply to the first Command 7 after Command 3. */
  readonly afterSeven?: readonly Uint8Array[];
  /** The values of the reply to g. */
  readonly stored?: readonly string[];
  /** Packets written in reply to g, in place of the stored values. */
  readonly storedPackets?: readonly Uint8Array[];
  /** The error register that Command 7 reports after Command 3, until the abort. */
  readonly errorAfterThree?: number;
  /** The first Command 7 after Command 3 draws no reply. */
  readonly silentFirstSeven?: boolean;
  /** Packets written at the abort. */
  readonly afterAbort?: readonly Uint8Array[];
  /** After the abort, a packet every few milliseconds, for ever: a unit that does not go quiet. */
  readonly flood?: boolean;
  /** The state that Command 7 reports once the run is aborted, however often it is reset. */
  readonly stays?: number;
  /** How many Command 7 replies read initializing after the reset, before idle. */
  readonly initializing?: number;
}

interface Device {
  /** The text of each write the host made, in order. */
  readonly writes: string[];
  readonly stop: () => Promise<void>;
}

/** Starts the device on link's device end. */
function lab(link: MemoryTransport, options: Lab = {}): Device {
  const writes: string[] = [];
  let state = options.initial ?? IDLE;
  let threed = false;
  let aborted = false;
  let sevenAfterThree = 0;
  let initializing = 0;
  let stopped = false;
  let flooding: ReturnType<typeof setInterval> | undefined;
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
      if (message.startsWith("s{3,")) {
        threed = true;
        state = BUSY;
        if (options.burst !== undefined) {
          put(options.burst);
        }
      } else if (message === SEVEN) {
        sevenAfterThree += threed && !aborted ? 1 : 0;
        if (options.silentFirstSeven === true && threed && !aborted && sevenAfterThree === 1) {
          continue;
        }
        const error = threed && !aborted ? options.errorAfterThree ?? 0 : 0;
        if (initializing > 0 && aborted) {
          initializing -= 1;
          put(status(INITIALIZING));
        } else {
          put(status(state, error));
          if (sevenAfterThree === 1 && options.afterSeven !== undefined) {
            put(options.afterSeven);
          }
        }
      } else if (message === ABORT) {
        aborted = true;
        state = options.stays ?? DONE;
        if (options.afterAbort !== undefined) {
          put(options.afterAbort);
        }
        if (options.flood === true) {
          flooding = setInterval(() => put([sample(1, 0.01)]), 3);
        }
      } else if (message === RESET) {
        state = aborted ? options.stays ?? IDLE : IDLE;
        initializing = aborted ? options.initializing ?? 0 : 0;
      } else if (message === GET) {
        put(options.storedPackets ?? reply(options.stored ?? []));
      }
    }
  })();
  return {
    writes,
    stop: async () => {
      stopped = true;
      if (flooding !== undefined) {
        clearInterval(flooding);
      }
      await loop;
    },
  };
}

/** The short bounds the tests give a run, in place of the bench script's. */
const FAST: Bounds = {
  statusSeconds: 0.3, drainQuietSeconds: 0.05, drainSeconds: 0.5, replyBaseSeconds: 0.5, packetSeconds: 0.05,
  storedMarginSeconds: 0.05, retryMs: 0, quietMs: 20, logBatchMs: 600000,
};

const REALTIME: CollectionRun = { kind: "realtime", sampleTime: "0.05", seconds: 0.15 };
const STORED: CollectionRun = { kind: "stored", points: "3", sampleTime: "0.02" };
const THREE_VALUES = [written(1.5), written(1.6), written(1.7)];

interface Outcome {
  readonly result: CollectionResult | null;
  readonly error: unknown;
  readonly writes: readonly string[];
  readonly said: readonly string[];
  readonly session: BenchSession;
  readonly recording: RecordingTransport;
  readonly sayCalls: number;
}

interface Drive {
  readonly lab?: Lab;
  readonly discard?: boolean;
  readonly signal?: AbortSignal;
  readonly bounds?: Bounds;
  /** Wraps the link, as a transport that fails does. */
  readonly through?: (link: Transport) => Transport;
  /** Called with each line the session says. */
  readonly onSay?: (line: string, writes: readonly string[]) => void;
}

/** Command 7, then the run through the session's steps, against a stand-in LabPro. */
async function drive(run: CollectionRun, options: Drive = {}): Promise<Outcome> {
  const link = new MemoryTransport();
  await link.open();
  const device = lab(link, options.lab);
  const recording = new RecordingTransport(options.through === undefined ? link : options.through(link));
  const said: string[] = [];
  let sayCalls = 0;
  const session = new BenchSession(recording, {
    timeoutMs: 100, quietMs: 20, retryMs: 0,
    say: (line) => {
      said.push(line);
      sayCalls += 1;
      options.onSay?.(line, device.writes);
    },
  });
  let result: CollectionResult | null = null;
  let error: unknown = null;
  try {
    const first = await session.status();
    result = await runCollection(session, first, run, {
      ...(options.discard === undefined ? {} : { discard: options.discard }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      bounds: { ...FAST, ...options.bounds },
    });
  } catch (caught) {
    error = caught;
  }
  await device.stop();
  return { result, error, writes: device.writes, said, session, recording, sayCalls };
}

function realtime(outcome: Outcome): RealtimeResult {
  assert.equal(outcome.error, null, String(outcome.error));
  assert.ok(outcome.result !== null && outcome.result.kind === "realtime");
  return outcome.result;
}

function stored(outcome: Outcome): StoredResult {
  assert.equal(outcome.error, null, String(outcome.error));
  assert.ok(outcome.result !== null && outcome.result.kind === "stored");
  return outcome.result;
}

/** The writes from Command 3 on. */
function fromThree(outcome: Outcome): string[] {
  const at = outcome.writes.findIndex((message) => message.startsWith("s{3,"));
  assert.ok(at >= 0, "Command 3 was never sent");
  return outcome.writes.slice(at);
}

// -- the fixtures' runs --------------------------------------------------------------------------------------

async function replay(name: string, run: CollectionRun, bounds: Bounds): Promise<{
  outcome: Outcome; fake: FakeLabPro;
}> {
  const fixture = FIXTURES[name];
  assert.ok(fixture !== undefined, `the generated fixtures have no ${name}`);
  const link = new MemoryTransport();
  await link.open();
  const fake = new FakeLabPro(fixture, name, link.device, 4000);
  const recording = new RecordingTransport(link);
  const said: string[] = [];
  const session = new BenchSession(recording, { timeoutMs: 100, quietMs: 20, retryMs: 0, say: (line) => said.push(line) });
  let result: CollectionResult | null = null;
  let error: unknown = null;
  try {
    result = await runCollection(session, await session.status(), run, { bounds: { ...FAST, ...bounds } });
  } catch (caught) {
    error = caught;
  }
  await fake.finished;
  return { outcome: { result, error, writes: [], said, session, recording, sayCalls: said.length }, fake };
}

test("a stored run replays stored-run.trace: Command 3, Command 7, the wait, Command 7, g, then the exit path", async () => {
  const { outcome, fake } = await replay("stored-run.trace", { kind: "stored", points: "11", sampleTime: "0.1" },
    { storedMarginSeconds: 1 });
  const result = stored(outcome);
  assert.equal(fake.mismatch, null);
  assert.deepEqual(fake.remaining, [], "the run left part of the fixture unread");
  assert.equal(result.values.length, 11);
  assert.equal(result.refusal, null);
  assert.equal(result.stopped, false);
  assert.equal(result.idle, true);
  assert.deepEqual(result.trouble, []);
  assert.deepEqual(outcome.session.findings, []);
});

test("a real-time run replays realtime-run.trace: ten samples, one to a packet, then the exit path", async () => {
  const { outcome, fake } = await replay("realtime-run.trace", { kind: "realtime", sampleTime: "0.5", seconds: 1 }, {});
  const result = realtime(outcome);
  assert.equal(fake.mismatch, null);
  assert.deepEqual(fake.remaining, [], "the run left part of the fixture unread");
  assert.equal(result.samples.length, 10);
  assert.equal(result.samples[0]?.sinceBefore, "+0.00000E+00");
  assert.equal(result.samples[1]?.sinceBefore, "+5.00000E-01");
  assert.deepEqual(result.samples.map((one) => one.k), [0, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
  assert.equal(result.skipped, 0);
  assert.equal(result.refusal, null);
  assert.equal(result.idle, true);
  assert.deepEqual(outcome.session.findings, []);
});

// -- the guard, both ways -----------------------------------------------------------------------------------

test("an armed or busy unit is refused with nothing sent after the Command 7 that found it, discard or not", async () => {
  for (const initial of [ARMED, BUSY]) {
    for (const discard of [false, true]) {
      const outcome = await drive(REALTIME, { lab: { initial }, discard });
      assert.ok(outcome.error instanceof StatusRefused);
      assert.match(outcome.error.message, /never an armed or busy one, discard or not/);
      assert.deepEqual(outcome.writes, [SEVEN], `state ${initial}, discard ${discard}`);
    }
  }
});

test("a unit holding data not yet retrieved is refused unless discard, and a run found on arrival is never aborted", async () => {
  const holding = DONE + UNRETRIEVED;
  const refused = await drive(STORED, { lab: { initial: holding } });
  assert.ok(refused.error instanceof StatusRefused);
  assert.match(refused.error.message, /holds data not yet retrieved/);
  assert.deepEqual(refused.writes, [SEVEN]);
  const taken = await drive(STORED, { lab: { initial: holding, stored: THREE_VALUES }, discard: true });
  assert.equal(stored(taken).values.length, 3);
  assert.equal(taken.writes[1], RESET, "discard resets the unit that holds data");
  for (const initial of [ARMED, BUSY]) {
    assert.ok(!(await drive(REALTIME, { lab: { initial }, discard: true })).writes.includes(ABORT));
  }
});

test("Stop before Command 3 sends nothing more, and no run is the page's own", async () => {
  const early = new AbortController();
  early.abort();
  const before = await drive(REALTIME, { signal: early.signal });
  assert.equal(before.error, null);
  assert.equal(before.result, null);
  assert.deepEqual(before.writes, [SEVEN]);
  const stopper = new AbortController();
  const during = await drive(STORED, {
    signal: stopper.signal, onSay: (line) => {
      if (line.includes("resetting it")) {
        stopper.abort();
      }
    },
  });
  assert.equal(during.error, null);
  assert.equal(during.result, null);
  assert.deepEqual(during.writes, [SEVEN, RESET], "the reset was sent, then nothing");
  assert.ok(!during.writes.some((message) => message.startsWith("s{3,") || message === ABORT));
});

// -- the runs ------------------------------------------------------------------------------------------------

test("a stored run waits, asks Command 7 once without waiting for done, sends g bare, and exits through the path", async () => {
  const outcome = await drive(STORED, { lab: { stored: THREE_VALUES } });
  const result = stored(outcome);
  assert.deepEqual(result.values, THREE_VALUES);
  assert.deepEqual(fromThree(outcome), ["s{3,0.02,3,0}\r", SEVEN, SEVEN, GET, ABORT, SEVEN, RESET, SEVEN]);
  assert.equal(result.idle, true);
  assert.equal(result.stopped, false);
  assert.deepEqual(result.trouble, []);
  assert.ok(outcome.said.some((line) => line.includes("the page does not wait for done")));
});

test("a real-time run reads its samples as they come, picks Command 7 out, and exits through the path", async () => {
  const burst = [sample(1.5, 0), sample(1.6, 0.05), sample(1.7, 0.05)];
  const outcome = await drive(REALTIME, { lab: { burst } });
  const result = realtime(outcome);
  assert.deepEqual(result.samples.map((one) => one.value), [written(1.5), written(1.6), written(1.7)]);
  assert.deepEqual(fromThree(outcome), ["s{3,0.05,-1,0}\r", SEVEN, ABORT, SEVEN, RESET, SEVEN]);
  assert.equal(result.skipped, 0);
  assert.equal(result.refusal, null);
  assert.ok(result.ratePerSecond === null || result.ratePerSecond > 0);
});

test("a sample that comes before Command 7's reply is kept as a sample", async () => {
  const outcome = await drive(REALTIME, { lab: { burst: [sample(2.5, 0)] } });
  assert.equal(realtime(outcome).samples.length, 1);
  assert.equal(realtime(outcome).samples[0]?.value, written(2.5));
});

test("samples are kept when Command 7's reply never comes, and the exit path still runs", async () => {
  const burst = [sample(1, 0), sample(2, 0.05), sample(3, 0.05)];
  const outcome = await drive(REALTIME, { lab: { burst, silentFirstSeven: true }, bounds: { statusSeconds: 0.1 } });
  const result = realtime(outcome);
  assert.equal(result.samples.length, 3);
  assert.match(result.refusal ?? "", /Command 7's reply did not come within 0\.1 s/);
  assert.equal(fromThree(outcome)[2], ABORT, "the abort follows the silent Command 7");
  assert.equal(result.idle, true);
});

test("an error register that is not 0 after Command 3 is a finding, and the run goes on", async () => {
  const stage = await drive(STORED, { lab: { stored: THREE_VALUES, errorAfterThree: 33 } });
  assert.equal(stored(stage).values.length, 3);
  assert.equal(stage.result?.refusal, null);
  const finding = stage.session.findings.find((one) => one.includes("the error register is"));
  assert.ok(finding !== undefined, "the error register was not recorded");
  assert.match(finding, new RegExp(`the error register is \\+3\\.30000E\\+01 after Command 3 \\(status\\.error_position, `
    + `page ${"\\d+"}\\); the run went on`));
  const live = await drive(REALTIME, { lab: { burst: [sample(1, 0)], errorAfterThree: 33 } });
  assert.equal(realtime(live).refusal, null);
  assert.equal(live.session.findings.filter((one) => one.includes("the error register is")).length, 1);
  assert.ok(!fromThree(live).includes(RESET) || fromThree(live).indexOf(ABORT) < fromThree(live).indexOf(RESET));
});

test("the sample time goes out as it was typed, not as a number prints", async () => {
  const live = await drive({ kind: "realtime", sampleTime: "0.10", seconds: 0.1 }, { lab: { burst: [sample(1, 0)] } });
  assert.equal(fromThree(live)[0], "s{3,0.10,-1,0}\r");
  const run = await drive({ kind: "stored", points: "2", sampleTime: "0.010" }, { lab: { stored: THREE_VALUES.slice(0, 2) } });
  assert.equal(fromThree(run)[0], "s{3,0.010,2,0}\r");
  const small = await drive({ kind: "realtime", sampleTime: "0.0000200", seconds: 0.001 }, {});
  assert.equal(fromThree(small)[0], "s{3,0.0000200,-1,0}\r");
});

test("skipped samples are counted, never refused: S of 0.01 with times of 0.01 and 0.02 gives k of 1 and 2", async () => {
  const burst = [sample(1, 0), sample(2, 0.01), sample(3, 0.02), sample(4, 0.01), sample(5, 0.07)];
  const outcome = await drive({ kind: "realtime", sampleTime: "0.01", seconds: 0.1 }, { lab: { burst } });
  const result = realtime(outcome);
  assert.deepEqual(result.samples.map((one) => one.k), [0, 1, 2, 1, 7]);
  assert.deepEqual(result.samples.map((one) => one.skipped), [0, 0, 1, 0, 6]);
  assert.equal(result.skipped, 7);
  assert.equal(result.refusal, null);
  assert.deepEqual(outcome.session.findings.filter((one) => /half the sample time/.test(one)), []);
});

test("a time since the one before under half the sample time is a finding, not a refusal", async () => {
  const outcome = await drive({ kind: "realtime", sampleTime: "0.05", seconds: 0.1 },
    { lab: { burst: [sample(1, 0), sample(2, 0.01)] } });
  const result = realtime(outcome);
  assert.equal(result.refusal, null);
  assert.equal(result.samples[1]?.k, 0);
  assert.equal(outcome.session.findings.filter((one) => /half the sample time/.test(one)).length, 1);
});

test("the stream keeps what follows a cut: two records in one transfer, and one record in two", async () => {
  const one = reply([written(1), written(0)]);
  const two = reply([written(2), written(0.05)]);
  const joinedBytes = new Uint8Array(SIZE * 2);
  joinedBytes.set((one[0] as Uint8Array).subarray(0, 34));
  joinedBytes.set((two[0] as Uint8Array).subarray(0, 34), 34);
  const together = await drive(REALTIME, { lab: { burst: [joinedBytes] } });
  assert.deepEqual(realtime(together).samples.map((found) => found.value), [written(1), written(2)]);
  const both = new TextEncoder().encode(
    `{  ${written(3)}, ${written(0)} }\r\n{  ${written(4)}, ${written(0.05)} }\r\n`);
  assert.ok(both.length > SIZE && both.length < 2 * SIZE);
  const split = await drive(REALTIME, { lab: { burst: [both.slice(0, SIZE), ...padded(both.subarray(SIZE))] } });
  assert.deepEqual(realtime(split).samples.map((found) => found.value), [written(3), written(4)]);
  assert.equal(realtime(split).refusal, null);
});

test("a zero byte after a carriage return is dropped, as a line feed is", async () => {
  const bytes = new Uint8Array(SIZE);
  const message = new TextEncoder().encode(`{  ${written(4)}, ${written(0)} }\r`);
  bytes.set(message);
  const outcome = await drive(REALTIME, { lab: { burst: [bytes, sample(5, 0.05)] } });
  assert.deepEqual(realtime(outcome).samples.map((found) => found.value), [written(4), written(5)]);
});

test("a record that is no sample is refused by name, and the exit path runs", async () => {
  const outcome = await drive(REALTIME, { lab: { burst: [reply([written(1)])[0] as Uint8Array] } });
  const result = realtime(outcome);
  assert.match(result.refusal ?? "", /a record that is no sample.*holds 1 values, not 2/);
  assert.equal(fromThree(outcome).indexOf(ABORT), 2, "the abort is the first write after the refusal");
  assert.equal(result.idle, true);
  const text5 = new TextEncoder().encode("{  hello, there }\r");
  const worded = await drive(REALTIME, { lab: { burst: padded(text5) } });
  assert.match(realtime(worded).refusal ?? "", /a record that is no sample.*is not written/);
});

test("a read that ends inside a record is refused", async () => {
  const partial = padded(new TextEncoder().encode(`{  ${written(1)}, ${written(0)}`));
  const outcome = await drive(REALTIME, { lab: { afterSeven: partial } });
  assert.match(realtime(outcome).refusal ?? "", /the reading ended inside a record/);
});

test("a stored reply of the wrong length, or one that ends inside a record, is refused", async () => {
  const short = await drive(STORED, { lab: { stored: THREE_VALUES.slice(0, 2) } });
  assert.match(stored(short).refusal ?? "", /holds 2 values, not the run's 3/);
  const ends = await drive(STORED, { lab: { storedPackets: padded(new TextEncoder().encode("{  +1.00000E+00, ")) } });
  assert.match(stored(ends).refusal ?? "", /stopped after 64 bytes without its end/);
  assert.ok(fromThree(ends).includes(ABORT));
  const none = await drive(STORED, { lab: { storedPackets: [] } });
  assert.match(stored(none).refusal ?? "", /no reply to the data request began/);
  const words = await drive(STORED, { lab: { storedPackets: padded(new TextEncoder().encode("hello\r")) } });
  assert.match(stored(words).refusal ?? "", /is not one list of values/);
});

// -- the exit path, on each way out ---------------------------------------------------------------------------

/** The writes after Command 3's Command 7, from the first: the abort must lead them. */
function afterLast(writes: readonly string[], index: number): readonly string[] {
  return writes.slice(index);
}

test("the exit path after the normal end: the abort first, a drain, Command 7, the reset, Command 7", async () => {
  const outcome = await drive(REALTIME, { lab: { burst: [sample(1, 0)] } });
  const result = realtime(outcome);
  assert.deepEqual(afterLast(fromThree(outcome), 2), [ABORT, SEVEN, RESET, SEVEN]);
  assert.equal(result.idle, true);
  assert.ok(outcome.said.some((line) => line.includes("the drain ended by quiet")));
});

test("Stop mid-run takes the exit path, and the abort is the first write after the stop", async () => {
  const stopper = new AbortController();
  let stopAt = -1;
  const outcome = await drive({ kind: "realtime", sampleTime: "0.05", seconds: 30 }, {
    lab: { burst: [sample(1, 0), sample(2, 0.05)] }, signal: stopper.signal,
    bounds: { statusSeconds: 0.3 },
    onSay: (line, writes) => {
      if (line.includes("Command 3 sent")) {
        setTimeout(() => {
          stopAt = writes.length;
          stopper.abort();
        }, 60);
      }
    },
  });
  const result = realtime(outcome);
  assert.equal(result.stopped, true);
  assert.equal(result.refusal, null);
  assert.equal(result.samples.length, 2);
  assert.ok(stopAt > 0);
  assert.equal(outcome.writes[stopAt], ABORT, "the abort is the first write after Stop");
  assert.deepEqual(outcome.writes.slice(stopAt), [ABORT, SEVEN, RESET, SEVEN]);
  assert.equal(result.idle, true);
});

test("Stop during a stored run's wait sends no g, and takes the exit path", async () => {
  const stopper = new AbortController();
  const outcome = await drive({ kind: "stored", points: "3", sampleTime: "0.02" }, {
    lab: { stored: THREE_VALUES }, signal: stopper.signal, bounds: { storedMarginSeconds: 30 },
    onSay: (line) => {
      if (line.includes("waiting")) {
        setTimeout(() => stopper.abort(), 30);
      }
    },
  });
  const result = stored(outcome);
  assert.equal(result.stopped, true);
  assert.ok(!outcome.writes.includes(GET), "no data request after Stop");
  assert.deepEqual(fromThree(outcome).slice(2), [ABORT, SEVEN, RESET, SEVEN]);
});

test("Stop during the stored run's second Command 7 reply sends no g: the abort is the next write", async () => {
  const stopper = new AbortController();
  class StopsAtTheLastPacket implements Transport {
    readonly name = "stops";
    #reads = 0;
    #armed = false;
    readonly #inner: Transport;
    constructor(inner: Transport) {
      this.#inner = inner;
    }
    open(): Promise<void> {
      return this.#inner.open();
    }
    close(): Promise<void> {
      return this.#inner.close();
    }
    write(data: Uint8Array): Promise<number> {
      this.#armed ||= new TextDecoder().decode(data).startsWith("s{3,");
      return this.#inner.write(data);
    }
    async read(timeoutMs: number): Promise<Uint8Array> {
      const piece = await this.#inner.read(timeoutMs);
      this.#reads += this.#armed ? 1 : 0;
      if (this.#reads === 8) { // Command 7's 4 packets after Command 3, then the 4 after the wait: the last
        stopper.abort();
      }
      return piece;
    }
  }
  const outcome = await drive(STORED, {
    lab: { stored: THREE_VALUES }, signal: stopper.signal, through: (link) => new StopsAtTheLastPacket(link),
  });
  const result = stored(outcome);
  assert.equal(result.stopped, true);
  assert.ok(!outcome.writes.includes(GET), "g was written after Stop");
  assert.deepEqual(fromThree(outcome).slice(1), [SEVEN, SEVEN, ABORT, SEVEN, RESET, SEVEN]);
});

test("a transport error mid-run takes the exit path, the abort first", async () => {
  class Fails implements Transport {
    readonly name = "fails";
    #reads = 0;
    #armed = false;
    readonly #inner: Transport;
    constructor(inner: Transport) {
      this.#inner = inner;
    }
    open(): Promise<void> {
      return this.#inner.open();
    }
    close(): Promise<void> {
      return this.#inner.close();
    }
    write(data: Uint8Array): Promise<number> {
      this.#armed ||= new TextDecoder().decode(data).startsWith("s{3,");
      return this.#inner.write(data);
    }
    read(timeoutMs: number): Promise<Uint8Array> {
      // After Command 3: three samples and Command 7's four packets are the first seven reads, and the
      // eighth is the run's first read after Command 7.
      this.#reads += this.#armed ? 1 : 0;
      if (this.#reads === 8) {
        throw new Error("the cable came out");
      }
      return this.#inner.read(timeoutMs);
    }
  }
  const outcome = await drive({ kind: "realtime", sampleTime: "0.05", seconds: 5 }, {
    lab: { burst: [sample(1, 0), sample(2, 0.05), sample(3, 0.05)] }, through: (link) => new Fails(link),
  });
  const result = realtime(outcome);
  assert.match(result.refusal ?? "", /the cable came out/);
  assert.equal(fromThree(outcome)[2], ABORT, "the abort follows the failed read");
  assert.equal(result.samples.length, 3);
  assert.equal(result.idle, true);
});

test("a write that throws, or is taken in part, is the page's own run too, and the exit path still runs", async () => {
  class Partial implements Transport {
    readonly name = "partial";
    readonly #inner: Transport;
    constructor(inner: Transport) {
      this.#inner = inner;
    }
    open(): Promise<void> {
      return this.#inner.open();
    }
    close(): Promise<void> {
      return this.#inner.close();
    }
    async write(data: Uint8Array): Promise<number> {
      if (new TextDecoder().decode(data).startsWith("s{3,")) {
        return this.#inner.write(data.subarray(0, 4));
      }
      return this.#inner.write(data);
    }
    read(timeoutMs: number): Promise<Uint8Array> {
      return this.#inner.read(timeoutMs);
    }
  }
  const outcome = await drive(REALTIME, { through: (link) => new Partial(link) });
  const result = realtime(outcome);
  assert.match(result.refusal ?? "", /Command 3 was taken in part/);
  assert.ok(outcome.session.findings.some((one) => /only 4 of Command 3's \d+ bytes were taken/.test(one)));
  assert.equal(fromThree(outcome)[0], "s{3,", "the part that was taken");
  assert.ok(fromThree(outcome).includes(ABORT), "a Command 3 attempted makes the run the page's own");
});

test("the real-time packet bound reached ends the run by a refusal and takes the exit path", async () => {
  const many = Array.from({ length: 200 }, (_, at) => sample(at, 0.5));
  const outcome = await drive({ kind: "realtime", sampleTime: "0.5", seconds: 1 }, { lab: { afterSeven: many } });
  const result = realtime(outcome);
  assert.match(result.refusal ?? "", /samples came, and then 20 packets, twice what a sample time of 0\.5 s allows in 1 s, and 16 more/);
  assert.equal(result.samples.length, 16, "20 packets are read: Command 7's 4, then 16 samples");
  assert.equal(fromThree(outcome)[2], ABORT);
  const ceiling = await drive({ kind: "realtime", sampleTime: "0.5", seconds: 1 },
    { lab: { afterSeven: many }, bounds: { packetCeiling: 10 } });
  assert.match(realtime(ceiling).refusal ?? "", /the ceiling of 10 packets/);
  assert.equal(realtime(ceiling).samples.length, 6);
  assert.equal(fromThree(ceiling)[2], ABORT);
});

test("the exit path reads Command 7 again while the unit initializes, and names the owner's recovery if it never is idle", async () => {
  const slow = await drive(REALTIME, { lab: { burst: [sample(1, 0)], initializing: 2 } });
  assert.deepEqual(fromThree(slow).slice(2), [ABORT, SEVEN, RESET, SEVEN, SEVEN, SEVEN]);
  assert.equal(realtime(slow).idle, true);
  const stuck = await drive(REALTIME, { lab: { burst: [sample(1, 0)], stays: BUSY } });
  const result = realtime(stuck);
  assert.equal(result.idle, false);
  assert.ok(result.trouble.some((one) => /the unit was not idle at the end of the exit path; hold Start\/Stop/.test(one)));
  assert.ok(stuck.said.some((line) => line.includes("THE UNIT IS NOT IDLE")));
  assert.equal(fromThree(stuck).filter((message) => message === RESET).length, 1, "one reset, and then it is read again");
});

test("the exit path's own failures are recorded, and do not stop it", async () => {
  class Hurt implements Transport {
    readonly name = "hurt";
    readonly #inner: Transport;
    constructor(inner: Transport) {
      this.#inner = inner;
    }
    open(): Promise<void> {
      return this.#inner.open();
    }
    close(): Promise<void> {
      return this.#inner.close();
    }
    async write(data: Uint8Array): Promise<number> {
      if (new TextDecoder().decode(data) === ABORT) {
        throw new Error("the abort could not be written");
      }
      return this.#inner.write(data);
    }
    read(timeoutMs: number): Promise<Uint8Array> {
      return this.#inner.read(timeoutMs);
    }
  }
  const outcome = await drive(REALTIME, { lab: { burst: [sample(1, 0)] }, through: (link) => new Hurt(link) });
  const result = realtime(outcome);
  assert.ok(result.trouble.some((one) => /the abort was not sent: Error: the abort could not be written/.test(one)));
  assert.ok(outcome.said.some((line) => line.includes("THE ABORT FAILED; draining anyway")));
  assert.ok(fromThree(outcome).includes(SEVEN) && fromThree(outcome).includes(RESET), "the path went on past the abort");
});

// -- the drain's three bounds ------------------------------------------------------------------------------------

test("the drain ends by quiet, by its seconds, or by its packets, each when the device does not go quiet", async () => {
  const quiet = await drive(REALTIME, { lab: { burst: [sample(1, 0)], afterAbort: [sample(2, 0.05)] } });
  assert.ok(quiet.said.some((line) => line.includes("the drain ended by quiet: 1 records")));
  assert.deepEqual(realtime(quiet).trouble, []);
  assert.equal(realtime(quiet).drained.length, 1);
  const seconds = await drive(REALTIME, {
    lab: { burst: [sample(1, 0)], flood: true }, bounds: { drainSeconds: 0.12, drainQuietSeconds: 30, drainPackets: 400 },
  });
  assert.ok(seconds.said.some((line) => line.includes("the drain ended by time")));
  assert.ok(realtime(seconds).trouble.some((one) => /the drain ended at its bound of 0\.12 s, not by falling quiet/.test(one)));
  const packets = await drive(REALTIME, {
    lab: { burst: [sample(1, 0)], flood: true }, bounds: { drainPackets: 5, drainSeconds: 2, drainQuietSeconds: 2 },
  });
  assert.ok(packets.said.some((line) => line.includes("the drain ended by packets: 5 records")));
  assert.ok(realtime(packets).trouble.some((one) => /the drain ended at its bound of 5 packets, not by falling quiet/.test(one)));
  assert.equal(realtime(packets).drained.length, 5);
});

// -- the batched log -----------------------------------------------------------------------------------------------

test("a real-time run's log takes its samples in a batch, not one call for each", async () => {
  const burst = Array.from({ length: 30 }, (_, at) => sample(at, 0.05));
  const outcome = await drive({ kind: "realtime", sampleTime: "0.05", seconds: 0.3 }, { lab: { burst } });
  assert.equal(realtime(outcome).samples.length, 30);
  const batches = outcome.said.filter((line) => line.includes("CH1 "));
  assert.equal(batches.length, 1, "one call holds every sample's line");
  assert.equal((batches[0] ?? "").split("\n").length, 30);
  assert.ok(outcome.sayCalls < 30);
});

// -- the input checks, each refused before anything is sent ------------------------------------------------------------

function refusedBefore(run: CollectionRun, why: RegExp, form: "s-cr" | "s" | "cr" | "bare" = "s-cr", timeoutMs = 100): void {
  assert.throws(() => checkRun(run, form, timeoutMs), (error: unknown) => error instanceof StatusRefused && why.test(error.message),
    JSON.stringify([run, form, timeoutMs]));
}

test("each input is checked, and refused, before anything is sent", async () => {
  const bad: [CollectionRun, RegExp][] = [
    [{ kind: "stored", points: "0", sampleTime: "0.1" }, /a whole number of points from 1 to 12000/],
    [{ kind: "stored", points: "12001", sampleTime: "0.001" }, /from 1 to 12000/],
    [{ kind: "stored", points: "1.5", sampleTime: "0.1" }, /from 1 to 12000/],
    [{ kind: "stored", points: "-1", sampleTime: "0.1" }, /from 1 to 12000/],
    [{ kind: "stored", points: "", sampleTime: "0.1" }, /from 1 to 12000/],
    [{ kind: "stored", points: "ten", sampleTime: "0.1" }, /from 1 to 12000/],
    [{ kind: "stored", points: "5", sampleTime: "abc" }, /not a plain number of seconds/],
    [{ kind: "stored", points: "5", sampleTime: "1e-3" }, /not a plain number of seconds/],
    [{ kind: "stored", points: "5", sampleTime: ".5" }, /not a plain number of seconds/],
    [{ kind: "stored", points: "5", sampleTime: "+1" }, /not a plain number of seconds/],
    [{ kind: "stored", points: "5", sampleTime: "0".repeat(NUMBER_LENGTH + 1) }, /not a plain number of seconds/],
    [{ kind: "stored", points: "5", sampleTime: "0.00001" }, /outside 0\.00002 to 16000 seconds/],
    [{ kind: "stored", points: "5", sampleTime: "0" }, /outside/],
    [{ kind: "stored", points: "5", sampleTime: "-1" }, /outside/],
    [{ kind: "realtime", sampleTime: "16001", seconds: 1 }, /outside/],
    [{ kind: "stored", points: "6001", sampleTime: "0.1" }, /longer than 600 seconds/],
    [{ kind: "stored", points: "12000", sampleTime: "0.0500001" }, /longer than 600 seconds/],
    [{ kind: "stored", points: "2", sampleTime: "300.01" }, /longer than 600 seconds/],
    [{ kind: "realtime", sampleTime: "0.5", seconds: 600.5 }, /longer than 600/],
    [{ kind: "realtime", sampleTime: "0.5", seconds: 0 }, /not a number of seconds above 0/],
    [{ kind: "realtime", sampleTime: "0.5", seconds: -3 }, /not a number of seconds above 0/],
    [{ kind: "realtime", sampleTime: "0.5", seconds: Number.NaN }, /not a number of seconds above 0/],
    [{ kind: "realtime", sampleTime: "0.5", seconds: Number.POSITIVE_INFINITY }, /not a number of seconds above 0/],
  ];
  for (const [run, why] of bad) {
    refusedBefore(run, why);
    const link = new MemoryTransport();
    await link.open();
    const device = lab(link);
    const session = new BenchSession(link, { timeoutMs: 100, quietMs: 20, retryMs: 0 });
    await assert.rejects(runCollection(session, ["x"], run), StatusRefused);
    await device.stop();
    assert.deepEqual(device.writes, [], JSON.stringify(run));
  }
  for (const form of ["s", "cr", "bare"] as const) {
    refusedBefore(REALTIME, /only with the framing s-cr/, form);
    refusedBefore(STORED, /only with the framing s-cr/, form);
    const link = new MemoryTransport();
    await link.open();
    const device = lab(link);
    const session = new BenchSession(link, { form, timeoutMs: 100, quietMs: 20, retryMs: 0 });
    assert.throws(() => checkCollection(session, REALTIME), /only with the framing s-cr/);
    await assert.rejects(runCollection(session, ["x"], STORED), /only with the framing s-cr/);
    await device.stop();
    assert.deepEqual(device.writes, [], `framing ${form}`);
  }
  for (const timeoutMs of [0, 0.5, -1, Number.NaN]) {
    refusedBefore(REALTIME, /a timeout of at least 1 ms/, "s-cr", timeoutMs);
    const link = new MemoryTransport();
    await link.open();
    const device = lab(link);
    const session = new BenchSession(link, { timeoutMs, quietMs: 20, retryMs: 0 });
    await assert.rejects(runCollection(session, ["x"], REALTIME), /a timeout of at least 1 ms/);
    await device.stop();
    assert.deepEqual(device.writes, [], `timeout ${timeoutMs}`);
  }
});

test("the run's length is compared on the typed digits, so a run of exactly 600 s is taken", () => {
  checkRun({ kind: "stored", points: "6000", sampleTime: "0.1" }, "s-cr", 100);
  checkRun({ kind: "stored", points: "12000", sampleTime: "0.05" }, "s-cr", 100);
  checkRun({ kind: "stored", points: "2", sampleTime: "300" }, "s-cr", 100);
  checkRun({ kind: "stored", points: "1", sampleTime: "600.000000" }, "s-cr", 100);
  checkRun({ kind: "realtime", sampleTime: "0.00002", seconds: 600 }, "s-cr", 100);
  checkRun({ kind: "realtime", sampleTime: "16000", seconds: 0.001 }, "s-cr", 1);
  checkRun({ kind: "stored", points: "12000", sampleTime: "0.00002" }, "s-cr", 100);
  assert.throws(() => checkRun({ kind: "stored", points: "1", sampleTime: "600.000001" }, "s-cr", 100), StatusRefused);
});

// -- the constants and the bounds -------------------------------------------------------------------------------------------

test("the counts are the bench script's, and the bounds follow from them", () => {
  assert.deepEqual([RETRIES, RETRY_MS, QUIET_MS, MAX_RUN_SECONDS, STATUS_SECONDS, STATUS_PACKETS, DRAIN_QUIET_SECONDS,
    DRAIN_SECONDS, DRAIN_PACKETS, STORED_MARGIN, REPLY_BASE_SECONDS, PACKET_SECONDS, REPLY_SLACK_PACKETS,
    REPLY_FRAME_BYTES, REALTIME_SLACK_PACKETS, REALTIME_PACKET_CEILING, SAMPLE_VALUES, NUMBER_LENGTH],
  [5, 1000, 300, 600, 5, 64, 2, 10, 64, 1, 5, 0.1, 4, 16, 16, 100000, 2, 12]);
  assert.deepEqual([...STARTING], ["status.state_initializing", "status.state_self_test"]);
  assert.equal(replyPackets(11), 7);
  assert.equal(replyPackets(12000), 2630);
  assert.deepEqual(realtimeBound(5, 0.5), [36, false]);
  assert.deepEqual(realtimeBound(600, 0.00002), [REALTIME_PACKET_CEILING, true]);
  assert.equal(text("data.get_request"), "g");
});
