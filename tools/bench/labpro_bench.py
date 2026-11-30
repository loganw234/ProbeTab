#!/usr/bin/env python3
"""Phase 0 with a LabPro: find it, ask its status, read CH1, and record every transfer.

    python tools/bench/labpro_bench.py --out PATH [--form FORM] [--timeout-ms N] [--libusb LIB]
                                       [--descriptors] [--read-ch1 [--discard]
                                       [--operation OPERATION] [--order ORDER]
                                       [--applied VOLTS] [--meter VOLTS]
                                       [--every SECONDS [--readings N] [--for SECONDS]]]
    python tools/bench/labpro_bench.py --out PATH --stored POINTS --sample-time S [--discard]
                                       [--operation OPERATION] [--order ORDER] [--applied VOLTS] [--meter VOLTS]
    python tools/bench/labpro_bench.py --out PATH --realtime --sample-time S --for SECONDS [--discard]
                                       [--operation OPERATION] [--order ORDER] [--applied VOLTS] [--meter VOLTS]

By default it finds the one USB device with the LabPro's vendor and product IDs
and sends it Command 7, the status request, and no other command. It never
resets the unit unasked: a unit may still hold an earlier experiment's data. It
reads each reply one packet at a time until the byte that ends a reply, and
writes every bulk transfer to PATH as a trace (protocol/traces/FORMAT.md).

--descriptors reads the device and configuration descriptors, and the device's
strings, into the trace's header. The serial number is masked as
tools/traces.py says: model information only.

--read-ch1 goes on, after Command 7, to read a voltage on CH1. In order:
    the guard: the system state in Command 7's reply is decoded exactly, as
        page 45 gives it. A unit that is initializing or self-testing is read
        again, a few times, a second apart. The reset is sent only to a unit
        that is idle or done with no data unretrieved. --discard allows the
        reset when data is unretrieved, and that data is lost. An armed or
        busy unit is never reset.
    Command 0, the reset; the script listens briefly for anything after it.
    Command 7, which must show idle with no data unretrieved.
    Command 1, channel 1 by auto-ID unless --operation says otherwise, the
        channel first unless --order says otherwise; the script listens briefly
        again.
    Command 7, whose error register must be 0.
    Command 9 for channel 1 in mode 0, the present setup: one value.
    Command 7, whose error register must be 0.
    Command 9 in mode 1, once, as an experiment: the stored setup's value.
    Command 7, whose error register must be 0.
--operation is auto-id (the default) or voltage, the 0 to 5 V operation. --order
is channel-first (the default, as page 31 writes Command 1) or operation-first.
Both only change what Command 1 sends. On 2026-11-25 the unit took the channel
first (protocol/REFERENCE.md, question 5).
--applied and --meter are the voltage set on the supply and, if a meter is used,
the meter's reading, each a plain number of volts: an optional minus sign, digits,
and optionally a point and more digits, at most NUMBER_LENGTH characters. They are
the operator's record, not the LabPro's, and are written into the trace's note
exactly as typed. All four options are refused without --read-ch1 (--applied and
--meter also go with --stored and --realtime), and a number that does not fit is
refused before any device is opened.
--every then reads Command 9 in mode 0 at that interval, of at most
MAX_EVERY seconds, until --readings readings or --for seconds, with Command 7
checked every ERROR_EVERY readings.

--stored and --realtime are the LabPro's own collection on CH1, after the same guard,
reset and Command 1 as --read-ch1 (each takes --discard, --operation, --order,
--applied and --meter as --read-ch1 does, and none takes --every or --readings). Both
need --sample-time S, the seconds between samples, a plain number sent exactly as typed,
from collection.sample_time_min to collection.sample_time_max. Both are refused with any
--form but s-cr, the only framing recorded for Command 3 and the abort, and with
--timeout-ms 0, which libusb reads as no limit. A run lasts at most MAX_RUN_SECONDS,
the project's bound and not the LabPro's. Every refusal of these options comes before any
device is opened.
  --stored POINTS: POINTS is a whole number from 1 to the lower of buffer.points and
    collection.max_points. The script sends Command 3 with S, POINTS and
    collection.trigger_immediate, reads Command 7, waits POINTS x S and STORED_MARGIN
    seconds, reads Command 7 once (it does not wait for done), then sends the data request
    g and a carriage return and reads its one reply: a braced list of POINTS values.
  --realtime --for SECONDS: SECONDS is at most MAX_RUN_SECONDS. The script sends Command 3
    with S, collection.realtime_points and collection.trigger_immediate, reads Command 7
    picked out of whatever else comes, then reads the samples as they come until SECONDS
    have passed since Command 3. A sample is a braced list of two values: CH1's, and the
    time since the sample before. Each is printed with its arrival time since Command 3.
Once Command 3 has been attempted, whether its write went through whole or failed, the run
is the script's own, and every exit takes one path: the normal end, a refusal, Ctrl-C,
SIGHUP or SIGTERM (where the host has them), an error the script does not name, a broken
pipe on printing. The path, in order:
    the abort, Command 6 with system_setup.abort_sampling, sent before anything is
        printed (a failed write is recorded, and the path goes on);
    the drain: reading until DRAIN_QUIET_SECONDS pass with nothing, DRAIN_SECONDS pass in
        all, or DRAIN_PACKETS packets come; what comes is recorded and printed;
    Command 7;
    Command 0, if the unit is not idle, holds data not yet retrieved, or could not be
        read (no reply, or a reply that could not be placed);
    Command 7 again after that reset, read again while the unit is initializing or
        self-testing, or draws no reply;
    if the unit is still not idle, or still cannot be read, the script says so, and that
        recovery is the owner's: page 79's 5-second Start/Stop hold, or a power-cycle.
From the path's start until the trace is written, Ctrl-C, SIGHUP and SIGTERM are ignored,
and nothing in the path raises out of it. Before Command 3 is attempted, only the guard
holds: a unit found armed or busy is refused, --discard or not, and nothing is sent after
the Command 7 that found it. What comes after Command 3 is read by a stream reader that
keeps what follows each carriage return and drops the line feed and zero bytes after it;
every phase of it is bounded in seconds and in packets.

pyusb and libusb also make standard USB requests of the device on the
script's behalf: they read its descriptors and which configuration is active,
and when that read fails, the script has pyusb set the first configuration.
These are not LabPro commands, and a trace holds bulk transfers only, so its
note says when the script set the configuration.

After its first Command 7, every run prints one line for the unit's state:
its name, and whether the QuickSetup flag and the unretrieved-data flag are
set (page 45). The runbook's later steps go on only by that line. A system
state that is no state the facts give is printed as such, and a run without
--read-ch1 goes on; with --read-ch1 the guard refuses it.

Every value about the LabPro comes from protocol/labpro-facts.toml, read
through tools/labpro_facts.py, but two counts that no fact holds yet: the one
value a reply to Command 9 holds, and SAMPLE_VALUES, the values in a real-time
sample. Each refusal names the fact it rests on, where there is one.
Whatever the script does not recognise, it refuses by name. It still writes
the transfers it made, because what the LabPro did is the evidence. So it does
when stopped by Ctrl-C, or by an error it does not name, which then goes on
with its traceback. When no transfer was made, there is no trace to write.

FORM is how every command is framed. The manual writes s{7} for a computer
host, and a carriage return after each command on the serial port. Over USB,
on 2026-11-25, Command 7 was answered only with both (protocol/REFERENCE.md,
question 1):

    s-cr   s{7} and the carriage return (the default)
    s      s{7} alone
    cr     {7} and the carriage return
    bare   {7} alone

LIB is a libusb library to load by its path, for a host where pyusb finds none
by itself. pyusb 1.3.1 already looks in /opt/homebrew/lib on Apple Silicon.

Exit status: 0 when every reply was recognised, 1 when anything was refused or
differed from the manual, or the run was stopped, or the exit path of a run of its
own met trouble (a failed abort, a drain that never went quiet, a unit left not idle),
2 when the command line is wrong. A run that ends at its bound and drains clean exits 0.
tools/bench/README.md says how to set it up and run it.
"""
import argparse
import datetime
import hashlib
import math
import platform
import re
import signal
import sys
import time
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import NamedTuple

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE.parent))
import labpro_facts  # noqa: E402
import traces  # noqa: E402

try:
    import usb.backend.libusb1
    import usb.control
    import usb.core
    import usb.util
except ImportError:  # named when the script runs; see main()
    usb = None

FORMS = ("s-cr", "s", "cr", "bare")
TIMEOUT_MS = 2000      # how long one read waits for a packet; the manual gives no figure
MAX_PACKETS = 64       # a reply that takes more packets than this is refused
QUIET_MS = 300         # how long the script listens for anything after a command, or after a reply
RETRIES = 5            # how often Command 7 is read again while the unit initializes, or is silent
RETRY_SECONDS = 1.0    # how long the script waits before each of those reads
ERROR_EVERY = 10       # in a live reading, Command 7 follows every this many readings
MAX_EVERY = 86400      # the longest interval --every takes, a day; time.sleep refuses some finite numbers
STATES = ("status.state_idle", "status.state_armed", "status.state_busy", "status.state_done",
          "status.state_self_test", "status.state_initializing")
RESETTABLE = ("status.state_idle", "status.state_done")
WAITING = ("status.state_initializing", "status.state_self_test")
# What --operation and --order choose between: each operation is a fact's name, never its number.
OPERATIONS = {"auto-id": "channel.operation_auto_id", "voltage": "channel.operation_voltage_0_5"}
ORDERS = ("channel-first", "operation-first")
NUMBER = re.compile(r"-?[0-9]+(?:\.[0-9]+)?")  # --applied and --meter: ASCII digits only, no sign but minus
NUMBER_LENGTH = 12
WHOLE = re.compile(r"[0-9]+")  # --stored's POINTS: ASCII digits only

# The script's own choices for a run of its own (--stored and --realtime). Each is a bound or a margin
# this project chose, and says why, but SAMPLE_VALUES: a LabPro value that no fact holds yet.
MAX_RUN_SECONDS = 600       # the longest run, 10 minutes: this project's bound, not the LabPro's
STATUS_SECONDS = 5.0        # the longest wait for Command 7's reply after Command 3: it came 0.35 s after in
                            # each of the three recordings of 2026-11-27, so this is some 14 times that
STATUS_PACKETS = 64         # the most packets read while waiting for it: its reply is 4 packets, and the
                            # rest is room for what comes first or between (real time's samples, trap 7)
DRAIN_QUIET_SECONDS = 2.0   # the drain ends after this long with nothing, as the plan's piece 0 had it: the
                            # abort drew nothing in 2.1 to 2.2 s in each recording
DRAIN_SECONDS = 10.0        # or after this long in all
DRAIN_PACKETS = 64          # or after this many packets, whichever comes first
STORED_MARGIN = 1.0         # seconds added to POINTS x S before the data request: in trial-stored the request
                            # went 0.88 s past POINTS x S and was answered in 16 ms, so this covers that with
                            # 0.12 s over. No recording shows a run longer than 1.1 s, so beyond that the margin
                            # is a guess, and a reply that has not begun within one read's wait is refused
REPLY_BASE_SECONDS = 5.0    # a stored reply's time bound: this, plus PACKET_SECONDS for each packet it
PACKET_SECONDS = 0.1        # should hold. The packets of one reply came 10.2 to 13.8 ms apart in the recordings
REPLY_SLACK_PACKETS = 4     # a stored reply's packet bound is the packets its values need, plus these
REPLY_FRAME_BYTES = 16      # and room for its braces, spaces, end and the zero fill after it
REALTIME_SLACK_PACKETS = 16  # a real-time run's packet bound is twice what S allows in --for, plus these:
                             # Command 7's reply, and any sample that comes early or late
REALTIME_PACKET_CEILING = 100000  # whatever S is, a real-time run reads no more packets than this: 6.4 MB read,
                                  # some 20 MB of trace. S may go down to 0.00002 s, where --for / S bounds nothing
SAMPLE_VALUES = 2           # a real-time sample's values: CH1's, then the time since the sample before
                            # (2026-11-27-trial-realtime.trace; no fact holds this count)
COLLECTION_FACTS = (        # every fact a run of its own reads, looked up before anything is opened or sent
    "command.open", "command.close", "command.separator", "command.prefix", "command.serial_terminator",
    "command.reset", "command.reset_reply", "command.request_system_status", "command.channel_setup",
    "command.channel_setup_reply", "command.data_collection_setup", "command.system_setup",
    "system_setup.abort_sampling", "collection.realtime_points", "collection.trigger_immediate",
    "collection.sample_time_min", "collection.sample_time_max", "collection.max_points", "buffer.points",
    "data.get_request", "data.ascii_number_format", "reply.terminator", "usb.packet_size",
    "usb.in_transfer_multiple", "channel.ch1", "status.register_count", "status.check_value",
    "status.check_value_position", "status.error_position", "status.system_state_position",
    "status.unretrieved_data_flag", "status.quicksetup_flag", "status.software_id_position",
    "status.state_idle", "status.state_armed", "status.state_busy", "status.state_done",
    "status.state_self_test", "status.state_initializing")


class Refused(Exception):
    """Something the script does not recognise, said in words."""


class NoReply(Refused):
    """Nothing at all came in reply."""


class Stopped(KeyboardInterrupt):
    """SIGHUP or SIGTERM, turned into the path Ctrl-C takes."""


class OutputClosed(Refused):
    """The output went away, as a closed pipe does, while the run was printing."""


class Clock:
    """The time a run of its own reads and waits by. Tests put a clock of their own in CLOCK, so that no
    test depends on the host's speed or on the step of its clock."""

    def now(self):
        return time.monotonic()

    def sleep(self, seconds):
        time.sleep(seconds)


CLOCK = Clock()


class Record(NamedTuple):
    """One record of a stream: the bytes before its end, and when its last packet came, in seconds since
    the stream's origin (Command 3)."""

    body: bytes
    at: float


class Facts:
    """The facts file's facts by name: facts[name] is a value, cite(name) says where it is from."""

    def __init__(self, root=ROOT):
        self.tables = dict(labpro_facts.facts(labpro_facts.load(root)))

    def __getitem__(self, name):
        return self.tables[name]["value"]

    def cite(self, name):
        return f"{name}, page {self.tables[name]['page']}"


def command(facts, number, form, parameters=()):
    """The bytes of a command and its parameters, framed as form says."""
    text = (facts["command.open"] + facts["command.separator"].join(str(item) for item in (number, *parameters))
            + facts["command.close"])
    if form in ("s-cr", "s"):
        text = facts["command.prefix"] + text
    if form in ("s-cr", "cr"):
        text += facts["command.serial_terminator"]
    return text.encode("ascii")


def number_form(template):
    """A pattern for numbers written as template says, as sm.dddddEsee on page 21:
    s is a sign, m, d and e are digits, and any other character is itself."""
    parts = {"s": "[+-]", "m": "[0-9]", "d": "[0-9]", "e": "[0-9]"}
    return re.compile("".join(parts.get(ch, re.escape(ch)) for ch in template))


def values_of(reply, facts):
    """The values of a reply, each as the text the LabPro sent, or Refused."""
    end = reply.find(facts["reply.terminator"].encode("ascii"))
    body = reply[:end] if end >= 0 else reply
    try:
        text = body.decode("ascii").strip()
    except UnicodeDecodeError:
        raise Refused(f"the reply holds bytes that are not ASCII text: {body.hex(' ')}") from None
    opening, closing = facts["command.open"], facts["command.close"]
    if not (text.startswith(opening) and text.endswith(closing)):
        raise Refused(f"the reply {text!r} is not one list in {opening} and {closing} "
                      f"({facts.cite('command.separator')})")
    values = [value.strip() for value in text[len(opening):-len(closing)].split(facts["command.separator"])]
    form = facts["data.ascii_number_format"]
    pattern = number_form(form)
    for place, value in enumerate(values, start=1):
        if not pattern.fullmatch(value):
            raise Refused(f"value {place} of the reply, {value!r}, is not written {form} "
                          f"({facts.cite('data.ascii_number_format')})")
    return values


def registers(reply, facts):
    """The values of a Command 7 reply, or Refused."""
    values = values_of(reply, facts)
    count = facts["status.register_count"]
    if len(values) != count:
        raise Refused(f"the reply holds {len(values)} values, not {count} ({facts.cite('status.register_count')})")
    place, check = facts["status.check_value_position"], facts["status.check_value"]
    if float(values[place - 1]) != check:
        raise Refused(f"value {place} of the reply is {values[place - 1]}, not {check} "
                      f"({facts.cite('status.check_value')}; {facts.cite('status.check_value_position')})")
    return values


def decode_state(values, facts):
    """(the state's fact name, QuickSetup, data unretrieved) for Command 7's system state, or Refused."""
    place = facts["status.system_state_position"]
    value = float(values[place - 1])
    for quick in (0, facts["status.quicksetup_flag"]):
        for unretrieved in (0, facts["status.unretrieved_data_flag"]):
            for name in STATES:
                if value == facts[name] + quick + unretrieved:
                    return name, bool(quick), bool(unretrieved)
    raise Refused(f"the system state {values[place - 1]} is no state page 45 gives, with or without its flags "
                  f"({facts.cite('status.system_state_position')})")


def find_labpro(facts, backend):
    vendor, product = facts["usb.vendor_id"], facts["usb.product_id"]
    try:
        found = list(usb.core.find(find_all=True, idVendor=vendor, idProduct=product, backend=backend))
    except usb.core.NoBackendError:
        raise Refused("pyusb found no USB backend; install libusb, as tools/bench/README.md says") from None
    if not found:
        raise Refused(f"no LabPro found: no USB device has vendor {vendor:#06x} and product {product:#06x} "
                      f"({facts.cite('usb.vendor_id')}; {facts.cite('usb.product_id')})")
    if len(found) > 1:
        raise Refused(f"{len(found)} devices have the LabPro's vendor and product IDs; connect only one")
    return found[0]


def bulk_pair(device, facts):
    """(interface, IN endpoint, OUT endpoint, whether the script set the configuration),
    as the manual describes them, or Refused."""
    configured_here = False
    try:
        configuration = device.get_active_configuration()
    except usb.core.USBError:
        device.set_configuration()
        configured_here = True
        configuration = device.get_active_configuration()
    found = {"IN": [], "OUT": []}
    for interface in configuration:
        if interface.bAlternateSetting != 0:
            continue
        for endpoint in interface:
            if usb.util.endpoint_type(endpoint.bmAttributes) != usb.util.ENDPOINT_TYPE_BULK:
                continue
            way = "IN" if usb.util.endpoint_direction(endpoint.bEndpointAddress) == usb.util.ENDPOINT_IN else "OUT"
            found[way].append((interface, endpoint))
    seen = ", ".join(f"{way} {endpoint.bEndpointAddress:#04x} on interface {interface.bInterfaceNumber}"
                     for way in found for interface, endpoint in found[way]) or "none"
    for way, fact in (("IN", "usb.bulk_in_endpoints"), ("OUT", "usb.bulk_out_endpoints")):
        if len(found[way]) != facts[fact]:
            raise Refused(f"the device has {len(found[way])} bulk {way} endpoints, not {facts[fact]} "
                          f"({facts.cite(fact)}); bulk endpoints seen: {seen}")
    (interface, inward), (other, outward) = found["IN"][0], found["OUT"][0]
    if interface.bInterfaceNumber != other.bInterfaceNumber:
        raise Refused(f"the bulk endpoints sit on different interfaces: {seen}")
    for endpoint in (inward, outward):
        if endpoint.wMaxPacketSize != facts["usb.packet_size"]:
            raise Refused(f"endpoint {endpoint.bEndpointAddress:#04x} takes packets of {endpoint.wMaxPacketSize} "
                          f"bytes, not {facts['usb.packet_size']} ({facts.cite('usb.packet_size')})")
    return interface, inward, outward, configured_here


def string_of(device, index):
    """A string descriptor's text as tools/traces.py's device_string records it: none when there is
    no string, and unreadable when it cannot be read."""
    if not index:
        return "none"
    try:
        text = usb.util.get_string(device, index)
    except (usb.core.USBError, ValueError):
        return "unreadable"
    return traces.device_string(text)


def read_descriptors(device):
    """The trace header's lines for the device's descriptors and strings, the serial masked, or Refused."""
    lines = {"device": bytes(usb.control.get_descriptor(device, 18, usb.util.DESC_TYPE_DEVICE, 0)).hex(" ")}
    head = bytes(usb.control.get_descriptor(device, 9, usb.util.DESC_TYPE_CONFIG, 0))
    if len(head) < 9:
        raise Refused(f"the configuration descriptor's first read gave {len(head)} bytes, not 9")
    total = head[2] | head[3] << 8
    lines["configuration"] = bytes(usb.control.get_descriptor(device, total, usb.util.DESC_TYPE_CONFIG, 0)).hex(" ")
    for key in ("device", "configuration"):
        problem = traces.descriptor_problem(key, lines[key])
        if problem:
            raise Refused(f"the device's {key} descriptor is not well formed: {problem}")
    lines["manufacturer"] = string_of(device, device.iManufacturer)
    lines["product"] = string_of(device, device.iProduct)
    serial = string_of(device, device.iSerialNumber)
    lines["serial"] = serial if serial in traces.SERIAL_ABSENT else traces.mask_serial(serial)
    return lines


def read_reply(device, inward, facts, timeout_ms, record, findings, what):
    """The reply's packets joined, up to the one holding the end of the reply, or Refused."""
    size, multiple = facts["usb.packet_size"], facts["usb.in_transfer_multiple"]
    terminator = facts["reply.terminator"].encode("ascii")
    reply = b""
    for _ in range(MAX_PACKETS):
        try:
            packet = bytes(device.read(inward.bEndpointAddress, size, timeout_ms))
        except usb.core.USBTimeoutError:
            if not reply:
                raise NoReply(f"no reply came within {timeout_ms} ms of {what}") from None
            raise Refused(f"the reply to {what} stopped after {len(reply)} bytes without its end "
                          f"({facts.cite('reply.terminator')})") from None
        record("IN", packet)
        if len(packet) % multiple:
            findings.append(f"a packet of {len(packet)} bytes, where transfers to the host come in multiples "
                            f"of {multiple} ({facts.cite('usb.in_transfer_multiple')})")
        reply += packet
        if terminator in reply:
            return reply
    raise Refused(f"no end of reply to {what} in {MAX_PACKETS} packets ({facts.cite('reply.terminator')})")


class Session:
    """The commands of one run, each sent in the run's framing, and every transfer recorded."""

    def __init__(self, device, inward, outward, facts, form, timeout_ms, record, findings, say):
        self.device, self.inward, self.outward = device, inward, outward
        self.facts, self.form, self.timeout_ms = facts, form, timeout_ms
        self.record, self.findings, self.say = record, findings, say

    def send(self, number, *parameters):
        message = command(self.facts, number, self.form, parameters)
        try:
            written = self.device.write(self.outward.bEndpointAddress, message, self.timeout_ms)
        except usb.core.USBTimeoutError:
            raise Refused(f"the LabPro did not take Command {number} within {self.timeout_ms} ms") from None
        self.record("OUT", message[:written])
        if written != len(message):
            self.findings.append(f"only {written} of Command {number}'s {len(message)} bytes were taken")
        return written == len(message)

    def send_text(self, text, what):
        """Text that is no numbered command, as it is: the data request. True when all of it was taken."""
        message = text.encode("ascii")
        try:
            written = self.device.write(self.outward.bEndpointAddress, message, self.timeout_ms)
        except usb.core.USBTimeoutError:
            raise Refused(f"the LabPro did not take {what} within {self.timeout_ms} ms") from None
        self.record("OUT", message[:written])
        if written != len(message):
            self.findings.append(f"only {written} of {what}'s {len(message)} bytes were taken")
        return written == len(message)

    def reply(self, what):
        return read_reply(self.device, self.inward, self.facts, self.timeout_ms, self.record, self.findings, what)

    def quiet(self, after, said=None):
        """Listens briefly after a command or a reply, and records and names anything that comes."""
        try:
            packet = bytes(self.device.read(self.inward.bEndpointAddress, self.facts["usb.packet_size"], QUIET_MS))
        except usb.core.USBTimeoutError:
            return
        self.record("IN", packet)
        self.findings.append(f"{len(packet)} bytes came after {after}" + (f", which {said}" if said else ""))

    def status(self):
        self.send(self.facts["command.request_system_status"])
        return registers(self.reply("Command 7"), self.facts)

    def settled(self, values):
        """The decoded state, once it is neither initializing nor self-testing, read again while it is, or
        while Command 7 draws no reply, up to RETRIES times; None if Command 7 drew no reply at the last."""
        state = decode_state(values, self.facts) if values is not None else None
        tries = 0
        while (state is None or state[0] in WAITING) and tries < RETRIES:
            time.sleep(RETRY_SECONDS)
            tries += 1
            try:
                state = decode_state(self.status(), self.facts)
            except NoReply:
                state = None
        return state

    def no_errors(self, after):
        values = self.status()
        place = self.facts["status.error_position"]
        if float(values[place - 1]) != 0:
            raise Refused(f"the error register is {values[place - 1]} after {after} "
                          f"({self.facts.cite('status.error_position')})")

    def channel_value(self, mode):
        facts = self.facts
        self.send(facts["command.request_channel_data"], facts["channel.ch1"], mode)
        values = values_of(self.reply("Command 9"), facts)
        if len(values) != 1:
            raise Refused(f"Command 9's reply holds {len(values)} values, not one "
                          f"({facts.cite('command.request_channel_data')})")
        self.quiet("Command 9's reply")
        return values[0]


def label(name):
    return name.removeprefix("status.state_").replace("_", "-")


def state_line(state):
    """The one line that names a decoded state and says whether each flag is set."""
    name, quick, unretrieved = state
    return (f"state: {label(name)}; QuickSetup flag {'set' if quick else 'clear'}; "
            f"unretrieved-data flag {'set' if unretrieved else 'clear'}")


def prepare_ch1(session, first, discard, say, operation, order):
    """The guard, the reset and Command 1 for CH1, which --read-ch1, --stored and --realtime share, as the
    docstring gives them, after the status first. Refused at any step it does not recognise. Nothing here
    is the script's own run: an armed or busy unit is refused and nothing is sent after the Command 7 that
    found it."""
    facts = session.facts
    state = session.settled(first)
    if state is None:
        raise Refused(f"Command 7 drew no reply on any of {RETRIES} more tries")
    name, quick, unretrieved = state
    if name in WAITING:
        raise Refused(f"the unit stayed {label(name)} through {RETRIES} more readings of Command 7 "
                      f"({facts.cite(name)})")
    if name not in RESETTABLE:
        raise Refused(f"the unit is {label(name)} ({facts.cite(name)}); the script resets only an idle or done "
                      f"unit, never an armed or busy one, --discard or not")
    if unretrieved and not discard:
        raise Refused(f"the unit holds data not yet retrieved ({facts.cite('status.unretrieved_data_flag')}); "
                      f"--discard resets it anyway, and that data is lost")
    say(f"the unit is {label(name)}{', with data not yet retrieved, which --discard loses' if unretrieved else ''}; "
        f"resetting it")
    session.send(facts["command.reset"])
    session.quiet("Command 0", f"page 30 says returns nothing ({facts.cite('command.reset_reply')})")
    state = session.settled(None)
    if state is None or state[0] != "status.state_idle" or state[2]:
        seen = "no reply" if state is None else label(state[0]) + (" with data unretrieved" if state[2] else "")
        raise Refused(f"after the reset the unit is not idle: {seen} ({facts.cite('status.state_idle')})")
    parameters = [facts["channel.ch1"], facts[OPERATIONS[operation]]]
    if order == "operation-first":
        parameters.reverse()
    session.send(facts["command.channel_setup"], *parameters)
    session.quiet("Command 1", f"page 32 says returns nothing ({facts.cite('command.channel_setup_reply')})")
    session.no_errors("Command 1")


def read_ch1(session, first, discard, every, readings, seconds, say, operation="auto-id", order="channel-first"):
    """Reads CH1, as the docstring gives the steps, after the status first. Refused at any step it
    does not recognise."""
    facts = session.facts
    prepare_ch1(session, first, discard, say, operation, order)
    present = session.channel_value(facts["channel_data.mode_retest"])
    session.no_errors("Command 9")
    stored = session.channel_value(facts["channel_data.mode_stored"])
    session.no_errors("Command 9 in mode 1")
    say(f"CH1: {present} by Command 9 in mode 0, the present setup; {stored} in mode 1, the stored setup")
    if every is None:
        return
    began, count = time.monotonic(), 0
    while (readings is None or count < readings) and (seconds is None or time.monotonic() - began < seconds):
        value = session.channel_value(facts["channel_data.mode_retest"])
        count += 1
        say(f"{time.monotonic() - began:9.1f} s  {value}")
        if count % ERROR_EVERY == 0:
            session.no_errors("the live reading")
        time.sleep(every)


# The script's own runs: --stored and --realtime. See the docstring for what each does and what its
# exit path is.

class Printer:
    """Prints each line and flushes it. When the output has gone away, as a closed pipe does, it raises
    OutputClosed once, so that a run ends by its exit path, and from then on prints nothing and raises
    nothing."""

    def __init__(self, stream):
        self.stream, self.broken, self.raising = stream, False, True

    def __call__(self, line):
        if self.broken:
            return
        try:
            print(line, file=self.stream, flush=True)
        except (BrokenPipeError, OSError, ValueError) as exc:
            self.broken = True
            if self.raising:
                raise OutputClosed(f"the output was closed ({type(exc).__name__}), so the run stops") from None


def hushed(say):
    """say, but never raising: the exit path prints through it, and a broken pipe must not stop the path."""
    if isinstance(say, Printer):
        say.raising = False

    def line(text):
        try:
            say(text)
        except Exception:  # a closed pipe, or whatever else the output does
            pass
    return line


def describe(exc):
    return f"{type(exc).__name__}: {exc}" if str(exc) else type(exc).__name__


SIGNALS = ("SIGINT", "SIGHUP", "SIGTERM")  # the host has the ones that signal has; Windows has no SIGHUP


def ignore_signals():
    """Ctrl-C, SIGHUP and SIGTERM, where the host has them, are ignored from here until main restores
    what it found."""
    for name in SIGNALS:
        number = getattr(signal, name, None)
        if number is not None:
            try:
                signal.signal(number, signal.SIG_IGN)
            except (ValueError, OSError):  # not the main thread, or a host that refuses
                pass


def on_interrupt(number, frame):
    ignore_signals()  # a second signal can no longer cut the exit path short
    raise KeyboardInterrupt


def on_signal(number, frame):
    ignore_signals()
    raise Stopped(signal.Signals(number).name)


def install_signals(saved):
    """Handlers that turn each signal into the exit path's trigger; saved gets what was there before."""
    for name, handler in (("SIGINT", on_interrupt), ("SIGHUP", on_signal), ("SIGTERM", on_signal)):
        number = getattr(signal, name, None)
        if number is not None:
            try:
                saved[number] = signal.signal(number, handler)
            except (ValueError, OSError):
                pass


def restore_signals(saved):
    for number, found in saved.items():
        try:
            signal.signal(number, signal.SIG_DFL if found is None else found)
        except (ValueError, OSError):
            pass


def wait_ms(seconds, timeout_ms):
    """How long one read waits, in milliseconds: at most what its phase has left, never longer than
    timeout_ms, and never less than 1, since a 0 is a read with no limit (usb.core passes it to libusb)."""
    return max(1, min(timeout_ms, int(seconds * 1000)))


class Stream:
    """What comes after Command 3: packets read as they come, joined, and cut at reply.terminator, each cut
    keeping what follows it for the next record. The line feed and the zero bytes that follow a carriage
    return, to the end of its packet, are dropped (str.strip() would not drop a zero byte). Every reading is
    bounded in seconds and in packets by its caller, and never waits longer than a read may."""

    def __init__(self, session):
        self.session = session
        self.origin = CLOCK.now()   # Command 3's time; the run sets it again just before Command 3
        self.latest = 0.0           # when the last packet came, since the origin
        self.buffer = b""
        self.packets = 0

    def cut(self, handle):
        """Hands each finished record in the buffer to handle; True once handle says to stop."""
        terminator = self.session.facts["reply.terminator"].encode("ascii")
        self.buffer = self.buffer.lstrip(b"\n\x00")
        while terminator in self.buffer:
            body, rest = self.buffer.split(terminator, 1)
            self.buffer = rest.lstrip(b"\n\x00")
            if handle is not None and handle(Record(body, self.latest)):
                return True
        return False

    def leftover(self):
        """What is held of a record with no end yet, taken out."""
        data, self.buffer = self.buffer, b""
        return data

    def read(self, seconds, packets, handle=None, quiet=None, stop_on_timeout=False):
        """Reads for at most seconds and packets packets, recording each, and hands each record to handle,
        which says whether to stop. Returns why it ended: 'handled', 'time', 'packets', 'quiet' (quiet
        seconds with nothing), or 'timeout' (a read timed out, with stop_on_timeout)."""
        session = self.session
        facts = session.facts
        size, multiple = facts["usb.packet_size"], facts["usb.in_transfer_multiple"]
        if self.cut(handle):
            return "handled"
        began = last = CLOCK.now()
        used = 0
        while True:
            now = CLOCK.now()
            left = seconds - (now - began)
            if left <= 0:
                return "time"
            if used >= packets:
                return "packets"
            wait = left
            if quiet is not None:
                idle = now - last
                if idle >= quiet:
                    return "quiet"
                wait = min(wait, quiet - idle)
            try:
                packet = bytes(session.device.read(session.inward.bEndpointAddress, size,
                                                   wait_ms(wait, session.timeout_ms)))
            except usb.core.USBTimeoutError:
                if stop_on_timeout:
                    return "timeout"
                continue
            session.record("IN", packet)
            used += 1
            self.packets += 1
            last = CLOCK.now()
            self.latest = last - self.origin
            if len(packet) % multiple:
                session.findings.append(f"a packet of {len(packet)} bytes, where transfers to the host come in "
                                        f"multiples of {multiple} ({facts.cite('usb.in_transfer_multiple')})")
            self.buffer += packet
            if self.cut(handle):
                return "handled"


def status_from(record, facts):
    """Command 7's values if the record is its reply, None if it is something else, or Refused if it holds
    that many values and is not a reply (a wrong check value)."""
    try:
        values = values_of(record.body, facts)
    except Refused:
        return None
    if len(values) != facts["status.register_count"]:
        return None
    return registers(record.body, facts)


def read_status(session, stream, others):
    """Command 7, its reply picked out by its form from whatever else comes, through the stream reader. Every
    other record that comes first, or between its packets' records, goes into others. Bounded by
    STATUS_SECONDS and STATUS_PACKETS. NoReply when it does not come."""
    facts = session.facts
    found = []

    def handle(record):
        values = status_from(record, facts)
        if values is None:
            others.append(record)
            return False
        found.append(values)
        return True

    session.send(facts["command.request_system_status"])
    reason = stream.read(STATUS_SECONDS, STATUS_PACKETS, handle)
    if found:
        return found[0]
    held = stream.buffer
    why = {"time": f"within {STATUS_SECONDS} s", "packets": f"within {STATUS_PACKETS} packets"}.get(reason, reason)
    raise NoReply(f"Command 7's reply did not come {why}: {len(others)} other records came, and "
                  f"{len(held)} bytes are held with no end")


def reply_packets(points, facts):
    """The most packets a stored reply of points values may take: the bytes its values need, as the number form
    and the separator and a space give them, and its braces and end, in packets, and some slack."""
    width = len(facts["data.ascii_number_format"]) + len(facts["command.separator"]) + 1
    size = facts["usb.packet_size"]
    return -(-(points * width + REPLY_FRAME_BYTES) // size) + REPLY_SLACK_PACKETS


def realtime_bound(seconds, sample):
    """(the most packets a real-time run reads, whether REALTIME_PACKET_CEILING is what sets it): twice what
    S allows in seconds, and some slack, but never more than the ceiling."""
    allowed = 2 * math.ceil(seconds / float(sample)) + REALTIME_SLACK_PACKETS
    if allowed >= REALTIME_PACKET_CEILING:
        return REALTIME_PACKET_CEILING, True
    return allowed, False


class Collection:
    """A run of the script's own: Command 3 and what follows, then the exit path every way out takes."""

    def __init__(self, session, args, say, run):
        self.session, self.say, self.run = session, say, run
        self.args = args
        facts = session.facts
        # Every fact the run and its exit path read is looked up here, before Command 3 is attempted, so that
        # none can be missing inside the exit path.
        self.setup_number, self.trigger = facts["command.data_collection_setup"], facts["collection.trigger_immediate"]
        self.realtime_points = facts["collection.realtime_points"]
        self.abort = (facts["command.system_setup"], facts["system_setup.abort_sampling"])
        self.get_text = facts["data.get_request"] + facts["command.serial_terminator"]
        self.reset = facts["command.reset"]
        self.error_place = facts["status.error_position"]
        self.stream = Stream(session)
        self.attempted = False
        self.samples = 0

    # -- the run -----------------------------------------------------------------------------------
    def go(self):
        """Command 3 and the mode's steps, then the exit path, whatever ends them."""
        try:
            self.attempted = True
            if self.args.stored is not None:
                self.stored()
            else:
                self.realtime()
            self.say("the run is over; the exit path follows: abort, drain, Command 7, and a reset if the "
                     "unit is not idle")
        finally:
            if self.attempted:
                for _ in range(3):
                    try:
                        self.finish()
                        break
                    except KeyboardInterrupt:  # a signal landed before finish could ignore them; they are
                        pass                   # ignored now, so the path begins again

    def command_3(self, count):
        """Command 3 with the sample time as typed. From the moment it is attempted, the run is the script's own."""
        facts = self.session.facts
        self.stream.origin = CLOCK.now()
        if not self.session.send(self.setup_number, self.args.sample_time, count, self.trigger):
            raise Refused(f"Command 3 was taken in part, so the unit may or may not hold a setup "
                          f"({facts.cite('command.data_collection_setup')})")

    def look(self, values, after):
        """What Command 7 showed after a step: a non-zero error register is recorded and the run goes on, and the
        state is printed."""
        facts = self.session.facts
        error = values[self.error_place - 1]
        if float(error) != 0:
            self.run.findings.append(f"the error register is {error} after {after} "
                                     f"({facts.cite('status.error_position')}); the run went on")
        self.say(f"after {after}: error register {error}; " + state_line(decode_state(values, facts)))

    def stored(self):
        session, facts, say = self.session, self.session.facts, self.say
        points, sample = int(self.args.stored), self.args.sample_time
        self.command_3(points)
        say(f"Command 3 sent: {points} points, sample time {sample} s, starting at once; the run is the script's "
            f"own from here")
        others = []
        self.look(read_status(session, self.stream, others), "Command 3")
        self.others(others, "Command 3's Command 7")
        wait = points * float(sample) + STORED_MARGIN
        left = wait - (CLOCK.now() - self.stream.origin)
        say(f"waiting {max(left, 0):.2f} s more: {points} x {sample} s and a margin of {STORED_MARGIN} s; the "
            f"script does not wait for done")
        if left > 0:
            CLOCK.sleep(left)
        others = []
        self.look(read_status(session, self.stream, others), "the wait")
        self.others(others, "the wait's Command 7")
        if not session.send_text(self.get_text, "the data request"):
            raise Refused("the data request was taken in part")
        say("sent the data request, g and a carriage return")
        packets = reply_packets(points, facts)
        seconds = REPLY_BASE_SECONDS + packets * PACKET_SECONDS
        found, before = [], self.stream.packets

        def first(record):
            found.append(record)
            return True

        reason = self.stream.read(seconds, packets, first, stop_on_timeout=True)
        if not found:
            if reason == "timeout" and self.stream.packets == before:
                raise Refused(f"no reply to the data request began within {session.timeout_ms} ms of waiting "
                              f"{wait:.2f} s after Command 3; the run's points are lost when the exit path "
                              f"aborts it, and no recording shows a run longer than 1.1 s")
            if reason == "timeout":
                raise Refused(f"the reply to the data request stopped after {len(self.stream.buffer)} bytes without "
                              f"its end ({facts.cite('reply.terminator')})")
            bound = f"{seconds:.0f} s" if reason == "time" else f"{packets} packets"
            raise Refused(f"no end of the reply to the data request within {bound} "
                          f"({facts.cite('reply.terminator')})")
        try:
            values = values_of(found[0].body, facts)
        except Refused as why:
            raise Refused(f"the reply to the data request is not one list of values: {why}") from None
        if len(values) != points:
            raise Refused(f"the reply to the data request holds {len(values)} values, not the run's {points}")
        shown = f"{values[0]} to {values[-1]}" if len(values) > 1 else values[0]
        say(f"the data request returned {len(values)} values, {shown}, whole in {self.stream.packets - before} "
            f"packets")

    def realtime(self):
        session, say = self.session, self.say
        seconds, sample = getattr(self.args, "for"), self.args.sample_time
        bound, ceiling = realtime_bound(seconds, sample)
        self.command_3(self.realtime_points)
        say(f"Command 3 sent: real time, sample time {sample} s, starting at once, for {seconds:.15g} s; the run "
            f"is the script's own from here")
        before = []
        status = None
        try:
            status = read_status(session, self.stream, before)
        finally:
            for record in before:  # whatever came first is a sample, kept as one
                self.take(record)
        self.look(status, "Command 3")
        left = seconds - (CLOCK.now() - self.stream.origin)
        reason = self.stream.read(max(left, 0), bound - self.stream.packets, self.take) if left > 0 else "time"
        held = self.stream.leftover()
        if reason == "packets":
            what = (f"the ceiling of {REALTIME_PACKET_CEILING} packets (REALTIME_PACKET_CEILING), which holds "
                    f"whatever the sample time is" if ceiling else
                    f"{bound} packets, twice what a sample time of {sample} s allows in {seconds:.15g} s, and "
                    f"{REALTIME_SLACK_PACKETS} more")
            raise Refused(f"{self.samples} samples came, and then {what} were read before the {seconds:.15g} s ended")
        if held:
            raise Refused(f"the reading ended inside a record: {len(held)} bytes with no end, {held.hex(' ')}")
        say(f"{self.samples} samples came in {seconds:.15g} s since Command 3, in {self.stream.packets} packets")

    def take(self, record):
        """A real-time sample: one braced list of two values, CH1's and the time since the one before. Printed
        with its arrival time since Command 3. Refused by name when it is anything else."""
        facts = self.session.facts
        try:
            values = values_of(record.body, facts)
        except Refused as why:
            raise Refused(f"a record that is no sample, {record.body!r}: {why}") from None
        if len(values) != SAMPLE_VALUES:
            raise Refused(f"a record that is no sample, {record.body!r}: it holds {len(values)} values, not "
                          f"{SAMPLE_VALUES}, CH1's and the time since the sample before")
        self.samples += 1
        self.say(f"{self.samples:>7}  {record.at:9.3f} s  CH1 {values[0]}  time since the one before {values[1]}")

    def others(self, records, where):
        for record in records:
            self.say(f"a record came with {where}: {record.body!r}")

    # -- the exit path, taken by every way out of a run of the script's own ---------------------------
    def finish(self):
        """The abort, the drain, Command 7, Command 0 if the unit is not idle, Command 7 again, and the owner's
        recovery named if the unit is still not idle. Nothing in it raises out of it, and Ctrl-C, SIGHUP and
        SIGTERM are ignored while it runs and until main restores them, after the trace is written."""
        ignore_signals()
        try:
            self.path()
        except BaseException as exc:  # the one place a path step's own failure is caught, so that none leaves
            try:
                self.run.trouble.append(f"the exit path met {describe(exc)}; recovery may be the owner's: "
                                        f"{OWNER_RECOVERY}")
            except BaseException:
                pass

    def path(self):
        session, run = self.session, self.run
        facts = session.facts
        say = hushed(self.say)
        try:  # 1. the abort goes before anything is printed
            sent = bool(session.send(*self.abort))
            if not sent:
                run.trouble.append("the abort was taken in part")
        except BaseException as exc:
            sent = False
            run.trouble.append(f"the abort was not sent: {describe(exc)}")
        say("sent the abort, Command 6 with abort_sampling; draining" if sent else
            "THE ABORT FAILED; draining anyway")
        try:  # 2. the drain
            drained = []
            reason = self.stream.read(DRAIN_SECONDS, DRAIN_PACKETS, lambda record: drained.append(record) or False,
                                      quiet=DRAIN_QUIET_SECONDS)
            held = self.stream.leftover()
            say(f"the drain ended by {reason}: {len(drained)} records and {len(held)} bytes held with no end")
            for record in drained[:10]:
                say(f"  drained at {record.at:.3f} s: {record.body!r}")
            if held:
                say(f"  drained, no end: {held.hex(' ')}")
            if reason in ("time", "packets"):
                bound = f"{DRAIN_SECONDS} s" if reason == "time" else f"{DRAIN_PACKETS} packets"
                run.trouble.append(f"the drain ended at its bound of {bound}, not by falling quiet: the unit was "
                                   f"still sending after the abort")
        except BaseException as exc:
            run.trouble.append(f"the drain met {describe(exc)}")
        state = self.read_state(say, "the abort")  # 3. Command 7
        if state is None or state[0] != "status.state_idle" or state[2]:
            seen = "could not be read" if state is None else (label(state[0]) + (" with data not yet retrieved" if state[2] else ""))
            say(f"the unit {seen}; resetting it, Command 0 (the run is the script's own)")
            try:  # 4. Command 0
                session.send(self.reset)
                session.quiet("Command 0 after the run")
            except BaseException as exc:
                run.trouble.append(f"the reset met {describe(exc)}")
            state = None
            for attempt in range(RETRIES + 1):  # 5. Command 7 again, as settled reads it
                if attempt:
                    CLOCK.sleep(RETRY_SECONDS)
                state = self.read_state(say, "the reset")
                if state is not None and state[0] not in WAITING:
                    break
            if state is None or state[0] != "status.state_idle":  # 6.
                say(f"THE UNIT IS NOT IDLE after its own run's exit path. Recovery is the owner's: hold Start/Stop for "
                    f"5 seconds (page 79, firmware 6.022 or newer), or power-cycle it")
                run.trouble.append("the unit was not idle at the end of the exit path; " + OWNER_RECOVERY)

    def read_state(self, say, after):
        """Command 7 through the stream reader, its state decoded: None when it could not be read or placed."""
        facts = self.session.facts
        others = []
        try:
            values = read_status(self.session, self.stream, others)
            state = decode_state(values, facts)
            say(f"after {after}: error register {values[self.error_place - 1]}; " + state_line(state))
        except Refused as why:
            say(f"Command 7 after {after} could not be read: {why}")
            state = None
        except BaseException as exc:
            self.run.trouble.append(f"Command 7 after {after} met {describe(exc)}")
            state = None
        for record in others:
            say(f"  a record came before Command 7's reply: {record.body!r}")
        return state


OWNER_RECOVERY = "hold Start/Stop down for 5 seconds (page 79), or power-cycle the unit"


def collect(session, first, args, say, run):
    """--stored and --realtime: the guard, the reset and Command 1 as --read-ch1 makes them, then the run."""
    prepare_ch1(session, first, args.discard, say, args.operation, args.order)
    Collection(session, args, say, run).go()


def libusb_of(backend):
    """The backend's name, with libusb's version where it can be read."""
    module = type(backend).__module__
    if not module.endswith("libusb1"):
        return module.rsplit(".", 1)[-1]
    try:
        import ctypes

        class Version(ctypes.Structure):
            _fields_ = [("major", ctypes.c_uint16), ("minor", ctypes.c_uint16), ("micro", ctypes.c_uint16),
                        ("nano", ctypes.c_uint16), ("rc", ctypes.c_char_p), ("describe", ctypes.c_char_p)]

        get_version = backend.lib.libusb_get_version
        get_version.restype = ctypes.POINTER(Version)
        get_version.argtypes = []
        version = get_version().contents
        return f"libusb {version.major}.{version.minor}.{version.micro}"
    except Exception as exc:  # the version is a courtesy; when it cannot be read, the trace says so
        return f"libusb, version not read ({type(exc).__name__})"


def stack_of(backend):
    describe = getattr(backend, "describe", None)
    end = describe() if callable(describe) else libusb_of(backend)
    return f"python {platform.python_version()}, pyusb {usb.__version__}, {end}"


def os_name():
    """The operating system and its version, and nothing that names the machine or its user."""
    system = platform.system()
    if system == "Darwin":
        return f"macOS {platform.mac_ver()[0]}"
    if system == "Windows":
        return f"Windows {platform.release()} ({platform.version()})"
    if system == "Linux":
        return f"Linux {platform.release()}"
    return platform.platform(terse=True)


class Run:
    """What one run gathers: its transfers, what it read, and what it refused or found."""

    def __init__(self):
        self.transfers, self.findings = [], []
        self.trouble = []  # what a run of the script's own met in its exit path: the status is 1 if any
        self.mode = None   # the trace note's words for --stored or --realtime, as typed
        self.firmware, self.stack, self.refusal = "unknown", None, None
        self.configured_here, self.descriptors = False, {}


def phase0(facts, args, backend, say, run):
    """Command 7, and whatever else args asks for, gathered into run, which main writes out
    whatever ends the run."""
    start = time.monotonic_ns()

    def record(direction, data):
        run.transfers.append((direction, (time.monotonic_ns() - start) // 1000, bytes(data)))

    device = None
    try:
        device = find_labpro(facts, backend)
        run.stack = stack_of(device.backend)
        say(f"found the LabPro on bus {device.bus}, address {device.address}")
        interface, inward, outward, run.configured_here = bulk_pair(device, facts)
        if run.configured_here:
            say("pyusb could not read the active configuration, so the script set the device's first")
        say(f"bulk IN {inward.bEndpointAddress:#04x} and OUT {outward.bEndpointAddress:#04x} "
            f"on interface {interface.bInterfaceNumber}, {inward.wMaxPacketSize}-byte packets")
        if args.descriptors:
            run.descriptors = read_descriptors(device)
            say("descriptors: " + "; ".join(f"{key} {value if len(value) < 40 else f'{len(value.split())} bytes'}"
                                            for key, value in run.descriptors.items()))
        try:
            if device.is_kernel_driver_active(interface.bInterfaceNumber):
                raise Refused(f"a kernel driver holds interface {interface.bInterfaceNumber}; "
                              f"this script does not detach it")
        except NotImplementedError:
            pass
        usb.util.claim_interface(device, interface)
        session = Session(device, inward, outward, facts, args.form, args.timeout_ms, record, run.findings, say)
        start = time.monotonic_ns()
        values = session.status()
        run.firmware = values[facts["status.software_id_position"] - 1]
        say("the reply's values, in order (protocol/REFERENCE.md names them):")
        for place, value in enumerate(values, start=1):
            say(f"  {place:>2}  {value}")
        try:
            say(state_line(decode_state(values, facts)))
        except Refused as why:
            if args.read_ch1:
                raise  # the guard refuses it, as it always did
            say(f"state: {why}; the run goes on")
        if args.read_ch1:
            read_ch1(session, values, args.discard, args.every, args.readings, getattr(args, "for"), say,
                     args.operation, args.order)
        elif args.stored is not None or args.realtime:
            collect(session, values, args, say, run)
    except Refused as why:
        run.refusal = str(why)
    except usb.core.USBError as exc:
        run.refusal = f"pyusb reported a USB error: {exc}"
    except NotImplementedError as exc:
        run.refusal = (f"the USB backend cannot do that on this host ({exc}); on Windows, the LabPro needs "
                       f"the WinUSB driver, as tools/bench/README.md says")
    except Stopped as why:
        run.refusal = f"stopped by {why}; the transfers made so far are kept"
    except KeyboardInterrupt:
        run.refusal = "stopped by the operator (Ctrl-C); the transfers made so far are kept"
    finally:
        if isinstance(say, Printer):
            say.raising = False  # what is printed from here on never stops anything
        if device is not None:
            usb.util.dispose_resources(device)


def check_out(path, root, backend):
    """Where the trace goes, or Refused: never over a file, never among the fixtures, and
    never among the recordings when the device is the fake."""
    out = Path(path).resolve()
    if out.exists():
        raise Refused(f"{path} exists, and this script never writes over a file")
    if not out.parent.is_dir():
        raise Refused(f"{path}: its folder does not exist")
    if out.is_relative_to((root / "protocol" / "fixtures").resolve()):
        raise Refused("what this script writes is a recording, and protocol/fixtures/ holds fixtures only")
    if out.is_relative_to((root / "protocol" / "traces").resolve()) and getattr(backend, "fake", False):
        raise Refused("a trace made against the fake backend is not a recording, "
                      "so it does not go in protocol/traces/")
    return out


def write_trace(out, began, run, form, applied=None, meter=None):
    note = f"Command 7 framed as {form}"
    if run.configured_here:
        note += "; pyusb could not read the active configuration, so the script set the device's first before it"
    if applied is not None:
        note += f"; applied {applied} V"
    if meter is not None:
        note += f"; meter {meter} V"
    if run.mode is not None:
        note += f"; {run.mode}"
    header = {"date": began.isoformat(timespec="seconds"), "os": os_name(), "stack": run.stack,
              "firmware": run.firmware, "note": note, **run.descriptors}
    data = traces.write("trace", header, run.transfers).encode("utf-8")
    with open(out, "xb") as handle:
        handle.write(data)
    return hashlib.sha256(data).hexdigest()


def seconds(text):
    """A finite number of seconds, 0 or more."""
    try:
        value = float(text)
    except ValueError:
        value = math.nan
    if not math.isfinite(value) or value < 0:
        raise argparse.ArgumentTypeError(f"{text!r} is not a finite number of seconds, 0 or more")
    return value


def interval(text):
    """--every's seconds: from 0 to MAX_EVERY."""
    value = seconds(text)
    if value > MAX_EVERY:
        raise argparse.ArgumentTypeError(f"{text!r} is more than {MAX_EVERY} seconds, the longest interval "
                                         f"--every takes")
    return value


def duration(text):
    """--for's seconds: a finite number above 0."""
    value = seconds(text)
    if value <= 0:
        raise argparse.ArgumentTypeError(f"{text!r} is not a number of seconds above 0")
    return value


def reading_count(text):
    """--readings: a whole number, 1 or more."""
    try:
        value = int(text)
    except ValueError:
        value = 0
    if value < 1:
        raise argparse.ArgumentTypeError(f"{text!r} is not a whole number of readings, 1 or more")
    return value


def volts(text):
    """--applied's and --meter's number: an optional minus sign, digits, and optionally a point and more
    digits, at most NUMBER_LENGTH characters. It is kept as typed."""
    if len(text) > NUMBER_LENGTH or not NUMBER.fullmatch(text):
        raise argparse.ArgumentTypeError(f"{text!r} is not a plain number of volts: an optional minus sign, digits, "
                                         f"and optionally a point and more digits, at most {NUMBER_LENGTH} characters")
    return text


def sample_time(text):
    """--sample-time's seconds: a plain number, checked as --applied's volts are, and kept as typed, since it
    is sent as typed. Its range is checked against the facts once they are read."""
    if len(text) > NUMBER_LENGTH or not NUMBER.fullmatch(text):
        raise argparse.ArgumentTypeError(f"{text!r} is not a plain number of seconds: an optional minus sign, "
                                         f"digits, and optionally a point and more digits, at most "
                                         f"{NUMBER_LENGTH} characters")
    return text


def collection_problem(args):
    """Why --stored, --realtime and the options that go with them do not fit together, or None. Nothing here
    needs the facts."""
    stored, realtime = args.stored is not None, args.realtime
    if not (stored or realtime):
        return "--sample-time goes with --stored or --realtime" if args.sample_time is not None else None
    mode = "--stored" if stored else "--realtime"
    seconds = getattr(args, "for")
    if stored and realtime:
        return "--stored and --realtime exclude each other"
    if args.read_ch1:
        return f"{mode} and --read-ch1 exclude each other"
    if args.every is not None or args.readings is not None:
        return f"{mode} takes neither --every nor --readings"
    if args.form != "s-cr":
        return f"{mode} goes only with --form s-cr, the only framing recorded for Command 3 and the abort"
    if args.timeout_ms < 1:
        return f"{mode} needs --timeout-ms of at least 1: libusb reads a 0 as a read that never times out"
    if args.sample_time is None:
        return f"{mode} needs --sample-time"
    if realtime and seconds is None:
        return "--realtime needs --for SECONDS"
    if stored and seconds is not None:
        return "--stored takes no --for: it lasts its points times --sample-time"
    return None


def collection_range_problem(args, facts):
    """Why POINTS, S or the run's length is out of range, or None. Every bound is a fact or MAX_RUN_SECONDS."""
    points = None
    if args.stored is not None:
        limit = min(facts["buffer.points"], facts["collection.max_points"])
        if not WHOLE.fullmatch(args.stored) or not 1 <= int(args.stored) <= limit:
            return (f"--stored takes a whole number of points from 1 to {limit}, the lower of "
                    f"{facts.cite('buffer.points')} and {facts.cite('collection.max_points')}; "
                    f"{args.stored!r} is not")
        points = int(args.stored)
    low, high = facts["collection.sample_time_min"], facts["collection.sample_time_max"]
    try:
        sample = Decimal(args.sample_time)
        outside = not Decimal(repr(low)) <= sample <= Decimal(repr(high))
    except InvalidOperation:
        outside = True
    if outside:
        return (f"--sample-time {args.sample_time} is outside {low} to {high} seconds "
                f"({facts.cite('collection.sample_time_min')}; {facts.cite('collection.sample_time_max')})")
    length = sample * points if points is not None else Decimal(repr(getattr(args, "for")))
    if length > MAX_RUN_SECONDS:
        return (f"a run of {length.normalize():f} seconds is longer than {MAX_RUN_SECONDS}, the most this script "
                f"runs (MAX_RUN_SECONDS)")
    return None


def mode_note(args):
    """The trace note's words for the mode and its parameters, as typed."""
    if args.stored is not None:
        return f"stored run: --stored {args.stored} --sample-time {args.sample_time}"
    return f"real-time run: --realtime --sample-time {args.sample_time} --for {getattr(args, 'for'):.15g}"


def main(argv=None, backend=None, stdout=None, root=ROOT):
    """Run Phase 0's steps; backend and root are for tests, which pass the fake and a scratch folder.
    The handlers for Ctrl-C, SIGHUP and SIGTERM that a run of its own installs are put back on every return."""
    saved = {}
    try:
        return run_script(argv, backend, stdout, root, saved)
    finally:
        restore_signals(saved)


def run_script(argv, backend, stdout, root, saved):
    stdout = stdout or sys.stdout

    def say(line):
        print(line, file=stdout)

    parser = argparse.ArgumentParser(description="Phase 0 with a LabPro: Command 7, CH1, recorded.")
    parser.add_argument("--out", required=True, help="where the trace goes; never an existing file")
    parser.add_argument("--form", choices=FORMS, default="s-cr", help="how every command is framed (default s-cr)")
    parser.add_argument("--timeout-ms", type=int, default=TIMEOUT_MS, help="how long one transfer waits")
    parser.add_argument("--libusb", metavar="LIB", help="load libusb from this path, where pyusb cannot find it")
    parser.add_argument("--descriptors", action="store_true", help="record the device's descriptors and strings")
    parser.add_argument("--read-ch1", action="store_true", help="go on to reset, set up and read CH1")
    parser.add_argument("--discard", action="store_true", help="reset even when data is not yet retrieved")
    parser.add_argument("--operation", choices=tuple(OPERATIONS),
                        help="Command 1's operation: auto-id (default) or voltage, the 0 to 5 V operation")
    parser.add_argument("--order", choices=ORDERS,
                        help="Command 1's order of channel and operation: channel-first (default) or operation-first")
    parser.add_argument("--applied", type=volts, metavar="VOLTS", help="the voltage set on the supply, for the trace's note")
    parser.add_argument("--meter", type=volts, metavar="VOLTS", help="a meter's reading, for the trace's note")
    parser.add_argument("--every", type=interval, metavar="SECONDS", help="then read CH1 at this interval")
    parser.add_argument("--readings", type=reading_count, metavar="N", help="with --every, stop after N readings")
    parser.add_argument("--for", type=duration, metavar="SECONDS",
                        help="with --every, stop after this long; with --realtime, the run's length")
    parser.add_argument("--stored", metavar="POINTS", help="the LabPro's own stored run of POINTS points, then g")
    parser.add_argument("--realtime", action="store_true", help="the LabPro's own real-time run, for --for seconds")
    parser.add_argument("--sample-time", type=sample_time, metavar="S",
                        help="with --stored or --realtime, the seconds between samples, sent as typed")
    args = parser.parse_args(argv)
    problem = collection_problem(args)
    if problem:
        parser.error(problem)
    collecting = args.stored is not None or args.realtime
    if (args.discard or args.every is not None) and not (args.read_ch1 or collecting):
        parser.error("--discard and --every go with --read-ch1")
    for option in ("operation", "order", "applied", "meter"):
        if getattr(args, option) is not None and not (args.read_ch1 or collecting):
            parser.error(f"--{option} goes with --read-ch1")
    args.operation, args.order = args.operation or "auto-id", args.order or "channel-first"
    if args.every is not None and args.readings is None and getattr(args, "for") is None:
        parser.error("--every needs --readings or --for, so that it ends")
    if (args.readings is not None or getattr(args, "for") is not None) and args.every is None and not collecting:
        parser.error("--readings and --for go with --every")
    if usb is None:
        say("refused: pyusb is not installed here; tools/bench/README.md says how to install it")
        return 1
    facts = Facts(root)
    if collecting:
        missing = [name for name in COLLECTION_FACTS if name not in facts.tables]
        if missing:  # before any device is opened, so that no fact can be missing inside the exit path
            say(f"refused: the facts file lacks {', '.join(missing)}")
            return 1
        problem = collection_range_problem(args, facts)
        if problem:
            parser.error(problem)
    began = datetime.datetime.now().astimezone()
    try:
        out = check_out(args.out, root, backend)
    except Refused as why:
        say(f"refused: {why}")
        return 1
    if args.libusb and backend is None:
        backend = usb.backend.libusb1.get_backend(find_library=lambda name: args.libusb)
        if backend is None:
            say(f"refused: libusb could not be loaded from {args.libusb}")
            return 1
    run = Run()
    if collecting:
        run.mode = mode_note(args)
        say = Printer(stdout)  # a closed pipe then ends the run by its exit path, and the exit path goes on
        install_signals(saved)
    try:
        phase0(facts, args, backend, say, run)
    finally:
        # Whatever ends the run, the transfers made so far are written. An error the script does not
        # name then goes on, with its traceback.
        if run.transfers:
            digest = write_trace(out, began, run, args.form, args.applied, args.meter)
            say(f"wrote {len(run.transfers)} transfers to {args.out}")
            say(f"its SHA-256 is {digest}")
        else:
            say("no transfer was made, so no trace was written")
    for finding in run.findings:
        say(f"differs from the manual: {finding}")
    for trouble in run.trouble:
        say(f"exit path: {trouble}")
    if run.refusal:
        say(f"refused: {run.refusal}")
    return 1 if run.refusal or run.findings or run.trouble else 0


if __name__ == "__main__":
    sys.exit(main())
