// The gate's walk: drives the classroom screen (app/collect/) by keyboard alone in a headless Chrome or
// Edge, over the DevTools protocol, and says where focus is, what Chromium's accessibility tree holds,
// and what the live regions say, at each step. tools/check.py's `walk` check builds the screen, serves
// it, starts the browser and runs this file; its docstring says what the check holds and cannot see.
//
//   node walk.mjs --root <checkout> --ws <the browser's endpoint> --site <the page's URL> --temp <folder>
//   node walk.mjs --close <the browser's endpoint>        asks the browser to close itself, and ends
//
// It speaks the protocol over Node's own WebSocket and adds no dependency. It prints one line to
// stdout for each thing that does not hold ("FAIL <step>: ..."), one for each note ("NOTE ..."), and
// "DONE <steps> <browser>" when it ran to its end. Its exit status is 0 when nothing failed.
//
// The words it expects come from the screen's own modules in <checkout>/app/src/collect/, imported by
// file URL, never retyped here. The one exception is the names of the four headings that are in
// index.html only: ProbeTab, What to do next, Graph and Table. A message that depends on the run
// (stopped, finished, restored) is built by view.ts's viewOf from a Situation made of the run the page
// keeps in localStorage (history.ts's RUN_KEY, read with its parseRun).

import { pathToFileURL } from "node:url";
import { join } from "node:path";

const argv = process.argv.slice(2);
const arg = (name) => {
  const at = argv.indexOf(name);
  return at < 0 ? undefined : argv[at + 1];
};

// -- the protocol -------------------------------------------------------------------------------

class Cdp {
  constructor(url) {
    this.next = 1;
    this.waiting = new Map();
    this.listeners = [];
    this.socket = new WebSocket(url);
    this.opened = new Promise((resolve, reject) => {
      this.socket.addEventListener("open", () => resolve());
      this.socket.addEventListener("error", (event) => reject(new Error(`the browser refused the connection: ${event.message ?? event.type}`)));
    });
    this.socket.addEventListener("message", (event) => this.receive(JSON.parse(String(event.data))));
    this.socket.addEventListener("close", () => {
      for (const { reject } of this.waiting.values()) {
        reject(new Error("the browser closed the connection"));
      }
      this.waiting.clear();
    });
  }

  receive(message) {
    if (message.id !== undefined) {
      const wait = this.waiting.get(message.id);
      if (wait !== undefined) {
        this.waiting.delete(message.id);
        if (message.error !== undefined) {
          wait.reject(new Error(`${wait.method}: ${message.error.message}`));
        } else {
          wait.resolve(message.result);
        }
      }
      return;
    }
    for (const listener of this.listeners) {
      listener(message);
    }
  }

  send(method, params = {}, sessionId = undefined, limit = 20000) {
    const id = this.next++;
    const body = { id, method, params };
    if (sessionId !== undefined) {
      body.sessionId = sessionId;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`${method}: no reply within ${limit / 1000} s`));
      }, limit);
      this.waiting.set(id, {
        method,
        resolve: (result) => { clearTimeout(timer); resolve(result); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.socket.send(JSON.stringify(body));
    });
  }

  on(listener) {
    this.listeners.push(listener);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// -- close mode ---------------------------------------------------------------------------------

if (arg("--close") !== undefined) {
  const cdp = new Cdp(arg("--close"));
  const limit = setTimeout(() => process.exit(3), 5000);
  try {
    await cdp.opened;
    cdp.send("Browser.close").catch(() => undefined);
    await sleep(300);
  } catch {
    // The browser may already be gone.
  }
  clearTimeout(limit);
  process.exit(0);
}

// -- what the walk says -------------------------------------------------------------------------

const fails = [];
function fail(text) {
  fails.push(text);
  console.log(`FAIL ${String(text).replace(/\s+/g, " ")}`);
}
function note(text) {
  console.log(`NOTE ${String(text).replace(/\s+/g, " ")}`);
}

/** The walk ends at the first step where focus is not where it should be. */
class Halt extends Error {}

const root = arg("--root");
const site = arg("--site");
const tempFolder = arg("--temp");
const started = Date.now();

const modules = (name) => import(pathToFileURL(join(root, "app", "src", "collect", name)).href);
const words = await modules("words.ts");
const viewModule = await modules("view.ts");
const history = await modules("history.ts");
const csv = await modules("csv.ts");

// The names of the headings that are in index.html only.
const HEADING_PAGE = "ProbeTab";
const HEADING_ACTION = "What to do next";
const HEADING_GRAPH = "Graph";
const HEADING_TABLE = "Table";

/** Where the four live regions are, what each should be to Chromium, and what the walk calls it. */
const REGIONS = [
  { key: "message", name: "the message", find: "document.getElementById('message').parentElement", live: "polite" },
  { key: "storage", name: "the storage line", find: "document.getElementById('storage-line')", live: "polite" },
  { key: "problem", name: "the problem", find: "document.getElementById('problem')", live: "assertive" },
  { key: "save", name: "the Save line", find: "document.getElementById('save-line')", live: "polite" },
];
const LIVE_SELECTOR = "[role=status],[role=alert],[role=log],[aria-live]";

let unit = "C";

function situation(over) {
  return {
    phase: "ready", run: null, restored: false, unit, storageOk: true, connected: true, connectedPractice: true,
    connectedUnit: "C", channel: "CH1", ...over,
  };
}
const viewOf = (over) => viewModule.viewOf(situation(over), "");

// -- the browser --------------------------------------------------------------------------------

const cdp = new Cdp(arg("--ws"));
try {
  await cdp.opened;
} catch (error) {
  fail(`the browser refused this walk's connection (${error.message}); its Origin check may have refused Node's WebSocket`);
  process.exit(1);
}
const { product } = await cdp.send("Browser.getVersion");

const { targetInfos } = await cdp.send("Target.getTargets");
const target = targetInfos.find((t) => t.type === "page");
if (target === undefined) {
  fail("the browser has no page to drive");
  process.exit(1);
}
const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
const page = {
  send: (method, params = {}, limit) => cdp.send(method, params, sessionId, limit),
};

/** The questions the walk expects the browser to ask, in order, each with its answer. */
const questions = [];
const downloads = [];
const loads = [];
cdp.on((message) => {
  if (message.method === "Page.javascriptDialogOpening" && message.sessionId === sessionId) {
    const expected = questions.shift();
    if (expected !== undefined && expected.text === message.params.message) {
      page.send("Page.handleJavaScriptDialog", { accept: expected.accept }).catch(() => undefined);
    } else {
      fail(`the browser asked a question the walk did not expect: ${JSON.stringify(message.params.message)}; answered no`);
      page.send("Page.handleJavaScriptDialog", { accept: false }).catch(() => undefined);
    }
  } else if (message.method === "Browser.downloadWillBegin") {
    downloads.push(message.params);
  } else if (message.method === "Page.loadEventFired" && message.sessionId === sessionId) {
    loads.push(Date.now());
  } else if (message.method === "Runtime.exceptionThrown" && message.sessionId === sessionId) {
    const detail = message.params.exceptionDetails;
    fail(`the page threw: ${(detail.exception?.description ?? detail.text ?? "").split("\n")[0]}`);
  }
});

await page.send("Page.enable");
await page.send("Runtime.enable");
await page.send("DOM.enable");
await page.send("Accessibility.enable");
await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

async function ev(expression) {
  const result = await page.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails !== undefined) {
    throw new Error(`in the page: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
  }
  return result.result.value;
}

async function waitFor(expression, limit = 8000) {
  const end = Date.now() + limit;
  for (;;) {
    if (await ev(expression)) {
      return true;
    }
    if (Date.now() > end) {
      return false;
    }
    await sleep(40);
  }
}

// -- keys ---------------------------------------------------------------------------------------

const KEYS = {
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Space: { key: " ", code: "Space", vk: 32, text: " " },
};

async function press(name, shift = false) {
  const k = KEYS[name];
  const modifiers = shift ? 8 : 0;
  const common = { modifiers, key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
  // A question the browser asks holds this reply until the question is answered, from its event.
  await page.send("Input.dispatchKeyEvent", k.text === undefined
    ? { type: "rawKeyDown", ...common }
    : { type: "keyDown", ...common, text: k.text, unmodifiedText: k.text });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...common });
}

const FOCUS = `(() => { const a = document.activeElement; if (!a) return "nothing";
  return a.id || (a.tagName + (a.className ? "." + String(a.className).split(" ")[0] : "")); })()`;
const focusName = () => ev(FOCUS);

async function expectFocus(step, id) {
  const found = await focusName();
  if (found !== id) {
    fail(`${step}: focus is on ${found}, expected ${id}`);
    throw new Halt();
  }
}

/** Brings focus to the control with this id by Tab (or Shift+Tab), as a person would. */
async function reach(step, id, shift = false) {
  for (let i = 0; i < 16; i++) {
    if ((await focusName()) === id) {
      return;
    }
    await press("Tab", shift);
  }
  fail(`${step}: ${shift ? "Shift+Tab" : "Tab"} did not reach ${id}; focus is on ${await focusName()}`);
  throw new Halt();
}

/** Presses Enter, with the question the browser is expected to ask, if any, and its answer. */
async function enter(step, question = undefined) {
  if (question !== undefined) {
    questions.push(question);
  }
  await press("Enter");
  if (question !== undefined && questions.length > 0) {
    questions.length = 0;
    fail(`${step}: the browser was not asked ${JSON.stringify(question.text)}`);
  }
}

// -- the page, the tree and the writes ----------------------------------------------------------

const OBSERVE = `(() => {
  const regions = { ${REGIONS.map((r) => `${r.key}: ${r.find}`).join(", ")} };
  window.__walk = { counts: {}, log: [] };
  for (const [key, el] of Object.entries(regions)) {
    window.__walk.counts[key] = 0;
    new MutationObserver((records) => {
      for (const r of records) {
        window.__walk.counts[key] += 1;
        window.__walk.log.push(key + ": " + r.type + (r.attributeName ? " " + r.attributeName : ""));
      }
    }).observe(el, { childList: true, characterData: true, attributes: true, subtree: true });
  }
})()`;

async function load(reload) {
  const before = loads.length;
  if (reload) {
    await page.send("Page.reload", { ignoreCache: true });
  } else {
    await page.send("Page.navigate", { url: site });
  }
  const end = Date.now() + 15000;
  while (loads.length === before && Date.now() < end) {
    await sleep(40);
  }
  if (!(await waitFor("document.readyState === 'complete' && document.getElementById('message') !== null && document.getElementById('message').textContent !== ''", 10000))) {
    fail("the page did not render its message within 10 s of loading");
    throw new Halt();
  }
  await ev(OBSERVE);
  await sleep(100);
  await resetWrites();
}

const resetWrites = () => ev("(() => { for (const k of Object.keys(window.__walk.counts)) window.__walk.counts[k] = 0; window.__walk.log.length = 0; })()");
const writes = () => ev("({ counts: window.__walk.counts, log: window.__walk.log })");

async function tree() {
  const { nodes } = await page.send("Accessibility.getFullAXTree");
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const byBackend = new Map(nodes.filter((n) => n.backendDOMNodeId !== undefined).map((n) => [n.backendDOMNodeId, n]));
  return { nodes, byId, byBackend, root: nodes[0] };
}

async function backendOf(expression) {
  const result = await page.send("Runtime.evaluate", { expression });
  if (result.result.objectId === undefined) {
    return undefined;
  }
  const { node } = await page.send("DOM.describeNode", { objectId: result.result.objectId });
  await page.send("Runtime.releaseObject", { objectId: result.result.objectId }).catch(() => undefined);
  return node.backendNodeId;
}

const prop = (node, name) => node.properties?.find((p) => p.name === name)?.value?.value;
const nameOf = (node) => String(node.name?.value ?? "");

/** The words in a node's subtree: its StaticText nodes, in order, not ignored. */
function sayOf(t, node) {
  if (node.role?.value === "StaticText") {
    return nameOf(node);
  }
  return (node.childIds ?? []).map((id) => sayOf(t, t.byId.get(id))).join("");
}

/** The headings in the tree, in document order, with their levels. */
function headingsOf(t) {
  const found = [];
  const visit = (node) => {
    if (node.ignored !== true && node.role?.value === "heading") {
      found.push([nameOf(node), prop(node, "level")]);
    }
    for (const id of node.childIds ?? []) {
      visit(t.byId.get(id));
    }
  };
  visit(t.root);
  return found;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

let saveRegionLeftOut = false;

/** Each live region is a live region in the page, and in Chromium's tree while it is shown, and says
 * what it should. `says` gives the words each shown region should hold, by key. */
async function checkRegions(step, says) {
  const t = await tree();
  for (const region of REGIONS) {
    const info = await ev(`(() => { const el = ${region.find}; return { live: el.matches(${JSON.stringify(LIVE_SELECTOR)}),
      shown: el.checkVisibility({ visibilityProperty: true }), text: el.textContent.trim() }; })()`);
    if (!info.live) {
      fail(`${step}: ${region.name}'s live region is not a live region in the page (no role of status, alert or log, and no aria-live)`);
      continue;
    }
    if (!info.shown) {
      continue;
    }
    const backend = await backendOf(region.find);
    const node = backend === undefined ? undefined : t.byBackend.get(backend);
    if (node === undefined || node.ignored === true) {
      if (region.key === "save" && info.text === "") {
        if (!saveRegionLeftOut) {
          saveRegionLeftOut = true;
          note("the Save line's region is not in Chromium's tree while it is empty; the walk finds it in the page");
        }
        continue;
      }
      fail(`${step}: ${region.name}'s live region is not in Chromium's accessibility tree`);
      continue;
    }
    const live = prop(node, "live");
    if (live !== region.live) {
      fail(`${step}: ${region.name}'s live region is not live in Chromium's tree (live is ${live === undefined ? "absent" : live}, expected ${region.live})`);
    }
    if (says !== undefined && says[region.key] !== undefined) {
      const heard = sayOf(t, node).trim();
      if (heard !== says[region.key]) {
        fail(`${step}: ${region.name} says ${JSON.stringify(heard)} in Chromium's tree, expected ${JSON.stringify(says[region.key])}`);
      }
    }
  }
}

const SNAPSHOT = `(() => {
  const text = (id) => document.getElementById(id).textContent;
  const rows = [...document.querySelectorAll('#rows tr')].map((tr) => [...tr.children].map((td) => td.textContent));
  return {
    message: text('message'), reading: text('now-h'), big: text('big'), bigUnit: text('big-unit'), header: text('th-temp'),
    banner: document.getElementById('banner').hidden ? null : text('banner'),
    saveLine: text('save-line'), storageLine: document.getElementById('storage-line').hidden ? null : text('storage-line'),
    rows, newest: [...document.querySelectorAll('#rows tr')].map((tr) => tr.classList.contains('newest')),
    run: window.localStorage.getItem(${JSON.stringify(history.RUN_KEY)}),
  };
})()`;

/** What the page shows is what the view gives for this situation. A run of KEPT is the run the page keeps,
 * read in the same moment as what is shown, so that a reading that comes between cannot tell them apart. */
const KEPT = "kept";
async function checkView(step, over, saved = undefined) {
  const got = await ev(SNAPSHOT);
  const run = over.run === KEPT ? history.parseRun(got.run) : over.run;
  const view = viewOf({ ...over, run, ...(saved === undefined ? {} : { savedAs: saved }) });
  const expect = (what, found, wanted) => {
    if (found !== wanted) {
      fail(`${step}: ${what} is ${JSON.stringify(found)}, expected ${JSON.stringify(wanted)}`);
    }
  };
  expect("the message", got.message, view.message);
  expect("the reading's heading", got.reading, view.sectionLabel);
  expect("the big reading", got.big, view.big);
  expect("the big reading's unit", got.bigUnit, view.bigUnit);
  expect("the table's header", got.header, view.tempHeader);
  expect("the practice banner", got.banner, view.practiceBanner);
  expect("the line after Save", got.saveLine, view.saveLine ?? "");
  const rows = view.emptyRow ? [["No readings yet."]] : view.rows.map((r) => [r.time, r.value]);
  if (!same(got.rows, rows)) {
    fail(`${step}: the table's rows are ${JSON.stringify(got.rows.slice(0, 3))}..., expected ${JSON.stringify(rows.slice(0, 3))}...`);
  }
  return { view, got };
}

/** The run the page keeps, from localStorage, as history.ts reads it. */
async function keptRun() {
  const text = (await ev(SNAPSHOT)).run;
  return text === null ? null : history.parseRun(text);
}

/** A run with the table's readings, for a page whose storage refuses: only its count and times are used. */
async function tableRun(end) {
  const rows = (await ev(SNAPSHOT)).rows.filter((r) => r.length === 2).reverse();
  return {
    version: 1, practice: true, storedUnit: "C", startedAt: new Date().toISOString(),
    settings: { everySeconds: 1, forSeconds: 60 }, end,
    // The table shows the stored degrees in the unit on show, so the stored value is worked back from it.
    readings: rows.map((r) => ({ t: Number(r[0]), v: unit === "F" ? ((Number(r[1]) - 32) * 5) / 9 : Number(r[1]) })),
  };
}

const rowCount = () => ev("document.querySelectorAll('#rows tr').length");

// -- the look -----------------------------------------------------------------------------------

const LOOK = ["btn-connect", "btn-practice", "message", "graph"];
const MEASURE = `(() => {
  const out = {};
  for (const id of ${JSON.stringify(LOOK)}) { const r = document.getElementById(id).getBoundingClientRect(); out[id] = [r.x, r.y, r.width, r.height]; }
  const t = document.querySelector('table').getBoundingClientRect(); out.table = [t.x, t.y, t.width, t.height];
  const a = document.querySelector('.action').getBoundingClientRect(); out.action = [a.x, a.y, a.width, a.height];
  return out;
})()`;
const HEARD_ONLY = ["action-h", "now-h", "save-line"];

async function checkLook(step) {
  const before = await ev(MEASURE);
  await ev(`for (const id of ${JSON.stringify(HEARD_ONLY)}) document.getElementById(id).style.setProperty('display', 'none', 'important')`);
  const without = await ev(MEASURE);
  await ev(`for (const id of ${JSON.stringify(HEARD_ONLY)}) document.getElementById(id).style.removeProperty('display')`);
  const moved = Object.keys(before).filter((key) => before[key].some((n, i) => Math.abs(n - without[key][i]) > 0.5));
  if (moved.length > 0) {
    fail(`${step}: the look changes when the elements that are heard and not seen go: ${moved.join(", ")} moved or changed size (${JSON.stringify(before[moved[0]])} with them, ${JSON.stringify(without[moved[0]])} without)`);
  }
}

// -- the steps ----------------------------------------------------------------------------------

let steps = 0;

async function setEveryToOne(step) {
  await reach(step, "sel-every", true);
  const done = await ev(`(() => { const s = document.getElementById('sel-every'); s.value = '1'; s.dispatchEvent(new Event('change', { bubbles: true }));
    return [s.value, s.options[s.selectedIndex].textContent]; })()`);
  if (done[0] !== "1" || done[1] !== words.duration(1)) {
    fail(`${step}: "Take a reading every" is ${JSON.stringify(done)}, expected 1 and ${JSON.stringify(words.duration(1))}`);
  }
}

/** Start, from wherever focus is, by keys; then the first readings. */
async function startRun(step, readingsWanted) {
  await reach(step, "btn-start");
  await enter(step);
  await expectFocus(step, "btn-stop");
  if (!(await waitFor(`document.getElementById('message').textContent !== ''`, 8000))) {
    fail(`${step}: the message was still empty 8 s after Start`);
    throw new Halt();
  }
  await resetWrites();
  await sleep(100);
  const have = await rowCount();
  const ok = await waitFor(`document.querySelectorAll('#rows tr').length >= ${have + readingsWanted}`, 8000);
  if (!ok) {
    fail(`${step}: fewer than ${readingsWanted} more readings came within 8 s`);
  }
  await sleep(150);
  return have;
}

async function noWrites(step, readings) {
  const { counts, log } = await writes();
  for (const region of REGIONS) {
    if (counts[region.key] > 0) {
      fail(`${step}: ${region.name} was written ${counts[region.key]} times over ${readings} readings, expected no writes (${log.filter((l) => l.startsWith(region.key)).slice(0, 4).join("; ")})`);
    }
  }
}

async function freshLoad() {
  const step = "a fresh load";
  await load(false);
  const first = await ev(`(() => ({ keys: Object.keys(window.localStorage) }))()`);
  if (first.keys.some((k) => k === history.RUN_KEY)) {
    fail(`${step}: the browser holds a kept run, so this is not a fresh load`);
  }

  // The headings, in order, with their levels.
  const view = viewOf({ phase: "before", connected: false, connectedPractice: false });
  const t = await tree();
  const headings = headingsOf(t);
  const wanted = [[HEADING_PAGE, 1], [HEADING_ACTION, 2], [view.sectionLabel, 2], [HEADING_GRAPH, 2], [HEADING_TABLE, 2]];
  if (!same(headings, wanted)) {
    fail(`${step}: the headings are ${JSON.stringify(headings)}, expected ${JSON.stringify(wanted)}`);
  }

  // Tab, all the way round: each control is shown and has a name.
  const stops = [];
  for (let i = 0; i < 14; i++) {
    await press("Tab");
    const here = await ev(`(() => { const a = document.activeElement; const r = a.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      // Shown: not display:none, not visibility:hidden, not transparent (itself or an ancestor), with a box,
      // and a hit test at the box's centre reaches it, so that a clip that cuts it away is found too.
      return { name: ${FOCUS.trim()}, shown: a.checkVisibility({ visibilityProperty: true, opacityProperty: true })
        && r.width > 0 && r.height > 0 && hit !== null && a.contains(hit) }; })()`);
    if (here.name === "BODY" || stops.some((s) => s.name === here.name)) {
      break;
    }
    here.backend = await backendOf("document.activeElement");
    stops.push(here);
  }
  const t2 = await tree();
  for (const stop of stops) {
    const node = t2.byBackend.get(stop.backend);
    if (!stop.shown) {
      fail(`${step}: Tab reaches ${stop.name}, which is not shown`);
    }
    if (node === undefined || node.ignored === true) {
      fail(`${step}: Tab reaches ${stop.name}, which is not in Chromium's accessibility tree`);
    } else if (nameOf(node).trim() === "") {
      fail(`${step}: Tab reaches ${stop.name}, which has no name in Chromium's tree`);
    }
  }
  const round = stops.map((s) => s.name);
  const order = ["unit-f", "btn-connect", "btn-practice", "DIV.scroll"];
  if (!same(round, order)) {
    fail(`${step}: Tab goes round ${JSON.stringify(round)}, expected ${JSON.stringify(order)}`);
  }

  await checkRegions(step, { message: view.message, save: "" });
  await checkView(step, { phase: "before", connected: false, connectedPractice: false });
  await checkLook(step);
  steps++;
}

async function practise() {
  const step = "after Practise";
  await reach(step, "btn-practice");
  await enter(step);
  await expectFocus(step, "btn-start");
  const over = { phase: "ready" };
  const { view } = await checkView(step, over);
  await checkRegions(step, { message: view.message, save: "" });
  steps++;
}

async function settings() {
  const step = "the settings";
  await setEveryToOne(step);
  steps++;
}

async function start() {
  const step = "after Start";
  await reach(step, "btn-start");
  await enter(step);
  await expectFocus(step, "btn-stop");
  if (!(await waitFor(`document.querySelectorAll('#rows tr').length >= 1 && !document.querySelector('#rows tr.empty')`, 8000))) {
    fail(`${step}: no reading came within 8 s of Start`);
    throw new Halt();
  }
  const { view: view0 } = await checkView(step, { phase: "collecting", run: KEPT });
  await checkRegions(step, { message: view0.message, save: "" });
  // From here, the writes are counted, and the rows are tagged.
  await resetWrites();
  // The rows are tagged and counted in one evaluation, so that a reading cannot come between the two.
  const before = await ev(`(() => { const rows = [...document.querySelectorAll('#rows tr')];
    rows.forEach((tr, i) => { tr.__walk = 'row' + i; }); return rows.length; })()`);
  const got = await waitFor(`document.querySelectorAll('#rows tr').length >= ${before + 2}`, 8000);
  if (!got) {
    fail(`${step}: fewer than 2 more readings came within 8 s`);
  }
  await sleep(150);
  const after = await rowCount();
  await noWrites(step, after - before);
  // The earlier rows are the same elements, and the added rows are on top.
  const tags = await ev(`[...document.querySelectorAll('#rows tr')].map((tr) => tr.__walk ?? null)`);
  const added = tags.length - before;
  const kept = tags.slice(added);
  const wantedTags = Array.from({ length: before }, (_, i) => `row${i}`);
  if (added < 1 || !same(kept, wantedTags) || tags.slice(0, added).some((tag) => tag !== null)) {
    fail(`${step}: the table's earlier rows are not the same elements as before the ${added} readings that came (tags now ${JSON.stringify(tags)}); the table was rebuilt`);
  }
  const marks = await ev(`[...document.querySelectorAll('#rows tr')].map((tr) => tr.classList.contains('newest'))`);
  if (marks[0] !== true || marks.slice(1).some((m) => m)) {
    fail(`${step}: the newest-row mark is on ${JSON.stringify(marks)}, expected on the top row alone`);
  }
  // The reading's heading, and the reading as a number and a unit, both against the view.
  const snap = await ev(SNAPSHOT);
  const view = viewOf({ phase: "collecting", run: history.parseRun(snap.run) });
  const t = await tree();
  const heading = headingsOf(t)[2];
  if (heading === undefined || heading[0] !== view.sectionLabel || heading[1] !== 2) {
    fail(`${step}: the reading's heading is ${JSON.stringify(heading)}, expected ${JSON.stringify([view.sectionLabel, 2])}`);
  }
  if (!/^-?\d+(\.\d+)?$/.test(snap.big) || snap.bigUnit.trim() === "") {
    fail(`${step}: the reading reads ${JSON.stringify(snap.big + snap.bigUnit)}, not a number and a unit`);
  }
  await checkView(step, { phase: "collecting", run: KEPT });
  steps++;
}

async function stop() {
  const step = "after Stop";
  await reach(step, "btn-stop");
  await enter(step);
  await expectFocus(step, "btn-save");
  const run = await keptRun();
  if (run === null) {
    fail(`${step}: the page kept no run`);
    throw new Halt();
  }
  const { view } = await checkView(step, { phase: "finished", run });
  await checkRegions(step, { message: view.message, save: "" });
  steps++;
}

/** The download the browser is told not to keep: refused, with events, so that the name can be read. */
async function denyDownloads(step) {
  try {
    await cdp.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
  } catch (error) {
    fail(`${step}: the browser would not be told to refuse downloads (${error.message}), so Save is not pressed`);
    throw new Halt();
  }
}

/** Save, by Enter, and the name of the file the browser was handed. */
async function saveByEnter(step, run) {
  const seen = downloads.length;
  await reach(step, "btn-save");
  await enter(step);
  const end = Date.now() + 4000;
  while (downloads.length === seen && Date.now() < end) {
    await sleep(40);
  }
  if (downloads.length === seen) {
    fail(`${step}: the browser reported no download after Save`);
    throw new Halt();
  }
  const name = downloads[downloads.length - 1].suggestedFilename;
  if (name !== csv.fileName(run)) {
    fail(`${step}: the file's name is ${JSON.stringify(name)}, expected ${JSON.stringify(csv.fileName(run))}`);
  }
  await expectFocus(step, "btn-save");
  return name;
}

async function save() {
  const step = "after Save";
  const run = await keptRun();
  await denyDownloads(step);
  const name = await saveByEnter(step, run);
  const { view } = await checkView(step, { phase: "finished", run }, name);
  await checkRegions(step, { save: words.sentToSaveLine(name) });
  if (view.saveLine !== words.sentToSaveLine(name)) {
    fail(`${step}: the view's line is ${JSON.stringify(view.saveLine)}`);
  }
  steps++;
  return name;
}

async function fahrenheit(name) {
  const step = "after the °F box";
  await reach(step, "unit-f", true);
  await press("Space");
  await expectFocus(step, "unit-f");
  unit = "F";
  const run = await keptRun();
  await checkView(step, { phase: "finished", run }, name);
  steps++;
}

async function reloaded() {
  const step = "after a reload";
  await load(true);
  const run = await keptRun();
  if (run === null) {
    fail(`${step}: the kept run did not come back`);
    throw new Halt();
  }
  const over = { phase: "finished", run, restored: true, connected: false, connectedPractice: false };
  const { view } = await checkView(step, over);
  await checkRegions(step, { message: view.message, save: "" });
  steps++;
}

async function clear(name) {
  const step = "Clear";
  const run = await keptRun();
  const over = { phase: "finished", run, restored: true, connected: false, connectedPractice: false };
  await saveByEnter(step, run);
  await checkView(step, over, name);
  await reach(step, "btn-clear");
  await enter(step, { text: words.CLEAR_QUESTION, accept: false });
  await expectFocus(`${step}, answered no`, "btn-clear");
  await checkView(`${step}, answered no`, over, name);
  await enter(step, { text: words.CLEAR_QUESTION, accept: true });
  await expectFocus(`${step}, answered yes`, "btn-practice");
  await checkView(`${step}, answered yes`, { phase: "before", connected: false, connectedPractice: false, run: null });
  if ((await keptRun()) !== null) {
    fail(`${step}, answered yes: the kept run is still in the browser`);
  }
  await checkRegions(`${step}, answered yes`, { message: viewOf({ phase: "before", connected: false, connectedPractice: false }).message, save: "" });
  steps++;
}

async function another() {
  const step = "Collect another run";
  await enter(step);
  await expectFocus(step, "btn-start");
  await setEveryToOne(step);
  await startRun(step, 2);
  await reach(step, "btn-stop");
  await enter(step);
  await expectFocus(step, "btn-save");
  const run = await keptRun();
  const name = await saveByEnter(step, run);
  await checkView(`${step}, after Save`, { phase: "finished", run }, name);
  await reach(step, "btn-another");
  await enter(step, { text: words.REPLACE_QUESTION, accept: false });
  await expectFocus(`${step}, answered no`, "btn-another");
  await checkView(`${step}, answered no`, { phase: "finished", run }, name);
  await enter(step, { text: words.REPLACE_QUESTION, accept: true });
  await expectFocus(`${step}, answered yes`, "btn-start");
  await checkView(`${step}, answered yes`, { phase: "ready" });
  steps++;
}

async function storageRefuses() {
  const step = "a browser whose storage refuses";
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "Storage.prototype.setItem = function () { throw new DOMException('refused', 'QuotaExceededError'); };",
  });
  await load(false);
  const refusing = viewOf({ phase: "before", connected: false, connectedPractice: false, storageOk: false }).storageLine;
  await checkRegions(`${step}, at the load`, { storage: refusing });
  const at = await ev(SNAPSHOT);
  if (at.storageLine !== refusing) {
    fail(`${step}: the storage line is ${JSON.stringify(at.storageLine)}, expected ${JSON.stringify(refusing)}`);
  }
  await reach(step, "btn-practice");
  await enter(step);
  await expectFocus(step, "btn-start");
  await setEveryToOne(step);
  await startRun(step, 2);
  await noWrites(`${step}, during the run`, 2);
  await reach(step, "btn-stop");
  await enter(step);
  await expectFocus(step, "btn-save");
  const run = await tableRun("stopped");
  const { view } = await checkView(step, { phase: "finished", run, storageOk: false });
  await checkRegions(step, { message: view.message, storage: refusing });
  steps++;
}

try {
  await freshLoad();
  await practise();
  await settings();
  await start();
  await stop();
  const name = await save();
  await fahrenheit(name);
  await reloaded();
  await clear(name);
  await another();
  await storageRefuses();
} catch (error) {
  if (!(error instanceof Halt)) {
    fail(`the walk stopped after ${steps} steps: ${error.message}`);
  }
}

cdp.send("Browser.close").catch(() => undefined);
await sleep(200);
console.log(`DONE ${steps} ${product} ${((Date.now() - started) / 1000).toFixed(1)}`);
process.exit(fails.length === 0 ? 0 : 1);
