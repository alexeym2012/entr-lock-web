import {
  BRAND, CODE_HOURS, DOOR, EntrSession, GATT, KEY_STATE, LOCK_TYPE, LockRefused, MANUFACTURER_ID, ROLE, VOLUME_LEVEL,
  advancedBluetooth, bluetoothFeatures, chooserFilters, describeAdvertisement, encodeLockName, isValidSecret, keyHolder, makeKeyCode, readAdvertisement, scanForLocks,
} from "./entr.js?v=2.0.6";
import { applyDocument, t } from "./i18n.js?v=2.0.6";

// Bump together with the ?v= in index.html and the imports above, so browsers never mix cached files.
const APP_VERSION = "2.0.6";

const $ = (id) => document.getElementById(id);
const CREDS_KEY = "entr.creds";
const STATUS_KEY = "entr.lastStatus";
const LOCKS_KEY = "entr.locks";
const DEMO = new URLSearchParams(location.search).has("demo");

let creds = DEMO ? demoCreds() : JSON.parse(localStorage.getItem(CREDS_KEY) || "null");
// Keys linked to a lock, by its serial number. `creds` is the one in use: Unlock, Lock, Users and Settings go to its lock.
const KEYS_KEY = "entr.keys";
const storedKeys = () => JSON.parse(localStorage.getItem(KEYS_KEY) || "{}");
let keys = DEMO ? {} : storedKeys();
if (creds?.serial) {
  // Earlier versions saved a single key: store it here right away, or switching to another key would lose it.
  keys[creds.serial] = creds;
  if (!DEMO) localStorage.setItem(KEYS_KEY, JSON.stringify(keys));
}
// The active lock, even when there's no key for it (then the controls are off). With a linked key it's the key's lock.
const ACTIVE_KEY = "entr.active";
let activeSerial = creds?.serial ?? (DEMO ? null : localStorage.getItem(ACTIVE_KEY));
let device = null;
let busy = false;
let door = null; // the connection kept ready for Unlock and Lock, see "the door" below
let picking = false; // busy, but only waiting for the browser's Bluetooth list: controls stay enabled
const locked = () => busy && !picking && !door;
let currentSerial = null; // serial of the lock in the current or last connection
let target = null; // saved lock the user asked to connect to, checked after the Bluetooth dialog

// Advanced Bluetooth (Chrome's experimental web platform flag): scanning, remembered devices, live signal.
const ADVANCED = !DEMO && advancedBluetooth();
const FEATURES = DEMO ? { scan: false, remembered: false, watch: false } : bluetoothFeatures();
const CAN_SCAN = ADVANCED || FEATURES.scan; // scanning alone is enough for the nearby list
// Some browsers (Bluefy) put watchAdvertisements on the device objects only; set once a remembered lock has it.
let canWatch = FEATURES.watch;
const CHROMIUM = Boolean(navigator.userAgentData?.brands?.some((b) => /Chrom|Edge/.test(b.brand)));
const FLAG_URLS = [
  "chrome://flags/#enable-experimental-web-platform-features",
  "chrome://flags/#enable-web-bluetooth-new-permissions-backend",
];
const permitted = new Map(); // Chrome device id → BluetoothDevice this site may use without the dialog
const nearby = new Map(); // Chrome device id → latest advertisement info from a scan
const signals = new Map(); // Chrome device id → { rssi, at } for remembered devices
let preselected = null; // device to use for the next connection instead of opening Chrome's dialog
let wantedDeviceId = null; // device tapped in the nearby list, checked against what's picked in Chrome's dialog
let stopScan = null;
const SCAN_BROKEN_KEY = "entr.scanUnsupported"; // set when this browser cancels scans instantly (Chrome on macOS)

// Locks this browser has identified, newest first:
// { serial, deviceId, btName, firmware, version, nickname, firstSeen, lastSeen, lastState, keyFits }
let locks = DEMO ? demoLocks() : JSON.parse(localStorage.getItem(LOCKS_KEY) || "[]");

function saveLocks() {
  if (!DEMO) localStorage.setItem(LOCKS_KEY, JSON.stringify(locks));
  renderLocks();
  renderNearby();
}

const findLock = (serial) => locks.find((l) => l.serial === serial);

/** Remember a lock that answered as an ENTR lock (version and serial number read successfully). */
function rememberLock(info) {
  const now = Date.now();
  const known = findLock(info.serial);
  const entry = { nickname: "", firstSeen: now, ...known, ...info, lastSeen: now };
  locks = [entry, ...locks.filter((l) => l.serial !== info.serial)];
  saveLocks();
  return entry;
}

function updateLock(serial, fields) {
  const entry = findLock(serial);
  if (!entry) return;
  Object.assign(entry, fields);
  saveLocks();
}

// Your nickname, else the name the lock advertises (from the ENTR app), else the end of its serial number.
const lockLabel = (l) => l?.nickname?.trim() || l?.advertisedName || t("defaultLockName", { tail: (l?.serial ?? "").slice(-4) });

// ---------- UI helpers ----------

function log(msg, level = "info") {
  const line = `${new Date().toLocaleTimeString()}  ${msg}`;
  $("log").textContent = `${line}\n${$("log").textContent}`.slice(0, 20000);
  (level === "error" ? console.error : console.log)(`[entr] ${msg}`);
}

function setMessage(text, kind = "info") {
  const el = $("message");
  el.textContent = text;
  el.dataset.kind = kind;
}

/** No Bluetooth on this page at all: grey out the controls (without the "busy" hourglass). */
function disableBluetoothControls() {
  for (const b of document.querySelectorAll("button[data-lock], #scanBtn")) b.disabled = true;
  document.body.classList.add("no-bluetooth");
}

function setBusy(on) {
  busy = on;
  document.body.classList.toggle("busy", locked() || Boolean(door?.command));
  const off = document.body.classList.contains("no-bluetooth");
  for (const b of document.querySelectorAll("button[data-lock]")) b.disabled = locked() || off;
}

/**
 * Make a lock active with its key (null: a lock there's no key for, or none). Everything read or typed for the previous lock is dropped, so its users,
 * passwords, name or status can't be shown for, or sent to, another lock.
 */
function setKey(next, serial = next?.serial ?? null) {
  stopDoor(); // it holds the previous lock with the previous key
  const switched = creds !== next || activeSerial !== serial;
  creds = next;
  activeSerial = serial;
  if (switched) {
    device = null;
    currentSerial = activeSerial;
    users = [];
    renderUsers();
    adminFailures = 0;
    for (const id of ["newAdmin1", "newAdmin2", "newMaster1", "newMaster2", "resetConfirm", "setLockName"]) $(id).value = "";
    for (const input of document.querySelectorAll(".admin-code")) input.value = "";
    $("newCode").hidden = true;
    const lock = findLock(activeSerial);
    const last = lock?.lastState && lock.lastStateAt ? { st: lock.lastState, when: lock.lastStateAt } : null;
    if (!DEMO) {
      if (last) localStorage.setItem(STATUS_KEY, JSON.stringify(last));
      else localStorage.removeItem(STATUS_KEY);
    }
    clearStatus();
    if (last) {
      renderStatus(last.st, last.when);
      fillSettingsForm(last.st);
    }
  }
  saveCreds();
  renderLocks();
}

/** Remove the key in use from this browser. */
function dropKey() {
  if (creds?.serial) {
    if (!DEMO) keys = storedKeys();
    delete keys[creds.serial];
    if (!DEMO) localStorage.setItem(KEYS_KEY, JSON.stringify(keys));
  }
  setKey(null, findLock(creds?.serial)?.serial ?? null); // the lock stays active, now without a key
}

function clearStatus() {
  for (const id of ["stLock", "stDoor", "stBattery", "stAuto"]) {
    $(id).textContent = "—";
    delete $(id).dataset.state;
  }
  $("stWhen").textContent = t("notReadYet");
}

const roleName = (role) => t(`roles.${role}`) || `role ${role}`;

function saveCreds() {
  if (!DEMO) keys = storedKeys(); // another tab may have added a key
  if (creds?.serial) {
    keys[creds.serial] = creds;
    activeSerial = creds.serial;
  }
  if (!DEMO) {
    if (activeSerial) localStorage.setItem(ACTIVE_KEY, activeSerial);
    else localStorage.removeItem(ACTIVE_KEY);
    localStorage.setItem(KEYS_KEY, JSON.stringify(keys));
    if (creds) localStorage.setItem(CREDS_KEY, JSON.stringify(creds));
    else localStorage.removeItem(CREDS_KEY);
  }
  renderKey();
}

/** The active lock: with a key, it's the one Unlock and Lock act on. */
const isLockInUse = (serial) => Boolean(serial && activeSerial === serial);

const hasKey = (serial) => Boolean(serial && keys[serial]);

/** "active" or "no key" for a saved lock; other locks with a key say so in their key line. */
function keyBadge(saved) {
  if (!saved || (creds && !creds.serial && !hasKey(saved.serial))) return null; // an unlinked key may still fit
  const none = !hasKey(saved.serial);
  const text = none ? t("noKeyFor") : isLockInUse(saved.serial) ? t("inUse") : null;
  if (!text) return null;
  return Object.assign(document.createElement("span"), { className: none ? "badge muted" : "badge", textContent: text });
}

/** Make a saved lock the active one. With its key, also connect and read its status. */
function activateLock(saved) {
  if (locked() || door?.command || isLockInUse(saved.serial)) return;
  if (creds && !creds.serial && !confirm(t("replaceUnlinked"))) return;
  const name = lockLabel(saved);
  setKey(keys[saved.serial] ?? null, saved.serial);
  $("lockDetails").hidden = true; // it may describe another lock
  showView("home");
  log(`Active lock: ${name} (${creds ? "with a key" : "no key"})`);
  if (!creds) return setMessage(t("selectedNoKey", { name }));
  const done = () => setMessage(t("nowUsing", { name, key: keyHolder(creds) }), "ok");
  if (document.body.classList.contains("no-bluetooth")) return done();
  if (devicesReady || doorDevice()) {
    done();
    return comeBack(); // connects in advance; Unlock works meanwhile
  }
  withLock(t("connecting"), async () => done()); // reading the status is part of connecting
}

/** The Keys page, ready to add a key for this lock. */
function openKeysFor(saved) {
  showView("keys");
  $("keyLock").value = saved.serial;
  $("keyCode").value = "";
  setMessage(t("addKeyFor", { name: lockLabel(saved) }));
  $("keyCode").focus();
}

/** After identifying a lock while no key is in use: make it the active one, with its key if there is one. */
async function activateFound(lock, sn) {
  setKey(keys[sn.serial] ?? null, sn.serial);
  if (!creds) return setMessage(t("lockFoundNoKey"), "ok");
  const st = await lock.resume(creds);
  if (st) showStatus(st);
  setMessage(t("lockPicked", { name: lockLabel(findLock(sn.serial)) }), "ok");
}

/** The button that fits a lock: Connect to find out what it is, Use its saved key, or Add key. None for the lock in use. */
function lockButton(saved, connect) {
  if (isLockInUse(saved?.serial) && creds) return null;
  const button = document.createElement("button");
  button.dataset.lock = "";
  if (hasKey(saved?.serial)) {
    button.textContent = t("useKey");
    button.disabled = locked();
    button.onclick = () => activateLock(saved);
  } else if (saved && !(creds && !creds.serial)) {
    button.textContent = t("addKey");
    button.disabled = locked();
    button.onclick = () => openKeysFor(saved);
  } else {
    button.textContent = t("connect");
    button.disabled = locked() || document.body.classList.contains("no-bluetooth");
    button.onclick = connect;
  }
  return button;
}

/** Locks to choose from on the Keys page. */
function renderKeyLocks() {
  const chosen = $("keyLock").value;
  const option = (value, textContent) => Object.assign(document.createElement("option"), { value, textContent });
  $("keyLock").replaceChildren(option("", t("keyLockPick")), ...locks.map((l) => option(l.serial, `${lockLabel(l)} (${l.serial})${hasKey(l.serial) ? " · 🔑" : ""}`)));
  $("keyLock").value = findLock(chosen) ? chosen : "";
}

/**
 * Prepare a connection to the lock chosen on the Keys page. Returns null if the user keeps the current key, else
 * { options, check }: options for withLock, and check(sn), which must pass before anything is sent to the lock.
 */
function keyDestination() {
  if (locked() || door?.command) return null;
  const lock = findLock($("keyLock").value) ?? null;
  if (lock && hasKey(lock.serial) && !confirm(t("replaceKey", { name: lockLabel(lock) }))) return null;
  if (creds && !creds.serial && !confirm(t("replaceUnlinked"))) return null;
  target = lock;
  wantedDeviceId = null;
  device = null;
  preselected = (lock && permitted.get(lock.deviceId)) ?? null;
  return {
    options: { needCreds: false, choose: !preselected },
    check: (sn) => {
      if (lock && sn.serial !== lock.serial) throw new Error(t("pickedOther", { got: sn.serial, name: lockLabel(lock), want: lock.serial }));
      if (!lock && hasKey(sn.serial) && !confirm(t("replaceKey", { name: lockLabel(findLock(sn.serial)) }))) throw new Error(t("keyKept"));
    },
  };
}

/** Top of the home page: which lock the buttons control, and with which key. */
function renderUsing() {
  const serial = creds ? creds.serial : activeSerial;
  const saved = findLock(serial);
  $("using").hidden = !creds && !saved;
  // The buttons say which lock they act on: the card above may be scrolled away.
  for (const el of document.querySelectorAll(".for-lock")) el.textContent = serial ? lockLabel(saved ?? { serial }) : "";
  if ($("using").hidden) return;
  $("useLock").textContent = serial ? lockLabel(saved ?? { serial }) : t("lockNotLinked");
  const signal = doorText(saved) ?? (saved && canWatch ? (isSearching(saved.deviceId) ? t("listening") : signalText(saved.deviceId)) : null);
  $("useLockSub").textContent = serial ? [serial, signal].filter(Boolean).join("\n") : t("lockNotLinkedHint");
  if (!creds) {
    $("useKey").textContent = t("noKeyHere");
    $("useKeySub").textContent = t("noKeyHereHint");
    return;
  }
  const { role } = creds;
  $("useKey").textContent = keyHolder(creds) || "—";
  const can = t(`roleCan.${role}`);
  $("useKeySub").textContent = can === `roleCan.${role}` ? roleName(role) : can;
}

function renderKey() {
  renderUsing();
  renderNearby(); // the "in use" mark follows the key
  const has = Boolean(creds);
  $("keyInfo").innerHTML = has
    ? t("keyInfo", { name: escapeHtml(keyHolder(creds)), role: escapeHtml(roleName(creds.role)) }) +
      (creds.serial ? t("keyLinked", { serial: escapeHtml(creds.serial) }) : t("keyNotLinked"))
    : t("keyNone");
  $("forget").hidden = !has;
  $("controls").classList.toggle("disabled", !has);
  $("noKeyBanner").hidden = has || DEMO;
  const active = findLock(activeSerial);
  $("noKeyText").textContent = active ? t("noKeyForLock", { name: lockLabel(active) }) : Object.keys(keys).length ? t("noKeyInUse") : t("noKeyBanner");
  renderUsersAccess();
  renderSettingsAccess();
  $("menuDot").hidden = has || DEMO;
}

function renderStatus(st, when) {
  if (!st) return;
  $("stLock").textContent = st.locked ? t("locked") : t("unlocked");
  $("stLock").dataset.state = st.locked ? "ok" : "warn";
  $("stDoor").textContent = st.doorClosed ? t("doorClosed") : t("doorOpen");
  $("stDoor").dataset.state = st.doorClosed ? "ok" : "warn";
  $("stBattery").textContent =
    (st.batteryPercentage != null ? `${st.batteryPercentage}%` : st.batteryState) + (st.charging ? " ⚡" : "");
  $("stBattery").dataset.state = st.batteryState === "low" ? "warn" : "ok";
  $("stAuto").textContent = st.autoLock ? t("on") : t("off");
  $("stWhen").textContent = t("updated", { time: new Date(when).toLocaleString() });
}

function showStatus(st) {
  const when = Date.now();
  if (currentSerial) updateLock(currentSerial, { lastState: st, lastStateAt: when, lastSeen: when });
  if (!DEMO) localStorage.setItem(STATUS_KEY, JSON.stringify({ st, when }));
  renderStatus(st, when);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** Browsers usually reject with an Error, but some (Bluefy) reject with a bare number or string. */
function describeError(err) {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return `code ${JSON.stringify(err)}`;
}

function humanError(err) {
  if (!(err instanceof Error) && (typeof err === "number" || typeof err === "string")) return t("errBrowserCode", { code: String(err) });
  if (err?.name === "NotFoundError") return /was closed/.test(err.message) ? t("pickClosed") : t("errNotFound");
  if (err?.name === "NetworkError") return t("errNetwork");
  if (err?.name === "SecurityError") return t("errSecurity");
  if (err instanceof LockRefused) {
    const known = t(`lockErrors.${err.code}`);
    return known !== `lockErrors.${err.code}` ? known : t("lockErrGeneric", { code: `${err.category}/${err.code}` });
  }
  return err?.message || String(err);
}

// ---------- lock session ----------

/** Open the browser's Bluetooth list and return the device picked there. */
async function askForDevice() {
  const showAll = new URLSearchParams(location.search).has("all"); // diagnostics: list every nearby device
  const optional = { optionalServices: [GATT.request, GATT.response, GATT.firmware] };
  try {
    return await navigator.bluetooth.requestDevice({
      ...(showAll ? { acceptAllDevices: true } : { filters: chooserFilters() }),
      ...optional,
      optionalManufacturerData: [MANUFACTURER_ID],
    });
  } catch (err) {
    // The user closed the dialog or nothing was found: nothing to retry.
    if (err?.name === "NotFoundError" || err?.name === "SecurityError") throw err;
    // Some browsers (seen in Bluefy on iPhone) reject filters they don't support with a bare code.
    log(`Bluetooth dialog failed (${describeError(err)}); retrying with name filters only`, "error");
    const byName = { filters: [{ name: "E" }, { name: "entr" }, { namePrefix: "ENTR" }], ...optional };
    try {
      // Without optionalManufacturerData the browser leaves the lock's name out of its advertisements.
      return await navigator.bluetooth.requestDevice({ ...byName, optionalManufacturerData: [MANUFACTURER_ID] });
    } catch (again) {
      if (again?.name === "NotFoundError" || again?.name === "SecurityError") throw again;
      log(`Asking for manufacturer data failed too (${describeError(again)}); retrying without it`, "error");
      return await navigator.bluetooth.requestDevice(byName);
    }
  }
}

/**
 * Wait for the Bluetooth list. Some browsers (Bluefy) never say that it was cancelled, but the list covers the page:
 * a touch on the page means it's gone. The controls stay usable meanwhile, so that touch also does its job.
 */
async function untilTouched(picked, label) {
  let closed = false;
  let onTouch;
  const touched = new Promise((_, reject) => {
    onTouch = () => {
      closed = true;
      reject(new DOMException("The Bluetooth list was closed", "NotFoundError"));
    };
  });
  picked.then((dev) => {
    if (!closed) return;
    // Picked after all: list it, without connecting behind the user's back.
    log(`Late choice in the Bluetooth list: ${dev.name ?? "unnamed"}`);
    setForgotten(dev.id, false);
    if (FEATURES.remembered) rememberPermitted(dev);
  }, () => {});
  const events = ["pointerdown", "keydown"];
  for (const type of events) document.addEventListener(type, onTouch, { capture: true });
  picking = true;
  setBusy(true);
  setMessage(t("picking"));
  try {
    const dev = await Promise.race([picked, touched]);
    setMessage(`${label}…`);
    return dev;
  } finally {
    for (const type of events) document.removeEventListener(type, onTouch, { capture: true });
    picking = false;
    setBusy(true); // withLock clears it
  }
}

/** Returns { device, fresh }; `fresh` means the user just picked it in Chrome's Bluetooth dialog. */
async function pickDevice({ choose = false, label = "" } = {}) {
  if (choose) {
    // The user asked for the Bluetooth list: never answer with a remembered lock instead.
    device = null;
    preselected = null;
  }
  if (preselected) {
    device = preselected;
    preselected = null;
    log(`Using remembered device: ${device.name ?? "unnamed"}`);
    return { device, fresh: true };
  }
  if (device) return { device, fresh: false };
  // The key's lock was connected before and the browser remembers it: no dialog needed.
  const keyLock = !choose && creds?.serial && !target && !wantedDeviceId ? findLock(creds.serial) : null;
  if (keyLock && permitted.has(keyLock.deviceId)) {
    device = permitted.get(keyLock.deviceId);
    log(`Using remembered device for ${lockLabel(keyLock)}`);
    return { device, fresh: false };
  }
  device = await untilTouched(askForDevice(), label);
  log(`Selected device: ${device.name ?? "unnamed"}`);
  setForgotten(device.id, false); // picked again: back in the lists
  if (FEATURES.remembered) {
    // Picking may allow more than before (manufacturer data): follow the lock afresh through the new device object.
    watchers.get(device.id)?.();
    watchers.delete(device.id);
    permitted.delete(device.id);
    loggedShapes.delete(device.id);
    rememberPermitted(device);
  }
  return { device, fresh: true };
}

/**
 * Inspect a lock the user just picked: identity, whether the saved key fits, and its state.
 * Shows everything in the "Selected lock" card. Returns true when the saved key works with it.
 */
async function describeLock(lock, info, { tryKey }) {
  let match;
  let state = null;
  if (!creds) match = "noKey";
  else if (creds.serial && creds.serial !== info.serial) match = "otherLock";
  else if (!tryKey) match = creds.serial ? "yours" : "untested";
  else {
    try {
      await lock.resume(creds);
      state = await lock.readState();
      match = creds.serial ? "yours" : "works";
      showStatus(state);
      if (!creds.serial) {
        creds.serial = info.serial;
        saveCreds();
        log(`Key linked to lock ${info.serial}`);
      }
    } catch (err) {
      log(`The saved key didn't work with this lock: ${err.message}`, "error");
      match = "keyRejected";
    }
  }
  const keyFits = match === "yours" || match === "works";
  updateLock(info.serial, { keyFits: keyFits || (match === "untested" ? findLock(info.serial)?.keyFits : false) });
  renderDetails({ ...info, nickname: findLock(info.serial)?.nickname, match, state, otherSerial: creds?.serial, checkedAt: Date.now() });
  return keyFits;
}

let detailsSerial = null; // lock shown in the details card
function renderDetails(d) {
  detailsSerial = d.serial;
  const yesNo = (v) => (v ? t("yes") : t("no"));
  const rows = [
    [t("dNick"), lockLabel({ nickname: d.nickname, serial: d.serial })],
    [t("dName"), d.name || "—"],
    [t("dSerial"), d.serial],
    [t("dType"), d.firmware],
    [t("dProtocol"), d.version],
  ];
  if (d.deviceId) rows.push([t("dDeviceId"), d.deviceId]);
  if (d.state) {
    const st = d.state;
    rows.push(
      [t("lock"), st.locked ? t("locked") : t("unlocked")],
      [t("door"), st.doorClosed ? t("doorClosed") : t("doorOpen")],
      [t("battery"), (st.batteryPercentage != null ? `${st.batteryPercentage}%` : st.batteryState) + (st.charging ? ` (${t("charging")})` : "")],
      [t("autoLock"), st.autoLock ? t("on") : t("off")],
      [t("dSound"), st.muted ? t("muted") : st.volume],
    );
    if (st.passcodeRequired !== undefined) rows.push([t("dCode"), yesNo(st.passcodeRequired)]);
  }
  rows.push([t("dChecked"), new Date(d.checkedAt).toLocaleString()]);
  const match = $("dMatch");
  match.textContent = t(`match.${d.match}`, { serial: d.otherSerial ?? "" });
  match.dataset.kind = d.match === "yours" || d.match === "works" ? "ok" : d.match === "noKey" || d.match === "untested" ? "info" : "error";
  $("dList").replaceChildren(
    ...rows.flatMap(([k, v]) => {
      const dt = document.createElement("dt");
      dt.textContent = k;
      const dd = document.createElement("dd");
      dd.textContent = v;
      return [dt, dd];
    }),
  );
  $("lockDetails").hidden = false;
}

function renderLocks() {
  renderUsing();
  renderKeyLocks();
  const list = $("lockList");
  if (list.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return; // a nickname is being typed
  $("locksEmpty").hidden = locks.length > 0;
  list.replaceChildren(
    ...locks.map((l) => {
      const li = document.createElement("li");
      li.className = "lock-item";
      if (isLockInUse(l.serial)) li.classList.add("current");

      const head = document.createElement("div");
      head.className = "lock-head";
      const title = document.createElement("b");
      title.textContent = lockLabel(l);
      head.append(title);
      const badge = keyBadge(l);
      if (badge) head.append(badge);

      const meta = document.createElement("div");
      meta.className = "lock-meta";
      const st = l.lastState;
      const parts = [
        hasKey(l.serial) ? keyLine(keys[l.serial]) : null,
        `${t("dSerial")}: ${l.serial}`,
        `${l.firmware} · ${t("protocolShort")} ${l.version}`,
        `${t("dName")}: “${l.btName || "—"}”`,
        l.deviceId ? `${t("dDeviceId")}: ${l.deviceId}` : null,
        st ? `${st.locked ? t("locked") : t("unlocked")} · ${st.batteryPercentage != null ? `${st.batteryPercentage}%` : st.batteryState}` : null,
        ADVANCED || canWatch ? signalText(l.deviceId) : null,
        t("lastSeen", { time: new Date(l.lastSeen).toLocaleString() }),
      ].filter(Boolean);
      meta.replaceChildren(...parts.map((p) => Object.assign(document.createElement("div"), { textContent: p })));

      const row = document.createElement("div");
      row.className = "row";
      const name = Object.assign(document.createElement("input"), { value: l.nickname || "", placeholder: t("lockNamePlaceholder") });
      name.setAttribute("aria-label", t("lockNamePlaceholder"));
      name.onchange = () => updateLock(l.serial, { nickname: name.value.trim() });
      name.onblur = scheduleRender;
      const action = lockButton(l, () => {
        showView("home");
        target = l;
        device = null;
        preselected = permitted.get(l.deviceId) ?? null; // advanced mode: no dialog for a remembered lock
        withLock(t("connecting"), async () => {}, { needCreds: Boolean(creds) });
      });
      const forget = Object.assign(document.createElement("button"), { textContent: t("forgetLock"), className: "small" });
      forget.dataset.lock = "";
      forget.disabled = locked();
      forget.onclick = () => forgetLock({ serial: l.serial, deviceId: l.deviceId, name: lockLabel(l) });
      row.append(name, ...(action ? [action] : []), forget);
      li.append(head, meta, row);
      return li;
    }),
  );
}

const MAX_ADMIN_FAILURES = 3;
const SUSPENDED = 28; // the lock's 30-minute block after wrong passwords (the ENTR app shows the same wait)
const BLOCK_KEY = "entr.passwordBlockedUntil";
const blockedUntil = () => Number(localStorage.getItem(BLOCK_KEY) || 0);
const passwordBlocked = () => blockedUntil() > Date.now();
let adminFailures = 0; // refused admin-password commands in this page session

/** Bluefy can stop the screen from dimming; a dimmed iPhone may suspend the app mid-command. */
function keepScreenOn(on) {
  if (typeof navigator.bluetooth?.setScreenDimEnabled !== "function") return;
  try {
    navigator.bluetooth.setScreenDimEnabled(!on);
  } catch (err) {
    log(`Couldn't change screen dimming: ${describeError(err)}`);
  }
}

async function withLock(label, fn, { needCreds = true, admin = false, long = false, choose = false } = {}) {
  if (door?.command) return;
  if (door) await stopDoor();
  if (busy) return;
  if (needCreds && !creds) {
    setMessage(t("needKey"), "error");
    return;
  }
  setBusy(true);
  if (long) keepScreenOn(true);
  setMessage(`${label}…`);
  let lock;
  try {
    const picked = DEMO ? { device: { name: "entr", id: "demo-device-1" }, fresh: false } : await pickDevice({ choose, label });
    lock = DEMO ? new DemoLock(log) : new EntrSession(picked.device, log);
    await lock.connect();
    const version = await lock.readVersion();
    const sn = await lock.readSerial();
    log(`Serial number: ${sn.serial} (${sn.firmware}), communication version ${version}`);
    currentSerial = sn.serial;
    answered.set(picked.device.id, Date.now());
    const info = { serial: sn.serial, firmware: sn.firmware, version, btName: picked.device.name ?? "", deviceId: picked.device.id ?? "" };
    rememberLock(info);
    const wanted = target;
    target = null;
    const wantedId = wantedDeviceId;
    wantedDeviceId = null;
    const pickedOther = wanted && wanted.serial !== sn.serial;
    const pickedOtherDevice = !wanted && wantedId && picked.device.id && wantedId !== picked.device.id;

    // Picked a lock whose key is saved but not in use: that's the one the user wants now.
    if (picked.fresh && needCreds && !pickedOther && !pickedOtherDevice && creds.serial && !isLockInUse(sn.serial) && hasKey(sn.serial)) {
      setKey(keys[sn.serial]);
      device = picked.device;
    }

    if (picked.fresh) {
      // A lock was just picked: show what it is first. Commands run on the next tap, once the user has checked.
      const ok = await describeLock(lock, { ...info, name: info.btName }, { tryKey: needCreds });
      if (pickedOther) {
        setMessage(t("pickedOther", { got: sn.serial, name: lockLabel(wanted), want: wanted.serial }), "error");
        if (needCreds) return;
      }
      if (pickedOtherDevice) {
        setMessage(t("pickedOtherDevice"), "error");
        if (needCreds) return;
      }
      if (needCreds) {
        if (!ok) device = null; // not usable with this key: offer the dialog again next time
        const notYours = !ok && creds.serial && creds.serial !== sn.serial;
        if (notYours && !pickedOther) setMessage(t("lockAddedNotYours", { name: lockLabel(findLock(sn.serial)) }));
        else if (!pickedOther) setMessage(ok ? t("lockPicked", { name: lockLabel(findLock(sn.serial)) }) : t("lockPickedNoKey"), ok ? "ok" : "error");
        return;
      }
    }

    if (needCreds) {
      if (creds.serial && creds.serial !== sn.serial) {
        device = null;
        throw new Error(t("wrongLock", { serial: sn.serial }));
      }
      log("Restoring the session with the saved key…");
      const st = await lock.resume(creds);
      if (st) showStatus(st);
    }
    await fn(lock, sn);
    // Link the key to this lock only after an encrypted command succeeded with it.
    if (needCreds && creds && !creds.serial) {
      creds.serial = sn.serial;
      saveCreds();
      log(`Key linked to lock ${sn.serial}`);
    }
  } catch (err) {
    if (err instanceof LockRefused && err.code === SUSPENDED) {
      localStorage.setItem(BLOCK_KEY, String(Date.now() + 30 * 60 * 1000));
    }
    if (admin && err instanceof LockRefused) {
      adminFailures += 1;
      renderUsersAccess();
      renderSettingsAccess();
    }
    if (needCreds && creds && !creds.serial) device = null; // maybe a neighbour's lock: offer the chooser again
    // Another lock didn't answer: the next command goes to the key's own lock, not to that one again.
    const own = creds?.serial && findLock(creds.serial)?.deviceId;
    if (own && permitted.has(own) && device?.id !== own) device = null;
    log(`Error: ${describeError(err)}`, "error");
    setMessage(humanError(err), err?.name === "NotFoundError" ? "info" : "error");
  } finally {
    target = null;
    wantedDeviceId = null;
    try {
      lock?.disconnect();
    } catch {}
    if (long) keepScreenOn(false);
    setBusy(false);
  }
}

// ---------- the door: Unlock and Lock as fast as possible ----------
//
// People open this page standing at the door. So the page connects to the active lock by itself, as soon as it opens
// or comes back to the front, and keeps the connection for a moment: a tap on Unlock then goes out at once. Nothing
// is sent to the bolt without a tap. Everything else stays usable meanwhile and simply takes the connection over.

const HOLD_MS = 12000; // how long to stay connected waiting for a tap; the lock can't talk to other phones meanwhile
const MOTOR_MS = 1500; // the motor's running time, before the new state can be read
const QUICK_FAILURE_MS = 3000;
const KEEP_ASKING_MS = 15000;
const RETRY_GAP_MS = 300; // least time between two attempts
const RETRY_QUIET_MS = 1000; // between attempts if the browser can't listen for the lock
const LISTEN_MS = 2500; // a lock in range is normally heard well within this
const BUSY = 23; // the lock's answer while its motor is still running
const MAX_ADVANCE_TRIES = 3; // connections started by the page itself, per visit
const FULL_START_KEY = "entr.fullStart"; // set if a lock turns out to need version and serial number read first
let doorWanted = true; // the page should connect by itself
let advanceTries = 0;
let devicesReady = null; // promise of the browser's list of remembered devices

const DOOR_COMMANDS = {
  open: { label: "unlocking", moves: true, run: (lock, key) => lock.unlock(key), done: (lock) => t(lock.state?.autoLock ? "unlockedAuto" : "unlockedMsg"), log: "Unlock" },
  close: { label: "locking", moves: true, run: (lock, key) => lock.lock(key), done: () => t("lockedMsg"), log: "Lock" },
  read: { label: "reading", run: async (lock) => showStatus(await lock.readState()), done: () => t("statusUpdated"), log: "Status" },
};

/** The active lock's device, if it can be connected without the Bluetooth list. */
const doorDevice = () => (!DEMO && creds?.serial && permitted.get(findLock(creds.serial)?.deviceId)) || null;

/** "connecting…" or "connected, ready" for the lock the page is connecting to, else null. */
function doorText(saved) {
  if (!saved) return null;
  if (door) return door.dev.id === saved.deviceId ? t(door.ready ? "doorReady" : "doorConnecting") : null;
  // About to connect, as soon as the browser lists its remembered devices.
  return devicesReady && doorWanted && creds?.serial === saved.serial ? t("doorConnecting") : null;
}

/** Connect in advance. Quiet: a lock that's out of range is no news. */
function prepareDoor() {
  if (!doorWanted || door || busy || naming || document.visibilityState !== "visible") return;
  const dev = doorDevice();
  if (!dev || advanceTries >= MAX_ADVANCE_TRIES) return;
  advanceTries += 1;
  startDoor(dev, null);
}

/** Unlock, Lock or ↻ was tapped. */
async function doorCommand(name) {
  const command = { name, at: performance.now() };
  if (!creds) return setMessage(t("needKey"), "error");
  const key = creds;
  if (!door && busy) return;
  if (!door && devicesReady && !doorDevice()) {
    // Tapped before the browser listed its remembered devices: wait for them, or its Bluetooth list would open.
    setMessage(`${t(DOOR_COMMANDS[name].label)}…`);
    await devicesReady;
    if (creds !== key) return setMessage(""); // another lock was chosen meanwhile: the tap wasn't meant for it
  }
  if (door?.ended) {
    // This connection is being given up, e.g. for another lock: the tap is for the next one.
    setMessage(`${t(DOOR_COMMANDS[name].label)}…`);
    await door.finished;
    if (creds !== key) return setMessage("");
    return doorCommand(name);
  }
  if (door) {
    if (door.command?.name === name) return; // tapped twice
    door.command = command; // the latest tap counts
    announce(command);
    door.wake?.();
    return;
  }
  const dev = doorDevice();
  if (dev) return busy ? undefined : startDoor(dev, command);
  const { label, run, done, moves } = DOOR_COMMANDS[name];
  withLock(t(label), async (lock) => {
    await run(lock, creds);
    setMessage(done(lock), "ok");
    if (moves) await statusAfterMotor(lock);
  });
}

function announce(command) {
  setMessage(`${t(DOOR_COMMANDS[command.name].label)}…`);
  setBusy(true);
}

function startDoor(dev, command) {
  const d = { dev, key: creds, command, ended: false, ready: false, wake: null, session: null };
  door = d;
  setBusy(true);
  if (command) announce(command);
  renderUsing();
  scheduleRender();
  d.finished = runDoor(d);
  return d.finished;
}

/** Give up the connection, at any stage. Resolves when the lock is free again. */
function stopDoor() {
  if (!door) return Promise.resolve();
  door.ended = true;
  door.wake?.();
  door.session?.abort();
  return door.finished;
}

async function runDoor(d) {
  let error = null;
  try {
    await connectDoor(d);
    if (!d.ended) await serveDoor(d);
  } catch (err) {
    error = err;
  }
  try {
    d.session?.disconnect();
  } catch {}
  door = null;
  setBusy(false);
  renderUsing();
  scheduleRender();
  if (d.ended || !error) return;
  log(`Error: ${describeError(error)}`, "error");
  const { command } = d;
  if (command && !command.retried && !(error instanceof LockRefused) && !error.final) {
    // The connection made in advance may have been dying when the tap came: try once more from the start.
    log("Trying again with a new connection");
    return startDoor(d.dev, { ...command, retried: true });
  }
  if (command) setMessage(humanError(error), "error");
}

/**
 * Wait until the lock's signal is heard after the moment `since`, at least `gap` ms after it. Listening that stays
 * silent is restarted; after a few rounds, or if the browser can't listen, it returns anyway.
 */
async function hearLock(d, since, gap = 0) {
  const { id } = d.dev;
  const heard = () => (heardAt.get(id) ?? -1) > since;
  const pause = (ms, over) =>
    new Promise((resolve) => {
      const done = () => (clearTimeout(timer), resolve());
      const timer = setTimeout(done, ms);
      d.wake = d.heard = () => (d.ended || over()) && done();
    });
  const listens = () => typeof d.dev.watchAdvertisements === "function" && !unwatchable.has(id);
  if (gap) await pause(gap - (performance.now() - since), () => false);
  for (let round = 0; round < 3 && !d.ended && listens() && !heard(); round++) {
    if (round) {
      log("The lock isn't heard; listening anew");
      relisten.get(id)?.();
    }
    await pause(LISTEN_MS + (round ? RELISTEN_PAUSE_MS : 0), () => heard() || !listens());
  }
  if (!listens() && gap && !d.ended) await pause(RETRY_QUIET_MS - gap, () => false);
  d.wake = d.heard = null;
}

/** Connect and restore the encrypted session. */
async function connectDoor(d) {
  const { serial } = d.key;
  const begun = performance.now();
  let connected = false;
  const open = async (full) => {
    let refused = 0;
    let reason = "";
    // Bluefy refuses a lock it hasn't heard yet, and such a refusal seems to silence the listening: hear it first.
    if (!firstHeard.has(d.dev.id)) await hearLock(d, 0);
    if (d.ended) return null;
    for (const from = performance.now(); ; ) {
      const tried = performance.now();
      d.session = new EntrSession(d.dev, log);
      try {
        await d.session.connect();
        if (refused) {
          const heard = firstHeard.get(d.dev.id);
          log(`Connected after ${refused} refused attempts, ${Math.round(tried - from)} ms (${reason}); the lock's signal was first heard ${heard ? `${heard} ms after the page opened` : "never"}`);
        }
        break;
      } catch (err) {
        // Some browsers refuse at once until they've noticed the lock: keep asking instead of waiting for a signal.
        const now = performance.now();
        if (now - from > KEEP_ASKING_MS) err.final = true; // asked long enough, no second round
        if (d.ended || now - tried > QUICK_FAILURE_MS || err.final) throw err;
        if (!refused++) log(`Not connected yet (${describeError(err)}); asking again`);
        reason = describeError(err);
        d.session.disconnect(); // only tidies up: there's no connection to drop, and dropping one may disturb the browser
        await hearLock(d, tried, RETRY_GAP_MS);
        if (d.ended) return null;
      }
    }
    if (d.ended) return null;
    connected = true;
    answered.set(d.dev.id, Date.now());
    if (full) {
      const version = await d.session.readVersion();
      const sn = await d.session.readSerial();
      if (sn.serial !== serial) throw Object.assign(new Error(t("wrongLock", { serial: sn.serial })), { final: true });
      updateLock(serial, { version, firmware: sn.firmware, lastSeen: Date.now() });
    }
    const resuming = performance.now();
    const state = await d.session.resume(d.key);
    log(`Encrypted session restored in ${Math.round(performance.now() - resuming)} ms`);
    return { state };
  };
  // This device already answered with this serial number, and only the right lock can restore the key's session,
  // so asking for version and serial number again would only cost time.
  let result;
  if (localStorage.getItem(FULL_START_KEY)) result = await open(true);
  else {
    try {
      result = await open(false);
    } catch (err) {
      if (d.ended || !connected) throw err;
      log(`Short start failed (${describeError(err)}); starting in full`);
      d.session.abort();
      result = await open(true);
      if (result) localStorage.setItem(FULL_START_KEY, "1");
    }
  }
  if (!result || d.ended) return;
  currentSerial = serial;
  if (result.state) showStatus(result.state);
  else d.session.state ??= findLock(serial)?.lastState ?? null; // Unlock follows the auto-lock setting in it
  d.ready = true;
  doorWanted = false;
  log(`Connected and ready after ${Math.round(performance.now() - begun)} ms (${Math.round(performance.now())} ms after the page opened)`);
  renderUsing();
  renderNearby();
}

/** Run commands as they're tapped; leave when nothing comes for a while. */
async function serveDoor(d) {
  let until = Date.now() + (d.command ? 0 : HOLD_MS);
  let readAt = 0; // when to read the state after the bolt moved
  let tries = 0;
  let refusals = 0;
  while (!d.ended) {
    const { command } = d;
    if (command) {
      const { run, done, moves, log: what } = DOOR_COMMANDS[command.name];
      const sent = performance.now();
      try {
        await run(d.session, d.key);
      } catch (err) {
        if (!(err instanceof LockRefused) || err.code !== BUSY || ++refusals > 6) throw err;
        await new Promise((resolve) => setTimeout(resolve, 500)); // still moving from the previous command
        continue;
      }
      refusals = 0;
      log(`${what} confirmed ${Math.round(performance.now() - command.at)} ms after the tap (the lock took ${Math.round(performance.now() - sent)} ms)`);
      if (d.command === command) {
        d.command = null;
        setMessage(done(d.session), "ok");
      }
      setBusy(true);
      if (moves) {
        readAt = Date.now() + MOTOR_MS;
        tries = 0;
      }
      if (d.leaving) return;
      continue;
    }
    const pause = (readAt || until) - Date.now();
    if (pause > 0) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, pause);
        d.wake = () => (clearTimeout(timer), resolve());
      });
      d.wake = null;
      continue;
    }
    if (!readAt) return;
    readAt = 0;
    try {
      showStatus(await d.session.readState());
    } catch (err) {
      if (d.command || d.ended) throw err;
      if (err instanceof LockRefused && ++tries < 4) readAt = Date.now() + MOTOR_MS; // the motor is still running
      else return log(`Could not read the status after the command: ${describeError(err)}`, "error");
    }
  }
}

async function statusAfterMotor(lock) {
  try {
    showStatus(await lock.readStateWhenIdle());
  } catch (err) {
    log(`Could not read the status after the command: ${err.message}`, "error");
  }
}

// ---------- actions ----------

$("open").onclick = () => doorCommand("open");
$("close").onclick = () => doorCommand("close");
$("refresh").onclick = () => doorCommand("read");

$("pick").onclick = $("findNew").onclick = () => {
  device = null;
  target = null;
  // With a key, a freshly picked lock gets its own message; without one, say what to do next.
  withLock(t("connecting"), creds ? async () => {} : activateFound, { needCreds: Boolean(creds), choose: true });
};

$("activate").onclick = () => {
  const code = $("keyCode").value.trim();
  if (code.length !== 6) return setMessage(t("codeLen"), "error");
  const to = keyDestination();
  if (!to) return;
  withLock(
    t("activating"),
    async (lock, sn) => {
      to.check(sn);
      const fresh = await lock.redeem(code);
      // A freshly redeemed admin key has no admin password yet; Set password flips this to true.
      storeNewKey(fresh, sn, {}, fresh.role === ROLE.admin ? { adminPasswordSet: false } : {});
      $("keyCode").value = "";
      log("Activation code redeemed");
      if (creds.role === ROLE.admin) {
        // An admin key needs its own admin password before it can manage users or settings.
        showView("users");
        setMessage(t("activatedChoosePassword", { name: keyHolder(creds) }), "ok");
        $("newAdmin1").focus();
      } else {
        setMessage(t("activated", { name: keyHolder(creds), role: roleName(creds.role), lock: lockLabel(findLock(sn.serial)) }), "ok");
        showView("home");
      }
    },
    to.options,
  );
};

$("forget").onclick = () => {
  if (locked() || door?.command || !confirm(t("forgetConfirm", { key: keyHolder(creds), name: creds.serial ? lockLabel(findLock(creds.serial) ?? creds) : "—" }))) return;
  dropKey();
  setMessage(t("forgotten"));
};

localStorage.removeItem("entr.lockName"); // setting from earlier versions


// ---------- nearby locks and signal (advanced Bluetooth) ----------

function bars(rssi) {
  const level = rssi == null ? 0 : rssi > -60 ? 4 : rssi > -70 ? 3 : rssi > -80 ? 2 : 1;
  const el = Object.assign(document.createElement("span"), { className: "bars", title: rssi == null ? "" : `${rssi} dBm` });
  for (let i = 1; i <= 4; i++) el.append(Object.assign(document.createElement("i"), { className: i <= level ? "on" : "" }));
  return el;
}

const FRESH_MS = 60000; // older signals don't say where the lock is now
const firstHeard = new Map(); // device id → ms after the page opened
const heardAt = new Map(); // device id → performance.now() of the latest signal
const unwatchable = new Set(); // device ids the browser refuses to listen for
const relisten = new Map(); // device id → function that starts listening afresh
const answered = new Map(); // device id → when it last answered over a connection

/** The latest signal, unless it's too old to mean anything. */
function freshSignal(deviceId) {
  const n = nearby.get(deviceId);
  const seen = signals.get(deviceId) ?? (n && { rssi: n.rssi, at: n.seenAt });
  return seen && Date.now() - seen.at <= FRESH_MS ? seen : null;
}

function signalText(deviceId) {
  const seen = freshSignal(deviceId);
  if (seen) return t("inRange", { n: seen.rssi });
  const last = Math.max(signals.get(deviceId)?.at ?? 0, nearby.get(deviceId)?.seenAt ?? 0, answered.get(deviceId) ?? 0);
  if (!last) return t("notSeen");
  if (Date.now() - last <= FRESH_MS) return t("inRangeNow");
  return t("lastHeard", { time: new Date(last).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) });
}

const keyLine = (key) => t("keyLine", { key: keyHolder(key), role: roleName(key.role) });

const savedByDevice = (id) => locks.find((l) => l.deviceId && l.deviceId === id);

/** Names of everything navigator.bluetooth exposes, including browser-specific extras (Bluefy). */
function bluetoothMembers() {
  const names = new Set();
  for (let o = navigator.bluetooth; o && o !== Object.prototype && o !== EventTarget.prototype; o = Object.getPrototypeOf(o)) {
    for (const n of Object.getOwnPropertyNames(o)) if (n !== "constructor") names.add(n);
  }
  return [...names].sort();
}

// Devices removed with Forget. Browsers without BluetoothDevice.forget() keep offering them on every visit.
const FORGOTTEN_KEY = "entr.forgottenDevices";
const forgottenIds = () => JSON.parse(localStorage.getItem(FORGOTTEN_KEY) || "[]");
function setForgotten(id, on) {
  if (DEMO || !id) return;
  const rest = forgottenIds().filter((x) => x !== id);
  localStorage.setItem(FORGOTTEN_KEY, JSON.stringify(on ? [...rest, id] : rest));
}

/** Remove a lock from the lists and stop following it. Nothing is sent to the lock; the key stays. */
function forgetLock({ serial, deviceId, name }) {
  if (locked() || door?.command) return;
  if (isLockInUse(serial) && creds && !confirm(t("forgetOwnConfirm", { name }))) return;
  if (deviceId) {
    const dev = permitted.get(deviceId);
    setForgotten(deviceId, true);
    watchers.get(deviceId)?.();
    watchers.delete(deviceId);
    for (const seen of [permitted, nearby, signals, lastHeard, searchUntil]) seen.delete(deviceId);
    if (device?.id === deviceId) device = null;
    if (door?.dev.id === deviceId) stopDoor();
    // Chrome can also take back the site's permission for the device.
    if (typeof dev?.forget === "function") Promise.resolve(dev.forget()).catch((err) => log(`Couldn't revoke the device permission: ${describeError(err)}`));
  }
  if (serial) {
    locks = locks.filter((l) => l.serial !== serial);
    if (detailsSerial === serial) $("lockDetails").hidden = true;
    if (isLockInUse(serial) && !creds) setKey(null);
  }
  saveLocks();
  renderNearby();
  log(`Forgot ${name}`);
  setMessage(t("lockForgotten", { name }));
}

function rememberPermitted(dev) {
  if (!dev?.id || permitted.has(dev.id) || forgottenIds().includes(dev.id)) return;
  const watches = typeof dev.watchAdvertisements === "function";
  log(`Remembered ${dev.name ?? "device"}: advertisement watch ${watches ? "yes" : "no"}`);
  if (watches && !canWatch) {
    canWatch = true;
    showNearbySection();
  }
  permitted.set(dev.id, dev);
  if (!door && isLockInUse(savedByDevice(dev.id)?.serial)) prepareDoor(); // before anything else uses the radio
  if (watches) {
    searchUntil.set(dev.id, Date.now() + SEARCH_MS);
    setTimeout(renderNearby, SEARCH_MS + 100); // then say it wasn't heard; watching goes on
    renderNearby();
  }
  watchSignal(dev);
}

/**
 * Follow a remembered device's advertisements to show whether it's in range and how strong its signal is.
 * Chrome on macOS delivers them in bursts after (re)starting the watch, so restart it every few seconds
 * while the page is visible.
 */
const WATCH_CYCLE_MS = 12000;
const RELISTEN_PAUSE_MS = 1000;
const SEARCH_MS = 25000; // how long a silent lock counts as being looked for: two watch cycles
const searchUntil = new Map(); // device id → time until which the page shows it's listening for the lock
let loadingKnown = false; // waiting for the browser's list of remembered devices
const isFound = (id) => nearby.has(id) || answered.has(id);
const isSearching = (id) => !isFound(id) && (searchUntil.get(id) ?? 0) > Date.now();
const lastHeard = new Map(); // device id → time of its latest advertisement
const loggedShapes = new Map(); // device id → different advertisements logged so far, for diagnosing browsers
const MAX_LOGGED_SHAPES = 6;
const watchers = new Map(); // device id → stops following its advertisements

function onAdvertisement(dev, e, source) {
  // Locks alternate between advertisements and only some carry the name, so log each different one.
  const shapes = loggedShapes.get(dev.id) ?? loggedShapes.set(dev.id, new Set()).get(dev.id);
  const shape = describeAdvertisement(e);
  if (shapes.size < MAX_LOGGED_SHAPES && !shapes.has(shape)) {
    shapes.add(shape);
    log(`Advertisement ${shapes.size} from ${lockLabel(savedByDevice(dev.id) ?? { nickname: dev.name })} (via ${source}, ${e.rssi ?? "?"} dBm): ${shape}`);
  }
  lastHeard.set(dev.id, Date.now());
  heardAt.set(dev.id, performance.now());
  if (!firstHeard.has(dev.id)) {
    firstHeard.set(dev.id, Math.round(performance.now()));
    log(`${lockLabel(savedByDevice(dev.id) ?? { nickname: dev.name })} first heard ${firstHeard.get(dev.id)} ms after the page opened`);
  }
  if (door?.dev.id === dev.id) door.heard?.();
  signals.set(dev.id, { rssi: e.rssi, at: Date.now() });
  // The event comes from a remembered lock, so it is one even if the browser leaves out its name or device.
  const info = readAdvertisement(
    { manufacturerData: e.manufacturerData, uuids: e.uuids, rssi: e.rssi, txPower: e.txPower, name: e.name ?? dev.name, device: dev },
    { knownLock: true },
  );
  if (info) {
    // Remembered locks also feed the nearby list, which matters where scanning doesn't work (macOS, Bluefy).
    const prev = nearby.get(dev.id);
    nearby.set(dev.id, { ...prev, ...info, device: dev, lockName: info.lockName ?? prev?.lockName ?? null, state: info.state ?? prev?.state ?? null });
    const saved = savedByDevice(dev.id);
    if (saved && info.lockName && saved.advertisedName !== info.lockName) updateLock(saved.serial, { advertisedName: info.lockName });
  }
  scheduleRender();
  if (isLockInUse(savedByDevice(dev.id)?.serial)) prepareDoor(); // it wasn't reachable when the page opened
}

// Some browsers (Bluefy) may dispatch advertisements on navigator.bluetooth instead of the device.
navigator.bluetooth?.addEventListener?.("advertisementreceived", (e) => {
  const dev = e.device && (permitted.get(e.device.id) ?? e.device);
  if (dev && permitted.has(dev.id)) onAdvertisement(dev, e, "navigator.bluetooth");
});

/**
 * Follow a remembered device's advertisements to show whether it's in range and how strong its signal is.
 * Chrome on macOS stops delivering them after a while, so restart the watch when nothing arrived for a
 * cycle; browsers that keep delivering (Bluefy) are left alone.
 */
function watchSignal(dev) {
  if (typeof dev.watchAdvertisements !== "function") return;
  const onEvent = (e) => onAdvertisement(dev, e, "device");
  dev.addEventListener("advertisementreceived", onEvent);
  let stop = null;
  let stopped = false;
  let failed = false;
  watchers.set(dev.id, () => {
    stopped = true;
    dev.removeEventListener("advertisementreceived", onEvent);
    stop?.abort();
  });
  let started = false;
  const start = async () => {
    if (stopped) return false;
    stop = new AbortController();
    try {
      await dev.watchAdvertisements({ signal: stop.signal });
    } catch (err) {
      if (!failed) log(`Can't follow the signal of ${dev.name ?? "a lock"}: ${describeError(err)}`);
      failed = true;
      unwatchable.add(dev.id);
      if (door?.dev.id === dev.id) door.wake?.();
      searchUntil.delete(dev.id);
      scheduleRender();
      return false;
    }
    failed = false;
    unwatchable.delete(dev.id);
    if (!started) {
      started = true;
      log(`Watching advertisements of ${dev.name ?? "a lock"} (watching: ${dev.watchingAdvertisements ?? "?"})`);
    }
    return true;
  };
  let restarting = false;
  const restart = async () => {
    if (restarting || stopped) return;
    restarting = true;
    stop?.abort();
    await new Promise((r) => setTimeout(r, RELISTEN_PAUSE_MS));
    await start(); // a failure here can pass (the lock was busy or connected): try again next cycle
    restarting = false;
  };
  relisten.set(dev.id, restart);
  const check = async () => {
    if (stopped) return;
    if (document.visibilityState === "visible" && Date.now() - (lastHeard.get(dev.id) ?? 0) > WATCH_CYCLE_MS) {
      await restart();
    }
    setTimeout(check, WATCH_CYCLE_MS);
  };
  start().then((ok) => ok && setTimeout(check, WATCH_CYCLE_MS));
}

// Rebuilding a list between touching and releasing a row would swallow the tap: wait until it's over.
let touchedAt = 0;
for (const id of ["nearbyList", "lockList"]) $(id).addEventListener("pointerdown", () => (touchedAt = Date.now()));

let naming = null; // serial number of the lock whose nickname is being typed in the nearby list

let renderPending = false;
function scheduleRender() {
  if (renderPending) return;
  renderPending = true;
  setTimeout(() => {
    renderPending = false;
    if (Date.now() - touchedAt < 700) return scheduleRender();
    renderNearby();
    renderLocks();
  }, 1000);
}

function renderNearbySearch() {
  const watched = [...permitted.values()].filter((d) => typeof d.watchAdvertisements === "function");
  const searching = watched.some((d) => isSearching(d.id));
  $("nearbySearch").hidden = !(loadingKnown || searching);
  const text = searching ? t("searchProgress", { found: watched.filter((d) => isFound(d.id)).length, total: watched.length }) : t("searchLoading");
  if ($("nearbySearchText").textContent !== text) $("nearbySearchText").textContent = text;
}

function renderNearby() {
  renderNearbySearch();
  if (naming) return; // keep the field and the keyboard; the list catches up afterwards
  // A signal that's gone old isn't shown as if it were current.
  const items = [...nearby.values()]
    .map((n) => (freshSignal(n.deviceId) ? n : { ...n, rssi: null, stale: true }))
    .sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
  // Known locks are listed right away, before their first signal: the one in use first.
  const unheard = [...permitted.values()]
    .filter((d) => !nearby.has(d.id) && typeof d.watchAdvertisements === "function")
    .map((d) => ({ deviceId: d.id, btName: d.name ?? "", lockName: null, state: null, rssi: null, unheard: true }));
  items.push(...unheard.sort((a, b) => isLockInUse(savedByDevice(b.deviceId)?.serial) - isLockInUse(savedByDevice(a.deviceId)?.serial)));
  $("nearbyEmpty").hidden = items.length > 0 || Boolean(stopScan) || (CAN_SCAN && localStorage.getItem(SCAN_BROKEN_KEY) === "1");
  $("nearbyList").replaceChildren(
    ...items.map((n, index) => {
      const saved = savedByDevice(n.deviceId);
      const li = Object.assign(document.createElement("li"), { className: n.unheard ? "near-item unheard" : "near-item" });
      if (isLockInUse(saved?.serial)) li.classList.add("current");
      const left = Object.assign(document.createElement("div"), { className: "who" });
      const title = document.createElement("b");
      // Same naming everywhere: your nickname, else the name the lock advertises.
      title.textContent = (saved && lockLabel({ ...saved, advertisedName: n.lockName ?? saved.advertisedName })) || n.lockName || `“${n.btName || "?"}”`;
      const sub = document.createElement("small");
      const parts = [
        doorText(saved) ? doorText(saved) : n.unheard && isSearching(n.deviceId) ? t("listening") : n.unheard || n.stale ? signalText(n.deviceId) : null,
        n.rssi != null ? `${n.rssi} dBm` : null,
        saved?.nickname && n.lockName && n.lockName !== saved.nickname ? t("entrName", { name: n.lockName }) : null,
        n.state ? t(`lockState.${n.state}`) || n.state : null,
        saved ? `${t("dSerial")} ${saved.serial}` : null,
        n.btName && n.lockName ? `Bluetooth “${n.btName}”` : null,
      ].filter(Boolean);
      sub.textContent = parts.join(" · ");
      left.append(title, sub);
      if (hasKey(saved?.serial)) left.append(Object.assign(document.createElement("small"), { className: "key-line", textContent: keyLine(keys[saved.serial]) }));
      const badges = Object.assign(document.createElement("div"), { className: "badges" });
      if (index === 0 && n.rssi != null) badges.append(Object.assign(document.createElement("span"), { className: "badge", textContent: t("closest") }));
      const badge = keyBadge(saved);
      if (badge) badges.append(badge);
      const connect = () => {
        target = saved ?? null;
        device = null;
        preselected = permitted.get(n.deviceId) ?? null;
        wantedDeviceId = n.deviceId;
        withLock(t("connecting"), creds ? async () => {} : activateFound, { needCreds: Boolean(creds) });
      };
      const action = lockButton(saved, connect);
      // Tapping the row switches to the lock (or finds out which one it is).
      if (!isLockInUse(saved?.serial)) {
        const untested = creds && !creds.serial && !hasKey(saved?.serial); // the key may fit: try it
        const go = () => {
          if (locked() || door?.command || naming) return;
          if (saved && !untested) activateLock(saved);
          else if (!document.body.classList.contains("no-bluetooth")) connect();
        };
        li.classList.add("can-switch");
        li.onclick = (e) => {
          if (!e.target.closest("button, input")) go();
        };
        title.tabIndex = 0;
        title.setAttribute("role", "button");
        title.setAttribute("aria-label", t("switchTo", { name: title.textContent }));
        title.onkeydown = (e) => {
          if (e.target === title && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            go();
          }
        };
      }
      if (saved && !saved.nickname?.trim()) {
        const nameIt = Object.assign(document.createElement("button"), { className: "name-it", textContent: t("nameIt") });
        nameIt.onclick = () => startNaming(saved, title);
        badges.append(nameIt);
      }
      // Badges sit under the name so a phone-width row keeps room for the name and the Connect button.
      if (badges.childElementCount) left.append(badges);
      const actions = Object.assign(document.createElement("div"), { className: "actions" });
      // Forget is for remembered locks, except the one in use (that's on the Locks page).
      if (action) actions.append(action);
      if (!(isLockInUse(saved?.serial) && creds) && (saved || permitted.has(n.deviceId))) {
        const forget = Object.assign(document.createElement("button"), { textContent: t("forgetLock") });
        forget.dataset.lock = "";
        forget.disabled = locked();
        forget.onclick = () => forgetLock({ serial: saved?.serial, deviceId: n.deviceId, name: title.textContent.replace(/[“”]/g, "") });
        actions.append(forget);
      }
      li.append(bars(n.rssi), left, actions);
      return li;
    }),
  );
}

async function toggleScan() {
  if (stopScan) {
    stopScan();
    stopScan = null;
    $("scanBtn").textContent = t("scan");
    renderNearby();
    return;
  }
  // Chrome on some platforms (seen on macOS) never shows the scan permission prompt: say so instead of hanging.
  const noPrompt = setTimeout(() => {
    log("No answer to the scan request after 10 s", "error");
    setMessage(t("scanNoPrompt"), "error");
  }, 10000);
  const acceptAll = new URLSearchParams(location.search).has("scanall"); // diagnostics: scan without filters
  const startedAt = performance.now();
  log(`Scan requested${acceptAll ? " (all advertisements)" : ""}`);
  try {
    stopScan = await scanForLocks((info) => {
      const prev = nearby.get(info.deviceId);
      nearby.set(info.deviceId, { ...prev, ...info, lockName: info.lockName ?? prev?.lockName ?? null, state: info.state ?? prev?.state ?? null });
      if (!prev) log(`Found ${info.lockName ?? info.btName} (${info.rssi} dBm)`);
      scheduleRender();
    }, { acceptAll });
    clearTimeout(noPrompt);
    log(`Scan started after ${Math.round(performance.now() - startedAt)} ms`);
    $("scanBtn").textContent = t("stopScan");
    setMessage(t("scanning"));
    renderNearby();
    // Scanning costs battery on both sides: stop after half a minute.
    setTimeout(() => stopScan && toggleScan(), 30000);
  } catch (err) {
    clearTimeout(noPrompt);
    stopScan = null;
    const elapsed = Math.round(performance.now() - startedAt);
    log(`Scan failed after ${elapsed} ms: ${err.name} ${err.message}`, "error");
    // Chrome on macOS cancels the scan instantly, before anyone could answer the prompt: scanning doesn't work there.
    if (err.name === "InvalidStateError" && elapsed < 500) {
      localStorage.setItem(SCAN_BROKEN_KEY, "1");
      renderScanAvailability();
      setMessage("");
      return;
    }
    const declined = err.name === "NotAllowedError" || err.name === "InvalidStateError";
    setMessage(declined ? t("scanDenied") : humanError(err), "error");
  }
}

/** Replace a lock's title in the nearby list with a field for its nickname. Leaving the field saves it. */
function startNaming(saved, title) {
  naming = saved.serial;
  const form = Object.assign(document.createElement("div"), { className: "naming" });
  const input = Object.assign(document.createElement("input"), { maxLength: 40, autocomplete: "off", placeholder: lockLabel(saved) });
  input.setAttribute("aria-label", t("lockNamePlaceholder"));
  const save = Object.assign(document.createElement("button"), { textContent: t("saveName") });
  const finish = (keep) => {
    if (naming !== saved.serial) return;
    naming = null;
    const nickname = input.value.trim();
    if (keep && nickname) {
      updateLock(saved.serial, { nickname });
      renderKey();
      setMessage(t("nameSaved", { name: nickname }), "ok");
    }
    renderNearby();
  };
  input.onblur = () => finish(true);
  input.onkeydown = (e) => {
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  };
  save.onclick = () => finish(true);
  form.append(input, save);
  title.replaceWith(form);
  input.focus();
}

/** The nearby list appears with scanning, or with live signal from remembered locks (Bluefy: no Scan button). */
function showNearbySection() {
  if (DEMO) return;
  $("nearby").hidden = !(CAN_SCAN || canWatch || loadingKnown);
  if (!CAN_SCAN) {
    $("scanBtn").hidden = true;
    // Only remembered locks can appear here: say so, and offer the browser's own list for new ones.
    $("nearby").querySelector("h2").textContent = t("nearbyTitleKnown");
    $("noScan").hidden = false;
    $("nearbyEmpty").textContent = t("nearbyWatchOnly");
    $("nearbyEmpty").hidden = loadingKnown || nearby.size > 0 || permitted.size > 0;
  }
  // "Find a new lock" in that section does the same as "Choose another lock".
  $("pickRow").hidden = !$("nearby").hidden && !$("noScan").hidden;
}

function renderScanAvailability() {
  const broken = !DEMO && localStorage.getItem(SCAN_BROKEN_KEY) === "1";
  $("scanBtn").hidden = broken;
  $("scanBroken").hidden = !broken;
  if (broken) $("nearbyEmpty").hidden = true;
}

async function initAdvanced() {
  $("nearby").hidden = !CAN_SCAN && !DEMO;
  showNearbySection();
  $("modeNote").hidden = DEMO || !window.isSecureContext || !("bluetooth" in navigator);
  $("modeText").textContent = ADVANCED ? t("modeAdvanced") : CAN_SCAN ? t("modeScanOnly") : t("modeBasic");
  $("flagRow").hidden = ADVANCED;
  // The flag hint only helps in Chrome and Edge; other Web Bluetooth browsers (Bluefy) can't use it.
  if (!ADVANCED && !CHROMIUM) {
    $("modeNote").hidden = !CAN_SCAN;
    $("flagRow").hidden = true;
  }
  $("locksHintText").textContent = ADVANCED ? t("locksHintAdvanced") : t("locksHint");
  $("flagUrl").replaceChildren(...FLAG_URLS.map((u) => Object.assign(document.createElement("div"), { textContent: u })));
  if (DEMO) {
    for (const n of demoNearby()) nearby.set(n.deviceId, n);
    renderNearby();
    return;
  }
  log(`ENTR Lock ${APP_VERSION}`);
  if ("bluetooth" in navigator) {
    const yesNo = (v) => (v ? "yes" : "no");
    log(`Browser Bluetooth features: scanning ${yesNo(FEATURES.scan)}, remembered devices ${yesNo(FEATURES.remembered)}, signal watch ${yesNo(FEATURES.watch)}`);
    log(`navigator.bluetooth offers: ${bluetoothMembers().join(", ") || "nothing"}`);
  }
  if (FEATURES.remembered) {
    // Remembered devices connect without the Bluetooth dialog (works in Bluefy too, without scanning).
    loadingKnown = locks.length > 0;
    showNearbySection();
    renderNearbySearch();
    try {
      const listed = navigator.bluetooth.getDevices();
      devicesReady = listed.then((devs) => [...devs].sort((a, b) => isLockInUse(savedByDevice(b.id)?.serial) - isLockInUse(savedByDevice(a.id)?.serial)).forEach(rememberPermitted)).catch((err) => log(`Can't list remembered devices: ${describeError(err)}`));
      renderUsing();
      await devicesReady;
      prepareDoor();
    } finally {
      devicesReady = null;
      loadingKnown = false;
      showNearbySection();
      renderNearbySearch();
    }
    log(`Remembered devices: ${permitted.size}`);
    if (!ADVANCED) $("locksHintText").textContent = t("locksHintRemembered");
    renderLocks();
  }
  if (!CAN_SCAN) return;
  renderScanAvailability();
  if (!ADVANCED) return;
  renderNearby();
  renderLocks();
}

$("scanBtn").onclick = () => (DEMO ? setMessage(t("demoScan")) : toggleScan());
$("scanRetry").onclick = () => {
  localStorage.removeItem(SCAN_BROKEN_KEY);
  renderScanAvailability();
};
$("copyFlag").onclick = async () => {
  try {
    await navigator.clipboard.writeText(FLAG_URLS.join("\n"));
    setMessage(t("flagCopied"), "ok");
  } catch {
    setMessage(t("copyFailed"), "error");
  }
};
// Never leave the lock connected when the page goes away: it can't talk to anything else meanwhile.
function releaseLock(reason) {
  if (door) {
    log(`Leaving the lock: ${reason}`);
    if (door.command) door.leaving = true; // let the tap that's on its way finish
    else stopDoor();
  }
  if (!device?.gatt?.connected) return;
  log(`Disconnecting from the lock: ${reason}`);
  device.gatt.disconnect();
}
/** Back at the page or at another lock, so perhaps at a door: connect in advance. */
function comeBack() {
  doorWanted = true;
  advanceTries = 0;
  if (door) door.leaving = false;
  Promise.resolve(door?.finished).then(prepareDoor);
}
window.addEventListener("pagehide", () => releaseLock("page closed"));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") releaseLock("page hidden");
  else comeBack();
});
// Bluefy reports when the app itself moves to the background, where pagehide may not fire.
navigator.bluetooth?.addEventListener?.("backgroundstatechanged", (e) => {
  log(`Bluefy background state changed: ${JSON.stringify(e?.detail ?? e?.state ?? e?.type ?? "")}`);
  releaseLock("app moved to the background");
  // The event may also announce the way back.
  setTimeout(() => document.visibilityState === "visible" && comeBack(), 500);
});

// ---------- users (admin or owner key) ----------

let users = [];

const isAdminKey = () => creds && (creds.role === ROLE.admin || creds.role === ROLE.owner);

// Users and Settings share one session-only admin password.
for (const input of document.querySelectorAll(".admin-code")) {
  input.addEventListener("input", () => {
    for (const other of document.querySelectorAll(".admin-code")) if (other !== input) other.value = input.value;
  });
}

/** While the lock blocks password attempts, say until when instead of sending another password. */
function complainIfBlocked() {
  if (!passwordBlocked()) return false;
  setMessage(t("passwordBlocked", { time: new Date(blockedUntil()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }), "error");
  return true;
}

function adminCodeOrComplain(field = "adminCode") {
  if (complainIfBlocked()) return null;
  const code = $(field).value;
  if (code.length !== 6) {
    setMessage(t("adminPasswordNeeded"), "error");
    $(field).focus();
    return null;
  }
  return code;
}

/** Show or hide the Users panel parts for the current key, and stop after repeated wrong passwords. */
function renderUsersAccess() {
  const note = $("usersNeedAdmin");
  let reason = null;
  if (!creds) reason = t("usersNoKey");
  else if (!isAdminKey()) reason = t("usersNeedAdmin");
  else if (adminFailures >= MAX_ADMIN_FAILURES) reason = `${t("usersTooManyFailures")} ${creds.role === ROLE.owner ? t("usersKeyOwner") : t("usersKeyAdmin")}`;
  note.textContent = reason ?? "";
  note.hidden = !reason;
  $("usersBody").hidden = Boolean(reason);
  $("adminCodeSection").hidden = !(creds && creds.role === ROLE.admin);
  // Which password the lock expects depends on the key: admins have their own, the owner uses the master password.
  $("usersKeyNote").textContent = !creds ? "" : creds.role === ROLE.owner ? t("usersKeyOwner") : t("usersKeyAdmin");
  // Only keys redeemed here are known to lack a password; keys from earlier versions have no flag at all.
  const needsPassword = Boolean(creds && creds.role === ROLE.admin && creds.adminPasswordSet === false);
  $("usersKeyNote").classList.toggle("callout", needsPassword);
  if (needsPassword) $("usersKeyNote").textContent = t("chooseAdminPasswordFirst");
  $("passwordAlreadySetRow").hidden = !needsPassword;
}

function renderUsers() {
  const me = creds ? keyHolder(creds) : "";
  $("userList").replaceChildren(
    ...users.map((u) => {
      const li = document.createElement("li");
      li.className = "user-item";
      const who = document.createElement("div");
      who.className = "who";
      const name = document.createElement("b");
      name.textContent = u.name + (u.name === me ? ` (${t("you")})` : "");
      const role = document.createElement("small");
      role.textContent = t(`roles.${u.role}`) || `role ${u.role}`;
      who.append(name, role);
      const stateKey = { [KEY_STATE.enabled]: "enabled", [KEY_STATE.disabled]: "disabled", [KEY_STATE.pending]: "pending" }[u.state] ?? "unknown";
      const state = Object.assign(document.createElement("span"), { className: `state ${stateKey}`, textContent: t(`userState.${stateKey}`) });
      const top = Object.assign(document.createElement("div"), { className: "user-top" });
      top.append(who, state);
      li.append(top);
      const actions = Object.assign(document.createElement("div"), { className: "user-actions" });

      // The owner and your own key are managed elsewhere: changing them here could lock you out.
      if (u.role !== ROLE.owner && u.name !== me) {
        if (u.state !== KEY_STATE.pending) {
          const toggle = document.createElement("button");
          const enable = u.state === KEY_STATE.disabled;
          toggle.textContent = enable ? t("enable") : t("disable");
          toggle.dataset.lock = "";
          toggle.onclick = () => userAction(enable ? "enableUser" : "disableUser", u, enable ? t("enabling") : t("disabling"));
          actions.append(toggle);
        }
        const del = document.createElement("button");
        del.textContent = u.state === KEY_STATE.pending ? t("cancelInvite") : t("delete");
        del.dataset.lock = "";
        del.onclick = () => {
          if (confirm(t("deleteConfirm", { name: u.name }))) userAction("deleteUser", u, t("deleting"));
        };
        actions.append(del);
        li.append(actions);
      }
      return li;
    }),
  );
  for (const b of $("userList").querySelectorAll("button")) b.disabled = locked();
}

async function refreshUsers(lock, code) {
  users = await lock.listUsers(code, creds);
  adminFailures = 0;
  // The lock accepted this admin's password, so it has one: drop the "choose a password" reminder.
  if (creds.role === ROLE.admin && !creds.adminPasswordSet) {
    creds.adminPasswordSet = true;
    saveCreds();
  }
  renderUsers();
}

function userAction(method, user, label) {
  const code = adminCodeOrComplain();
  if (!code) return;
  withLock(label, async (lock) => {
    await lock[method](code, creds, user);
    await refreshUsers(lock, code);
    setMessage(t("userUpdated", { name: user.name }), "ok");
  }, { admin: true });
}

$("loadUsers").onclick = () => {
  const code = adminCodeOrComplain();
  if (!code) return;
  withLock(t("loadingUsers"), async (lock) => {
    await refreshUsers(lock, code);
    setMessage(t("usersLoaded", { count: users.length }), "ok");
  }, { admin: true });
};

$("createUser").onclick = () => {
  const code = adminCodeOrComplain();
  if (!code) return;
  const name = $("newUserName").value.trim();
  if (!name || name.length > 16 || /[^\x20-\x7e]/.test(name)) return setMessage(t("badUserName"), "error");
  if (users.some((u) => u.name === name)) return setMessage(t("userExists", { name }), "error");
  const role = Number($("newUserRole").value);
  const hours = Number($("newUserHours").value);
  const keyCode = makeKeyCode();
  withLock(t("creatingUser"), async (lock) => {
    await lock.createUser(code, creds, { name, code: keyCode, role, hours });
    $("newCodeValue").textContent = keyCode;
    $("newCodeText").textContent = t("newCodeText", { name, hours });
    $("newCode").hidden = false;
    $("newUserName").value = "";
    await refreshUsers(lock, code);
    setMessage(t("userCreated", { name }), "ok");
  }, { admin: true });
};

$("copyCode").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("newCodeValue").textContent);
    setMessage(t("copied"), "ok");
  } catch {
    setMessage(t("copyFailed"), "error");
  }
};

$("passwordAlreadySet").onclick = () => {
  creds.adminPasswordSet = true;
  saveCreds();
  renderUsersAccess();
  $("adminCode").focus();
};

$("setAdmin").onclick = () => {
  if (complainIfBlocked()) return;
  const a = $("newAdmin1").value;
  const b = $("newAdmin2").value;
  if (a !== b) return setMessage(t("passwordsDiffer"), "error");
  if (!isValidSecret(a)) return setMessage(t("passwordRules"), "error");
  withLock(t("settingPassword"), async (lock) => {
    await lock.setAdminCode(creds, a);
    $("newAdmin1").value = "";
    $("newAdmin2").value = "";
    for (const input of document.querySelectorAll(".admin-code")) input.value = a;
    creds.adminPasswordSet = true; // remembered with the key, so the reminder goes away
    saveCreds();
    setMessage(t("passwordSet"), "ok");
  });
};

function fillUserForm() {
  $("newUserRole").replaceChildren(
    ...[ROLE.user, ROLE.admin].map((r) => Object.assign(document.createElement("option"), { value: String(r), textContent: t(`roles.${r}`) })),
  );
  $("newUserHours").replaceChildren(
    ...CODE_HOURS.map((h) => Object.assign(document.createElement("option"), { value: String(h), textContent: t("hours", { n: h }), selected: h === 24 })),
  );
}

// ---------- settings (ENTR EURO, admin or owner key) ----------

function renderSettingsAccess() {
  let reason = null;
  if (!creds) reason = t("usersNoKey");
  else if (!isAdminKey()) reason = t("settingsNeedAdmin");
  else if (adminFailures >= MAX_ADMIN_FAILURES) reason = t("usersTooManyFailures");
  $("settingsNote").textContent = reason ?? "";
  $("settingsNote").hidden = !reason;
  $("settingsBody").hidden = Boolean(reason);
  $("masterSection").hidden = !(creds && creds.role === ROLE.owner);
  const saved = findLock(creds?.serial ?? currentSerial);
  const knownName = saved?.settingsName || saved?.advertisedName;
  if (knownName && !$("setLockName").value) $("setLockName").value = knownName;
}

function fillSettingsForm(state) {
  if (!state) return;
  $("setVolume").value = state.muted ? "muted" : state.volume in VOLUME_LEVEL ? state.volume : "medium";
  $("setAutoLock").value = state.autoLock ? "on" : "off";
}

function requireEuro(sn) {
  if (sn.firmware !== "ENTR_EURO") throw new Error(t("settingsEuroOnly", { firmware: sn.firmware }));
}

function settingsFromForm() {
  const lockName = $("setLockName").value.trim();
  try {
    encodeLockName(lockName);
  } catch {
    setMessage(t("lockNameNeeded"), "error");
    $("setLockName").focus();
    return null;
  }
  return { lockName, volume: $("setVolume").value, autoLock: $("setAutoLock").value === "on" };
}

$("loadSettings").onclick = () =>
  withLock(t("reading"), async (lock) => {
    const state = await lock.readState();
    showStatus(state);
    fillSettingsForm(state);
    setMessage(t("settingsRead"), "ok");
  });

$("saveSettings").onclick = () => {
  const code = adminCodeOrComplain("settingsAdminCode");
  if (!code) return;
  const wanted = settingsFromForm();
  if (!wanted) return;
  if (!confirm(t("saveSettingsConfirm", { name: wanted.lockName }))) return;
  withLock(t("savingSettings"), async (lock, sn) => {
    requireEuro(sn);
    await lock.writeSettings(code, creds, wanted);
    updateLock(sn.serial, { settingsName: wanted.lockName });
    const state = await lock.readState();
    showStatus(state);
    fillSettingsForm(state);
    setMessage(t("settingsSaved"), "ok");
  }, { admin: true });
};

$("changeMaster").onclick = () => {
  const code = adminCodeOrComplain("settingsAdminCode");
  if (!code) return;
  const a = $("newMaster1").value;
  const b = $("newMaster2").value;
  if (a !== b) return setMessage(t("passwordsDiffer"), "error");
  if (!isValidSecret(a)) return setMessage(t("passwordRules"), "error");
  const wanted = settingsFromForm();
  if (!wanted) return;
  if (!confirm(t("changeMasterConfirm"))) return;
  withLock(t("changingMaster"), async (lock, sn) => {
    requireEuro(sn);
    // Keep sound and auto-lock as they are now; only the password (and the given name) change.
    const state = await lock.readState();
    const volume = state.muted ? "muted" : state.volume in VOLUME_LEVEL ? state.volume : "medium";
    await lock.writeSettings(code, creds, { ...wanted, volume, autoLock: state.autoLock, newAdminCode: a });
    updateLock(sn.serial, { settingsName: wanted.lockName });
    $("newMaster1").value = "";
    $("newMaster2").value = "";
    for (const input of document.querySelectorAll(".admin-code")) input.value = a;
    setMessage(t("masterChanged"), "ok");
  }, { admin: true });
};

function fillSettingsSelects() {
  $("setVolume").replaceChildren(
    ...Object.keys(VOLUME_LEVEL).map((v) => Object.assign(document.createElement("option"), { value: v, textContent: t(`volume.${v}`) })),
  );
  $("setAutoLock").replaceChildren(
    ...["on", "off"].map((v) => Object.assign(document.createElement("option"), { value: v, textContent: t(v) })),
  );
  const last = JSON.parse(localStorage.getItem(STATUS_KEY) || "null");
  fillSettingsForm(DEMO ? demoState : last?.st);
}

// ---------- becoming the owner: set up a new lock, recover owner access ----------

const isAsciiName = (name, max) => name.length > 0 && name.length <= max && !/[^\x20-\x7e]/.test(name);

function setAdminFields(code) {
  for (const input of document.querySelectorAll(".admin-code")) input.value = code;
}

function storeNewKey(fresh, sn, extra = {}, keyExtra = {}) {
  const connected = device;
  setKey({ ...fresh, serial: sn.serial, ...keyExtra });
  device = connected;
  $("keyLock").value = "";
  $("lockDetails").hidden = true; // it described the lock before it had this key
  updateLock(sn.serial, { keyFits: true, ...extra });
  log(`New ${roleName(creds.role)} key for lock ${sn.serial} saved`);
}

$("setupLock").onclick = () => {
  const lockName = $("setupLockName").value.trim();
  try {
    encodeLockName(lockName);
  } catch {
    return setMessage(t("lockNameNeeded"), "error");
  }
  const ownerName = $("setupOwnerName").value.trim() || "owner";
  if (!isAsciiName(ownerName, 16)) return setMessage(t("badUserName"), "error");
  const a = $("setupPass1").value;
  const b = $("setupPass2").value;
  if (a !== b) return setMessage(t("passwordsDiffer"), "error");
  if (!isValidSecret(a)) return setMessage(t("passwordRules"), "error");
  const to = keyDestination();
  if (!to) return;
  withLock(
    t("settingUp"),
    async (lock, sn) => {
      to.check(sn);
      const fresh = await lock.setupLock({ masterPassword: a, ownerName, lockName, brand: Number($("setupBrand").value) });
      storeNewKey(fresh, sn, { settingsName: lockName });
      $("setupPass1").value = "";
      $("setupPass2").value = "";
      setAdminFields(a);
      setMessage(t("setupDone"), "ok");
      showView("settings");
    },
    { ...to.options, long: true },
  );
};

$("recoverOwner").onclick = () => {
  if (complainIfBlocked()) return;
  const code = $("recoverPass").value;
  if (code.length !== 6) return setMessage(t("adminPasswordNeeded"), "error");
  if (!confirm(t("recoverConfirm"))) return;
  const to = keyDestination();
  if (!to) return;
  withLock(
    t("recovering"),
    async (lock, sn) => {
      to.check(sn);
      const fresh = await lock.recoverOwner(code);
      storeNewKey(fresh, sn);
      $("recoverPass").value = "";
      setAdminFields(code);
      setMessage(t("recovered"), "ok");
      showView("home");
    },
    { ...to.options, admin: true },
  );
};

// ---------- accessories, calibration, factory reset ----------

$("addAccessory").onclick = () => {
  const code = adminCodeOrComplain();
  if (!code) return;
  const name = $("accessoryName").value.trim();
  if (!isAsciiName(name, 16)) return setMessage(t("badUserName"), "error");
  if (users.some((u) => u.name === name)) return setMessage(t("userExists", { name }), "error");
  const role = Number($("accessoryRole").value);
  withLock(t("creatingUser"), async (lock) => {
    await lock.createUser(code, creds, { name, role });
    $("accessoryName").value = "";
    await refreshUsers(lock, code);
    setMessage(t("accessoryAdded", { name }), "ok");
  }, { admin: true });
};

$("calibrate").onclick = () => {
  const code = adminCodeOrComplain("settingsAdminCode");
  if (!code) return;
  if (!confirm(t("calibrateConfirm"))) return;
  withLock(t("calibrating"), async (lock) => {
    await lock.calibrate(code, creds, { door: DOOR[$("calDoor").value], lockType: LOCK_TYPE[$("calType").value] });
    setMessage(t("calibrated"), "ok");
  }, { admin: true, long: true });
};

$("calibrateMagnet").onclick = () => {
  const code = adminCodeOrComplain("settingsAdminCode");
  if (!code) return;
  if (!confirm(t("magnetConfirm"))) return;
  withLock(t("calibrating"), async (lock) => {
    await lock.calibrateMagnet(code, creds);
    setMessage(t("magnetCalibrated"), "ok");
  }, { admin: true, long: true });
};

$("factoryReset").onclick = () => {
  const code = adminCodeOrComplain("settingsAdminCode");
  if (!code) return;
  if ($("resetConfirm").value.trim() !== "RESET") return setMessage(t("resetTypeFirst"), "error");
  if (!confirm(t("resetConfirmDialog"))) return;
  withLock(t("resetting"), async (lock, sn) => {
    await lock.factoryReset(code, creds);
    locks = locks.filter((l) => l.serial !== sn.serial);
    saveLocks();
    dropKey();
    $("resetConfirm").value = "";
    setMessage(t("resetDone"), "ok");
  }, { admin: true, long: true });
};

function fillOwnerForms() {
  const option = (value, text, selected = false) => Object.assign(document.createElement("option"), { value: String(value), textContent: text, selected });
  $("setupBrand").replaceChildren(...Object.entries(BRAND).map(([name, id]) => option(id, name, id === BRAND["Mul-T-Lock"])));
  $("calDoor").replaceChildren(...Object.keys(DOOR).map((k) => option(k, t(`door_${k}`))));
  $("calType").replaceChildren(...Object.keys(LOCK_TYPE).map((k) => option(k, t(`lockType_${k}`))));
  $("accessoryRole").replaceChildren(...[ROLE.remote, ROLE.wallReader, ROLE.integration].map((r) => option(r, t(`roles.${r}`))));
  $("setupOwnerName").placeholder = "owner";
}

// ---------- pages and the menu ----------

// Every section is its own page on the main screen; the menu only navigates. URL hashes (#users) let the
// browser's back button work.
const VIEWS = { home: "viewHome", keys: "panelKeys", locks: "panelLocks", users: "panelUsers", settings: "panelSettings" };
let currentView = "home";

function showView(name, { updateHash = true } = {}) {
  if (!VIEWS[name]) name = "home";
  currentView = name;
  for (const [view, id] of Object.entries(VIEWS)) $(id).hidden = view !== name;
  for (const b of document.querySelectorAll(".nav button")) {
    if (b.dataset.view === name) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  if (name === "users") renderUsersAccess();
  if (name === "settings") renderSettingsAccess();
  if (updateHash) {
    const hash = name === "home" ? "" : `#${name}`;
    if (location.hash !== hash) history.pushState(null, "", hash || location.pathname + location.search);
  }
  closeDrawer();
  window.scrollTo(0, 0);
}

window.addEventListener("popstate", () => showView(location.hash.slice(1) || "home", { updateHash: false }));

function openDrawer() {
  $("drawer").inert = false;
  $("drawer").setAttribute("aria-hidden", "false");
  $("drawer").classList.add("open");
  $("backdrop").hidden = false;
  $("menuBtn").setAttribute("aria-expanded", "true");
  document.body.classList.add("drawer-open");
  document.querySelector(`.nav button[data-view="${currentView}"]`)?.focus();
}

function closeDrawer() {
  if (!$("drawer").classList.contains("open")) return;
  $("drawer").classList.remove("open");
  $("drawer").setAttribute("aria-hidden", "true");
  $("drawer").inert = true;
  $("backdrop").hidden = true;
  $("menuBtn").setAttribute("aria-expanded", "false");
  document.body.classList.remove("drawer-open");
}

$("menuBtn").onclick = openDrawer;
$("openKeys").onclick = () => {
  const active = findLock(activeSerial);
  if (active) openKeysFor(active);
  else showView("keys");
};
$("drawerClose").onclick = closeDrawer;
$("backdrop").onclick = closeDrawer;
for (const b of document.querySelectorAll("[data-view]")) b.addEventListener("click", () => showView(b.dataset.view));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeDrawer();
});

// ---------- demo mode (?demo): a simulated lock, nothing touches Bluetooth ----------

function demoLocks() {
  const now = Date.now();
  return [
    { serial: "DEMO000001", deviceId: "demo-device-1", btName: "entr", firmware: "ENTR_EURO", version: "1.29r5", nickname: "Front door", firstSeen: now, lastSeen: now, lastState: null, keyFits: true },
    { serial: "DEMO000002", deviceId: "demo-device-2", btName: "E", firmware: "ENTR_EURO", version: "1.29r5", nickname: "Neighbour", firstSeen: now, lastSeen: now - 86400000, lastState: null, keyFits: false },
  ];
}

function demoNearby() {
  const now = Date.now();
  return [
    { deviceId: "demo-device-1", btName: "E", lockName: "Front door", state: "initialized", rssi: -48, seenAt: now },
    { deviceId: "demo-device-2", btName: "E", lockName: "Neighbour", state: "initialized", rssi: -71, seenAt: now },
    { deviceId: "demo-device-3", btName: "E", lockName: "Garage", state: "keys pending", rssi: -88, seenAt: now },
  ];
}

function demoCreds() {
  const hex = (s) => Array.from(s.padEnd(16, " "), (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  return { app_id: "00".repeat(16), user_id: hex("demo"), ble_ekey: "00".repeat(32), aes_key: "00".repeat(16), kdf_id: 1, role: 1, serial: "DEMO000001" };
}

const demoState = { locked: true, doorClosed: true, muted: false, volume: "medium", autoLock: true, charging: false, batteryPercentage: 82, batteryState: "high" };
let demoRelock = null;
let demoUsers = [
  { name: "owner", role: ROLE.owner, state: KEY_STATE.enabled },
  { name: "demo", role: ROLE.admin, state: KEY_STATE.enabled },
  { name: "Mom", role: ROLE.user, state: KEY_STATE.enabled },
  { name: "Cleaner", role: ROLE.user, state: KEY_STATE.disabled },
  { name: "Guest", role: ROLE.user, state: KEY_STATE.pending },
];

class DemoLock {
  constructor(logger) { this.log = logger; this.state = null; }
  wait(ms) { return new Promise((r) => setTimeout(r, ms)); }
  async connect() { this.log("[demo] Connecting…"); await this.wait(400); }
  disconnect() {}
  async readVersion() { return "1.29r5"; }
  async readSerial() { return { serial: "DEMO000001", firmware: "ENTR_EURO" }; }
  async resume() { await this.wait(300); this.state = { ...demoState }; return this.state; }
  async readState() { await this.wait(300); this.state = { ...demoState }; return this.state; }
  async readStateWhenIdle() { await this.wait(1200); return this.readState(); }
  async redeem() { throw new Error("Activation codes are not available in demo mode."); }
  async unlock() {
    await this.wait(500);
    demoState.locked = false;
    clearTimeout(demoRelock);
    if (demoState.autoLock) demoRelock = setTimeout(() => { demoState.locked = true; }, 8000);
  }
  async lock() { await this.wait(500); clearTimeout(demoRelock); demoState.locked = true; }
  async listUsers() { await this.wait(300); return demoUsers.map((u) => ({ ...u })); }
  async createUser(_code, _key, { name, role }) { await this.wait(300); demoUsers.push({ name, role, state: KEY_STATE.pending }); }
  async disableUser(_code, _key, user) { await this.wait(300); demoUsers.find((u) => u.name === user.name).state = KEY_STATE.disabled; }
  async enableUser(_code, _key, user) { await this.wait(300); demoUsers.find((u) => u.name === user.name).state = KEY_STATE.enabled; }
  async deleteUser(_code, _key, user) { await this.wait(300); demoUsers = demoUsers.filter((u) => u.name !== user.name); }
  async setAdminCode() { await this.wait(300); }
  async calibrate() { await this.wait(2000); }
  async calibrateMagnet() { await this.wait(1500); }
  async factoryReset() { throw new Error("Factory reset is disabled in demo mode."); }
  async setupLock() { throw new Error("Lock setup isn't available in demo mode."); }
  async recoverOwner() { throw new Error("Owner recovery isn't available in demo mode."); }
  async writeSettings(_code, _key, { volume, autoLock }) {
    await this.wait(400);
    demoState.volume = volume === "muted" ? "muted" : volume;
    demoState.muted = volume === "muted";
    demoState.autoLock = autoLock;
  }
}

// ---------- start ----------

applyDocument();
$("appVersion").textContent = `v${APP_VERSION}`;
document.body.classList.toggle("demo", DEMO);
if (DEMO) {
  $("demoBanner").hidden = false;
  renderStatus(demoState, Date.now());
  locks[0].lastState = { ...demoState };
  currentSerial = "DEMO000001";
  renderDetails({ name: "entr", nickname: "Front door", serial: "DEMO000001", firmware: "ENTR_EURO", version: "1.29r5", deviceId: "demo-device-1", match: "yours", state: demoState, checkedAt: Date.now() });
} else if (!window.isSecureContext) {
  // Browsers hide Web Bluetooth on plain-HTTP pages other than localhost: say that rather than "unsupported".
  $("unsupported").hidden = false;
  $("unsupported").textContent = t("insecure");
  disableBluetoothControls();
} else if (!("bluetooth" in navigator)) {
  $("unsupported").hidden = false;
  disableBluetoothControls();
}
if (!DEMO && window.isSecureContext && navigator.bluetooth?.getAvailability) {
  // No Bluetooth adapter at all (or it's off), e.g. Windows in a virtual machine without Bluetooth passthrough.
  navigator.bluetooth.getAvailability().then((available) => {
    if (available) return;
    $("unsupported").hidden = false;
    $("unsupported").textContent = t("noAdapter");
    log("No Bluetooth adapter available to the browser");
  });
}
renderKey();
renderLocks();
initAdvanced();
setInterval(() => (renderUsing(), scheduleRender()), 15000); // "in range" goes stale when the lock is no longer heard
fillUserForm();
fillSettingsSelects();
fillOwnerForms();
showView(location.hash.slice(1) || "home", { updateHash: false });
renderUsersAccess();
const last = DEMO ? null : JSON.parse(localStorage.getItem(STATUS_KEY) || "null");
if (last) renderStatus(last.st, last.when);
