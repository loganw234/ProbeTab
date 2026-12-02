// The classroom screen's glue to the browser: it copies the view into the page and passes the
// buttons on to the collector. The logic is in collector.ts, view.ts and labpro.ts, which the tests
// run on Node. This file is not tested on Node, and most of it has never run. On 2026-11-19 an
// earlier form of it ran once in a headless Edge, driven over the DevTools protocol by a throwaway
// script that is not kept: practice, Start, Stop, Save, the °F box, a reload that restored the run,
// and Clear with a no and a yes (MEASURED). What was added after that, its connection to a LabPro,
// has run in no browser: the chooser, opening the device, the disconnect event, the prompt before a
// tab with a run goes, the problem line, the hidden °F box and the switch of the labels to volts.
// Nor has any of it run on a phone, with a screen reader, on a Chromebook or in a second tab.

import { text } from "../protocol/facts.ts";
import { WebUsbTransport, requestLabPro, type USBDeviceLike, type USBLike } from "../transport/webusb.ts";
import { Collector } from "./collector.ts";
import { fileName, toCsv } from "./csv.ts";
import { History } from "./history.ts";
import { channelLabel, connectLabPro } from "./labpro.ts";
import { PracticeSource } from "./practice.ts";
import { viewOf } from "./view.ts";
import {
  DEFAULT_SETTINGS, EVERY_CHOICES, FOR_CHOICES, NO_CHOICE, NO_WEBUSB, describeError, duration, screenProblem, wontOpen,
} from "./words.ts";
import type { ReadingSource } from "./types.ts";
import type { View } from "./view.ts";

/** What the page needs of a device in navigator.usb's disconnect event. */
interface UnpluggedDevice {
  readonly vendorId?: number;
  readonly productId?: number;
  readonly serialNumber?: string | null;
}

/** What the page needs of navigator.usb beyond requesting a device: its disconnect event. */
interface UsbEvents {
  addEventListener(type: "disconnect", listener: (event: { readonly device: UnpluggedDevice }) => void): void;
}

const usb = (navigator as unknown as { readonly usb?: USBLike & UsbEvents }).usb;

function el<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (found === null) {
    throw new Error(`the page has no element #${id}`);
  }
  return found as T;
}

const parts = {
  banner: el("banner"),
  chips: el("chips"),
  message: el("message"),
  powerBlock: el("power-block"),
  powerLead: el("power-lead"),
  powerDetail: el("power-detail"),
  connectNote: el("connect-note"),
  problem: el("problem"),
  problemPlain: el("problem-plain"),
  problemReason: el("problem-reason"),
  connect: el<HTMLButtonElement>("btn-connect"),
  practice: el("btn-practice"),
  settings: el("settings"),
  start: el("btn-start"),
  progress: el("progress-wrap"),
  stop: el("btn-stop"),
  save: el("btn-save"),
  another: el("btn-another"),
  clear: el("btn-clear"),
  clearNote: el("clear-note"),
  big: el("big"),
  bigUnit: el("big-unit"),
  sub: el("sub"),
  pill: el("pill"),
  quantity: el("quantity"),
  nowSection: el("now-section"),
  unitBox: el("unit-box"),
  graph: el("graph"),
  graphCaption: el("graph-caption"),
  tableCaption: el("table-caption"),
  tempHeader: el("th-temp"),
  rows: el("rows"),
  storageLine: el("storage-line"),
};
const every = el<HTMLSelectElement>("sel-every");
const length = el<HTMLSelectElement>("sel-for");
const meter = el<HTMLProgressElement>("progress");
const meterLabel = el<HTMLLabelElement>("progress-label");
const unitF = el<HTMLInputElement>("unit-f");

function fill(select: HTMLSelectElement, choices: readonly number[], chosen: number): void {
  for (const seconds of choices) {
    const option = document.createElement("option");
    option.value = String(seconds);
    option.textContent = duration(seconds);
    option.selected = seconds === chosen;
    select.append(option);
  }
}
fill(every, EVERY_CHOICES, DEFAULT_SETTINGS.everySeconds);
fill(length, FOR_CHOICES, DEFAULT_SETTINGS.forSeconds);

/** The device the connected source is using, for the disconnect event. */
let device: UnpluggedDevice | null = null;

/**
 * The page's Connect: the browser's chooser, the transport, and the source's own Connect. Whatever the
 * person is told of a failure is a ScreenProblem, and a refused Connect closes the transport, so that a
 * second one can open it. The collector calls this from the click, and only from the step before
 * connecting, one at a time.
 */
function connectDevice(): Promise<ReadingSource> {
  if (usb === undefined) {
    return Promise.reject(screenProblem(NO_WEBUSB));
  }
  // The browser's chooser needs the click, so it is asked for before any await.
  return connectChosen(requestLabPro(usb));
}

async function connectChosen(chosen: Promise<USBDeviceLike>): Promise<ReadingSource> {
  let picked: USBDeviceLike;
  try {
    picked = await chosen;
  } catch (error) {
    throw error instanceof Error && error.name === "NotFoundError"
      ? screenProblem(NO_CHOICE)
      : screenProblem(wontOpen(describeError(error)));
  }
  const transport = new WebUsbTransport(picked);
  try {
    await transport.open();
  } catch (error) {
    await transport.close().catch(() => undefined);
    throw screenProblem(wontOpen(describeError(error)));
  }
  try {
    const source = await connectLabPro(transport, {
      confirm: (question) => window.confirm(question),
      // The run's log goes to the browser's console, never to the page.
      say: (line) => console.log(`ProbeTab: ${line}`),
    });
    device = picked;
    return source;
  } catch (error) {
    await transport.close().catch(() => undefined);
    throw error;
  }
}

const collector = new Collector({
  history: new History(() => window.localStorage),
  confirm: (question) => window.confirm(question),
  makePractice: () => new PracticeSource(),
  connectLabPro: connectDevice,
  now: () => new Date(),
});

usb?.addEventListener("disconnect", (event) => {
  const gone = event.device;
  const mine = device;
  if (
    mine !== null &&
    (gone === mine ||
      (gone.vendorId === mine.vendorId && gone.productId === mine.productId && gone.serialNumber === mine.serialNumber))
  ) {
    device = null;
    collector.disconnected();
  }
});

// A closed tab or a navigation cannot run the exit path, so a tab with a run, or its exit path, going
// asks first. It cannot stop a tab that is killed: the unit is then left collecting, and the next Connect
// is refused with the owner's recovery in words.
window.addEventListener("beforeunload", (event) => {
  if (collector.busy) {
    event.preventDefault();
    event.returnValue = "";
  }
});

function render(view: View): void {
  parts.banner.hidden = view.practiceBanner === null;
  parts.banner.textContent = view.practiceBanner ?? "";
  parts.chips.replaceChildren(
    ...view.chips.map((chip) => {
      const li = document.createElement("li");
      li.textContent = (chip.ok ? "✓ " : "") + chip.text;
      li.className = chip.ok ? "ok" : "";
      return li;
    }),
  );
  parts.message.textContent = view.message;
  parts.powerBlock.hidden = view.powerLead === null;
  parts.powerLead.textContent = view.powerLead ?? "";
  parts.powerDetail.textContent = view.powerDetail ?? "";
  parts.connectNote.hidden = view.connectNote === null;
  parts.connectNote.textContent = view.connectNote ?? "";
  // Words from the LabPro (a probe's name) are only ever set as text, never as markup.
  parts.problem.hidden = view.problem === null;
  parts.problemPlain.textContent = view.problem === null ? "" : view.problem.plain;
  parts.problemReason.hidden = view.problem === null || view.problem.reason === null;
  parts.problemReason.textContent = view.problem === null ? "" : view.problem.reason ?? "";
  parts.connect.hidden = !view.show.connect;
  parts.connect.disabled = view.connectDisabled;
  parts.practice.hidden = !view.show.practice;
  parts.settings.hidden = !view.show.settings;
  parts.start.hidden = !view.show.start;
  parts.progress.hidden = !view.show.progress;
  parts.stop.hidden = !view.show.stop;
  parts.save.hidden = !view.show.save;
  parts.another.hidden = !view.show.another;
  parts.clear.hidden = !view.show.clear;
  parts.clearNote.hidden = view.clearNote === null;
  parts.clearNote.textContent = view.clearNote ?? "";
  meter.value = view.progress.value;
  meter.max = Math.max(view.progress.max, 1);
  meterLabel.textContent = view.progress.label;
  parts.big.textContent = view.big;
  if (view.bigUnit === "") {
    parts.big.setAttribute("role", "img");
    parts.big.setAttribute("aria-label", "no reading yet");
  } else {
    parts.big.removeAttribute("role");
    parts.big.removeAttribute("aria-label");
  }
  parts.bigUnit.textContent = view.bigUnit;
  parts.sub.textContent = view.sub;
  parts.pill.hidden = view.pill === null;
  parts.pill.textContent = view.pill ?? "";
  parts.quantity.textContent = view.quantity;
  parts.nowSection.setAttribute("aria-label", view.sectionLabel);
  parts.unitBox.hidden = !view.showUnitChoice;
  parts.graph.innerHTML = view.graph;
  parts.graphCaption.textContent = view.graphCaption;
  parts.tableCaption.textContent = view.tableCaption;
  parts.tempHeader.textContent = view.tempHeader;
  parts.rows.replaceChildren(
    ...(view.emptyRow
      ? [emptyRow()]
      : view.rows.map((row) => {
          const tr = document.createElement("tr");
          if (row.newest) {
            tr.className = "newest";
          }
          for (const value of [row.time, row.value]) {
            const td = document.createElement("td");
            td.textContent = value;
            tr.append(td);
          }
          return tr;
        })),
  );
  unitF.checked = view.unitF;
  parts.storageLine.hidden = view.storageLine === null;
  parts.storageLine.textContent = view.storageLine ?? "";
}

function emptyRow(): HTMLElement {
  const tr = document.createElement("tr");
  tr.className = "empty";
  const td = document.createElement("td");
  td.colSpan = 2;
  td.textContent = "No readings yet.";
  tr.append(td);
  return tr;
}

function refresh(): void {
  render(
    viewOf(
      {
        phase: collector.phase,
        run: collector.run,
        restored: collector.restored,
        unit: collector.unit,
        storageOk: collector.storageOk,
        connected: collector.source !== null,
        connectedPractice: collector.source !== null && collector.source.practice,
        connecting: collector.connecting,
        problem: collector.problem,
        channel: channelLabel(),
        ...(collector.source === null ? {} : { connectedUnit: collector.source.unit }),
      },
      text("power.supply"),
    ),
  );
}

/** After a button hides itself, put the keyboard's place on the next step. */
function focusNext(): void {
  const next = { before: parts.practice, ready: parts.start, collecting: parts.stop, finished: parts.save }[collector.phase];
  next.focus();
}

let shownPhase = collector.phase;
let wasConnecting = false;
collector.subscribe(() => {
  refresh();
  if (collector.phase !== shownPhase) {
    shownPhase = collector.phase;
    focusNext();
  } else if (wasConnecting && !collector.connecting) {
    parts.connect.focus(); // a refused Connect: the keyboard's place goes back to it
  }
  wasConnecting = collector.connecting;
});

parts.connect.addEventListener("click", () => {
  // Nothing happens unless the screen is before connecting and not already connecting: a second click
  // would open a second chooser and a second transport.
  void collector.connectLabPro();
});
parts.practice.addEventListener("click", () => {
  collector.connectPractice();
});
parts.start.addEventListener("click", () => {
  collector.start({ everySeconds: Number(every.value), forSeconds: Number(length.value) });
});
parts.stop.addEventListener("click", () => {
  collector.stop();
});
parts.another.addEventListener("click", () => {
  collector.another();
});
parts.clear.addEventListener("click", () => {
  collector.clear();
});
unitF.addEventListener("change", () => {
  collector.setUnit(unitF.checked ? "F" : "C");
});
parts.save.addEventListener("click", () => {
  const run = collector.run;
  if (run === null) {
    return;
  }
  const blob = new Blob([toCsv(run, collector.unit)], { type: "text/csv;charset=utf-8" });
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = fileName(run);
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
});

refresh();
