// ENTR smart lock protocol over Web Bluetooth.
//
// Layers, bottom to top:
//   frames      — 6-byte headers, inline bodies or 18-byte numbered chunks, folded checksums
//   Cipher      — AES-128-CBC; one random IV byte per message, the other 15 fixed per session
//   Link        — GATT characteristics plus an inbox of decoded messages
//   EntrSession — commands: version, serial, resume with a saved key, redeem a code,
//                 read state, lock, unlock

const gatt = (id) => `c5e0${id}-d396-11e3-bb18-0002a5d5c51b`;

export const GATT = Object.freeze({
  request: gatt("0100"),
  requestControl: gatt("0101"),
  requestData: gatt("0102"),
  response: gatt("0200"),
  responseControl: gatt("0201"),
  responseData: gatt("0202"),
  firmware: gatt("0500"),
});

/** Bluetooth SIG company id in the locks' advertisements. */
export const MANUFACTURER_ID = 0x0168;

const Op = Object.freeze({
  publicKey: 10, hello: 11, setOwner: 12, setOwnerReply: 13, resume: 14, createKey: 15, redeem: 16, unlock: 17, lock: 18,
  recoverOwner: 38, recoverReply: 39, setOwnerDone: 40, calibrate: 51, calibrateMagnet: 52, factoryReset: 53,
  getKeys: 26, keysReply: 27, revokeKey: 28, disableKey: 29, enableKey: 32, setAdminCode: 36, settings: 47,
  redeemReply: 19, resumeReply: 20, opStatus: 25, config: 30, configReply: 31,
  redeemDone: 41, configDone: 42, version: 43, versionReply: 44, serial: 72, serialReply: 73,
  ok: 101, error: 102, sealed: 120,
});

const INLINE_MAX = 14;
const DIAGNOSED_OPS = new Set([15, 26, 28, 29, 32, 36, 47, 51, 52, 53]);
const CHUNK_MAX = 18;
const REPLY_TIMEOUT_MS = 8000;
const CONFIRM_DELAY_MS = 400;
const BUSY = 23;

const FIRMWARE = { 0: "ENTR_EURO", 1: "ENTR_DB", 2: "ENTR_S", 7: "ENTR_HK" };

/** Roles of keys stored in the lock. */
export const ROLE = Object.freeze({ user: 0, admin: 1, owner: 2, remote: 3, wallReader: 4, integration: 5 });
/** States of keys stored in the lock. */
export const KEY_STATE = Object.freeze({ disabled: 0, enabled: 1, pending: 2 });
/** Sound levels in the lock's status byte. ENTR EURO firmware usually uses medium and muted. */
export const VOLUME_LEVEL = Object.freeze({ high: 0, medium: 1, low: 4, muted: 5 });
/** Brand ids used when setting up a new lock. */
export const BRAND = Object.freeze({ "Mul-T-Lock": 1, Yale: 2, Nemef: 3, Vachette: 4, TESA: 5, "ASSA ABLOY": 6 });
/** Door direction and lock type for mechanical calibration. */
export const DOOR = Object.freeze({ left: 1, right: 3 });
export const LOCK_TYPE = Object.freeze({ normal: 0, lift: 2 });
/** Radio accessories (remote controls, wall readers, integration units) are added with this fixed code. */
export const ACCESSORY_CODE = "p7G513";
const ACCESSORY_ROLES = [3, 4, 5];
/** How long a new activation code can be redeemed, in hours (not the lifetime of the key). */
export const CODE_HOURS = Object.freeze([3, 6, 12, 24, 48, 72]);
const VOLUME = { 0: "high", 1: "medium", 4: "low", 5: "muted" };
const REFUSALS = {
  7: "wrong owner code", 9: "key not accepted", 13: "unknown user", 14: "wrong activation code",
  17: "key not accepted", 23: "busy", 25: "mechanism error", 27: "mechanism timeout",
  28: "command suspended", 33: "battery too low", 41: "too many pending keys",
};

export class ProtocolError extends Error {}

/** The lock answered with an error frame. `code` is the lock's detail code. */
export class LockRefused extends ProtocolError {
  constructor(category, code) {
    super(`lock refused the command: ${REFUSALS[code] ?? `error ${category}/${code}`}`);
    this.category = category;
    this.code = code;
  }

  static from(body) {
    const c = new Cursor(body, "error frame");
    c.u8();
    const category = c.u8();
    const code = c.u8() | (c.u8() << 8);
    return new LockRefused(category, code);
  }
}

// ---------- bytes ----------

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Concatenate numbers, arrays and byte arrays into one Uint8Array. */
function bytes(...parts) {
  const flat = [];
  for (const part of parts) {
    if (typeof part === "number") flat.push(part & 0xff);
    else for (const b of part) flat.push(b & 0xff);
  }
  return Uint8Array.from(flat);
}

export function toHex(buf) {
  let out = "";
  for (const b of buf) out += b.toString(16).padStart(2, "0");
  return out;
}

export function fromHex(text, size, label = "value") {
  if (typeof text !== "string" || text.length % 2 || /[^0-9a-f]/i.test(text)) throw new Error(`${label}: not a hex string`);
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(text.slice(2 * i, 2 * i + 2), 16);
  if (size !== undefined && out.length !== size) throw new Error(`${label}: expected ${size} bytes, got ${out.length}`);
  return out;
}

function asciiField(text, size, label) {
  if (text.length !== size || /[^\x20-\x7e]/.test(text)) throw new Error(`${label}: must be ${size} printable ASCII characters`);
  return bytes(Array.from(text, (ch) => ch.charCodeAt(0)));
}

/** A user name as stored in the lock: up to 16 ASCII characters, space-padded. */
function userNameField(name) {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 16 || /[^\x20-\x7e]/.test(trimmed)) throw new Error("user name: 1–16 ASCII letters, digits or spaces");
  return bytes(Array.from(trimmed.padEnd(16, " "), (ch) => ch.charCodeAt(0)));
}

/** Admin passwords and activation codes: 6 characters with a lowercase letter, an uppercase letter and a digit 1–9. */
export function isValidSecret(code) {
  return typeof code === "string" && /^[\x21-\x7e]{6}$/.test(code) && /[a-z]/.test(code) && /[A-Z]/.test(code) && /[1-9]/.test(code);
}

/** A random activation code; look-alike characters (I, O, l, 0) are left out. */
export function makeKeyCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz123456789";
  for (;;) {
    const picks = crypto.getRandomValues(new Uint8Array(6));
    const code = Array.from(picks, (n) => alphabet[n % alphabet.length]).join("");
    if (isValidSecret(code)) return code;
  }
}

/**
 * The 16-byte lock-name field: a character-set mark, then up to 12 bytes of name, padded with spaces.
 * Plain ASCII uses mark "E", Hebrew "H" (Windows-1255), Cyrillic "R" (Windows-1251), anything else "^" (UTF-8).
 */
export function encodeLockName(name) {
  const text = (name ?? "").trim();
  if (!text || /[?\x00-\x1f]/.test(text)) throw new Error("lock name: enter the name to show in the ENTR app");
  let mark;
  let data;
  if (/^[\x20-\x7e]+$/.test(text)) {
    mark = 0x45;
    data = Array.from(text, (ch) => ch.charCodeAt(0));
  } else if (/^[\x20-\x7e\u05d0-\u05ea]+$/.test(text)) {
    mark = 0x48;
    data = Array.from(text, (ch) => (ch >= "\u05d0" ? ch.charCodeAt(0) - 0x05d0 + 0xe0 : ch.charCodeAt(0)));
  } else if (/^[\x20-\x7e\u0410-\u044f\u0401\u0451]+$/.test(text)) {
    mark = 0x52;
    const cyr = (ch) => (ch === "\u0401" ? 0xa8 : ch === "\u0451" ? 0xb8 : ch.charCodeAt(0) - 0x0410 + 0xc0);
    data = Array.from(text, (ch) => (ch.charCodeAt(0) < 0x80 ? ch.charCodeAt(0) : cyr(ch)));
  } else {
    mark = 0x5e;
    data = Array.from(new TextEncoder().encode(text));
  }
  if (data.length > 12) throw new Error("lock name: at most 12 characters");
  const field = new Uint8Array(16).fill(0x20);
  field[0] = mark;
  field.set(data, 1);
  return field;
}

/** Sequential reader over a reply body. */
class Cursor {
  constructor(buf, label) {
    this.buf = buf;
    this.at = 0;
    this.label = label;
  }
  take(n) {
    if (this.at + n > this.buf.length) throw new ProtocolError(`${this.label}: reply too short`);
    const out = this.buf.slice(this.at, this.at + n);
    this.at += n;
    return out;
  }
  u8() {
    return this.take(1)[0];
  }
  maybeU8() {
    return this.at < this.buf.length ? this.buf[this.at++] : undefined;
  }
  text(n) {
    return String.fromCharCode(...this.take(n));
  }
  expect(op) {
    const got = this.u8();
    if (got !== op) throw new ProtocolError(`${this.label}: unexpected reply ${got}`);
    return this;
  }
}

// ---------- frames ----------

function fold(data) {
  let sum = 0;
  for (const b of data) sum += b;
  return (sum + (sum >>> 8) + 0xa0) & 0xff;
}

/** Encode one request: a control frame, plus data chunks when the body doesn't fit inline. */
function encodeFrame(op, body) {
  const inline = body.length <= INLINE_MAX;
  const head = [op, inline ? 0 : 1, body.length & 0xff, body.length >>> 8, fold(body)];
  head.push(fold(head));
  if (inline) return { control: bytes(head, body), chunks: [] };
  const chunks = [];
  for (let offset = 0, seq = 1; offset < body.length; offset += CHUNK_MAX, seq++) {
    const part = body.subarray(offset, offset + CHUNK_MAX);
    const final = offset + CHUNK_MAX >= body.length;
    chunks.push(bytes(final ? seq | 0xfe : seq, part.length, part));
  }
  return { control: bytes(head), chunks };
}

/** Rebuilds messages from control-frame and data-chunk notifications. */
class FrameDecoder {
  constructor(onMessage, onError) {
    this.onMessage = onMessage;
    this.onError = onError;
    this.pending = null;
  }

  reset() {
    this.pending = null;
  }

  fail(reason) {
    this.pending = null;
    this.onError(new ProtocolError(reason));
  }

  control(frame) {
    if (frame.length < 6 || fold(frame.subarray(0, 5)) !== frame[5]) return this.fail("corrupted frame header");
    const [op, where, lo, hi, sum] = frame;
    const size = lo | (hi << 8);
    if (where === 1) {
      this.pending = { op, size, sum, seq: 0, parts: [], received: 0 };
      return;
    }
    if (where !== 0) return this.fail(`unsupported body location ${where}`);
    const body = frame.slice(6, 6 + size);
    if (size > INLINE_MAX || body.length !== size || fold(body) !== sum) return this.fail("corrupted inline body");
    this.onMessage(op, body);
  }

  data(chunk) {
    const p = this.pending;
    if (!p) return this.fail("data chunk without a frame header");
    const n = chunk[1];
    if (chunk.length < 2 || !n || n > CHUNK_MAX || chunk.length < 2 + n) return this.fail("malformed data chunk");
    p.seq += 1;
    const final = chunk[0] === ((p.seq | 0xfe) & 0xff);
    if (!final && chunk[0] !== (p.seq & 0xff)) return this.fail("data chunk out of order");
    p.parts.push(chunk.subarray(2, 2 + n));
    p.received += n;
    if (p.received > p.size || (final && p.received !== p.size)) return this.fail("body length mismatch");
    if (!final) return;
    this.pending = null;
    const body = bytes(...p.parts);
    if (fold(body) !== p.sum) return this.fail("body checksum mismatch");
    this.onMessage(p.op, body);
  }
}

// ---------- crypto ----------

class Cipher {
  static async create(raw, iv) {
    if (raw.length !== 16 || iv.length !== 16) throw new ProtocolError("bad session key or IV");
    const cipher = new Cipher();
    cipher.raw = Uint8Array.from(raw);
    cipher.tail = iv.slice(1);
    cipher.key = await crypto.subtle.importKey("raw", cipher.raw, "AES-CBC", false, ["encrypt", "decrypt"]);
    return cipher;
  }

  async seal(plain) {
    const head = crypto.getRandomValues(new Uint8Array(1));
    const body = await crypto.subtle.encrypt({ name: "AES-CBC", iv: bytes(head, this.tail) }, this.key, plain);
    return bytes(head, new Uint8Array(body));
  }

  async open(wire) {
    if (wire.length < 17 || (wire.length - 1) % 16) throw new ProtocolError("encrypted reply has a bad length");
    try {
      const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv: bytes(wire[0], this.tail) }, this.key, wire.subarray(1));
      return new Uint8Array(plain);
    } catch {
      throw new ProtocolError("could not decrypt the reply (wrong key?)");
    }
  }
}

/** Session key: first 16 bytes of SHA-256 over the P-256 ECDH shared secret. */
async function deriveSessionKey(privateKey, lockPublic64) {
  const lockKey = await crypto.subtle.importKey("raw", bytes(4, lockPublic64), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const secret = await crypto.subtle.deriveBits({ name: "ECDH", public: lockKey }, privateKey, 256);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", secret)).slice(0, 16);
}

// ---------- lock state ----------

function decodeState(bits, battery, passcode) {
  const volume = bits & 0x05;
  const percent = battery != null && battery <= 100 ? battery : null;
  let level;
  if (percent != null) level = percent < 10 ? "low" : percent <= 20 ? "medium" : "high";
  else level = { 0x00: "high", 0x40: "low", 0x80: "medium" }[bits & 0xc0] ?? "unknown";
  const state = {
    locked: !(bits & 0x08),
    doorClosed: !(bits & 0x10),
    autoLock: !(bits & 0x02),
    charging: Boolean(bits & 0x20),
    volume: VOLUME[volume] ?? `level ${volume}`,
    muted: volume === 5,
    batteryPercentage: percent,
    batteryState: level,
  };
  if (passcode === 0 || passcode === 1) state.passcodeRequired = passcode === 0;
  return state;
}

// ---------- Bluetooth link ----------

const CONNECT_TIMEOUT_MS = 20000;
const FAST_DISCOVERY_MS = 4000;

/** Remembers for a week that this browser can't list whole services, so that only one connection loses time on it. */
const slowDiscovery = {
  key: "entr.slowDiscovery",
  get on() {
    return Date.now() - Number(globalThis.localStorage?.getItem(this.key) ?? 0) < 7 * 24 * 3600 * 1000;
  },
  remember() {
    globalThis.localStorage?.setItem(this.key, String(Date.now()));
  },
};

const copyValue = (view) => new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));

class Link {
  constructor(device, log) {
    this.device = device;
    this.log = log;
    this.backlog = [];
    this.waiting = [];
    this.decoder = new FrameDecoder(
      (op, body) => this.deliver([op, body]),
      (err) => this.deliver(err),
    );
    this.onControl = (e) => this.decoder.control(copyValue(e.target.value));
    this.onData = (e) => this.decoder.data(copyValue(e.target.value));
    this.onGone = () => this.deliver(new ProtocolError("connection to the lock was lost"));
  }

  async open() {
    this.log("Connecting over Bluetooth…");
    const steps = [];
    let last = performance.now();
    const step = (name) => {
      const now = performance.now();
      steps.push(`${name} ${Math.round(now - last)}`);
      last = now;
    };
    const server = await this.connectGatt();
    step("link");
    await this.discover(server);
    step(`discovery (${this.discovery})`);
    this.in.addEventListener("characteristicvaluechanged", this.onControl);
    this.inData.addEventListener("characteristicvaluechanged", this.onData);
    this.device.addEventListener("gattserverdisconnected", this.onGone);
    await this.limit(this.in.startNotifications().then(() => this.inData.startNotifications()), CONNECT_TIMEOUT_MS, "notifications");
    step("notifications");
    this.log(`Connection steps, ms: ${steps.join(", ")}`);
  }

  /** Some browsers wait forever for a lock that's out of range: give up after a while. */
  async connectGatt() {
    try {
      return await this.limit(this.device.gatt.connect(), CONNECT_TIMEOUT_MS, "the connection request");
    } catch (err) {
      if (err.timedOut) {
        try {
          this.device.gatt.disconnect(); // also cancels an attempt still in progress
        } catch {}
      }
      throw err;
    }
  }

  /** Wait for a browser call, but not forever, and not after abort(). */
  async limit(promise, ms, what) {
    let timer;
    const stop = new Promise((_, reject) => {
      this.rejectStep = reject;
      timer = setTimeout(() => reject(Object.assign(new DOMException(`the lock didn't answer ${what}`, "NetworkError"), { timedOut: true })), ms);
    });
    if (this.aborted) this.rejectStep(new ProtocolError("the connection was dropped"));
    try {
      return await Promise.race([promise, stop]);
    } finally {
      clearTimeout(timer);
      this.rejectStep = null;
    }
  }

  /** Find the four characteristics. One by one takes over 2 s on iPhone, so ask for whole services at once. */
  async discover(server) {
    let quickFailed = false;
    if (!slowDiscovery.on) {
      try {
        await this.limit(this.discoverAtOnce(server), FAST_DISCOVERY_MS, "the quick discovery");
        this.discovery = "at once";
        return;
      } catch (err) {
        if (this.aborted || !this.device.gatt.connected) throw err;
        this.log(`Quick discovery failed (${err.message}); asking one by one`);
        quickFailed = true;
      }
    }
    await this.limit(this.discoverOneByOne(server), CONNECT_TIMEOUT_MS, "the discovery");
    this.discovery = "one by one";
    if (quickFailed) slowDiscovery.remember(); // the lock was reachable, so it's the browser
  }

  async discoverAtOnce(server) {
    const find = async (serviceId, ...ids) => {
      const service = await server.getPrimaryService(serviceId);
      const all = await service.getCharacteristics();
      return ids.map((id) => {
        const found = all.find((c) => c.uuid.toLowerCase() === id.toLowerCase());
        if (!found) throw new ProtocolError(`characteristic ${id} not listed`);
        return found;
      });
    };
    const [[out, outData], [input, inData]] = await Promise.all([
      find(GATT.request, GATT.requestControl, GATT.requestData),
      find(GATT.response, GATT.responseControl, GATT.responseData),
    ]);
    Object.assign(this, { out, outData, in: input, inData });
  }

  async discoverOneByOne(server) {
    const request = await server.getPrimaryService(GATT.request);
    const response = await server.getPrimaryService(GATT.response);
    const out = await request.getCharacteristic(GATT.requestControl);
    const outData = await request.getCharacteristic(GATT.requestData);
    const input = await response.getCharacteristic(GATT.responseControl);
    const inData = await response.getCharacteristic(GATT.responseData);
    Object.assign(this, { out, outData, in: input, inData });
  }

  /** Drop the connection at any stage; whatever is waiting for it fails at once. */
  abort() {
    const gone = new ProtocolError("the connection was dropped");
    this.aborted = true;
    this.rejectStep?.(gone);
    if (this.waiting.length) this.deliver(gone);
    try {
      this.close();
      this.device.gatt.disconnect(); // also cancels an attempt still in progress
    } catch {}
  }

  close() {
    this.device.removeEventListener("gattserverdisconnected", this.onGone);
    this.in?.removeEventListener("characteristicvaluechanged", this.onControl);
    this.inData?.removeEventListener("characteristicvaluechanged", this.onData);
    if (this.device.gatt.connected) this.device.gatt.disconnect();
  }

  deliver(item) {
    const resolve = this.waiting.shift();
    if (resolve) resolve(item);
    else this.backlog.push(item);
  }

  next(timeoutMs = REPLY_TIMEOUT_MS) {
    if (this.backlog.length) return Promise.resolve(this.backlog.shift());
    return new Promise((resolve) => {
      const done = (item) => {
        clearTimeout(timer);
        resolve(item);
      };
      const timer = setTimeout(() => {
        this.waiting = this.waiting.filter((w) => w !== done);
        resolve(new ProtocolError("the lock did not answer in time"));
      }, timeoutMs);
      this.waiting.push(done);
    });
  }

  /** Write a request without waiting for a reply. */
  async send(op, body) {
    const { control, chunks } = encodeFrame(op, body);
    await this.out.writeValueWithResponse(control);
    for (const chunk of chunks) await this.outData.writeValueWithResponse(chunk);
  }

  /** Write a request and return the next message as [op, body]; error frames throw LockRefused. */
  async request(op, body, timeoutMs) {
    this.backlog = [];
    this.decoder.reset();
    await this.send(op, body);
    const reply = await this.next(timeoutMs);
    if (reply instanceof Error) throw reply;
    if (reply[0] === Op.error) throw LockRefused.from(reply[1]);
    return reply;
  }
}

// ---------- session ----------

/**
 * One connection to a lock. Typical use:
 *   const s = new EntrSession(device, log);
 *   await s.connect(); await s.readVersion(); await s.resume(key); await s.unlock(key); s.disconnect();
 * `key` is what redeem() returns (app_id, user_id, ble_ekey, aes_key, kdf_id, role).
 */
export class EntrSession {
  constructor(device, log = () => {}) {
    this.log = log;
    this.link = new Link(device, log);
    this.cipher = null;
    this.state = null;
    this.version = "";
  }

  connect() {
    return this.link.open();
  }

  disconnect() {
    this.link.close();
  }

  abort() {
    this.link.abort();
  }

  async readVersion() {
    const [, body] = await this.link.request(Op.version, bytes(0));
    const c = new Cursor(body, "version").expect(Op.versionReply);
    this.version = c.text(c.u8());
    return this.version;
  }

  async readSerial() {
    const [, body] = await this.link.request(Op.serial, bytes(0));
    const c = new Cursor(body, "serial number").expect(Op.serialReply);
    const serial = c.text(c.u8());
    const mode = c.u8();
    return { serial, firmware: FIRMWARE[mode] ?? `mode ${mode}` };
  }

  /** Reopen the encrypted channel with a saved key. Returns the lock state if the lock includes it. */
  async resume(key) {
    const [, body] = await this.link.request(Op.resume, bytes(key.kdf_id, key.role));
    const c = new Cursor(body, "session resume").expect(Op.resumeReply);
    const iv = c.take(16);
    c.take(72); // signature; the lock's identity can't be verified with it
    this.cipher = await Cipher.create(fromHex(key.aes_key, 16, "aes_key"), iv);
    const bits = c.maybeU8();
    this.state = bits === undefined ? null : decodeState(bits, c.maybeU8(), c.maybeU8());
    return this.state;
  }

  /** Redeem a six-character activation code and return a new key to store. */
  async redeem(code) {
    const appId = crypto.getRandomValues(new Uint8Array(16));
    await this.exchangeKeys(appId);
    const request = bytes(asciiField(code, 6, "activation code"), appId, 6);
    const c = await this.sealedReply(Op.redeem, request, Op.redeemReply, "activation");
    const ekey = c.take(32);
    const role = c.u8();
    c.u8(); // brand id
    const user = c.take(16);
    const kdf = c.u8();
    await this.confirm(Op.redeemDone);
    return {
      app_id: toHex(appId),
      user_id: toHex(user),
      ble_ekey: toHex(ekey),
      aes_key: toHex(this.cipher.raw),
      kdf_id: kdf,
      role,
      comm_version: this.version,
    };
  }

  async readState() {
    const c = await this.sealedReply(Op.config, new Uint8Array(0), Op.configReply, "status");
    const bits = c.u8();
    const battery = c.maybeU8();
    const passcode = c.maybeU8();
    await this.confirm(Op.configDone);
    this.state = decodeState(bits, battery, passcode);
    return this.state;
  }

  /** After lock/unlock the motor keeps running and the lock reports "busy" for a moment. */
  async readStateWhenIdle(tries = 4, pauseMs = 1500) {
    for (let attempt = 1; ; attempt++) {
      await wait(pauseMs);
      try {
        return await this.readState();
      } catch (err) {
        const busy = err instanceof LockRefused && err.code === BUSY;
        if (!busy || attempt >= tries) throw err;
      }
    }
  }

  unlock(key) {
    // 0 = let the lock re-lock by itself, 1 = stay unlocked; follow the lock's auto-lock setting.
    return this.actuate(Op.unlock, key, this.state?.autoLock ? 0 : 1);
  }

  lock(key) {
    return this.actuate(Op.lock, key, 0);
  }

  // --- users (need an admin or owner key and its admin password) ---

  /** All keys stored in the lock: [{ name, role, state }]. The lock may stream them over several messages. */
  async listUsers(adminCode, key) {
    const fields = bytes(asciiField(adminCode, 6, "admin password"), fromHex(key.app_id, 16, "app_id"));
    let c = await this.sealedReply(Op.getKeys, fields, Op.keysReply, "user list");
    const users = [];
    for (;;) {
      const remaining = c.u8();
      const batch = c.u8();
      if (batch > remaining || (remaining > 0 && batch === 0)) throw new ProtocolError("user list: inconsistent counts");
      for (let i = 0; i < batch; i++) users.push({ name: c.text(16).trim(), role: c.u8(), state: c.u8() });
      if (remaining - batch <= 0) return users;
      c = new Cursor(await this.nextSealed("user list"), "user list").expect(Op.keysReply);
    }
  }

  /** Add a pending key; whoever has `code` can redeem it within `hours`. */
  async createUser(adminCode, key, { name, code, role, hours }) {
    const accessory = ACCESSORY_ROLES.includes(role);
    if (accessory) {
      code = ACCESSORY_CODE;
      hours = 0; // accessory entries don't expire
    } else {
      if (!isValidSecret(code)) throw new Error("activation code: 6 characters with a lowercase, an uppercase letter and a digit 1–9");
      if (!CODE_HOURS.includes(hours)) throw new Error(`activation code validity must be one of ${CODE_HOURS.join(", ")} hours`);
    }
    const fields = bytes(asciiField(adminCode, 6, "admin password"), userNameField(name), asciiField(code, 6, "activation code"), hours, role, fromHex(key.app_id, 16, "app_id"));
    await this.sealed(Op.createKey, fields);
  }

  disableUser(adminCode, key, user) {
    return this.changeUser(Op.disableKey, adminCode, key, user);
  }

  enableUser(adminCode, key, user) {
    return this.changeUser(Op.enableKey, adminCode, key, user);
  }

  /** Permanently revoke a key (or cancel a pending one). */
  deleteUser(adminCode, key, user) {
    return this.changeUser(Op.revokeKey, adminCode, key, user);
  }

  /** Set the personal admin password of this admin key. */
  async setAdminCode(key, code) {
    if (!isValidSecret(code)) throw new Error("admin password: 6 characters with a lowercase, an uppercase letter and a digit 1–9");
    const [replyOp, body] = await this.sealed(Op.setAdminCode, bytes(fromHex(key.user_id, 16, "user_id"), fromHex(key.app_id, 16, "app_id"), asciiField(code, 6, "admin password")));
    // Only an explicit echo counts as success; anything else means the password was not stored.
    const confirmed = (replyOp === Op.sealed && body[0] === Op.ok && body[1] === Op.setAdminCode) || (replyOp === Op.ok && body[1] === Op.setAdminCode);
    if (!confirmed) throw new ProtocolError(`the lock did not confirm the new admin password (reply ${replyOp}: ${toHex(body)})`);
  }

  // --- becoming the owner ---

  /**
   * Set up a lock that has never been set up (or was factory reset) and become its owner.
   * The master password protects user management and settings; the ENTR app asks for it too.
   */
  async setupLock({ masterPassword, ownerName, lockName, brand }) {
    if (!isValidSecret(masterPassword)) throw new Error("master password: 6 characters with a lowercase, an uppercase letter and a digit 1–9");
    if (!Object.values(BRAND).includes(brand)) throw new Error("brand: unknown brand id");
    const appId = crypto.getRandomValues(new Uint8Array(16));
    await this.exchangeKeys(appId);
    const user = userNameField(ownerName);
    const fields = bytes(asciiField("000000", 6, "factory code"), asciiField(masterPassword, 6, "master password"), appId, user, 0, encodeLockName(lockName), brand);
    const c = await this.sealedReply(Op.setOwner, fields, Op.setOwnerReply, "lock setup");
    const ekey = c.take(32);
    const kdf = c.u8();
    const bits = c.maybeU8();
    const battery = c.maybeU8();
    await this.confirm(Op.setOwnerDone);
    if (bits !== undefined) this.state = decodeState(bits, battery, undefined);
    return { app_id: toHex(appId), user_id: toHex(user), ble_ekey: toHex(ekey), aes_key: toHex(this.cipher.raw), kdf_id: kdf, role: ROLE.owner, comm_version: this.version };
  }

  /** Take over the owner slot with the master password. The previous owner (usually the ENTR app) loses it. */
  async recoverOwner(masterPassword) {
    const appId = crypto.getRandomValues(new Uint8Array(16));
    await this.exchangeKeys(appId);
    const c = await this.sealedReply(Op.recoverOwner, bytes(asciiField(masterPassword, 6, "master password"), appId), Op.recoverReply, "owner recovery");
    const ekey = c.take(32);
    const kdf = c.u8();
    const user = c.take(16);
    return { app_id: toHex(appId), user_id: toHex(user), ble_ekey: toHex(ekey), aes_key: toHex(this.cipher.raw), kdf_id: kdf, role: ROLE.owner, comm_version: this.version };
  }

  // --- maintenance (admin password) ---

  /** Teach the lock its travel. The bolt moves; keep the door open and clear. */
  calibrate(adminCode, key, { door, lockType }) {
    if (!Object.values(DOOR).includes(door) || !Object.values(LOCK_TYPE).includes(lockType)) throw new Error("calibration: unknown door direction or lock type");
    return this.checked(Op.calibrate, bytes(fromHex(key.app_id, 16, "app_id"), asciiField(adminCode, 6, "admin password"), door, lockType), 90000);
  }

  /** Teach the lock where the door magnet is. Close the door first. */
  calibrateMagnet(adminCode, key) {
    return this.checked(Op.calibrateMagnet, bytes(fromHex(key.app_id, 16, "app_id"), asciiField(adminCode, 6, "admin password"), 0), 60000);
  }

  /** Erase every user and setting. Afterwards the lock waits to be set up again. */
  factoryReset(adminCode, key) {
    return this.checked(Op.factoryReset, bytes(fromHex(key.app_id, 16, "app_id"), asciiField(adminCode, 6, "admin password")), 30000);
  }

  // --- settings (ENTR EURO firmware) ---

  /**
   * Write sound, auto-lock and the lock name; pass `newAdminCode` to change the owner's master password.
   * Every write also rewrites the lock name, which can't be read back: supply the name the lock should keep.
   */
  async writeSettings(adminCode, key, { volume, autoLock, lockName, newAdminCode }) {
    if (!(volume in VOLUME_LEVEL)) throw new Error(`sound: one of ${Object.keys(VOLUME_LEVEL).join(", ")}`);
    if (newAdminCode !== undefined && !isValidSecret(newAdminCode)) throw new Error("new master password: 6 characters with a lowercase, an uppercase letter and a digit 1–9");
    const status = (autoLock ? 0 : 0x02) | VOLUME_LEVEL[volume];
    const fields = bytes(
      fromHex(key.app_id, 16, "app_id"),
      asciiField(adminCode, 6, "admin password"),
      asciiField(newAdminCode ?? adminCode, 6, "new admin password"),
      status,
      [0xff, 0xff, 0xff, 0xff], // owner unlock code: "not set"
      encodeLockName(lockName),
      0, // wall reader request status
    );
    const [replyOp, body] = await this.sealed(Op.settings, fields);
    const confirmed =
      (replyOp === Op.sealed && body[0] === Op.ok && body[1] === Op.settings) || (replyOp === Op.ok && body[1] === Op.settings);
    if (!confirmed) throw new ProtocolError("the lock did not confirm the new settings");
  }

  // --- internals ---

  /** Encrypted command whose success the lock confirms by echoing the command id. */
  async checked(op, fields, timeoutMs) {
    const [replyOp, body] = await this.sealed(op, fields, timeoutMs);
    const confirmed = (replyOp === Op.sealed && body[0] === Op.ok && body[1] === op) || (replyOp === Op.ok && body[1] === op);
    if (!confirmed) throw new ProtocolError(`the lock did not confirm command ${op}`);
  }

  async changeUser(op, adminCode, key, user) {
    const fields = bytes(asciiField(adminCode, 6, "admin password"), fromHex(key.app_id, 16, "app_id"), userNameField(user.name), user.role);
    await this.sealed(op, fields);
  }

  /** The next encrypted message the lock sends without a new request (used for streamed replies). */
  async nextSealed(label) {
    const reply = await this.link.next();
    if (reply instanceof Error) throw reply;
    const [op, body] = reply;
    if (op === Op.error) throw LockRefused.from(body);
    if (op !== Op.sealed) throw new ProtocolError(`${label}: unexpected reply ${op}`);
    return this.cipher.open(body);
  }

  async actuate(op, key, mode) {
    const credential = bytes(
      fromHex(key.user_id, 16, "user_id"),
      fromHex(key.app_id, 16, "app_id"),
      fromHex(key.ble_ekey, 32, "ble_ekey"),
      mode,
    );
    const [replyOp, body] = await this.sealed(op, credential);
    if (replyOp === Op.opStatus) return;
    const confirmed =
      (replyOp === Op.sealed && body[0] === Op.ok && body[1] === op) || (replyOp === Op.ok && body[1] === op);
    if (!confirmed) throw new ProtocolError(`the lock did not confirm command ${op}`);
  }

  async exchangeKeys(appId) {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const ours = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)).slice(1);
    const [, body] = await this.link.request(Op.publicKey, ours);
    const c = new Cursor(body, "key exchange");
    const lockPublic = c.take(64);
    c.take(64); // signing key, unused
    const iv = c.take(16);
    this.cipher = await Cipher.create(await deriveSessionKey(pair.privateKey, lockPublic), iv);
    await this.sealed(Op.hello, appId);
  }

  /** Send an encrypted command; returns [replyOp, body], decrypting encrypted replies. */
  async sealed(op, fields, timeoutMs) {
    if (!this.cipher) throw new ProtocolError("no encrypted session");
    const [replyOp, body] = await this.link.request(Op.sealed, await this.cipher.seal(bytes(op, fields)), timeoutMs);
    const plain = replyOp === Op.sealed ? await this.cipher.open(body) : body;
    // Replies to user and settings commands carry no secrets; logging them helps diagnose refusals.
    if (DIAGNOSED_OPS.has(op)) this.log(`Reply to command ${op}: outer ${replyOp}, ${toHex(plain)}`);
    // The lock can also report an error inside the encrypted channel.
    if (replyOp === Op.sealed && plain[0] === Op.error) throw LockRefused.from(plain);
    return [replyOp, plain];
  }

  async sealedReply(op, fields, replyOp, label) {
    const [got, body] = await this.sealed(op, fields);
    if (got !== Op.sealed) throw new ProtocolError(`${label}: no encrypted reply`);
    return new Cursor(body, label).expect(replyOp);
  }

  /** Some replies must be acknowledged; the lock needs a short pause first and sends nothing back. */
  async confirm(op) {
    await wait(CONFIRM_DELAY_MS);
    await this.link.send(Op.sealed, await this.cipher.seal(bytes(op)));
  }
}

// ---------- advertisements (experimental Web Bluetooth scanning) ----------

/** Lock setup states announced in advertisements. */
export const LOCK_STATE = Object.freeze({ 0: "uninitialized", 1: "initialized", 2: "keys pending", 3: "fast keys pending", 4: "uncalibrated" });

/** Is advanced Bluetooth available (scanning, remembered devices)? Needs Chrome's experimental web platform flag. */
/** Which optional Web Bluetooth features this browser offers (each may exist without the others). */
export function bluetoothFeatures() {
  const bt = navigator.bluetooth;
  return {
    scan: Boolean(bt && typeof bt.requestLEScan === "function"),
    remembered: Boolean(bt && typeof bt.getDevices === "function"),
    watch: typeof globalThis.BluetoothDevice === "function" && typeof BluetoothDevice.prototype.watchAdvertisements === "function",
  };
}

export function advancedBluetooth() {
  const bt = navigator.bluetooth;
  return Boolean(bt && typeof bt.requestLEScan === "function" && typeof bt.getDevices === "function");
}

/** Decode the lock name from its advertisement: a character-set mark and 12 space-padded bytes. */
function decodeLockName(mark, raw) {
  let end = raw.length;
  while (end > 0 && raw[end - 1] <= 0x20) end--;
  const data = raw.subarray(0, end);
  if (mark === 0x5e) return new TextDecoder().decode(data);
  return Array.from(data, (b) => {
    if (b < 0x80) return String.fromCharCode(b);
    if (mark === 0x48 && b >= 0xe0 && b <= 0xfa) return String.fromCharCode(0x05d0 + b - 0xe0);
    if (mark === 0x52) return b === 0xa8 ? "\u0401" : b === 0xb8 ? "\u0451" : b >= 0xc0 ? String.fromCharCode(0x0410 + b - 0xc0) : "?";
    return "?";
  }).join("");
}

/**
 * Read an `advertisementreceived` event. Returns null for devices that aren't ENTR locks.
 * `lockName` and `state` need the manufacturer data, which some platforms (Chrome on macOS) don't pass on.
 */
export function readAdvertisement(event, { knownLock = false } = {}) {
  const data = manufacturerBytes(event.manufacturerData, MANUFACTURER_ID);
  const fromData = data && data.length >= 2 && data[0] === 0xe7;
  const btName = event.name ?? event.device?.name ?? "";
  const byName = btName === "E" || btName === "entr" || btName.startsWith("ENTR");
  const byService = (event.uuids ?? []).includes(GATT.request);
  if (!fromData && !byName && !byService && !knownLock) return null;
  let lockName = null;
  let state = null;
  if (fromData) {
    state = LOCK_STATE[data[1] & 0x0f] ?? `state ${data[1] & 0x0f}`;
    if (data[1] >> 4 === 1 && data.length > 5) lockName = decodeLockName(data[4], data.subarray(5, 17)) || null;
  }
  return { device: event.device, deviceId: event.device?.id ?? "", btName, lockName, state, rssi: event.rssi ?? null, txPower: event.txPower ?? null, seenAt: Date.now() };
}

/**
 * Manufacturer data for one company id, whatever shape the browser uses: a Map (standard), a plain object
 * keyed by id, holding a DataView, ArrayBuffer, typed array or plain array.
 */
function manufacturerBytes(md, companyId) {
  if (!md) return null;
  // Not keyed by company at all: the raw field, with the company id (little-endian) in front or already removed.
  const raw = rawBytes(md);
  if (raw) {
    if (raw.length > 2 && (raw[0] | (raw[1] << 8)) === companyId) return raw.subarray(2);
    return companyId === MANUFACTURER_ID && raw[0] === 0xe7 ? raw : null;
  }
  // Keys may be numbers, or decimal or hexadecimal strings ("360", "0168", "0x0168").
  const isCompany = (k) => Number(k) === companyId || (typeof k === "string" && /^(0x)?[0-9a-f]{4}$/i.test(k) && parseInt(k, 16) === companyId);
  const entries = typeof md.get === "function" ? [...md.entries()] : Object.entries(md);
  const value = entries.find(([k]) => isCompany(k))?.[1];
  if (value == null) return null;
  const view = rawBytes(value);
  if (view) return view;
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (typeof value === "string" && /^([0-9a-f]{2})+$/i.test(value)) return fromHex(value);
  return null;
}

/** The bytes of a DataView, ArrayBuffer or typed array; null for anything else. */
function rawBytes(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : null;
}

/** A short description of an advertisement event's shape, for diagnosing browser differences. */
export function describeAdvertisement(event) {
  const md = event.manufacturerData;
  const mdShape = !md ? "none" : typeof md.get === "function" ? `Map(${[...(md.keys?.() ?? [])].join(",")})` : rawBytes(md) ? `${md.constructor?.name} [${toHex(rawBytes(md))}]` : `${md.constructor?.name ?? typeof md}(${Object.getOwnPropertyNames(md).join(",")})`;
  const data = manufacturerBytes(md, MANUFACTURER_ID);
  return `name=${JSON.stringify(event.name ?? null)}, device=${event.device ? "yes" : "no"}, manufacturerData=${mdShape}${data ? ` [${toHex(data)}]` : ""}, uuids=${(event.uuids ?? []).length}`;
}

/** Scan for ENTR locks nearby; calls onLock(info) for every advertisement. Returns a function that stops the scan. */
export async function scanForLocks(onLock, { acceptAll = false } = {}) {
  const options = acceptAll ? { acceptAllAdvertisements: true, keepRepeatedDevices: true } : { filters: chooserFilters(), keepRepeatedDevices: true };
  const scan = await navigator.bluetooth.requestLEScan(options);
  const handler = (event) => {
    const info = readAdvertisement(event);
    if (info) onLock(info);
  };
  navigator.bluetooth.addEventListener("advertisementreceived", handler);
  return () => {
    navigator.bluetooth.removeEventListener("advertisementreceived", handler);
    if (scan.active) scan.stop();
  };
}

// ---------- helpers for the UI ----------

/**
 * Filters for the Bluetooth chooser (any one may match). Chrome on macOS doesn't expose these locks'
 * advertised services or manufacturer data to filters, only their names: "E" in the advertisement,
 * "entr" once connected. Pick the right lock afterwards by its serial number.
 */
export function chooserFilters() {
  return [
    { name: "E" },
    { name: "entr" },
    { namePrefix: "ENTR" },
    { manufacturerData: [{ companyIdentifier: MANUFACTURER_ID, dataPrefix: bytes(0xe7) }] },
    { services: [GATT.request] },
  ];
}

/** The user name stored in a key (space-padded ASCII). */
export function keyHolder(key) {
  return String.fromCharCode(...fromHex(key.user_id)).trim();
}

/** Exposed for test/vectors.mjs. */
export const internals = { fold, encodeFrame, FrameDecoder, Cipher, deriveSessionKey, decodeState, encodeLockName, decodeLockName };
