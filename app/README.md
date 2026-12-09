# app/

The browser app. It will hold:

- one transport interface with four implementations: WebUSB, Web Serial,
  WebSocket and Web Bluetooth;
- the LabPro protocol, written once;
- sensor recognition and calibration;
- the interface.

It is written in the TypeScript that Node's type stripping accepts: erasable
syntax only, so no enums, namespaces or parameter properties, and imports that
name their `.ts` files. The tests run the `.ts` files as they are. The bench
page runs a build of them, which tsc makes (see [The bench page](#the-bench-page)).

## What is here (2026-11-19)

- [src/transport/transport.ts](src/transport/transport.ts): the transport
  interface. A transport opens, closes, writes bytes, and reads the next bytes
  with a timeout. It knows nothing of what the bytes mean.
- [src/transport/memory.ts](src/transport/memory.ts): an in-memory transport,
  for tests and for a simulated LabPro.
- [src/transport/webusb.ts](src/transport/webusb.ts): the WebUSB transport,
  for a stock LabPro on the computer's own USB port.
  - It closes the device again when it refuses one.
  - It clears a stalled endpoint's halt before it refuses the transfer.
  - It first reached a LabPro on 2026-11-25, in Chrome 158 on Windows with
    WinUSB bound ([the recording](../protocol/traces/2026-11-25-browser.trace)).
    On 2026-11-27 it reached one in Chrome 157 on macOS, with no driver
    installed by the owner's account
    ([the recording](../protocol/traces/2026-11-27-mac-browser-live.trace)).
- [src/protocol/status.ts](src/protocol/status.ts): the commands the bench
  script sends, and their replies, through any transport. These are Command 7,
  Command 0, Command 1 and Command 9, and the system state decoded as page 45
  of the manual gives it.
- [src/protocol/collection.ts](src/protocol/collection.ts): the LabPro's own
  collection on CH1, in its two modes, over the transport interface. It is the
  bench script's `--stored` and `--realtime` written again.
  - **A stored run** is Command 3 for POINTS points at sample time S, Command
    7, a wait of POINTS x S and a margin, Command 7 once, and `g`. It does not
    wait for done: the unit read busy at 1.94 s and done only after `g`.
  - **A real-time run** is Command 3 with -1 points, Command 7 picked out from
    whatever comes, and then samples as they stream, for SECONDS. Each sample is
    one packet: CH1's value and the time since the one before. The result gives
    each sample's k, the time since the one before divided by S, and the samples
    the LabPro skipped before it, k - 1. A k above 1 is never refused: the
    LabPro skips samples at 0.01 s and 0.002 s, and counts them.
  - **A stream reader** cuts what comes at each carriage return and keeps what
    follows the cut, where `readReply` would drop it. It is bounded in seconds
    and in packets, and no read waits longer than the session's timeout.
  - **The exit path** follows every way out of a run of the page's own: the
    normal end, a refusal, Stop, a bound reached, a transport error and an error
    it does not name. It sends the abort first, drains within a bound, reads
    Command 7, resets the unit if it is not idle, reads Command 7 again, and
    names the owner's recovery if the unit is still not idle. Its own failures
    are recorded and do not stop it.
  - **After Command 3, an error register that is not 0 is a finding,** and the
    run goes on. `BenchSession.noErrors` throws, so it is never called there.
  - The run starts at Command 3. The guard before it is in `session.ts`, and the
    module imports nothing from `bench/`.
  - **Two optional additions,** for the classroom screen. Nothing the module
    sends, reads, bounds or refuses changes when they are not given:
    - `Context.onSample` is called with each real-time sample that is kept,
      after it is kept. It only observes. A throw from it ends the run as a
      refusal, through the exit path. The caller ends a run by its own signal.
    - `checkRun`'s optional ceiling, and `Context.maxSeconds`, which `collect()`
      passes to it: a longest run of the caller's own, in place of
      `MAX_RUN_SECONDS`. The refusal's words name the ceiling used. The bench
      page and script give none, and keep 600 s.
  - `prepareCh1`, the guard and the reset and Command 1, is exported from
    `session.ts` for the classroom screen. What it sends and refuses is
    unchanged.
- [src/protocol/names.ts](src/protocol/names.ts): a sensor's long name read out
  of Command 116's reply, which is one string in double quotes and not a braced
  list. It refuses a reply that is anything else, naming the fact it rests on.
- [src/protocol/facts.ts](src/protocol/facts.ts) reads the facts from
  [src/generated/labpro-facts.ts](src/generated/labpro-facts.ts).
  - `tools/generate.py` makes that file from `protocol/labpro-facts.toml`.
  - Never edit it by hand.
- [src/bench/](src/bench/) is the bench page's code:
  - [session.ts](src/bench/session.ts) takes the bench script's steps, with its
    refusals and its discard: the status, the guarded reset, channel 1,
    Command 9, and the live reading. The guard, the reset and Command 1 are one
    function that Read CH1 and the two runs share, with the same refusals and
    discard. `runCollection` is the stored or real-time run after it, through the
    session's own transport, so that every transfer is recorded.
  - [record.ts](src/bench/record.ts) keeps every transfer for the record the
    page saves. It also gives the device's strings, the serial number masked,
    and the platform and browser from the browser's own hints.
  - [page.ts](src/bench/page.ts) is the glue to the page: its buttons, its log
    and its Save. It holds the two runs' buttons, Stop for a run, the prompt
    before a tab with a run is closed, and the log in batches.
- [bench/index.html](bench/index.html) is the page, and
  [tsconfig.build.json](tsconfig.build.json) is how it is built.
- [index.html](index.html) is the published site's landing page, written for
  teachers and students. It says what ProbeTab will do, and lists the bench page
  and its rehearsal under "For testers".
- [test/](test/) runs it all on Node. It uses
  [a simulated LabPro](test/fake-labpro.ts), which replays a fixture from
  `protocol/fixtures/` through [a generated copy](test/generated/fixtures.ts).
  The simulated LabPro shares no code with `src/protocol/`.
  - [collection.test.ts](test/collection.test.ts) runs the stored and real-time
    runs against that simulated LabPro, replaying `stored-run.trace` and
    `realtime-run.trace`, and against a timed device of its own, built on
    `MemoryTransport`'s device end, which writes packets on cue (a burst after
    Command 3, a flood after the abort, a Command 7 reply that never comes).
    That device is in the test file, not in `fake-labpro.ts`. The tests assert
    the order of the writes and the counts of what was read, never how long
    anything took, since node runs the test files at the same time.
- The rehearsal ([below](#the-rehearsal)) puts that simulated LabPro under the
  bench page in a browser:
  - [bench/rehearse.html](bench/rehearse.html) shows the bench page in a frame;
  - [test/rehearsal-device.ts](test/rehearsal-device.ts) is the stand-in for
    the browser's WebUSB, and
    [test/rehearsal-install.ts](test/rehearsal-install.ts) puts it in place;
  - [tsconfig.rehearse.json](tsconfig.rehearse.json) is how it is built.
- [mockup/index.html](mockup/index.html) is a picture of what the classroom
  app's page may look like, for the owner to react to. It is visual only: the
  buttons do nothing, and every reading is made up from the formula in its
  comment. A switcher in its banner shows four states (before connecting,
  connected, collecting, finished). The site publishes it at `mockup/`, and the
  landing page does not link it. [test/mockup.test.ts](test/mockup.test.ts) holds that it
  loads nothing from another site in the forms the test reads (its header names
  those it misses), that its table is that formula, and that it says it is a
  mockup. It has not been tried with a screen reader or on a
  Chromebook.
- [collect/index.html](collect/index.html) is the classroom screen: the
  mockup's look made to work, with two sources.
  - **Practice readings,** in degrees. Every reading is made up, and the screen
    says so in several places, in its file and in a kept run it restores.
  - **A LabPro's,** in volts, from the voltage probe on CH1, in Chrome or Edge
    over WebUSB. Connect asks the browser for the LabPro, runs the bench page's
    guard, and reads the probe's long name with Command 116. Only the name in
    the fact `sensor_name.voltage_10v` is read as volts. Start runs the
    LabPro's own real-time collection at the interval chosen, and each reading
    is timed by the LabPro's own count (the running sum of each sample's k,
    times the interval), never by when it arrived. That the probe's readings
    are volts is INFERRED from its name and page 76: no meter has been
    compared with them. On 2026-12-02 the screen collected three runs in volts
    from a LabPro in a browser on a MacBook, by the owner's account and the
    spreadsheets it saved. On 2026-12-08 the page changed how it writes its
    live regions and its table. That change has run in a browser only with
    practice readings: in a headless Chrome and Edge, by keyboard, in the
    gate's `walk` check (below).
  - Its code is in [src/collect/](src/collect/), and it loads its built
    modules from `web/collect/`:
  - [labpro.ts](src/collect/labpro.ts) is the LabPro source: Connect, and a run
    from Start to its exit path. One run goes on the transport at a time, and a
    generation count shuts an earlier run's readings out. A run ends in its own
    end (the reading at the chosen length), the person's Stop, a refusal or its
    time bound, and every one takes the collection's exit path. Trouble in that
    path, which may leave the unit collecting, always reaches the person, in
    words with the owner's recovery. Its ceiling is worked out from the
    screen's own choices (the longest length, the longest interval and 2 s of
    margin), and passed to the run's checks.
  - [practice.ts](src/collect/practice.ts) is the practice source, from the
    mockup's formula;
  - [collector.ts](src/collect/collector.ts) is the run's four states and what
    each button does to it, with its clock, storage and questions handed in;
  - [history.ts](src/collect/history.ts) keeps the last run, and the °F choice,
    in `localStorage` (below);
  - [csv.ts](src/collect/csv.ts), [units.ts](src/collect/units.ts),
    [graph.ts](src/collect/graph.ts), [view.ts](src/collect/view.ts) and
    [words.ts](src/collect/words.ts) make the spreadsheet file, convert °C to
    °F, draw the graph as an SVG string, work out what the page shows, and hold
    its words;
  - [page.ts](src/collect/page.ts) is the thin glue to the page. Node does not
    test it.
  - **History** is the last run only, saved after every reading under
    `probetab.collect.lastRun.v1`. A run comes back marked "stopped when the
    page closed" if the tab closed mid-run. Start, Collect another run and
    Clear each ask before discarding it, every time, except that a run with no
    reading at all is not kept, and holds nothing to ask about. Readings are
    kept in the unit of the source that gave them, `storedUnit` C or V, as the
    source gave them: never converted, and never shown in the wrong unit. The
    °F toggle applies to a C run only, and its box is hidden while the reading
    is in volts. Volts are shown, and written to the file, to 0.01 V. Storage that
    is missing or full is told to the person in a line; the page works without
    it. Two tabs open at once share the one run and can overwrite each other's
    (a stated limit). Thirty minutes at one reading a second is about 59,000
    characters of JSON (MEASURED, [collect-history.test.ts](test/collect-history.test.ts)).
  - The site publishes it at `collect/`, and the landing page does not link
    it. `python tools/bench/serve.py` serves it at `/collect/` as well.
    Browsers keep `localStorage` per origin, so the published page and
    `serve.py` each keep their own last run, and a move of the site to another
    domain starts without one.
  - Its tests are `test/collect-*.test.ts`, with
    [collect-fakes.ts](test/collect-fakes.ts) (a storage, a failing storage, a
    clock driven by hand, and a source driven by hand).
    [collect-labpro.test.ts](test/collect-labpro.test.ts) runs the LabPro
    source against a scripted LabPro on `MemoryTransport`'s device end, and
    holds the two additions to `collection.ts` and the name reader. `collect-page.test.ts` imports the mockup test's
    finder of references to other sites, so the mockup's tests run in its
    process too.
  - **The keyboard walk.** The gate's `walk` check ([tools/walk.mjs](../tools/walk.mjs))
    builds this screen, serves it as the live site lays it out, and drives it
    by keyboard alone in a headless Chrome or Edge over the DevTools protocol,
    with practice readings: practice, Start, Stop, Save, the °F box, a reload
    that restores the run, Clear, Collect another run, and storage that
    refuses. At each step it checks where focus is, that each control Tab
    reaches is shown (it has a box, and is not hidden, transparent or clipped
    away) and named in Chromium's accessibility tree, and what the
    live regions say. It needs Chrome or Edge at its usual path, or it is
    skipped. It does not run Connect or WebUSB, and it is not a screen reader:
    what a screen reader says is known only from a listen. The check's
    docstring in [tools/check.py](../tools/check.py) says what it holds and
    cannot see.
  - For a screen reader, the page keeps each live region (the message, the
    problem, the line about storage, and the line after Save) unwritten
    unless its words change; "What to do next" and the reading have headings
    that are heard and not seen; Save leaves a line naming the file handed to
    the browser (it cannot say where the browser put it); and the table gains
    a row at the top at each reading, with its other rows left as they are
    ([table.ts](src/collect/table.ts) chooses between that and a rebuild).
    [collect-access.test.ts](test/collect-access.test.ts) holds what Node can
    of this; the walk holds the rest.

## Running the tests

The tests need only Node with type stripping, which Node 22.19 has by default.
From the repository's root:

    node --test app/test/memory.test.ts app/test/status.test.ts app/test/webusb.test.ts app/test/bench.test.ts app/test/collection.test.ts app/test/rehearsal.test.ts app/test/collect-data.test.ts app/test/collect-history.test.ts app/test/collect-labpro.test.ts app/test/collect-run.test.ts app/test/collect-view.test.ts app/test/collect-page.test.ts app/test/collect-access.test.ts

The gate's `app` check runs each `app/test/*.test.ts` alone, in a node process
of its own, and requires node's summary from each. A file that holds no tests,
or exits early, prints none.

The gate's `types` check also needs typescript, which `package.json` pins and
`package-lock.json` locks to its hash. From this folder:

    npm ci --ignore-scripts

That installs the one package into `node_modules/`, which git ignores. The
types check reads `src/` only. The tests would need Node's own types, which are
not installed.

## The bench page

For Phase 0: the bench script's steps from a browser, over WebUSB, with every
transfer kept.

1. **Build it.** From this folder, with typescript installed as above:

       node node_modules/typescript/bin/tsc -p tsconfig.build.json

   That writes the JavaScript into `web/`, which git ignores. The gate's
   `types` check makes the same build in a scratch folder.
2. **Serve it** to this computer alone. From the repository's root:

       python tools/bench/serve.py

3. **Open** `http://127.0.0.1:8000/bench/` in Chrome or Edge.
   - **Connect** asks the browser for the LabPro, then sends Command 7.
   - **Read CH1** sends Command 7 again, then the bench script's steps. It
     resets the unit only when the unit is idle or done. Data not yet retrieved
     is kept unless Discard is ticked.
   - **A live reading** needs its interval and either a number of readings or a
     number of seconds. Stop ends it between readings.
   - **Stored run** takes POINTS and a sample time, typed as text, and
     **Real-time run** takes a sample time, typed as text, and SECONDS. Each does
     what Read CH1 does first, then starts the LabPro's own collection with
     Command 3, and ends by the exit path: the abort, a drain, Command 7, and a
     reset if the unit is not idle. The sample time goes out as typed. The framing
     must be `s-cr`, and a run is at most 600 seconds. Stop ends a run, and the
     exit path follows. **Keep the tab open and in view** while a run is going.
   - A real-time run's log takes its samples in batches, once a second, and the
     record holds every transfer.
4. **Save the record.** It downloads as JSON, only when you click Save.
   `tools/bench/from_browser.py` writes a trace from it, as
   [tools/bench/README.md](../tools/bench/README.md) says.

One connection per page: reload the page for another, so that a record is never
replaced unsaved.

## The rehearsal

The bench page in a browser with a simulated LabPro in place of a LabPro, for
use before Phase 0. It shows whether the page's buttons, its log and its Save
work end to end. It shows nothing about a LabPro: the simulated LabPro is the
lead's model, and so is everything it answers.

1. **Build it.** From this folder, after the page's build:

       node node_modules/typescript/bin/tsc -p tsconfig.rehearse.json

   That writes its JavaScript into `web/rehearsal/`.
2. **Serve it** as the page is served: `python tools/bench/serve.py`.
3. **Open** `http://127.0.0.1:8000/bench/rehearse.html`.
   - It shows the bench page, unchanged, in a frame, under a banner.
   - Each time the frame loads, it adds one script to it, which puts
     [the stand-in](test/rehearsal-device.ts) where the browser's WebUSB would
     be.
   - The banner says how far the simulated LabPro has got.
4. **Follow its script:** Connect, then Read CH1 with a live reading of 12
   readings, at any interval.
   - The simulated LabPro replays
     [bench-rehearsal.trace](../protocol/fixtures/bench-rehearsal.trace), and
     stops answering at the first command the fixture does not hold. Reload the
     page for a fresh one.
   - A refusal that sends nothing, such as a live reading with no end, leaves
     the script where it was.

Its device calls itself "ProbeTab rehearsal", so a saved record says where it
came from. `tools/bench/from_browser.py` writes such a record only outside
`protocol/traces/`, with a note saying it is a rehearsal and not a recording.

[test/rehearsal.test.ts](test/rehearsal.test.ts) runs `session.ts`'s steps
against the same stand-in on Node, in the order `page.ts` calls them, so the
gate fails when those steps and the script drift apart. It does not run
`page.ts`, whose order it retypes, so a change to that order shows only in the
rehearsal by hand. **The rehearsal does not run the two collection steps:** the
simulated LabPro stops at the first command its fixture does not hold, so those
steps get no replies there. The gate does not build the rehearsal, or type-check its two
files in `test/`; tsc does both when it builds the rehearsal.

## The published site

[.github/workflows/pages.yml](../.github/workflows/pages.yml) publishes five
things to GitHub Pages, at [probetab.com](https://probetab.com/), laid out as
this folder is:

- `index.html`, the landing page;
- `bench/`, the bench page and its rehearsal;
- `collect/`, the classroom screen, with practice readings and the LabPro's voltage;
- `web/`, the JavaScript tsc builds for `bench/` and `collect/`;
- `mockup/`, the mockup of the classroom app's page, whose buttons do nothing.

It runs on each push to `main`, and by hand. It runs the app's tests and both
builds first, and deploys only when all of them pass, and only from `main`. A
run by hand on another branch builds and tests, and publishes nothing. Nothing
else of the repository is published there.

The site's domain is set in the repository's Pages settings, not by a file
here. Those settings, and the domain's DNS records, are the owner's.

## Limits

- **The tests run on Node, not in a browser.** The WebUSB transport runs
  against a simulated device.
  - The bench page's steps and its record are tested on Node.
  - Its glue to the page, `page.ts`, is not. The rehearsal ran it in a browser
    on 2026-11-18, by hand, against the simulated LabPro (MEASURED). Against a
    LabPro, it first ran on 2026-11-25, in Chrome 158 on Windows
    ([the recording](../protocol/traces/2026-11-25-browser.trace)), and on
    2026-11-27 in Chrome 157 on macOS
    ([the recording](../protocol/traces/2026-11-27-mac-browser-live.trace)).
    Its Real-time run step first ran against a LabPro on 2026-12-01, in
    Chrome 157 on macOS, at 0.01 s and 0.10 s
    ([the recording](../protocol/traces/2026-12-01-mac-browser-realtime.trace)).
    Its Stored run step has not run against a LabPro.
- **The WebUSB declarations in `webusb.ts`, and the client-hint declarations in
  `record.ts`, are this project's own.** TypeScript's DOM library has neither.
  They are written from the lead's knowledge of the APIs, not checked against
  their specifications here. They worked in Chrome 158 on Windows and Chrome
  157 on macOS, in the recordings of 2026-11-25 and 2026-11-27. A mistake in a
  part those runs did not use would still not be caught.
- **On Windows, a browser may reach a stock LabPro only with the WinUSB driver
  bound to it.** The outline names this as a risk. With WinUSB bound, Chrome 158
  reached the LabPro on 2026-11-25; without it, a browser was not tried. On
  macOS, Chrome 157 reached it on 2026-11-27 with no driver installed, by the
  owner's account.
- **A school-managed Chromebook may block WebUSB.**
- **The classroom screen's LabPro source has run in a browser once,** on
  2026-12-02: three runs in volts from a LabPro on a MacBook, through Connect,
  Start, Stop and Save, by the owner's account and the spreadsheets it saved.
  Otherwise it has run on Node, against a scripted device that is the lead's
  model. No unplug and no closed tab were reported from those runs, so its
  disconnect event and its prompt have no known run in a browser. The page's
  changes of 2026-12-08 have run with practice readings only.
  - That the probe's readings are volts is INFERRED from its name and page 76.
    No meter was compared with them. An RP2040's square wave read 2.99 V and
    -0.01 V on 2026-12-02, close to the 2.97 to 2.99 V and -0.03 to -0.01 V
    the bench script read from it on 2026-12-01.
  - Real time at an interval above 1 s, and a run longer than about 10 s, have
    no recorded trace: the runs of 2026-12-02 took a reading every second for
    up to a minute, and the screen keeps no trace. The screen's intervals of 5
    to 60 s and its runs of minutes are untried on a LabPro.
  - A unit still streaming from a closed page answering Command 7 with a sample
    is INFERRED from the code: no recording shows it.
  - **A closed tab, or a computer that sleeps mid-run, leaves the unit
    collecting.** The screen asks before a tab with a run goes, but cannot stop
    one that is killed. The next Connect is refused, by the guard or by a
    Command 7 that a sample answered, with the owner's recovery in words: hold
    Start/Stop for 5 seconds (page 79, untried), or power-cycle.
  - Stop takes effect within one read's timeout, 2 s, and the exit path then
    takes a few seconds more. A write has no timeout, so an abort write that
    hangs cannot be recovered. A hidden tab's timers are slowed.
  - A probe swapped mid-run is not seen: the name is read at Connect and again
    before each Command 3.
  - An older copy of the screen still open in a tab keeps the same storage key,
    reads a kept V run as no run, and can then replace it without the question.
  - On Windows, a browser may need the WinUSB driver bound to the LabPro, as
    the next limit says.
- **The page's copies of the bench script's choices** are held to the script's
  by a bench test, `tools/bench/test_browser.py`:
  - the timeouts;
  - the re-reads;
  - the framings;
  - the guard's states;
  - the serial rule;
  - the collection module's bounds, drain, margins, re-reads, the count of a
    real-time sample's values and the longest sample time typed.

  They are the scripts' own choices, not facts about the LabPro.
- **A WebUSB read that times out cannot be cancelled.** It stays pending, and
  the next read waits on it.
  - So a reply more than 2 seconds late is taken as the next command's.
  - The bench page's guard could then act on a stale state, as
    [tools/bench/README.md](../tools/bench/README.md) says of the bench script.
  - Whether a LabPro ever answers late is for the bench to show.
- **A write to the LabPro has no timeout.** A write that never ends cannot be
  stopped from the page. That bears on a run: the exit path sends the abort as a
  write, so an abort write that hangs cannot be recovered by the path, and
  reloading the page then loses the record, unsaved. The owner's recovery is the
  unit's Start/Stop button held for 5 seconds.
- **Stop ends a live reading between readings, and a run within one read's
  timeout.** A pending read ends only on a packet or at its timeout, 2 seconds,
  so Stop can take that long. The exit path follows.
- **A closed tab, a reload or a navigation cannot run the exit path.** The page
  asks before it lets a tab with a run go, but a tab that is killed cannot be
  asked, and the unit may then be left collecting. Browsers slow the timers of
  a hidden tab, so a run, and the wait of a stored run, may run late there.
- **After an abort, a WebUSB read may still be pending.** WebUSB cannot cancel a
  read, so the abort is written while one may be waiting, which WebUSB allows,
  and the drain then reads on. A timeout is not proof that nothing came. This is
  tested through `MemoryTransport`. Over WebUSB, in the recording of 2026-12-01,
  each of the two runs wrote the abort, then Command 7 about 2 s later, as the
  drain's quiet bound sets, then the reset and Command 7 again.
  - Three samples came after the first run's abort, and none after the
    second's.
  - Whether a read was pending when the abort went is not in the recording.
- **Two of the page's inputs are read late, or loosely:**
  - Discard is read when the guard runs, after Command 7's reply, not when Read
    CH1 is pressed.
  - A number box holding text reads as empty, so Read CH1 then runs without a
    live reading. The guard still applies.
- **Each transfer's time** is when the page took it from WebUSB, not when it
  reached the computer.
- **No check holds the page's HTML to its code.** The ids `page.ts` looks up,
  and the built script's path, were checked by hand on 2026-11-16. In the
  rehearsal of 2026-11-18, the page started, which it does only when it finds
  every id, and each button was pressed (MEASURED).
- **A live reading's interval is a wait, not a period.** After each reading's
  reply the page listens 0.3 s for anything more, and only then waits the
  interval, as the bench script does (READ, `tools/bench/labpro_bench.py`). In
  the rehearsal, an interval of 0.5 s gave readings about 0.8 s apart, and 0
  gave them about 0.3 s apart (MEASURED, in a browser pane that was hidden,
  where timers may run late).
- **The transfers table is redrawn when a step ends,** so it does not grow
  during a live reading or a run. The log does (MEASURED, in the rehearsal, for
  a live reading).
- **Save hands the record to the browser,** which may ask before it saves. In
  the rehearsal, the saved file was the page's bytes exactly (MEASURED,
  SHA-256).
- **A trace's `os` line is what the browser's hints say.** On Windows 11,
  Chromium gave "Windows 15.0.0" (MEASURED, 2026-11-16).
- **The simulated LabPro is the lead's model, built from a fixture.** Passing
  tests show the app agrees with that model, not with a LabPro.
- **USB pads a reply's last packet** (page 23 of the manual). The protocol
  code stops at the reply's end and does not look at what follows it. Whether
  the bridge passes that padding on is for the bridge's design to say.
- **Two paths in `webusb.ts` no test reaches:**
  - its second check that a configuration is active;
  - `close()` dropping a read still pending.
- **Edge cases in opening:**
  - `open()` called twice, or on a device the caller had opened, closes the
    device when it refuses.
  - A `clearHalt` that rejects replaces the refusal's message with its own.

Its licence is the one the folder table in [README.md](../README.md) gives it.
