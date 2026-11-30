"""Tests of the bench script's own collection, --stored and --realtime, against the fake backend.

    python -I -B tools/bench/test_collect.py

tools/check.py runs this as part of its bench check. Each test works in a scratch folder holding a copy of
the facts file. The runs are replays of protocol/fixtures/stored-run.trace and realtime-run.trace, or of
variants made from them here. Three things make the tests honest:

  - The fake's clock is the test's own, and the sleep too, so that no test depends on the host's speed or
    on the step of its clock, and a stored run's wait does not sleep for POINTS x S.
  - A Mismatch is an AssertionError, and the exit path catches everything, so a test of what the script
    sent also counts the writes it attempted (fake.sent), and checks that nothing of the replay is left.
  - A control that removes a bound must fail its test quickly: the fake's endless stream has a ceiling of
    its own, and a test checks it was never passed.
"""
import contextlib
import io
import shutil
import signal
import sys
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))
import labpro_bench as bench  # noqa: E402
import labpro_facts  # noqa: E402
import traces  # noqa: E402
import usb.core  # noqa: E402
import usb.util  # noqa: E402
from fake_backend import FakeLabPro  # noqa: E402

REPO = HERE.parent.parent
STORED = "protocol/fixtures/stored-run.trace"
REALTIME = "protocol/fixtures/realtime-run.trace"
SIGNAL_NAMES = [name for name in ("SIGINT", "SIGTERM", "SIGHUP") if hasattr(signal, name)]  # the host's own


class TestClock:
    """The clock a run reads and waits by in these tests: it moves only when the fake or a sleep moves it."""

    def __init__(self):
        self.t, self.sleeps = 1000.0, []

    def now(self):
        return self.t

    def advance(self, seconds):
        self.t += seconds

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.t += seconds


class Logging(io.StringIO):
    """A stdout that notes how many writes the fake had been sent when each line was printed."""

    def __init__(self, fake=None, break_after=None, marker=" CH1 "):
        super().__init__()
        self.fake, self.lines, self.break_after, self.marker, self.seen = fake, [], break_after, marker, 0
        self.broken = False

    def write(self, text):
        if self.broken:
            raise BrokenPipeError("the pipe is closed")
        if self.break_after is not None and self.marker in text:
            self.seen += 1
            if self.seen >= self.break_after:
                self.broken = True
                raise BrokenPipeError("the pipe is closed")
        if text.strip():
            self.lines.append((len(self.fake.sent) if self.fake else 0, text.strip()))
        return super().write(text)


class Collect(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix="probetab-collect-")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        for folder in ("protocol/fixtures", "protocol/traces"):
            (self.root / folder).mkdir(parents=True)
        shutil.copyfile(REPO / labpro_facts.FACTS, self.root / labpro_facts.FACTS)
        self.facts = bench.Facts(self.root)
        self.out = self.root / "run.trace"
        self.clock = TestClock()
        for name, value in (("CLOCK", self.clock), ("RETRY_SECONDS", 0)):
            self.addCleanup(setattr, bench, name, getattr(bench, name))
            setattr(bench, name, value)

    # -- the fixtures and their variants ----------------------------------------------------------
    def transfers(self, name):
        return list(traces.parse((REPO / name).read_bytes().decode("utf-8")).transfers)

    def fake(self, transfers, **changes):
        changes.setdefault("clock", self.clock)
        return FakeLabPro(traces.Trace("fixture", {}, list(transfers)), self.facts, "a test's transfers", **changes)

    def run_bench(self, fake, *arguments, stdout=None):
        printed = stdout if stdout is not None else io.StringIO()
        status = bench.main(["--out", str(self.out), *arguments], backend=fake, stdout=printed, root=self.root)
        return status, printed.getvalue()

    def written(self):
        return traces.parse(self.out.read_bytes().decode("utf-8"))

    def command(self, number, *parameters):
        return bench.command(self.facts, number, "s-cr", parameters)

    def abort(self):
        return self.command(self.facts["command.system_setup"], self.facts["system_setup.abort_sampling"])

    def packets(self, text):
        """The text, ended as a reply is, in packets padded with zeros."""
        size = self.facts["usb.packet_size"]
        data = text.encode("ascii") + b"\r\n"
        data += bytes(-len(data) % size)
        return [("IN", 0, data[i:i + size]) for i in range(0, len(data), size)]

    def sample(self, value="+1.54090E+00", delta="+5.00000E-01"):
        return self.packets("{  " + value + ", " + delta + " }")[0]

    def status(self, state=None, error=None, point=None):
        """Command 7's reply as the realtime fixture holds it, with its state or error register changed."""
        parts = self.realtime_parts()
        text = b"".join(data for _, _, data in parts["status"]).split(b"\r")[0].decode("ascii")
        values = [value.strip() for value in text[1:-1].split(",")]
        if state is not None:
            values[self.facts["status.system_state_position"] - 1] = f"{state:+.5E}"
        if error is not None:
            values[self.facts["status.error_position"] - 1] = f"{error:+.5E}"
        return self.packets("{  " + ", ".join(values) + " }")

    def realtime_parts(self):
        """The realtime fixture cut at its joints: what comes before Command 3, Command 3, Command 7 and its
        reply, the samples, and the exit path from the abort on."""
        flat = self.transfers(REALTIME)
        three = next(i for i, t in enumerate(flat) if t[0] == "OUT" and t[2].startswith(b"s{3"))
        abort = next(i for i, t in enumerate(flat) if t[0] == "OUT" and t[2] == self.abort())
        return {"guard": flat[:three], "command_3": flat[three], "command_7": flat[three + 1],
                "status": flat[three + 2:three + 6], "samples": flat[three + 6:abort], "tail": flat[abort:]}

    def realtime(self, samples=None, before=(), tail=None, status=None, sample_time="0.5"):
        """The realtime fixture's transfers, with the samples (default its ten), any extra transfers before
        Command 3's status reply, and the exit path (default its own) changed."""
        parts = self.realtime_parts()
        three = ("OUT", 0, self.command(self.facts["command.data_collection_setup"], sample_time,
                                         self.facts["collection.realtime_points"], self.facts["collection.trigger_immediate"]))
        return (parts["guard"] + [three, parts["command_7"]] + list(before)
                + list(status if status is not None else parts["status"])
                + list(parts["samples"] if samples is None else samples)
                + list(parts["tail"] if tail is None else tail))

    def tail_with(self, state_after_abort=None, after_reset=None):
        """The exit path of a real-time run as transfers: the abort, Command 7, Command 0, Command 7."""
        seven = self.realtime_parts()["command_7"]
        done = self.status(state_after_abort) if state_after_abort is not None else self.realtime_parts()["tail"][2:6]
        idle = self.status(after_reset) if after_reset is not None else self.realtime_parts()["tail"][-4:]
        reset = self.command(self.facts["command.reset"])
        return [("OUT", 0, self.abort()), seven, *done, ("OUT", 0, reset), seven, *idle]

    def stored_variant(self, g_reply=None):
        """The stored fixture, with the reply to g replaced by the packets given, if any."""
        flat = self.transfers(STORED)
        at = next(i for i, t in enumerate(flat) if t[0] == "OUT" and t[2] == b"g\r")
        end = next(i for i, t in enumerate(flat) if i > at and t[0] == "OUT")
        return flat[:at + 1] + (flat[at + 1:end] if g_reply is None else list(g_reply)) + flat[end:]

    def sample_seen(self, data):
        return data.count(b",") == 1

    def realtime_fake(self, transfers, **changes):
        changes.setdefault("read_seconds", lambda data: 0.45 if self.sample_seen(data) else 0)
        return self.fake(transfers, **changes)

    def handlers(self):
        return {name: signal.getsignal(getattr(signal, name)) for name in SIGNAL_NAMES}

    STORED_ARGS = ("--stored", "11", "--sample-time", "0.1")
    REALTIME_ARGS = ("--realtime", "--sample-time", "0.5", "--for", "5")

    def commands_sent(self, fake):
        return [data.decode("ascii") for data in fake.sent]


class AgainstTheFixtures(Collect):
    def test_a_stored_run_replays_its_fixture(self):
        fixture = self.transfers(STORED)
        fake = self.fake(fixture)
        status, printed = self.run_bench(fake, *self.STORED_ARGS)
        self.assertEqual(status, 0, printed)
        self.assertEqual(fake.remaining(), [], "the script left part of the fixture unread")
        self.assertEqual([(d, data) for d, _, data in self.written().transfers], [(d, data) for d, _, data in fixture])
        self.assertEqual(len(fake.sent), sum(1 for t in fixture if t[0] == "OUT"), "the script attempted other writes")
        self.assertIn("the data request returned 11 values, +1.54090E+00 to +1.54090E+00", printed)
        self.assertEqual(self.clock.sleeps, [11 * 0.1 + bench.STORED_MARGIN],
                         "the stored wait is POINTS x S and the margin, from Command 3")

    def test_a_real_time_run_replays_its_fixture(self):
        fixture = self.transfers(REALTIME)
        fake = self.realtime_fake(fixture)
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(status, 0, printed)
        self.assertEqual(fake.remaining(), [], "the script left part of the fixture unread")
        self.assertEqual([(d, data) for d, _, data in self.written().transfers], [(d, data) for d, _, data in fixture])
        self.assertEqual(len(fake.sent), sum(1 for t in fixture if t[0] == "OUT"))
        self.assertIn("10 samples came in 5 s since Command 3", printed)
        self.assertIn("      1      0.450 s  CH1 +1.54090E+00  time since the one before +0.00000E+00", printed)

    def test_the_trace_note_names_the_mode_and_its_parameters_as_typed(self):
        status, _ = self.run_bench(self.fake(self.transfers(STORED)), "--stored", "11", "--sample-time", "0.1",
                                   "--applied", "1.5", "--meter", "1.49")
        self.assertEqual(status, 0)
        note = self.written().header["note"]
        self.assertEqual(note, "Command 7 framed as s-cr; applied 1.5 V; meter 1.49 V; "
                               "stored run: --stored 11 --sample-time 0.1")
        self.out = self.root / "rt.trace"
        self.run_bench(self.realtime_fake(self.transfers(REALTIME)), *self.REALTIME_ARGS)
        self.assertEqual(self.written().header["note"],
                         "Command 7 framed as s-cr; real-time run: --realtime --sample-time 0.5 --for 5")

    def test_the_sample_time_is_sent_as_typed(self):
        fixture = self.transfers(STORED)
        typed = self.command(self.facts["command.data_collection_setup"], "0.10", 11, 0)
        self.assertNotEqual(typed, self.command(self.facts["command.data_collection_setup"], 0.10, 11, 0))
        index = next(i for i, t in enumerate(fixture) if t[2].startswith(b"s{3"))
        fixture[index] = ("OUT", 0, typed)
        fake = self.fake(fixture)
        status, printed = self.run_bench(fake, "--stored", "11", "--sample-time", "0.10")
        self.assertEqual(status, 0, printed)
        self.assertIn(b"s{3,0.10,11,0}\r", fake.sent)
        self.assertEqual(self.written().header["note"].split("; ")[-1], "stored run: --stored 11 --sample-time 0.10")

    def test_the_voltage_operation_and_the_order_are_sent_by_the_shared_setup(self):
        fixture = self.transfers(STORED)
        f = self.facts
        sent = self.command(f["command.channel_setup"], f["channel.operation_voltage_0_5"], f["channel.ch1"])
        index = next(i for i, t in enumerate(fixture) if t[2].startswith(b"s{1"))
        fixture[index] = ("OUT", 0, sent)
        status, printed = self.run_bench(self.fake(fixture), *self.STORED_ARGS, "--operation", "voltage",
                                         "--order", "operation-first")
        self.assertEqual(status, 0, printed)

    def test_a_nonzero_error_after_command_3_is_recorded_and_the_run_goes_on(self):
        fixture = self.transfers(STORED)
        first = next(i for i, t in enumerate(fixture) if t[2].startswith(b"s{3")) + 2
        fixture[first:first + 4] = self.status(error=33)
        fake = self.fake(fixture)
        status, printed = self.run_bench(fake, *self.STORED_ARGS)
        self.assertEqual(status, 1)
        self.assertIn("the error register is +3.30000E+01 after Command 3", printed)
        self.assertEqual(fake.remaining(), [])
        self.assertIn("the data request returned 11 values", printed)

    def test_samples_before_command_7s_reply_are_kept_as_samples(self):
        early = [self.sample("+1.50000E+00", "+0.00000E+00"), self.sample("+1.51000E+00")]
        fake = self.realtime_fake(self.realtime(before=early))
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(status, 0, printed)
        self.assertEqual(fake.remaining(), [])
        self.assertIn("12 samples came", printed)
        self.assertIn("CH1 +1.50000E+00", printed)
        self.assertLess(printed.index("CH1 +1.50000E+00"), printed.index("after Command 3: error register"))

    def test_a_sample_between_a_replys_packets_is_refused_by_name_and_the_run_is_ended(self):
        status = self.status()
        between = [status[0], status[1], self.sample(), status[2], status[3]]
        fake = self.realtime_fake(self.realtime(before=(), status=between, samples=[], tail=self.tail_with()))
        code, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(code, 1)
        self.assertIn("a record that is no sample", printed)
        self.assertNotIn("CH1 +1.54090E+00", printed.split("a record that is no sample")[0])
        self.assertIn(self.abort(), fake.sent)


class OnArrival(Collect):
    """Before Command 3 is attempted, only read_ch1's guard holds: a unit found armed or busy is never touched."""

    def first_status(self, fixture, state, flag):
        total = state + (self.facts["status.unretrieved_data_flag"] if flag else 0)
        reply = self.status(total)
        return [fixture[0]] + reply

    def test_a_unit_found_armed_or_busy_is_sent_nothing_after_the_command_7_that_found_it(self):
        for mode, arguments, name in (("stored", self.STORED_ARGS, STORED), ("realtime", self.REALTIME_ARGS, REALTIME)):
            for state in ("status.state_armed", "status.state_busy"):
                for flag in (False, True):
                    for discard in (False, True):
                        with self.subTest(mode=mode, state=state, flag=flag, discard=discard):
                            self.out = self.root / f"{mode}-{state}-{flag}-{discard}.trace"
                            fixture = self.transfers(name)
                            fake = self.fake(self.first_status(fixture, self.facts[state], flag))
                            status, printed = self.run_bench(fake, *arguments, *(["--discard"] if discard else []))
                            self.assertEqual(status, 1, printed)
                            self.assertEqual(fake.sent, [fixture[0][2]], "something was sent after the Command 7 that found it")
                            self.assertEqual(sum(1 for d, _, _ in self.written().transfers if d == "OUT"), 1)
                            self.assertNotIn("the run is the script's own", printed)

    def test_data_not_yet_retrieved_is_kept_without_discard(self):
        for state in ("status.state_idle", "status.state_done"):
            with self.subTest(state=state):
                self.out = self.root / f"{state}.trace"
                fixture = self.transfers(STORED)
                fake = self.fake(self.first_status(fixture, self.facts[state], True))
                status, printed = self.run_bench(fake, *self.STORED_ARGS)
                self.assertEqual(status, 1)
                self.assertEqual(len(fake.sent), 1)
                self.assertIn("holds data not yet retrieved", printed)

    def test_discard_resets_a_unit_holding_data_and_the_run_goes_on(self):
        fixture = self.transfers(STORED)
        fake = self.fake(self.first_status(fixture, self.facts["status.state_idle"], True) + fixture[5:])
        status, printed = self.run_bench(fake, *self.STORED_ARGS, "--discard")
        self.assertEqual(status, 0, printed)
        self.assertIn("which --discard loses", printed)

    def test_a_refusal_in_the_shared_setup_is_not_the_scripts_own_run(self):
        """A Command 1 that leaves an error stops the run before Command 3, with no abort."""
        fixture = self.transfers(STORED)
        index = next(i for i, t in enumerate(fixture) if t[2].startswith(b"s{1")) + 1
        fixture[index + 1:index + 5] = self.status(error=12)
        fake = self.fake(fixture[:index + 5])
        status, printed = self.run_bench(fake, *self.STORED_ARGS)
        self.assertEqual(status, 1)
        self.assertIn("the error register is +1.20000E+01 after Command 1", printed)
        self.assertNotIn(self.abort(), fake.sent)
        self.assertFalse(any(data.startswith(b"s{3") for data in fake.sent))


class ExitPath(Collect):
    """From Command 3 on, the run is the script's own, and every exit takes one path: the abort, the drain,
    Command 7, Command 0 if the unit is not idle, Command 7 again."""

    def cut_realtime(self, samples=3, **changes):
        """A real-time fake whose stream ends after that many samples, where the exit path begins."""
        parts = self.realtime_parts()
        tail = self.tail_with()
        fake = self.realtime_fake(self.realtime(samples=parts["samples"][:samples], tail=tail), **changes)
        return fake, len(tail)

    def assert_path_taken(self, fake, printed=""):
        sent = self.commands_sent(fake)
        self.assertEqual(sent[-4:], ["s{6,2}\r", "s{7}\r", "s{0}\r", "s{7}\r"], printed)
        self.assertEqual(fake.remaining(), [], printed)
        outs = [data for d, _, data in self.written().transfers if d == "OUT"]
        self.assertEqual(outs[-4:], [self.abort(), b"s{7}\r", b"s{0}\r", b"s{7}\r"])

    def test_the_normal_end_aborts_drains_and_resets(self):
        fake = self.realtime_fake(self.transfers(REALTIME))
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(status, 0, printed)
        self.assert_path_taken(fake, printed)

    def test_a_refusal_after_command_3_takes_the_path(self):
        parts = self.realtime_parts()
        bad = ("IN", 0, self.packets("{  +1.5E+00 }")[0][2])
        transfers = self.realtime(samples=parts["samples"][:2] + [bad], tail=self.tail_with())
        fake = self.realtime_fake(transfers)
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(status, 1)
        self.assertIn("a record that is no sample", printed)
        self.assert_path_taken(fake, printed)

    def test_a_stored_refusal_after_command_3_takes_the_path(self):
        wrong = self.packets("{  " + ", ".join(["+1.54090E+00"] * 10) + " }")
        fake = self.fake(self.stored_variant(g_reply=wrong))
        status, printed = self.run_bench(fake, *self.STORED_ARGS)
        self.assertEqual(status, 1)
        self.assertIn("holds 10 values, not the run's 11", printed)
        self.assertEqual(self.commands_sent(fake)[-4:], ["s{6,2}\r", "s{7}\r", "s{0}\r", "s{7}\r"])
        self.assertEqual(fake.remaining(), [])

    def test_a_signal_the_host_has_takes_the_path(self):
        self.assertIn("SIGINT", SIGNAL_NAMES)
        self.assertIn("SIGTERM", SIGNAL_NAMES)
        for name in SIGNAL_NAMES:
            with self.subTest(signal=name):
                self.out = self.root / f"{name}.trace"
                fake, tail = self.cut_realtime()
                fired = []

                def on_read(count, fake=fake, tail=tail, name=name, fired=fired):
                    if len(fake.transfers) == tail and not fired:
                        fired.append(count)
                        signal.raise_signal(getattr(signal, name))
                fake.on_read = on_read
                status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
                self.assertTrue(fired, "the signal was never sent")
                self.assertEqual(status, 1)
                self.assertIn("(Ctrl-C)" if name == "SIGINT" else f"stopped by {name}", printed)
                self.assert_path_taken(fake, printed)

    def test_ctrl_c_as_the_fake_raises_it_takes_the_path(self):
        fake, tail = self.cut_realtime()

        def on_read(count):
            if len(fake.transfers) == tail and not fake.overran:
                fake.on_read = None
                raise KeyboardInterrupt
        fake.on_read = on_read
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(status, 1)
        self.assertIn("stopped by the operator (Ctrl-C)", printed)
        self.assert_path_taken(fake, printed)

    def test_a_second_signal_inside_the_path_does_not_cut_it_short(self):
        """After a first signal, and after a normal end with none before it, signals sent inside the path change nothing."""
        for first in (True, False):
            for names in (list(SIGNAL_NAMES), ["SIGTERM"], ["SIGINT"]):
                with self.subTest(first=first, second=names):
                    self.out = self.root / (("first-" if first else "none-") + "-".join(names) + ".trace")
                    fake, tail = self.cut_realtime()
                    state = {"first": False, "second": 0}

                    def on_read(count, fake=fake, tail=tail, names=names, state=state, first=first):
                        if len(fake.transfers) == tail and not state["first"]:
                            state["first"] = True
                            if first:
                                signal.raise_signal(signal.SIGTERM)
                        elif state["first"] and fake.sent and fake.sent[-1] == self.abort():
                            state["second"] += 1
                            for name in names:
                                signal.raise_signal(getattr(signal, name))
                    fake.on_read = on_read
                    status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
                    self.assertGreaterEqual(state["second"], 1, "no signal was sent inside the path")
                    self.assertEqual(status, 1 if first else 0, printed)
                    self.assertNotIn("exit path:", printed)
                    self.assert_path_taken(fake, printed)

    def test_an_error_the_script_does_not_name_takes_the_path_and_keeps_the_trace(self):
        fake, tail = self.cut_realtime()
        planted = RuntimeError("planted error")

        def on_read(count):
            if len(fake.transfers) == tail:
                fake.on_read = None
                raise planted
        fake.on_read = on_read
        with self.assertRaises(RuntimeError) as raised:
            self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertIs(raised.exception, planted)
        self.assert_path_taken(fake)

    def test_a_broken_pipe_on_printing_takes_the_path_and_the_abort_goes_before_any_print(self):
        fake, tail = self.cut_realtime(samples=3)
        out = Logging(fake, break_after=3)
        status, _ = self.run_bench(fake, *self.REALTIME_ARGS, stdout=out)
        self.assertTrue(out.broken, "the pipe never broke")
        self.assertEqual(status, 1)
        self.assert_path_taken(fake)
        self.assertEqual(self.commands_sent(fake)[-4:][0], "s{6,2}\r")

    def test_the_abort_is_sent_before_anything_is_printed_by_the_path(self):
        fake = self.realtime_fake(self.transfers(REALTIME))
        out = Logging(fake)
        status, _ = self.run_bench(fake, *self.REALTIME_ARGS, stdout=out)
        self.assertEqual(status, 0)
        index = next(i for i, (_, text) in enumerate(out.lines) if text.startswith("sent the abort"))
        self.assertTrue(out.lines[index - 1][1].startswith("the run is over"),
                        f"something was printed between the run's last line and the abort: {out.lines[index - 1][1]!r}")
        self.assertEqual(out.lines[index][0], out.lines[index - 1][0] + 1,
                         "the abort did not go between the run's last line and the first line of the path")
        self.assertEqual(fake.sent[out.lines[index][0] - 1], self.abort())

    def test_a_command_3_whose_write_failed_is_the_scripts_own_run(self):
        parts = self.realtime_parts()
        transfers = parts["guard"] + self.tail_with()
        fake = self.realtime_fake(transfers, fail_writes=(6,))
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(status, 1)
        self.assertIn("the LabPro did not take Command 3", printed)
        self.assertTrue(fake.sent[5].startswith(b"s{3"), "the sixth write is not Command 3")
        self.assertEqual(self.commands_sent(fake)[6:], ["s{6,2}\r", "s{7}\r", "s{0}\r", "s{7}\r"])
        self.assertEqual(fake.remaining(), [])
        self.assertNotIn(b"s{3", b"".join(data for d, _, data in self.written().transfers if d == "OUT"))

    def test_a_command_3_taken_in_part_is_the_scripts_own_run(self):
        parts = self.realtime_parts()
        transfers = parts["guard"] + [parts["command_3"]] + self.tail_with()
        fake = self.realtime_fake(transfers, take_at={6: 5})
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(status, 1)
        self.assertIn("Command 3 was taken in part", printed)
        self.assertEqual(self.commands_sent(fake)[6:], ["s{6,2}\r", "s{7}\r", "s{0}\r", "s{7}\r"])
        self.assertEqual(fake.remaining(), [])

    def test_a_failed_abort_is_recorded_and_the_path_goes_on(self):
        parts = self.realtime_parts()
        transfers = parts["guard"] + [parts["command_3"], parts["command_7"]] + parts["status"] + parts["samples"][:2]
        transfers += self.tail_with()[1:]
        fake = self.realtime_fake(transfers, fail_writes=(8,))
        status, printed = self.run_bench(fake, "--realtime", "--sample-time", "0.5", "--for", "1")
        self.assertEqual(status, 1)
        self.assertIn("THE ABORT FAILED", printed)
        self.assertIn("the abort was not sent", printed)
        self.assertEqual(self.commands_sent(fake)[7:], ["s{6,2}\r", "s{7}\r", "s{0}\r", "s{7}\r"][:4])
        self.assertEqual(fake.remaining(), [])

    def test_an_idle_unit_after_the_abort_is_not_reset(self):
        idle = self.status(self.facts["status.state_idle"])
        parts = self.realtime_parts()
        seven = parts["command_7"]
        tail = [("OUT", 0, self.abort()), seven, *idle]
        fake = self.realtime_fake(self.realtime(tail=tail))
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(status, 0, printed)
        self.assertEqual(self.commands_sent(fake)[-2:], ["s{6,2}\r", "s{7}\r"])
        self.assertNotIn("s{0}\r", self.commands_sent(fake)[6:])

    def test_idle_with_data_unretrieved_and_armed_after_the_abort_are_reset(self):
        for state in (self.facts["status.state_idle"] + self.facts["status.unretrieved_data_flag"],
                      self.facts["status.state_armed"], self.facts["status.state_busy"]):
            with self.subTest(state=state):
                self.out = self.root / f"{state}.trace"
                fake = self.realtime_fake(self.realtime(tail=self.tail_with(state_after_abort=state)))
                status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
                self.assertEqual(status, 0, printed)
                self.assert_path_taken(fake, printed)

    def test_a_command_7_with_no_reply_after_the_abort_counts_as_not_idle(self):
        seven = self.realtime_parts()["command_7"]
        reset = self.command(self.facts["command.reset"])
        idle = self.realtime_parts()["tail"][-4:]
        tail = [("OUT", 0, self.abort()), seven, ("OUT", 0, reset), seven, *idle]
        fake = self.realtime_fake(self.realtime(tail=tail))
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(status, 0, printed)
        self.assertIn("could not be read", printed)
        self.assertEqual(self.commands_sent(fake)[-4:], ["s{6,2}\r", "s{7}\r", "s{0}\r", "s{7}\r"])
        self.assertEqual(fake.remaining(), [])

    def test_a_unit_still_initializing_after_the_reset_is_read_again(self):
        init = self.status(self.facts["status.state_initializing"])
        seven = self.realtime_parts()["command_7"]
        tail = self.tail_with()
        tail = tail[:-5] + [tail[-5], seven, *init, seven, *self.realtime_parts()["tail"][-4:]]
        fake = self.realtime_fake(self.realtime(tail=tail))
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(status, 0, printed)
        self.assertEqual(self.commands_sent(fake)[-3:], ["s{7}\r", "s{7}\r", "s{7}\r"][:3])
        self.assertEqual(fake.remaining(), [])

    def test_a_unit_still_not_idle_is_named_as_the_owners_to_recover(self):
        seven = self.realtime_parts()["command_7"]
        armed = self.status(self.facts["status.state_armed"])
        tail = self.tail_with()
        tail = tail[:-4] + [seven, *armed]
        fake = self.realtime_fake(self.realtime(tail=tail))
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(status, 1)
        self.assertIn("THE UNIT IS NOT IDLE", printed)
        self.assertIn("hold Start/Stop for 5 seconds (page 79", printed)
        self.assertIn("exit path: the unit was not idle", printed)
        self.assertEqual(fake.remaining(), [])


class DrainAndBounds(Collect):
    def flooded(self, **changes):
        """A real-time run cut after 3 samples, then the abort, then an endless stream of samples until the
        script writes Command 7, then the rest of the exit path."""
        parts = self.realtime_parts()
        tail = self.tail_with()
        fake = self.realtime_fake(self.realtime(samples=parts["samples"][:3], tail=tail), flood=self.sample()[2],
                                  flood_after_write=8, flood_ceiling=300, **changes)
        return fake

    def test_the_drain_ends_by_its_packet_bound_against_a_stream_that_never_goes_quiet(self):
        fake = self.flooded(read_seconds=lambda data: 0.01 if data == self.sample()[2] else 0.45 if self.sample_seen(data) else 0)
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertFalse(fake.overran, "the drain read past the fake's ceiling: its packet bound is gone")
        self.assertEqual(fake.flooded, bench.DRAIN_PACKETS)
        self.assertEqual(status, 1)
        self.assertIn(f"the drain ended by packets: {bench.DRAIN_PACKETS} records", printed)
        self.assertIn(f"exit path: the drain ended at its bound of {bench.DRAIN_PACKETS} packets", printed)
        self.assertEqual(self.commands_sent(fake)[-3:], ["s{7}\r", "s{0}\r", "s{7}\r"])
        self.assertEqual(fake.remaining(), [])

    def test_the_drain_ends_by_its_time_bound_against_a_stream_that_never_goes_quiet(self):
        for name, value in (("DRAIN_PACKETS", 1000),):
            self.addCleanup(setattr, bench, name, getattr(bench, name))
            setattr(bench, name, value)
        fake = self.flooded(read_seconds=lambda data: 0.5 if data == self.sample()[2] else 0.45 if self.sample_seen(data) else 0)
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertFalse(fake.overran)
        self.assertEqual(fake.flooded, int(bench.DRAIN_SECONDS / 0.5))
        self.assertEqual(status, 1)
        self.assertIn(f"the drain ended at its bound of {bench.DRAIN_SECONDS} s", printed)
        self.assertEqual(fake.remaining(), [])

    def test_the_drain_ends_when_the_unit_falls_quiet(self):
        fake, _ = ExitPath.cut_realtime(self)
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(status, 0, printed)
        self.assertIn("the drain ended by quiet: 0 records", printed)

    def test_the_drain_records_and_prints_what_comes(self):
        after = [self.sample("+1.60000E+00")] * 2
        tail = self.tail_with()
        tail = tail[:1] + after + tail[1:]
        fake = self.realtime_fake(self.realtime(tail=tail))
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(status, 0, printed)
        self.assertIn("the drain ended by quiet: 2 records", printed)
        self.assertEqual(sum(1 for t in self.written().transfers if t[2] == self.sample("+1.60000E+00")[2]), 2)

    def test_every_read_after_command_3_waits_at_least_one_millisecond_and_no_longer_than_the_timeout(self):
        fake = self.realtime_fake(self.transfers(REALTIME), read_seconds=lambda data: 0.45 if self.sample_seen(data) else 0)
        status, printed = self.run_bench(fake, *self.REALTIME_ARGS, "--timeout-ms", "300")
        self.assertEqual(status, 0, printed)
        reads = [t for d, t in fake.timeouts if d == "IN"]
        self.assertTrue(reads and min(reads) >= 1 and max(reads) <= 2000)
        self.assertEqual(fake.remaining(), [])

    def test_a_wait_that_rounds_down_to_nothing_is_one_millisecond_never_zero(self):
        self.assertEqual(bench.wait_ms(0.0004, 2000), 1)
        self.assertEqual(bench.wait_ms(0, 2000), 1)
        self.assertEqual(bench.wait_ms(0.0019, 2000), 1)
        self.assertEqual(bench.wait_ms(0.5, 2000), 500)
        self.assertEqual(bench.wait_ms(30, 2000), 2000)
        self.assertEqual(bench.wait_ms(30, 5), 5)
        fake = self.fake([], read_seconds=0)
        session = self.open_session(fake)
        stream = bench.Stream(session)
        self.assertEqual(stream.read(0.0004, 5), "time")
        self.assertEqual([t for d, t in fake.timeouts if d == "IN"][-1], 1)
        self.assertNotIn(("IN", 0), fake.timeouts)

    def open_session(self, fake, timeout_ms=2000):
        device = bench.find_labpro(self.facts, fake)
        interface, inward, outward, _ = bench.bulk_pair(device, self.facts)
        usb.util.claim_interface(device, interface)
        self.session_findings, self.session_records = [], []
        return bench.Session(device, inward, outward, self.facts, "s-cr", timeout_ms,
                             lambda d, data: self.session_records.append((d, bytes(data))), self.session_findings,
                             lambda line: None)

    def test_the_real_time_packet_bound_is_twice_what_s_allows_and_never_past_the_ceiling(self):
        self.assertEqual(bench.realtime_bound(10, "0.5"), (2 * 20 + bench.REALTIME_SLACK_PACKETS, False))
        self.assertEqual(bench.realtime_bound(10, "0.002"), (2 * 5000 + bench.REALTIME_SLACK_PACKETS, False))
        self.assertEqual(bench.realtime_bound(600, "0.002"), (bench.REALTIME_PACKET_CEILING, True))
        self.assertEqual(bench.realtime_bound(10, "0.00002"), (bench.REALTIME_PACKET_CEILING, True))
        self.assertEqual(bench.realtime_bound(1, "16000"), (2 + bench.REALTIME_SLACK_PACKETS, False))

    def test_a_real_time_run_that_reads_past_its_packet_bound_is_refused_and_the_path_taken(self):
        tail = self.tail_with()
        fake = self.realtime_fake(self.realtime(samples=[], tail=tail, sample_time="1"), flood=self.sample()[2],
                                  flood_after_write=7, flood_ceiling=500)
        status, printed = self.run_bench(fake, "--realtime", "--sample-time", "1", "--for", "100")
        bound = 2 * 100 + bench.REALTIME_SLACK_PACKETS
        self.assertFalse(fake.overran)
        self.assertEqual(status, 1)
        self.assertIn(f"{bound} packets, twice what a sample time of 1 s allows in 100 s", printed)
        self.assertEqual(fake.flooded + 4, bound, "the run read more or fewer packets than its bound")
        self.assertEqual(self.commands_sent(fake)[-4:], ["s{6,2}\r", "s{7}\r", "s{0}\r", "s{7}\r"])

    def test_a_real_time_run_at_a_small_sample_time_stops_at_the_ceiling_and_names_it(self):
        self.addCleanup(setattr, bench, "REALTIME_PACKET_CEILING", bench.REALTIME_PACKET_CEILING)
        bench.REALTIME_PACKET_CEILING = 50
        fake = self.realtime_fake(self.realtime(samples=[], tail=self.tail_with(), sample_time="0.0002"),
                                  flood=self.sample()[2], flood_after_write=7, flood_ceiling=500)
        status, printed = self.run_bench(fake, "--realtime", "--sample-time", "0.0002", "--for", "100")
        self.assertFalse(fake.overran)
        self.assertEqual(status, 1)
        self.assertIn("the ceiling of 50 packets (REALTIME_PACKET_CEILING)", printed)
        self.assertEqual(fake.flooded + 4, 50)
        self.assertEqual(self.commands_sent(fake)[-4:], ["s{6,2}\r", "s{7}\r", "s{0}\r", "s{7}\r"])

    def test_a_stored_reply_that_never_begins_is_refused_and_the_run_aborted(self):
        fake = self.fake(self.stored_variant(g_reply=[]))
        status, printed = self.run_bench(fake, *self.STORED_ARGS)
        self.assertEqual(status, 1)
        self.assertIn("no reply to the data request began within 2000 ms", printed)
        self.assertIn("no recording shows a run longer than 1.1 s", printed)
        self.assertEqual(self.commands_sent(fake)[-4:], ["s{6,2}\r", "s{7}\r", "s{0}\r", "s{7}\r"])
        self.assertEqual(fake.remaining(), [])

    def test_a_stored_reply_that_stops_without_its_end_is_refused(self):
        fake = self.fake(self.stored_variant(g_reply=[("IN", 0, b"{  +1.54090E+00, +1.54090E+00," + bytes(34))]))
        status, printed = self.run_bench(fake, *self.STORED_ARGS)
        self.assertEqual(status, 1)
        self.assertIn("the reply to the data request stopped after", printed)

    def test_a_stored_reply_past_its_packet_bound_is_refused(self):
        bound = bench.reply_packets(11, self.facts)
        self.assertEqual(bound, 3 + bench.REPLY_SLACK_PACKETS)
        endless = [("IN", 0, b"{  +1.54090E+00, +1.54090E+00, +1.54090E+00, +1.54090E+00, +1.")] * bound
        fake = self.fake(self.stored_variant(g_reply=endless))
        status, printed = self.run_bench(fake, *self.STORED_ARGS)
        self.assertEqual(status, 1)
        self.assertIn(f"no end of the reply to the data request within {bound} packets", printed)
        self.assertEqual(sum(1 for t in self.written().transfers if t[2] == endless[0][2]), bound)

    def test_a_stored_reply_of_the_most_points_needs_some_2600_packets(self):
        packets = bench.reply_packets(12000, self.facts)
        self.assertTrue(2600 <= packets <= 2700, packets)
        self.assertGreater(packets, bench.MAX_PACKETS)


class TheStreamReader(Collect):
    def stream(self, transfers):
        fake = self.fake(transfers)
        device = bench.find_labpro(self.facts, fake)
        interface, inward, outward, _ = bench.bulk_pair(device, self.facts)
        usb.util.claim_interface(device, interface)
        self.findings, self.records = [], []
        session = bench.Session(device, inward, outward, self.facts, "s-cr", 2000,
                                lambda d, data: self.records.append((d, bytes(data))), self.findings, lambda line: None)
        return bench.Stream(session), session, fake

    def read_all(self, transfers, **options):
        stream, _, fake = self.stream(transfers)
        got = []
        reason = stream.read(options.pop("seconds", 5), options.pop("packets", 100),
                             lambda record: got.append(record) or False, **options)
        return got, reason, stream, fake

    def test_a_record_split_over_packets_is_joined(self):
        text = "{  +1.54090E+00, +0.00000E+00, +1.00000E+00 }\r\n"
        data = text.encode("ascii") + bytes(10)
        got, reason, stream, _ = self.read_all([("IN", 0, data[:20]), ("IN", 0, data[20:40]), ("IN", 0, data[40:])])
        self.assertEqual([r.body for r in got], [text[:-2].encode("ascii")])
        self.assertEqual(stream.leftover(), b"")

    def test_two_records_in_one_packet_are_both_kept(self):
        data = b"{ +1.0E+00, +2.0E+00 }\r{ +3.0E+00, +4.0E+00 }\r\n" + bytes(10)
        got, reason, stream, _ = self.read_all([("IN", 0, data)])
        self.assertEqual([r.body for r in got], [b"{ +1.0E+00, +2.0E+00 }", b"{ +3.0E+00, +4.0E+00 }"])

    def test_what_follows_a_cut_is_kept_for_the_next_record(self):
        first = b"{ +1.0E+00, +2.0E+00 }\r\n" + bytes(3) + b"{ +3.0E+00, "
        second = b"+4.0E+00 }\r\n"
        got, _, stream, _ = self.read_all([("IN", 0, first), ("IN", 0, second)])
        self.assertEqual([r.body for r in got], [b"{ +1.0E+00, +2.0E+00 }", b"{ +3.0E+00, +4.0E+00 }"])

    def test_the_line_feed_and_zero_bytes_after_a_carriage_return_are_dropped(self):
        one = self.sample()[2]
        got, _, stream, _ = self.read_all([("IN", 0, one), ("IN", 0, one)])
        self.assertEqual(len(got), 2)
        for record in got:
            self.assertTrue(record.body.startswith(b"{") and record.body.endswith(b"}"), record.body)
            self.assertNotIn(b"\x00", record.body)
            self.assertNotIn(b"\n", record.body)
        self.assertEqual(stream.buffer, b"")

    def test_a_line_feed_that_comes_in_the_next_packet_is_dropped_too(self):
        got, _, _, _ = self.read_all([("IN", 0, b"{ +1.0E+00, +2.0E+00 }\r"),
                                      ("IN", 0, b"\n" + bytes(5) + b"{ +3.0E+00, +4.0E+00 }\r\n")])
        self.assertEqual([r.body for r in got], [b"{ +1.0E+00, +2.0E+00 }", b"{ +3.0E+00, +4.0E+00 }"])

    def test_a_packet_that_is_not_a_multiple_of_the_transfer_size_is_a_finding(self):
        _, _, _, _ = self.read_all([("IN", 0, b"{ +1.0E+00, +2.0E+00 }\r\n")])
        self.assertTrue(any("transfers to the host come in multiples of 64" in f for f in self.findings))

    def test_each_record_has_the_arrival_time_of_the_packet_that_ended_it(self):
        stream, session, fake = self.stream([("IN", 0, self.sample()[2]), ("IN", 0, self.sample()[2])])
        fake.read_seconds = 0.25
        stream.origin = self.clock.now() - 1.0
        got = []
        stream.read(5, 10, lambda record: got.append(record) or False)
        self.assertEqual([round(r.at, 3) for r in got], [1.25, 1.5])

    def test_it_ends_by_packets_by_time_by_quiet_and_by_timeout(self):
        packets = [("IN", 0, self.sample()[2])] * 5
        got, reason, _, _ = self.read_all(packets, packets=3)
        self.assertEqual((reason, len(got)), ("packets", 3))
        stream, _, fake = self.stream(packets)
        fake.read_seconds = 1.0
        self.assertEqual(stream.read(2.5, 99), "time")
        stream, _, fake = self.stream([])
        self.assertEqual(stream.read(99, 99, quiet=2.0), "quiet")
        stream, _, fake = self.stream([])
        self.assertEqual(stream.read(99, 99, stop_on_timeout=True), "timeout")
        stream, _, fake = self.stream(packets)
        self.assertEqual(stream.read(99, 99, lambda record: True), "handled")

    def test_command_7s_reply_is_picked_out_by_its_form_and_what_else_comes_is_kept(self):
        parts = self.realtime_parts()
        stream, session, fake = self.stream([("OUT", 0, b"s{7}\r"), ("IN", 0, self.sample()[2]), *parts["status"],
                                             ("IN", 0, self.sample()[2])])
        others = []
        values = bench.read_status(session, stream, others)
        self.assertEqual(len(values), self.facts["status.register_count"])
        self.assertEqual([r.body for r in others], [self.sample()[2].rstrip(b"\x00")[:-2]])
        self.assertEqual(fake.remaining(), [("IN", 0, self.sample()[2])])

    def test_a_command_7_that_never_comes_is_refused_by_name_within_its_bounds(self):
        stream, session, fake = self.stream([("OUT", 0, b"s{7}\r")])
        with self.assertRaises(bench.NoReply) as raised:
            bench.read_status(session, stream, [])
        self.assertIn(f"within {bench.STATUS_SECONDS} s", str(raised.exception))
        self.assertAlmostEqual(self.clock.now() - 1000.0, bench.STATUS_SECONDS, delta=2.0)


class TheOptions(Collect):
    """Each refusal comes before any device is opened."""

    def refused(self, *arguments, facts_missing=None):
        fake = self.fake([])
        stderr = io.StringIO()
        with self.subTest(arguments=arguments), contextlib.redirect_stderr(stderr):
            with self.assertRaises(SystemExit) as raised:
                bench.main(["--out", str(self.out), *arguments], backend=fake, stdout=io.StringIO(), root=self.root)
            self.assertEqual(raised.exception.code, 2)
            self.assertEqual((fake.opened, fake.timeouts), (0, []), "a device was opened or written to")
            self.assertFalse(self.out.exists())
        return stderr.getvalue()

    def test_points_out_of_range_or_not_whole_are_refused(self):
        limit = min(self.facts["buffer.points"], self.facts["collection.max_points"])
        self.assertEqual(limit, 12000)
        for points in ("0", "-1", str(limit + 1), "1.5", "abc", "1e3", "+5", " 5", "", "٣"):
            self.refused(f"--stored={points}", "--sample-time", "0.1")

    def test_points_at_the_bounds_are_taken(self):
        for points in ("1", "12000"):
            args = self.parse(f"--stored={points}", "--sample-time", "0.001")
            self.assertIsNone(bench.collection_range_problem(args, self.facts), points)

    def parse(self, *arguments):
        captured = {}
        original = bench.phase0
        self.addCleanup(setattr, bench, "phase0", original)

        def stop(facts, args, backend, say, run):
            captured["args"] = args
        bench.phase0 = stop
        self.out = self.root / f"parse-{len(list(self.root.iterdir()))}.trace"
        bench.main(["--out", str(self.out), *arguments], backend=self.fake([]), stdout=io.StringIO(), root=self.root)
        return captured["args"]

    def test_a_sample_time_out_of_range_or_not_a_plain_number_is_refused(self):
        for text in ("0.00001", "16000.1", "1e-3", ".5", "abc", "-1", "0", "0.5s", "1,5", "0.000020000000"):
            self.refused("--stored", "11", f"--sample-time={text}")
            self.refused("--realtime", "--for", "5", f"--sample-time={text}")

    def test_a_sample_time_at_the_range_bounds_is_taken(self):
        args = self.parse("--realtime", "--for", "1", "--sample-time", "0.00002")
        self.assertIsNone(bench.collection_range_problem(args, self.facts))
        args = SimpleNamespace(stored="1", sample_time="16000", **{"for": None})
        self.assertIn("MAX_RUN_SECONDS", bench.collection_range_problem(args, self.facts),
                      "16000 s is in page 35's range; only the 10 minute bound refuses it")

    def test_a_run_past_ten_minutes_is_refused_and_one_of_ten_minutes_is_not(self):
        self.refused("--realtime", "--sample-time", "0.5", "--for", "601")
        self.refused("--realtime", "--sample-time", "0.5", "--for", "600.001")
        self.refused("--stored", "6001", "--sample-time", "0.1")
        self.refused("--stored", "2", "--sample-time", "300.5")
        for mode in (("--realtime", "--for", "600"), ("--stored", "6000")):
            args = self.parse(*mode, "--sample-time", "0.5" if mode[0] == "--realtime" else "0.1")
            self.assertIsNone(bench.collection_range_problem(args, self.facts))
        self.assertEqual(bench.MAX_RUN_SECONDS, 600)

    def test_the_options_that_do_not_fit_together_are_refused(self):
        for arguments in (("--stored", "5", "--sample-time", "1", "--read-ch1"),
                          ("--realtime", "--sample-time", "1", "--for", "5", "--read-ch1"),
                          ("--stored", "5", "--sample-time", "1", "--realtime", "--for", "5"),
                          ("--stored", "5", "--sample-time", "1", "--every", "1"),
                          ("--realtime", "--sample-time", "1", "--for", "5", "--every", "1"),
                          ("--stored", "5", "--sample-time", "1", "--form", "s"),
                          ("--realtime", "--sample-time", "1", "--for", "5", "--form", "bare"),
                          ("--realtime", "--sample-time", "1"),
                          ("--realtime", "--for", "5"),
                          ("--stored", "5"),
                          ("--stored", "5", "--sample-time", "1", "--for", "5"),
                          ("--stored", "5", "--sample-time", "1", "--readings", "5"),
                          ("--realtime", "--sample-time", "1", "--for", "5", "--readings", "5"),
                          ("--sample-time", "1"),
                          ("--sample-time", "1", "--read-ch1"),
                          ("--stored", "5", "--sample-time", "1", "--timeout-ms", "0"),
                          ("--realtime", "--sample-time", "1", "--for", "5", "--timeout-ms", "0"),
                          ("--realtime", "--sample-time", "1", "--for", "5", "--timeout-ms", "-1")):
            self.refused(*arguments)

    def test_the_options_that_still_need_read_ch1_are_refused_without_it_or_a_mode(self):
        for arguments in (("--discard",), ("--operation", "voltage"), ("--order", "channel-first"),
                          ("--applied", "1.5"), ("--meter", "1.5"), ("--every", "1", "--readings", "1")):
            self.refused(*arguments)

    def test_the_modes_take_discard_operation_order_applied_and_meter(self):
        args = self.parse("--stored", "5", "--sample-time", "1", "--discard", "--operation", "voltage",
                          "--order", "operation-first", "--applied", "1.5", "--meter", "1.4")
        self.assertEqual((args.discard, args.operation, args.order, args.applied, args.meter),
                         (True, "voltage", "operation-first", "1.5", "1.4"))

    def test_a_missing_fact_is_refused_before_any_device_is_opened(self):
        text = (self.root / labpro_facts.FACTS).read_text(encoding="utf-8")
        start = text.index("[system_setup.abort_sampling]")
        end = text.index("\n[", start + 1)
        (self.root / labpro_facts.FACTS).write_bytes((text[:start] + text[end + 1:]).encode("utf-8"))
        fake = self.fake([])
        status, printed = self.run_bench(fake, *self.STORED_ARGS)
        self.assertEqual(status, 1)
        self.assertIn("the facts file lacks system_setup.abort_sampling", printed)
        self.assertEqual((fake.opened, fake.timeouts), (0, []))
        self.assertFalse(self.out.exists())

    def test_every_fact_a_run_of_its_own_reads_is_in_the_facts_file(self):
        self.assertEqual([name for name in bench.COLLECTION_FACTS if name not in self.facts.tables], [])
        for name in ("command.data_collection_setup", "collection.realtime_points", "collection.trigger_immediate",
                     "command.system_setup", "system_setup.abort_sampling", "data.get_request",
                     "command.serial_terminator", "reply.terminator", "buffer.points", "collection.max_points",
                     "collection.sample_time_min", "collection.sample_time_max"):
            self.assertIn(name, bench.COLLECTION_FACTS)

    def test_the_decimal_arithmetic_of_the_ten_minute_bound_is_exact(self):
        self.assertEqual(Decimal("0.1") * 6000, Decimal("600.0"))


class TheSignalHandlers(Collect):
    def test_the_handlers_are_the_same_after_main_returns_as_before(self):
        before = self.handlers()
        fake = self.realtime_fake(self.transfers(REALTIME))
        status, _ = self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(status, 0)
        self.assertEqual(self.handlers(), before)

    def test_they_are_installed_for_the_run_and_ignored_in_the_exit_path(self):
        before = self.handlers()
        seen = {}
        fake = self.realtime_fake(self.transfers(REALTIME))

        def on_read(count):
            if fake.writes == 7:
                seen.setdefault("run", self.handlers())
            if fake.sent and fake.sent[-1] == self.abort():
                seen.setdefault("path", self.handlers())
        fake.on_read = on_read
        self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(set(seen), {"run", "path"})
        for name in SIGNAL_NAMES:
            self.assertNotEqual(seen["run"][name], before[name], name)
            self.assertEqual(seen["path"][name], signal.SIG_IGN, name)
        self.assertEqual(self.handlers(), before)

    def test_the_signals_stay_ignored_until_the_trace_is_written(self):
        """From the exit path's start until write_trace has run, Ctrl-C, SIGHUP and SIGTERM are ignored: looked
        at inside write_trace, after a normal end and after an end by each signal the host has."""
        real = bench.write_trace
        self.addCleanup(setattr, bench, "write_trace", real)
        seen = []

        def looking(*arguments, **keywords):
            seen.append(self.handlers())
            return real(*arguments, **keywords)
        bench.write_trace = looking
        before = self.handlers()
        for ending in [None] + list(SIGNAL_NAMES):
            with self.subTest(ending=ending):
                self.out = self.root / f"trace-{ending}.trace"
                del seen[:]
                if ending is None:
                    fake = self.realtime_fake(self.transfers(REALTIME))
                else:
                    fake, tail = ExitPath.cut_realtime(self)

                    def on_read(count, fake=fake, tail=tail, ending=ending):
                        if len(fake.transfers) == tail and fake.on_read is not None:
                            fake.on_read = None
                            signal.raise_signal(getattr(signal, ending))
                    fake.on_read = on_read
                self.run_bench(fake, *self.REALTIME_ARGS)
                self.assertEqual(len(seen), 1, "the trace was not written once")
                for name in SIGNAL_NAMES:
                    self.assertEqual(seen[0][name], signal.SIG_IGN,
                                     f"{name} was not ignored while the trace was written")
                self.assertEqual(self.handlers(), before)

    def test_they_are_put_back_after_a_refusal_an_unnamed_error_and_an_early_return(self):
        before = self.handlers()
        fake = self.fake(self.transfers(STORED)[:3])
        status, _ = self.run_bench(fake, *self.STORED_ARGS)
        self.assertEqual(self.handlers(), before)
        self.out = self.root / "error.trace"
        fake, tail = ExitPath.cut_realtime(self)
        fake.on_read = lambda count: (_ for _ in ()).throw(RuntimeError("planted")) if len(fake.transfers) == tail else None
        with self.assertRaises(RuntimeError):
            self.run_bench(fake, *self.REALTIME_ARGS)
        self.assertEqual(self.handlers(), before)
        self.out = self.root / "early.trace"
        self.out.write_bytes(b"x")
        status, printed = self.run_bench(self.fake([]), *self.STORED_ARGS)
        self.assertEqual(status, 1)
        self.assertEqual(self.handlers(), before)
        self.out = self.root / "exit.trace"
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            self.run_bench(self.fake([]), "--stored", "0", "--sample-time", "1")
        self.assertEqual(self.handlers(), before)

    def test_a_run_that_is_not_the_scripts_own_installs_nothing(self):
        before = self.handlers()
        seen = []
        fake = self.fake(self.transfers("protocol/fixtures/ch1-reading.trace"))
        fake.on_read = lambda count: seen.append(self.handlers())
        self.run_bench(fake, "--read-ch1")
        self.assertTrue(seen)
        self.assertTrue(all(handlers == before for handlers in seen))


if __name__ == "__main__":
    unittest.main()
