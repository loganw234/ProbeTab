// The bench page's glue to the browser: its buttons, its log and its record. The steps are
// in session.ts and the evidence in record.ts, which the tests run on Node. This file is not
// tested on Node. The rehearsal (bench/rehearse.html) runs it in a browser against a simulated
// LabPro; against a LabPro, it first ran on 2026-11-25, in Chrome 158 on Windows.

import type { CollectionResult, CollectionRun } from "../protocol/collection.ts";
import { count } from "../protocol/facts.ts";
import { FORMS, StatusRefused, type Form } from "../protocol/status.ts";
import { WebUsbTransport, requestLabPro, type USBDeviceLike, type USBLike } from "../transport/webusb.ts";
import { BenchSession, checkCollection, checkLive, readCh1, runCollection, type Live } from "./session.ts";
import {
  RECORD_FORMAT, RecordingTransport, deviceString, hostOf, localDate, maskSerial,
  type BrowserRecord, type UADataLike,
} from "./record.ts";

/** The strings WebUSB gives a device, which webusb.ts's declarations leave out. */
interface NamedDevice extends USBDeviceLike {
  readonly manufacturerName?: string | null;
  readonly productName?: string | null;
  readonly serialNumber?: string | null;
}

const browser = navigator as unknown as { readonly usb?: USBLike; readonly userAgentData?: UADataLike };

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (found === null) {
    throw new Error(`the page has no element #${id}`);
  }
  return found as T;
}

const formChoice = element<HTMLSelectElement>("form");
const buttons = {
  connect: element<HTMLButtonElement>("connect"),
  status: element<HTMLButtonElement>("status"),
  read: element<HTMLButtonElement>("read"),
  stored: element<HTMLButtonElement>("stored"),
  realtime: element<HTMLButtonElement>("realtime"),
  stop: element<HTMLButtonElement>("stop"),
  save: element<HTMLButtonElement>("save"),
  disconnect: element<HTMLButtonElement>("disconnect"),
};
const discard = element<HTMLInputElement>("discard");
const every = element<HTMLInputElement>("every");
const readings = element<HTMLInputElement>("readings");
const seconds = element<HTMLInputElement>("seconds");
const points = element<HTMLInputElement>("points");
const storedTime = element<HTMLInputElement>("stored-time");
const realtimeTime = element<HTMLInputElement>("realtime-time");
const realtimeSeconds = element<HTMLInputElement>("realtime-seconds");
const log = element<HTMLPreElement>("log");
const table = element<HTMLTableSectionElement>("transfers");

function say(line: string): void {
  log.textContent += line + "\n";
  log.scrollTop = log.scrollHeight;
}

/** What one connection gathers, for the record the page saves. */
interface Connection {
  readonly transport: WebUsbTransport;
  readonly recording: RecordingTransport;
  readonly session: BenchSession;
  readonly date: string;
  readonly os: string;
  readonly stack: string;
  readonly form: Form;
  readonly manufacturer: string;
  readonly product: string;
  readonly serial: string;
  firmware: string;
  closed: boolean;
  readonly refusals: string[];
}

/** The page's one connection: a second needs the page reloaded, so that a record is never
 * replaced unsaved. */
let connection: Connection | null = null;
let busy = false;
let stopper: AbortController | null = null;
/** Whether a run of the LabPro's own collection is in progress: the tab must stay open and in view. */
let collecting = false;

function settle(): void {
  const open = connection !== null && !connection.closed;
  buttons.connect.disabled = busy || connection !== null;
  formChoice.disabled = busy || connection !== null;
  buttons.status.disabled = busy || !open;
  buttons.read.disabled = busy || !open;
  buttons.stored.disabled = busy || !open;
  buttons.realtime.disabled = busy || !open;
  buttons.disconnect.disabled = busy || !open;
  buttons.stop.disabled = stopper === null;
  buttons.save.disabled = busy || connection === null || connection.recording.transfers.length === 0;
}

function showTransfers(): void {
  const rows = connection?.recording.transfers ?? [];
  table.replaceChildren(...rows.map((transfer) => {
    const row = document.createElement("tr");
    const text = transfer.bytes === "" ? "" : String.fromCharCode(...transfer.bytes.split(" ").map((byte) => {
      const code = Number.parseInt(byte, 16);
      return code >= 0x20 && code < 0x7f ? code : 0xb7;
    }));
    for (const cell of [transfer.direction, transfer.ms.toFixed(1), transfer.bytes, text]) {
      const data = document.createElement("td");
      data.textContent = cell;
      row.append(data);
    }
    return row;
  }));
}

/** Runs one step at a time: a second click while a step runs does nothing. Whatever a step
 * refuses is said and kept in the record. */
async function step(work: (open: Connection | null) => Promise<void>): Promise<void> {
  if (busy) {
    return;
  }
  busy = true;
  settle();
  try {
    await work(connection);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    say(`refused: ${message}`);
    connection?.refusals.push(message);
  } finally {
    busy = false;
    stopper = null;
    showTransfers();
    settle();
  }
}

function showStatus(values: readonly string[]): void {
  say("Command 7's values, in order (protocol/REFERENCE.md names them):");
  values.forEach((value, index) => say(`  ${String(index + 1).padStart(2)}  ${value}`));
}

buttons.connect.addEventListener("click", () => void step(async () => {
  const usb = browser.usb;
  if (usb === undefined) {
    throw new Error("this browser offers no WebUSB on this page, and the bench page needs it; Chrome and Edge have WebUSB");
  }
  const device = await requestLabPro(usb) as NamedDevice;
  const transport = new WebUsbTransport(device);
  const recording = new RecordingTransport(transport);
  await recording.open();
  const host = await hostOf(browser.userAgentData);
  const form = formChoice.value as Form;
  const open: Connection = {
    transport, recording, session: new BenchSession(recording, { form, say }),
    date: localDate(new Date()), os: host.os, stack: host.stack, form,
    manufacturer: deviceString(device.manufacturerName), product: deviceString(device.productName),
    serial: maskSerial(deviceString(device.serialNumber)), firmware: "unknown", closed: false, refusals: [],
  };
  connection = open;
  say(`connected: ${open.manufacturer}, ${open.product}, serial ${open.serial}; ${open.stack} on ${open.os}`);
  if (transport.configuredHere) {
    say("no configuration was active, so the page selected the device's first");
  }
  recording.start();
  const values = await open.session.status();
  open.firmware = values[count("status.software_id_position") - 1] ?? "unknown";
  showStatus(values);
}));

buttons.status.addEventListener("click", () => void step(async (open) => {
  if (open !== null && !open.closed) {
    showStatus(await open.session.status());
  }
}));

function number(input: HTMLInputElement): number | undefined {
  return input.value.trim() === "" ? undefined : Number(input.value);
}

buttons.read.addEventListener("click", () => void step(async (open) => {
  if (open === null || open.closed) {
    return;
  }
  const interval = number(every);
  let live: Live | undefined;
  if (interval !== undefined) {
    stopper = new AbortController();
    const wanted = number(readings);
    const limit = number(seconds);
    live = {
      every: interval,
      signal: stopper.signal,
      ...(wanted === undefined ? {} : { readings: wanted }),
      ...(limit === undefined ? {} : { seconds: limit }),
    };
    checkLive(live);
    settle();
  }
  const first = await open.session.status();
  const ch1 = await readCh1(open.session, first, { discard: discard.checked, ...(live === undefined ? {} : { live }) });
  say(`read ${ch1.live.length} live readings${ch1.stopped ? ", then stopped" : ""}`);
  for (const finding of open.session.findings) {
    say(`differs from the manual: ${finding}`);
  }
}));

/** A run's totals, and what the exit path met. A refusal that ended the run is thrown, so that the
 * step says it and the record keeps it. Nothing here runs while a run reads: the run's loop does no
 * page work, and its log lines come in batches (collection.ts). */
function report(open: Connection, result: CollectionResult | null): void {
  if (result === null) {
    say("stopped before Command 3: no run was started, and nothing more was sent");
    return;
  }
  if (result.kind === "stored") {
    say(`stored run: ${result.values.length} values${result.stopped ? ", then stopped" : ""}`);
    if (result.values.length > 0) {
      say(result.values.join(", "));
    }
  } else {
    const rate = result.ratePerSecond === null ? "no rate" : `${result.ratePerSecond.toFixed(1)} samples a second on arrival`;
    say(`real-time run: ${result.samples.length} samples, ${result.skipped} skipped by the LabPro, ${rate}`
      + `${result.stopped ? ", then stopped" : ""}`);
  }
  if (result.drained.length > 0) {
    say(`the drain after the abort read ${result.drained.length} records`);
  }
  say(result.idle ? "the unit ended idle" : "THE UNIT DID NOT END IDLE; see the exit path's lines above");
  for (const trouble of result.trouble) {
    say(`exit path: ${trouble}`);
    open.refusals.push(`exit path: ${trouble}`);
  }
  for (const finding of open.session.findings) {
    say(`differs from the manual: ${finding}`);
  }
  if (result.refusal !== null) {
    throw new StatusRefused(result.refusal);
  }
}

/** A stored or real-time run: its inputs are checked before Command 7, as a live reading's are, and
 * the run takes the exit path however it ends. */
async function collection(open: Connection | null, run: CollectionRun): Promise<void> {
  if (open === null || open.closed) {
    return;
  }
  checkCollection(open.session, run);
  stopper = new AbortController();
  collecting = true;
  settle();
  try {
    const first = await open.session.status();
    report(open, await runCollection(open.session, first, run, { discard: discard.checked, signal: stopper.signal }));
  } finally {
    collecting = false;
  }
}

buttons.stored.addEventListener("click", () => void step((open) => collection(open, {
  kind: "stored", points: points.value.trim(), sampleTime: storedTime.value.trim(),
})));

buttons.realtime.addEventListener("click", () => void step((open) => collection(open, {
  kind: "realtime", sampleTime: realtimeTime.value.trim(),
  seconds: realtimeSeconds.value.trim() === "" ? Number.NaN : Number(realtimeSeconds.value),
})));

// A closed tab or a navigation cannot run the exit path, so a run that is the page's own asks first.
// It cannot stop a tab that is killed, and it cannot recover a write that hangs.
window.addEventListener("beforeunload", (event) => {
  if (collecting) {
    event.preventDefault();
    event.returnValue = "";
  }
});

buttons.stop.addEventListener("click", () => {
  stopper?.abort();
});

buttons.save.addEventListener("click", () => {
  const open = connection;
  if (open === null) {
    return;
  }
  const record: BrowserRecord = {
    format: RECORD_FORMAT, date: open.date, os: open.os, stack: open.stack, firmware: open.firmware,
    form: open.form, manufacturer: open.manufacturer, product: open.product, serial: open.serial,
    refusals: [...open.refusals], findings: [...open.session.findings], transfers: [...open.recording.transfers],
  };
  const blob = new Blob([JSON.stringify(record, null, 2) + "\n"], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `probetab-bench-${open.date.replaceAll(":", "-")}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  say(`handed ${record.transfers.length} transfers to the browser to save as ${link.download}; `
    + `the browser may ask first`);
});

buttons.disconnect.addEventListener("click", () => void step(async (open) => {
  if (open !== null && !open.closed) {
    open.closed = true;
    await open.recording.close();
    say("closed the connection; the record stays until the page is reloaded");
  }
}));

for (const form of FORMS) {
  const option = document.createElement("option");
  option.value = form;
  option.textContent = form;
  formChoice.append(option);
}
say(`ready: choose the framing (${FORMS[0]} is the bench script's default), then Connect`);
settle();
