// Held here: the run's states and what each button does to the kept run. A kept run is never
// discarded without the question: Start, Collect another run and Clear each ask, every time. Readings
// are stored as the source gave them, whatever the °F toggle says. Storage that throws leaves
// the run working.
//
// Not held: the page's glue (page.ts), which wires these methods to buttons; two tabs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Collector, validSettings } from "../src/collect/collector.ts";
import { History, RUN_KEY } from "../src/collect/history.ts";
import { PracticeSource, practiceCelsius } from "../src/collect/practice.ts";
import type { Settings } from "../src/collect/types.ts";
import { CLEAR_QUESTION, REPLACE_QUESTION } from "../src/collect/words.ts";
import { ManualTimers, MemoryStorage, ThrowingStorage } from "./collect-fakes.ts";
import type { StorageLike } from "../src/collect/history.ts";

const SETTINGS: Settings = { everySeconds: 5, forSeconds: 120 };

function setup(storage: StorageLike = new MemoryStorage(), answers: boolean[] = []) {
  const timers = new ManualTimers();
  const asked: string[] = [];
  const history = new History(() => storage);
  const make = () =>
    new Collector({
      history,
      confirm: (q) => {
        asked.push(q);
        return answers.shift() ?? false;
      },
      makePractice: () => new PracticeSource(timers),
      now: () => new Date(2026, 10, 19, 20, 14),
    });
  return { storage, timers, asked, history, make, answers };
}

/** A collector that has finished a full practice run. */
function finished(s = setup()) {
  const c = s.make();
  c.connectPractice();
  assert.equal(c.start(SETTINGS), true);
  s.timers.drain();
  assert.equal(c.phase, "finished");
  return { c, s };
}

test("the four states, in order, for a full practice run", () => {
  const s = setup();
  const c = s.make();
  assert.equal(c.phase, "before");
  assert.equal(c.run, null);
  assert.equal(c.connectPractice(), true);
  assert.equal(c.phase, "ready");
  assert.equal(c.source?.practice, true);
  assert.equal(c.start(SETTINGS), true);
  assert.equal(c.phase, "collecting");
  assert.equal(c.run?.readings.length, 1, "the first reading comes at once");
  s.timers.drain();
  assert.equal(c.phase, "finished");
  assert.equal(c.run?.readings.length, 25);
  assert.equal(c.run?.end, "done");
  assert.equal(c.restored, false);
  assert.equal(c.run?.practice, true);
  assert.equal(c.run?.startedAt, new Date(2026, 10, 19, 20, 14).toISOString());
});

test("a button works only in its own state", () => {
  const s = setup();
  const c = s.make();
  assert.equal(c.start(SETTINGS), false, "Start before connecting");
  assert.equal(c.stop(), false);
  assert.equal(c.another(), false);
  assert.equal(c.clear(), false);
  c.connectPractice();
  assert.equal(c.connectPractice(), false, "a second connect");
  assert.equal(c.stop(), false, "Stop before Start");
  c.start(SETTINGS);
  assert.equal(c.start(SETTINGS), false, "Start while collecting");
  assert.equal(c.another(), false, "Collect another run while collecting");
  assert.equal(c.clear(), false, "Clear while collecting");
  assert.deepEqual(s.asked, []);
});

test("settings are the person's choices, from the lists, and nothing else starts a run", () => {
  assert.equal(validSettings(SETTINGS), true);
  assert.equal(validSettings({ everySeconds: 60, forSeconds: 60 }), true);
  assert.equal(validSettings({ everySeconds: 7, forSeconds: 120 }), false);
  assert.equal(validSettings({ everySeconds: 5, forSeconds: 119 }), false);
  assert.equal(validSettings({ everySeconds: 0, forSeconds: 120 }), false);
  const c = setup().make();
  c.connectPractice();
  assert.equal(c.start({ everySeconds: 5, forSeconds: 119 }), false);
  assert.equal(c.phase, "ready");
});

test("the run is saved after every reading, and at its end", () => {
  const s = setup();
  const c = s.make();
  c.connectPractice();
  c.start(SETTINGS);
  const stored = () => s.history.loadRun();
  assert.equal(stored()?.readings.length, 1);
  assert.equal(stored()?.end, "open");
  for (let n = 2; n <= 6; n += 1) {
    s.timers.fire();
    assert.equal(stored()?.readings.length, n, `after reading ${n}`);
    assert.equal(stored()?.end, "open");
  }
  s.timers.drain();
  assert.equal(stored()?.readings.length, 25);
  assert.equal(stored()?.end, "done");
});

test("Stop ends the run early, keeps the readings so far, and nothing more arrives", () => {
  const s = setup();
  const c = s.make();
  c.connectPractice();
  c.start(SETTINGS);
  s.timers.fire();
  s.timers.fire();
  assert.equal(c.stop(), true);
  assert.equal(c.phase, "finished");
  assert.equal(c.run?.end, "stopped");
  assert.equal(c.run?.readings.length, 3);
  assert.equal(s.timers.drain(), 0, "no timer is left");
  assert.equal(c.run?.readings.length, 3);
  assert.equal(s.history.loadRun()?.end, "stopped");
  assert.equal(s.history.loadRun()?.readings.length, 3);
});

test("a tab closed mid-run keeps what it had, and comes back marked open", () => {
  const s = setup();
  const c = s.make();
  c.connectPractice();
  c.start(SETTINGS);
  s.timers.fire();
  s.timers.fire();
  // The tab closes here: nothing more runs. A new page opens on the same storage.
  const reopened = s.make();
  assert.equal(reopened.phase, "finished");
  assert.equal(reopened.restored, true);
  assert.equal(reopened.run?.end, "open");
  assert.equal(reopened.run?.readings.length, 3);
  assert.equal(reopened.run?.practice, true);
  assert.equal(reopened.source, null, "nothing is connected after a restore");
});

test("a finished run comes back the next day, as it was", () => {
  const { s } = finished();
  const next = s.make();
  assert.equal(next.phase, "finished");
  assert.equal(next.restored, true);
  assert.equal(next.run?.end, "done");
  assert.equal(next.run?.readings.length, 25);
});

test("Start with a run kept in the browser asks first, and a no leaves everything as it was", () => {
  const s = setup(new MemoryStorage(), [false]);
  const c = s.make();
  c.connectPractice();
  // Another tab, or an earlier visit, left a run.
  const other = setup(s.storage);
  const old = finished(other).c.run;
  assert.ok(old !== null);
  const kept = s.storage.getItem(RUN_KEY);
  s.asked.length = 0;
  assert.equal(c.start(SETTINGS), false);
  assert.deepEqual(s.asked, [REPLACE_QUESTION]);
  assert.equal(c.phase, "ready");
  assert.equal(c.run, null);
  assert.equal(s.storage.getItem(RUN_KEY), kept, "the kept run is untouched");
  assert.equal(s.timers.waiting.size, 0, "no source started");
});

test("Start with a run kept, answered yes, replaces it", () => {
  const s = setup(new MemoryStorage(), [true]);
  const c = s.make();
  c.connectPractice();
  finished(setup(s.storage));
  s.asked.length = 0;
  assert.equal(c.start({ everySeconds: 10, forSeconds: 60 }), true);
  assert.deepEqual(s.asked, [REPLACE_QUESTION]);
  assert.equal(c.phase, "collecting");
  assert.equal(s.history.loadRun()?.settings.everySeconds, 10, "the new run replaced the old");
  assert.equal(s.history.loadRun()?.readings.length, 1);
});

test("Start with nothing kept does not ask", () => {
  const s = setup();
  const c = s.make();
  c.connectPractice();
  c.start(SETTINGS);
  assert.deepEqual(s.asked, []);
});

test("Collect another run asks every time, and a no keeps the run, on screen and in the browser", () => {
  const { c, s } = finished(setup(new MemoryStorage(), [false, false, true]));
  const kept = s.storage.getItem(RUN_KEY);
  assert.equal(c.another(), false);
  assert.equal(c.another(), false);
  assert.deepEqual(s.asked, [REPLACE_QUESTION, REPLACE_QUESTION]);
  assert.equal(c.phase, "finished");
  assert.equal(c.run?.readings.length, 25);
  assert.equal(s.storage.getItem(RUN_KEY), kept);
  assert.equal(c.another(), true, "a yes");
  assert.equal(s.asked.length, 3, "asked again, though it had been asked before");
  assert.equal(c.phase, "ready");
  assert.equal(c.run, null);
  assert.equal(s.storage.getItem(RUN_KEY), null);
});

test("Clear asks every time, and a no keeps the run, on screen and in the browser", () => {
  const { c, s } = finished(setup(new MemoryStorage(), [false, true]));
  const kept = s.storage.getItem(RUN_KEY);
  assert.equal(c.clear(), false);
  assert.deepEqual(s.asked, [CLEAR_QUESTION]);
  assert.equal(c.phase, "finished");
  assert.equal(s.storage.getItem(RUN_KEY), kept);
  assert.equal(c.clear(), true);
  assert.equal(s.asked.length, 2);
  assert.equal(c.run, null);
  assert.equal(s.storage.getItem(RUN_KEY), null);
  assert.equal(c.phase, "ready", "still connected to the practice source");
});

test("Clear on a restored run asks, and afterwards a reopened page finds nothing", () => {
  const { s } = finished();
  s.answers.push(true);
  const c = s.make();
  assert.equal(c.restored, true);
  assert.equal(c.clear(), true);
  assert.deepEqual(s.asked, [CLEAR_QUESTION]);
  assert.equal(c.phase, "before", "a restored page has no source to go back to");
  assert.equal(s.make().run, null);
});

test("every question says an unsaved run will be lost", () => {
  for (const q of [REPLACE_QUESTION, CLEAR_QUESTION]) {
    assert.match(q, /not saved as a spreadsheet will be lost/);
  }
});

test("the °F toggle changes nothing stored: readings stay as the source gave them", () => {
  const s = setup();
  const c = s.make();
  assert.equal(c.unit, "C");
  c.setUnit("F");
  assert.equal(s.history.loadUnit(), "F");
  c.connectPractice();
  c.start(SETTINGS);
  s.timers.drain();
  const stored = s.history.loadRun();
  assert.ok(stored !== null);
  for (const r of stored.readings) {
    assert.equal(r.v, practiceCelsius(r.t), `at ${r.t} seconds`);
  }
  c.setUnit("C");
  c.setUnit("F");
  assert.deepEqual(s.history.loadRun()?.readings, stored.readings, "toggling again changes nothing");
  assert.equal(s.make().unit, "F", "the choice comes back with the page");
  assert.equal(s.make().run?.readings[3]?.v, practiceCelsius(15), "and so does the run, in Celsius");
});

test("storage that throws: the run still runs, and the page can say it is not kept", () => {
  const s = setup(new ThrowingStorage());
  const c = s.make();
  assert.equal(c.storageOk, false, "known before any run");
  assert.equal(c.phase, "before");
  c.connectPractice();
  assert.equal(c.start(SETTINGS), true);
  s.timers.drain();
  assert.equal(c.phase, "finished");
  assert.equal(c.run?.readings.length, 25);
  assert.equal(c.storageOk, false);
  c.setUnit("F");
  assert.equal(c.unit, "F");
  s.answers.push(true);
  assert.equal(c.another(), true);
  assert.equal(c.phase, "ready");
});

test("a working storage says it is keeping runs", () => {
  const c = setup().make();
  assert.equal(c.storageOk, true);
});

test("listeners hear every change", () => {
  const s = setup();
  const c = s.make();
  let heard = 0;
  c.subscribe(() => (heard += 1));
  c.connectPractice();
  c.start(SETTINGS);
  s.timers.drain();
  assert.ok(heard >= 27, `${heard}`);
});

// -- the LabPro source's part: connecting, a run in volts, trouble, unplugging, empty runs ------------------------

import { ScreenProblem, splitProblem } from "../src/collect/words.ts";
import { FakeSource } from "./collect-fakes.ts";
import type { KeptRun } from "../src/collect/types.ts";

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function labSetup(storage: StorageLike = new MemoryStorage(), answers: boolean[] = []) {
  const asked: string[] = [];
  const connects: ReturnType<typeof deferred<FakeSource>>[] = [];
  const history = new History(() => storage);
  const make = () =>
    new Collector({
      history,
      confirm: (q) => {
        asked.push(q);
        return answers.shift() ?? false;
      },
      makePractice: () => new PracticeSource(new ManualTimers()),
      connectLabPro: () => {
        const one = deferred<FakeSource>();
        connects.push(one);
        return one.promise;
      },
      now: () => new Date(2026, 11, 2, 10, 0),
    });
  return { storage, asked, connects, history, make };
}

async function ready(s = labSetup()) {
  const c = s.make();
  const done = c.connectLabPro();
  const source = new FakeSource();
  s.connects[0]?.resolve(source);
  assert.equal(await done, true);
  return { c, s, source };
}

test("connectLabPro: connecting shows while it runs, a second call does nothing, and success makes the source the screen's", async () => {
  const s = labSetup();
  const c = s.make();
  const done = c.connectLabPro();
  assert.equal(c.connecting, true);
  assert.equal(c.phase, "before");
  assert.equal(await c.connectLabPro(), false, "a second call while connecting");
  assert.equal(c.connectPractice(), false, "and so is the practice button");
  assert.equal(s.connects.length, 1, "one connect only: one chooser, one transport");
  const source = new FakeSource();
  s.connects[0]?.resolve(source);
  assert.equal(await done, true);
  assert.equal(c.connecting, false);
  assert.equal(c.phase, "ready");
  assert.equal(c.source, source);
  assert.equal(await c.connectLabPro(), false, "not from ready");
  assert.equal(s.connects.length, 1);
});

test("connectLabPro: a failure stays before with its words, and a later Connect can try again", async () => {
  const s = labSetup();
  const c = s.make();
  const done = c.connectLabPro();
  s.connects[0]?.reject(new ScreenProblem("Nothing was chosen.", "the list closed"));
  assert.equal(await done, false);
  assert.equal(c.phase, "before");
  assert.equal(c.connecting, false);
  assert.deepEqual(splitProblem(c.problem ?? ""), { plain: "Nothing was chosen.", reason: "the list closed" });
  const again = c.connectLabPro();
  assert.equal(c.problem, null, "the words go when the next Connect begins");
  s.connects[1]?.reject(new Error("boom"));
  assert.equal(await again, false);
  assert.match(splitProblem(c.problem ?? "").plain, /LabPro is not connected/);
  assert.match(splitProblem(c.problem ?? "").reason ?? "", /boom/);
});

test("connectLabPro does nothing without a way to connect", async () => {
  const c = setup().make();
  assert.equal(await c.connectLabPro(), false);
  assert.equal(c.phase, "before");
  assert.equal(c.connecting, false);
});

test("a run in volts is kept in volts, and comes back in volts", async () => {
  const { c, s, source } = await ready();
  assert.equal(c.start(SETTINGS), true);
  assert.equal(c.run?.storedUnit, "V");
  assert.equal(c.run?.practice, false);
  source.emit(0, 2.97);
  source.emit(5, 3.01);
  source.end(null);
  assert.equal(c.phase, "finished");
  assert.equal(c.run?.end, "done");
  assert.equal(s.history.loadRun()?.storedUnit, "V");
  const reopened = s.make();
  assert.equal(reopened.restored, true);
  assert.equal(reopened.run?.storedUnit, "V");
  assert.deepEqual(reopened.run?.readings, [{ t: 0, v: 2.97 }, { t: 5, v: 3.01 }]);
});

test("a source's end with words, during a run, ends it as stopped, keeps the readings, and shows the words", async () => {
  const { c, s, source } = await ready();
  c.start(SETTINGS);
  source.emit(0, 1);
  source.end("Plain words.\nThe reason.");
  assert.equal(c.phase, "finished");
  assert.equal(c.run?.end, "stopped");
  assert.equal(c.run?.readings.length, 1);
  assert.equal(c.problem, "Plain words.\nThe reason.");
  assert.equal(s.history.loadRun()?.end, "stopped");
});

test("an end with words that comes after the run is finished is a notice, in any state, and changes nothing kept", async () => {
  const { c, s, source } = await ready();
  c.start(SETTINGS);
  source.emit(0, 1);
  assert.equal(c.stop(), true);
  const kept = s.storage.getItem(RUN_KEY);
  assert.equal(c.problem, null);
  source.end("The LabPro may still be collecting.\nthe unit was not idle");
  assert.match(c.problem ?? "", /may still be collecting/);
  assert.equal(c.phase, "finished");
  assert.equal(s.storage.getItem(RUN_KEY), kept, "the kept run is untouched");
  // And in the state ready, after a yes to Collect another run.
  const answers = await ready(labSetup(new MemoryStorage(), [true]));
  answers.c.start(SETTINGS);
  answers.source.emit(0, 1);
  answers.c.stop();
  answers.c.another();
  assert.equal(answers.c.phase, "ready");
  answers.source.end("Late trouble.\nreason");
  assert.equal(answers.c.problem, "Late trouble.\nreason", "shown in ready too");
  answers.c.start(SETTINGS);
  assert.equal(answers.c.problem, null, "until the next Start");
});

test("a late end of an earlier run does not end the run that is being collected", async () => {
  const { c, source } = await ready(labSetup(new MemoryStorage(), [true]));
  c.start(SETTINGS);
  source.emit(0, 1);
  const first = source.onEnd;
  const firstReading = source.onReading;
  c.stop();
  c.another();
  c.start(SETTINGS);
  assert.equal(c.phase, "collecting");
  first?.("Old trouble.\nreason");
  assert.equal(c.phase, "collecting", "the new run goes on");
  assert.equal(c.run?.end, "open");
  assert.equal(c.problem, "Old trouble.\nreason", "its words are shown as a notice");
  firstReading?.({ t: 99, v: 9 });
  assert.equal(c.run?.readings.length, 0, "and an old callback's reading is not the new run's");
});

test("disconnected(): before does nothing, ready goes back to before, a run ends as stopped with the words, finished stays", async () => {
  const none = labSetup().make();
  none.disconnected();
  assert.equal(none.phase, "before");
  assert.equal(none.problem, null);

  const a = await ready();
  a.c.disconnected();
  assert.equal(a.c.phase, "before");
  assert.equal(a.c.source, null);
  assert.match(a.c.problem ?? "", /unplugged/);

  const b = await ready();
  b.c.start(SETTINGS);
  b.source.emit(0, 1);
  b.c.disconnected();
  assert.equal(b.c.phase, "finished");
  assert.equal(b.c.run?.end, "stopped");
  assert.equal(b.c.run?.readings.length, 1);
  assert.equal(b.source.stopped, 1, "the source was told to stop");
  assert.equal(b.c.source, null);
  assert.match(b.c.problem ?? "", /unplugged/);

  const d = await ready(labSetup(new MemoryStorage(), [true]));
  d.c.start(SETTINGS);
  d.source.emit(0, 1);
  d.source.end(null);
  d.c.disconnected();
  assert.equal(d.c.phase, "finished", "a finished run stays");
  assert.equal(d.c.run?.readings.length, 1);
  assert.equal(d.c.another(), true);
  assert.equal(d.c.phase, "before", "Collect another run then leads to before");

  const practice = setup().make();
  practice.connectPractice();
  practice.disconnected();
  assert.equal(practice.phase, "ready", "a practice source is not a LabPro's");
});

test("a run with no reading at all is not kept: its storage is cleared and the screen goes back to ready", async () => {
  const { c, s, source } = await ready();
  c.start(SETTINGS);
  assert.notEqual(s.storage.getItem(RUN_KEY), null, "saved at Start, as always");
  source.end("It did not start.\nreason");
  assert.equal(c.phase, "ready");
  assert.equal(c.run, null);
  assert.equal(s.storage.getItem(RUN_KEY), null);
  assert.match(c.problem ?? "", /did not start/);
  c.start(SETTINGS);
  c.stop();
  assert.equal(c.phase, "ready", "a Stop before any reading, too");
  assert.equal(s.storage.getItem(RUN_KEY), null);
  assert.deepEqual(s.asked, [], "an empty run held nothing to lose, and Start never asked about it");
});

test("a run with no reading, found at load, is treated as none, and Start does not ask about it", async () => {
  const storage = new MemoryStorage();
  const empty: KeptRun = {
    version: 1, practice: false, storedUnit: "V", startedAt: "2026-12-02T10:00:00.000Z",
    settings: { everySeconds: 5, forSeconds: 120 }, end: "open", readings: [],
  };
  storage.setItem(RUN_KEY, JSON.stringify(empty));
  const s = labSetup(storage);
  const c = s.make();
  assert.equal(c.phase, "before");
  assert.equal(c.run, null);
  assert.equal(c.restored, false);
  const done = c.connectLabPro();
  s.connects[0]?.resolve(new FakeSource());
  await done;
  assert.equal(c.start(SETTINGS), true);
  assert.deepEqual(s.asked, []);
});
