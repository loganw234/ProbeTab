# Phase 0 evidence map

Which of the facts in [protocol/labpro-facts.toml](../protocol/labpro-facts.toml)
each step of [phase0.md](phase0.md) can settle, and which none can reach. Facts
are named by key. A key's value is in the facts file, and is not repeated here.

**Two readers.**
- **The owner, before and at the bench:** what each step's trace is for.
- **The lead, after the bench:** which trace to read to move a fact to `bench`.

**A plan, not a result.** Every row below was made by reading code (READ):
`tools/bench/labpro_bench.py`, the bench page's code in `app/src/bench/`, and
the runbook. It was made before any LabPro had been connected, and says what
the traces would hold, not what they do. **Every expected outcome about the unit
in it is BELIEVED.** What the first bench session, on 2026-11-25, settled is in
[protocol/REFERENCE.md](../protocol/REFERENCE.md), and the facts' statuses say
which facts its recordings show.
- **Later sessions** ran outside the runbook's steps: trial runs on 2026-11-27,
  and a ladder of real-time runs and a read of the sensor's names on
  2026-12-01.
- They reached some facts this map lists as not reached, among them Command 3
  and real-time collection.
- The facts' statuses, not this map, say which are now `bench`.

**The runbook it maps** has the four suggestions this map once made adopted:
step 3's two further Command 1 runs and the applied voltages, step 2's other
framings after an answer, and the optional step 6. The closing section says
how each moved the rows.

## The three words

- **settles:** if the step runs as the runbook writes it, its trace holds the
  bytes or header lines that show the fact true or false. The row names them
  and the code that writes them there. The `usb.` rows settle the true case
  only; see the limit below.
- **bears on:** the trace holds something consistent or inconsistent with the
  fact, but cannot settle it alone. The row says what is missing.
- **not reached:** no step's trace touches it. The row says why.

Rules for placing a row:
- A fact is placed once, under the earliest step that settles it, else the
  earliest that bears on it, else under Not reached. A later step may show it
  too; the row says so.
- Only the trace is evidence. The script's printed report and exit status are
  not.
- **Step 2 has two cases.** In case A, `s-cr` drew no reply, and the other
  framings are tried until one answers. In case B, `s-cr` was answered, and the
  other three are run only if step 1's state line passes the data check of
  phase0.md step 1: the state is idle or done, and the unretrieved-data flag is
  clear. Every row that reads a reply holds only once some framing
  is answered. Where step 2 supplies that reply, read its trace in place of
  step 1's.
- **"Settles" is for a step's designed path.** Run as written, every answer the
  unit can give on that path is determinate. A row says what falls outside the
  path, as case A and a skipped case B do for step 2. A step whose designed
  path can end with the fact open, whichever way the unit answers, only "bears
  on" it. That is why `status.quicksetup_flag` stays "bears on" after step 6,
  and Q5 after step 3's extra runs.
- **Where reading a fact depends on another the bench has not settled,** the
  row names it, and is "bears on".

**One limit on the USB rows.** `bulk_pair` (`labpro_bench.py:353-385`) checks
the endpoints before the descriptors are read. A unit that fails the check
makes no bulk transfer, so the script writes no trace (`labpro_bench.py:1405-1410`). So the
`usb.` rows settle the true case only. A false one leaves a refusal on the
screen, which is not evidence.

## What each step's trace is for

1. **Power up, then first contact.** The unit's own description of itself (the
   descriptor lines, from `--descriptors`) and one Command 7 reply, which also
   shows the state the unit arrived in, which the script also prints as the
   state line (the printed line is not evidence; the reply's bytes are). Most
   of the settled facts are here.
2. **Command 7 in the other framings.** Which framing a unit answers, by
   comparing what was sent with whether anything came back. In case A it runs
   because step 1 is silent. In case B it runs the three framings step 1 did
   not use, only while the state line allows.
3. **The guarded reset, then CH1.** Commands 0, 1, 7 and 9, in one run for each
   known voltage, with the supply's setting in the trace's note. Then two
   further runs at one voltage, with the 0 to 5 V operation, in each order of
   Command 1's parameters. Whether the unit takes them, and what a value is.
4. **The battery drain.** The same Command 9 repeated over an hour. It shows a
   value drifting, and when each reply came. It places no fact: what it shows
   is also in step 3.
5. **The browser page.** Step 3's commands through WebUSB. It places no fact. It
   shows a fact again by a second route, and shows whether the two routes
   agree. Its trace has no descriptor lines, only the device's strings
   (`from_browser.py:146-153`). It is unchanged: it sends Command 1 as before,
   with no option for the order or the operation.
6. **The Quick Setup check (optional, and last).** Command 7 alone, before and
   after one press of the unit's Quick Setup button, in two traces. It shows
   whether the press moves the system-state register.

## Placed under Step 1: Power up, then first contact

Each row: key, channels, word, then what in the trace shows it and where the code writes it.
`labpro_bench.py` is shortened to `bench.py`.

| Fact | Channels | Word | What the trace holds, and the code |
|---|---|---|---|
| `usb.vendor_id` | - | settles | `device` header line, the vendor field (bytes 8-9, low byte first); bench.py:279, header at :575 |
| `usb.product_id` | - | settles | `device` header line, the product field (bytes 10-11, low byte first); bench.py:279 |
| `usb.bulk_in_endpoints` | - | settles | `configuration` header line: the bulk endpoint descriptors with the direction bit set; bench.py:284 |
| `usb.bulk_out_endpoints` | - | settles | same line, the bulk descriptors with the direction bit clear; bench.py:284 |
| `usb.packet_size` | - | settles | same line, each endpoint's maximum packet size; the IN lines' byte counts agree (bench.py:309) |
| `usb.in_transfer_multiple` | - | settles | byte count of every `IN` line of Command 7's reply, the last included; bench.py:309 records each packet, :310 flags a short one |
| `command.request_system_status` | - | settles | an `OUT` line that sends the command's number with no parameters, in the framing used, and the `IN` lines that answer it as a list; bench.py:333, :309 |
| `command.open` | - | bears on | `OUT` starts with it and the reply is a braced list; but no framing leaves it off, so "must" is untested |
| `command.close` | - | bears on | as `command.open`, for the closing character |
| `reply.terminator` | - | settles | the `IN` line holding the end of Command 7's reply: the carriage return, then what follows it in that packet (zeros, or a line feed); bench.py:309, :314 (Q7) |
| `data.ascii_number_format` | - | settles | the reply's text: each value's sign, digits and exponent, as written in the `IN` bytes; checked at bench.py:181-185 after the packets are recorded |
| `status.register_count` | - | settles | the number of comma-separated values in Command 7's reply; bench.py:193-195 |
| `status.check_value` | - | settles | the constant at the place `status.check_value_position` names; bench.py:196-199 |
| `status.check_value_position` | - | settles | the same value, where it stands in the reply; bench.py:196-199 |
| `status.software_id_position` | - | bears on | `firmware` header line is the value at the place this fact names (bench.py:524, :575), in the form of a version; missing: the unit's version from any other source, to tell it is one |
| `status.error_position` | - | bears on | the value at the place this fact names reads zero in a healthy unit; missing: a unit in error, and other places may read zero too |
| `status.system_state_position` | - | bears on | the value at the place this fact names reads like an idle code; missing: a state change at that place. Only step 6's Quick Setup press could make one, and whether it does is not known until the bench |
| `status.state_idle` | - | bears on | an idle unit's reply, in step 1's trace and in step 6's first, if it is run; depends on `status.system_state_position` being the place read |
| `status.state_armed` | - | bears on | the Command 7 reply holds the system state at the place `status.system_state_position` names, recorded before any step acts (bench.py:523) and decoded there (:203-213); it shows this code only if the unit arrives armed, which no step causes. Depends on `status.system_state_position` |
| `status.state_busy` | - | bears on | the Command 7 reply holds the system state at the place `status.system_state_position` names, recorded before any step acts (bench.py:523) and decoded there (:203-213); it shows this code only if the unit arrives busy, which no step causes. Depends on `status.system_state_position` |
| `status.state_done` | - | bears on | the Command 7 reply holds the system state at the place `status.system_state_position` names, recorded before any step acts (bench.py:523) and decoded there (:203-213); it shows this code only if the unit arrives done, which no step causes. Depends on `status.system_state_position` |
| `status.quicksetup_flag` | - | bears on | the Command 7 reply holds the system state at the place `status.system_state_position` names, recorded before any step acts (bench.py:523) and decoded there (:203-213); it shows this flag if the unit arrives with the flag set, or if step 6's press sets it, which is not known until the bench; if the two traces of step 6 read the same, they show nothing about the flag. Depends on `status.system_state_position`, and on the state codes, since the flag's amount is what is left after a state's code |
| `status.unretrieved_data_flag` | - | bears on | the Command 7 reply holds the system state at the place `status.system_state_position` names, recorded before any step acts (bench.py:523) and decoded there (:203-213); it shows this flag only if the unit arrives with the flag set, which no step causes. Depends on `status.system_state_position`, and on the state codes, since the flag's amount is what is left after a state's code |

## Placed under Step 2: Command 7 in the other framings

Step 1 sends `s-cr` only, so an answer to it shows that the `s` and the carriage
return are accepted, not that each is needed. These traces show which are. A
silent trace holds an `OUT` line and no `IN` line, and that is itself the
finding.

| Fact | Channels | Word | What the trace holds, and the code |
|---|---|---|---|
| `command.prefix` | - | settles | one trace for each framing run, each an `OUT` line in that framing (bench.py:150-158 builds it, :333 records it) and either the `IN` lines that answer it or none. `s-cr` against `cr`, and `s` against `bare`, differ by the prefix alone. The designed path is case B, which step 1's state line must allow, and runs all four framings. Outside it the fact stays open: case A stops at the first answer, so a framing never run is never compared, and a skipped case B leaves step 1's answer showing only that `s-cr` is accepted |
| `command.serial_terminator` | - | settles | as `command.prefix`: `s-cr` against `s`, and `cr` against `bare`, differ by the carriage return alone, with the same limits |

## Placed under Step 3: The guarded reset, then CH1

| Fact | Channels | Word | What the trace holds, and the code |
|---|---|---|---|
| `command.reset` | - | bears on | an `OUT` line for it (bench.py:415), then Command 7 reading idle; a unit already idle reads idle either way. Missing: a unit whose state a reset changes. Depends on `status.system_state_position` |
| `command.reset_reply` | - | settles | no `IN` line between that `OUT` and the next `OUT`: the script listens 300 ms and records anything that comes (bench.py:416, :340-347). Silence is shown only within that listen; a later reply would land after the next command |
| `command.channel_setup` | - | bears on | an `OUT` line (bench.py:424), then Command 7 with a zero error register (:426); the two further runs add the parameters in each order. Missing: any visible effect of the setup |
| `command.channel_setup_reply` | - | settles | no `IN` line after that `OUT` before the next `OUT`; bench.py:425, :340-347. Silence is shown only within that listen; a later reply would land after the next command |
| `command.request_channel_data` | - | bears on | each one `OUT` line and a reply of one value (bench.py:427, :376-382). What the value is, is Q4 |
| `command.separator` | - | bears on | commands with parameters are sent, and answered; no run changes the character, so only "accepted" is shown |
| `collection.sample_time_default` | - | bears on | the Command 7 reply after the reset holds the last run's sample time. Missing: a fact giving that value's place in the reply, which the facts file lacks, and that a reset leaves it at the default. Step 1's reply holds the same value before the reset, but cannot tell a default from one an earlier run set |
| `channel.ch1` | - | bears on | Commands 1 and 9 name channel 1 and draw a value, and the trace's note holds the voltage applied at the port labelled CH1 as the owner typed it (`--applied`, bench.py:571-572), and a meter's reading if one was given (:573-574). Missing: any measurement of that voltage by the unit's side. The note is the owner's record, not the LabPro's, and a typo in it is not caught |
| `channel.numbers_analog` | - | bears on | step 3's Command 1 sends `channel.ch1`, a number this row holds, in the channel's place as page 31 writes it, and the next Command 7's error register shows whether the unit takes it (bench.py:424, :426). Missing: the row's other numbers, which no step sends |
| `channel.operation_auto_id` | - | bears on | the operation is sent and the next status shows no error (bench.py:424-426); missing: any sign that the unit identified a sensor |
| `channel.operation_voltage_0_5` | - | bears on | the operation is sent in step 3's two further runs, once in each order of Command 1's parameters (`--operation voltage`, with and without `--order operation-first`; bench.py:421-424), and the next status's error register is read after each (:426). Missing: a reading of a unit that takes both orders, or neither, which leaves the order open; the unit may also refuse the operation on CH1 for another reason. It is BELIEVED that exactly one order draws an error. Depends on Q5 |
| `channel_data.mode_retest` | - | bears on | an `OUT` line for Command 9 in the retest mode, and one value (bench.py:427); step 4 and step 5 repeat it. Missing: a sensor changed between the two modes |
| `channel_data.mode_stored` | - | bears on | Command 9 in the stored mode (bench.py:429), one value; read back to back, the two differ only if the input changes between them |

## Placed under Step 4: The battery drain

No fact is placed here. Its repeated Command 9 lines show `channel_data.mode_retest`
again, with a time on each line.

## Placed under Step 5: The browser page

No fact is placed here. Its trace shows steps 1 and 3 again, through WebUSB
(`session.ts:235-277` and `:285-323`, `record.ts:61-71`). It has no descriptor lines, so it
shows no `usb.` descriptor fact.

## Placed under Step 6: The Quick Setup check

No fact is placed here. Its two traces bear on `status.system_state_position`,
`status.quicksetup_flag` and `status.state_idle`, which stay under Step 1, the
earliest step that bears on them. If a press sets the flag, the second trace
holds the state register changed by the flag's amount, and the first does not,
at one place (BELIEVED; page 45). That would show the flag and the place. If a
press changes nothing there, the traces show nothing about the flag, so the
step cannot settle it. Page 26 says the press also wipes the unit's stored data
and its setup, so other registers may change, such as the last run's
setup. Neither trace's bytes say which beep sounded, which is in the owner's
notes.

## Not reached

| Fact | Channels | Word | Why no trace touches it |
|---|---|---|---|
| `ports.analog` | - | not reached | the count of sockets, seen by eye; no trace records it |
| `ports.digital` | - | not reached | seen by eye; no step uses a digital port |
| `channel.numbers_all` | - | not reached | no step sends this row's number |
| `channel.numbers_sonic` | - | not reached | no step sends a number from this row; no step uses a sonic port |
| `channel.numbers_digital_in` | - | not reached | no step sends a number from this row; no step uses a digital port |
| `channel.numbers_digital_out` | - | not reached | no step sends a number from this row; no step uses a digital port |
| `adc.bits` | - | not reached | no step reads the converter's raw word; Command 9's value is text, and what it means is Q4 |
| `buffer.points` | - | not reached | no collection is run |
| `realtime.usb_max_rate` | - | not reached | no real-time collection is run (Q6) |
| `realtime.serial_max_rate` | `1` | not reached | the serial port; no step uses it |
| `realtime.serial_max_rate` | `2 - 4` | not reached | the serial port |
| `realtime.serial_max_rate` | `4 - 6` | not reached | the serial port |
| `non_realtime.max_rate` | `1` | not reached | non-real-time collection is not run |
| `non_realtime.max_rate` | `2` | not reached | non-real-time collection is not run |
| `non_realtime.max_rate` | `3 - 4` | not reached | non-real-time collection is not run |
| `non_realtime.max_rate` | `5` | not reached | non-real-time collection is not run |
| `non_realtime.max_rate` | `6` | not reached | non-real-time collection is not run |
| `power.supply` | - | not reached | heard and seen at power-up, not recorded; a limit no step tests |
| `power.jack` | - | not reached | a fit by eye; no trace |
| `sensor_supply.volts` | - | not reached | needs a meter on the sensor socket; no step uses one |
| `sensor_supply.max_current` | - | not reached | a limit no step comes near |
| `command.data_collection_setup` | - | not reached | no step sends Command 3 |
| `command.conversion_equation_setup` | - | not reached | no step sends Command 4 |
| `data.get_request` | - | not reached | no step collects data, so `data.get_request` is never sent |
| `data.binary_mode_command` | - | not reached | no step sends it (Q3) |
| `data.binary_packing_max` | - | not reached | binary mode is not run |
| `data.binary_sample_bits` | - | not reached | binary mode is not run |
| `data.byte_order` | - | not reached | binary mode is not run |
| `data.realtime_time_counter_bits` | - | not reached | no real-time collection is run |
| `data.checksum` | - | not reached | it concerns binary records, which are not collected |
| `status.state_self_test` | - | not reached | every Command 7 reply holds the system state, at the place `status.system_state_position` names; but the self-test runs at power-up, before the cable is connected, so a reply could show its code only by chance |
| `status.state_initializing` | - | not reached | every Command 7 reply holds the system state, at the place `status.system_state_position` names; but the steps wait for the beeps, so a reply could show its code only by chance at start-up |
| `collection.max_points` | - | not reached | no step sends Command 3 |
| `collection.realtime_points` | - | not reached | no step sends Command 3 |
| `collection.sample_time_min` | - | not reached | no step sends Command 3 |
| `collection.sample_time_max` | - | not reached | no step sends Command 3 |

## The seven questions

From [protocol/REFERENCE.md](../protocol/REFERENCE.md), "What Phase 0 has to settle".

| Question | Word | Step | What the traces hold, and what is missing |
|---|---|---|---|
| Q1 | settles | 1, 2 | step 1 sends `s-cr` only, and an answer shows it works, not that each part is needed. Step 2's case B runs the other three framings, only while step 1's state line passes the data check (the state is idle or done, and the unretrieved-data flag is clear), and its four traces show which parts are needed. Case A, after a silent step 1, stops at the first answer. A skipped case B leaves Q1 as step 1 does |
| Q2 | bears on | 1 | the bytes and how they sit in packets are settled (`IN` lines, bench.py:309). The unit's software ID rests on `status.software_id_position`, which is bears on |
| Q3 | not reached | - | no step sends the binary-mode command or collects data |
| Q4 | bears on | 3 | the value's text is in each `IN` line, and the voltage applied is in the trace's note as the owner typed it (bench.py:571-574), beside the meter's reading if there was one. That is the owner's record, not the LabPro's, and whether the value is in the sensor's units or a raw voltage needs a spread of known voltages |
| Q5 | bears on | 3 | with auto-ID, whose value in the facts file equals the channel's, the bytes are the same in either order. Step 3's two further runs send `channel.ch1` with `channel.operation_voltage_0_5` in each order (bench.py:421-424), so the bytes differ, and the error register is read after each (:426). It settles the question only if exactly one order draws an error, which is BELIEVED from page 31's list of channels; both or neither leave it open |
| Q6 | not reached | - | no step collects in real time. Step 4's Command 9 is one request for each reply, not the real-time path |
| Q7 | settles | 1, 3 | the bytes after the carriage return in the reply's last packet. If the carriage return ends a packet, step 1 does not read on; step 3's replies do (bench.py:381) |

## Suggestions, adopted

The map's four suggestions were put to the owner, who approved all four with
the plan's defaults. Each is now in [phase0.md](phase0.md), and the rows above
are placed with it. Suggestions 2 and 4 carry a guard that the first version of
this map lacked.

1. **Q5 and `channel.operation_voltage_0_5`: adopted.** Step 3 has two further
   runs at one known voltage, with `--operation voltage`, with and without
   `--order operation-first`. Q5 moves from not reached to bears on, and
   `channel.operation_voltage_0_5` from not reached to bears on, under Step 3.
   Neither settles unless exactly one order draws an error.
2. **Q1, `command.prefix`, `command.serial_terminator`: adopted, with a
   guard.** After step 1 is answered, each other framing is run once, **only
   while step 1's state line passes the data check (the state is idle or
   done, and the unretrieved-data flag is clear)**,
   since a power-cycle after a silent framing clears held data (page 26), and a
   unit that arrived armed or busy would lose its run. The three rows moved to
   Step 2, and Q1 to settles, on that path.
3. **Q4, `channel.ch1`: adopted.** Each CH1 trace's note holds the supply's
   setting (`--applied`) and a meter's reading (`--meter`), as numbers only. It
   is the owner's record, so `channel.ch1` and Q4 stay at bears on, with a
   shorter list of what is missing.
4. **`status.system_state_position`, `status.quicksetup_flag`,
   `status.state_idle`: adopted, as an optional last step 6, with a guard.**
   The press goes ahead only if step 6's first trace passes the data check (the
   state is idle or done, and the unretrieved-data flag is clear) and its reply
   shows no error, since page 26 says a press
   wipes the unit's stored data and its setup. The step ends with a power-cycle. The
   three facts stay at bears on, under Step 1: a press that does not set the
   flag shows nothing about it.

## The limits

- **No gate holds this map to the facts file.** A fact added or renamed later is
  missing from the map until someone updates it. The scratch script that checked
  it is not committed.
- **The map is read from code, not measured.** A row that says "settles" says
  what the code would write, if the unit answers as the manual says.
- **A trace holds bulk transfers and a few header lines.** The owner's notes,
  the beeps and the lights are not in it.

Its licence is the one the folder table in [README.md](../README.md) gives it.
