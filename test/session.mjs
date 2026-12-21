// Drives EntrSession against a simulated lock: checks the bytes of every command and the parsing of replies.
// Run: node test/session.mjs
const { EntrSession, internals: t, fromHex, toHex, ROLE, BRAND, DOOR, LOCK_TYPE, ACCESSORY_CODE } = await import(new URL("../web/entr.js", import.meta.url));

let failures = 0;
const eq = (name, got, want) => {
  if (got !== want) {
    failures++;
    console.log(`FAIL ${name}\n  got  ${got}\n  want ${want}`);
  }
};
const ascii = (s) => Array.from(s, (c) => c.charCodeAt(0));
const cat = (...parts) => Uint8Array.from(parts.flatMap((p) => (typeof p === "number" ? [p] : Array.from(p))));

const SEALED = 120;
const OK = 101;

/** A fake lock behind the Link interface. `handle(op, plain)` returns [replyOp, replyPlain, sealedReply]. */
class FakeLock {
  constructor(handle) {
    this.handle = handle;
    this.sent = [];
    this.ivTail = crypto.getRandomValues(new Uint8Array(16));
  }
  async keyPair() {
    this.pair ??= await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    return this.pair;
  }
  async send(op, body) {
    this.sent.push({ op, body, plain: op === SEALED && this.cipher ? await this.cipher.open(body) : null });
  }
  async request(op, body) {
    await this.send(op, body);
    const last = this.sent.at(-1);
    if (op === 10) {
      // Key exchange: answer with our public key, a signing key and the IV.
      const pair = await this.keyPair();
      const ours = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)).slice(1);
      const key = await t.deriveSessionKey(pair.privateKey, body);
      this.cipher = await t.Cipher.create(key, this.ivTail);
      return [SEALED - 110, cat(ours, new Uint8Array(64), this.ivTail)];
    }
    if (op !== SEALED) return this.handle(op, body);
    const plain = last.plain;
    const [replyOp, replyPlain] = this.handle(plain[0], plain.subarray(1));
    return [replyOp, replyOp === SEALED ? await this.cipher.seal(replyPlain) : replyPlain];
  }
  next() {
    return Promise.resolve(this.queue?.shift() ?? new Error("nothing queued"));
  }
}

function session(handle) {
  const s = new EntrSession({ gatt: {} });
  const lock = new FakeLock(handle);
  s.link = lock;
  return { s, lock };
}

const commandsSent = (lock) => lock.sent.filter((m) => m.plain).map((m) => m.plain[0]);

// --- setupLock: SET_OWNER 12 → reply 13 → ack 40 ---
{
  const ekey = crypto.getRandomValues(new Uint8Array(32));
  let fields;
  const { s, lock } = session((op, body) => {
    if (op === 11) return [SEALED, cat(OK, 11)];
    if (op === 12) {
      fields = body;
      return [SEALED, cat(13, ekey, 7, 0x01, 80)];
    }
    throw new Error(`unexpected ${op}`);
  });
  const key = await s.setupLock({ masterPassword: "Ab3xyz", ownerName: "Owner", lockName: "Front door", brand: BRAND["Mul-T-Lock"] });
  const appId = fromHex(key.app_id);
  const want = cat(ascii("000000"), ascii("Ab3xyz"), appId, ascii("Owner".padEnd(16)), 0, t.encodeLockName("Front door"), 1);
  eq("setOwner fields", toHex(fields), toHex(want));
  eq("setOwner key", `${key.ble_ekey}/${key.kdf_id}/${key.role}/${key.user_id}`, `${toHex(ekey)}/7/${ROLE.owner}/${toHex(ascii("Owner".padEnd(16)))}`);
  eq("setOwner commands", commandsSent(lock).join(","), "11,12,40");
  eq("setOwner hello carries app id", toHex(lock.sent.find((m) => m.plain?.[0] === 11).plain.subarray(1)), key.app_id);
  eq("setOwner session key stored", key.aes_key.length, 32);
}

// --- recoverOwner: RECOVER_OWNER 38 → reply 39 ---
{
  const ekey = crypto.getRandomValues(new Uint8Array(32));
  const user = ascii("owner".padEnd(16));
  let fields;
  const { s, lock } = session((op, body) => {
    if (op === 11) return [SEALED, cat(OK, 11)];
    if (op === 38) {
      fields = body;
      return [SEALED, cat(39, ekey, 9, user)];
    }
    throw new Error(`unexpected ${op}`);
  });
  const key = await s.recoverOwner("Zz9abc");
  eq("recover fields", toHex(fields), toHex(cat(ascii("Zz9abc"), fromHex(key.app_id))));
  eq("recover key", `${key.ble_ekey}/${key.kdf_id}/${key.user_id}/${key.role}`, `${toHex(ekey)}/9/${toHex(user)}/${ROLE.owner}`);
  eq("recover commands", commandsSent(lock).join(","), "11,38");
}

// Commands with a saved key: give the fake lock a session directly.
async function keyed(handle) {
  const { s, lock } = session(handle);
  const raw = crypto.getRandomValues(new Uint8Array(16));
  s.cipher = await t.Cipher.create(raw, lock.ivTail);
  lock.cipher = await t.Cipher.create(raw, lock.ivTail);
  return { s, lock };
}
const savedKey = { app_id: "11".repeat(16), user_id: toHex(ascii("laptop".padEnd(16))), ble_ekey: "22".repeat(32), aes_key: "33".repeat(16), kdf_id: 1, role: 1 };

// --- calibrate / magnet / factory reset: app_id ‖ admin ‖ extra, confirmed by [101, op] ---
for (const [name, call, extra] of [
  ["calibrate", (s) => s.calibrate("Ab3xyz", savedKey, { door: DOOR.right, lockType: LOCK_TYPE.lift }), [3, 2]],
  ["magnet", (s) => s.calibrateMagnet("Ab3xyz", savedKey), [0]],
  ["factory reset", (s) => s.factoryReset("Ab3xyz", savedKey), []],
]) {
  let fields;
  const { s } = await keyed((cmd, body) => {
    fields = body;
    return [SEALED, cat(OK, cmd)];
  });
  await call(s);
  eq(`${name} fields`, toHex(fields), toHex(cat(fromHex(savedKey.app_id), ascii("Ab3xyz"), ...extra)));
  const { s: s2 } = await keyed(() => [SEALED, cat(OK, 99)]);
  let refused = false;
  await call(s2).catch(() => (refused = true));
  eq(`${name} rejects a wrong confirmation`, refused, true);
}

// --- accessory key: fixed code, no expiry ---
{
  let fields;
  const { s } = await keyed((cmd, body) => {
    fields = body;
    return [SEALED, cat(OK, cmd)];
  });
  await s.createUser("Ab3xyz", savedKey, { name: "Remote", role: ROLE.remote });
  eq("accessory fields", toHex(fields), toHex(cat(ascii("Ab3xyz"), ascii("Remote".padEnd(16)), ascii(ACCESSORY_CODE), 0, ROLE.remote, fromHex(savedKey.app_id))));
}

// --- user list streamed over two messages ---
{
  const entry = (name, role, state) => cat(ascii(name.padEnd(16)), role, state);
  const { s, lock } = await keyed(() => [SEALED, cat(27, 3, 2, entry("owner", 2, 1), entry("laptop", 1, 1))]);
  lock.queue = [[SEALED, await lock.cipher.seal(cat(27, 1, 1, entry("Mom", 0, 0)))]];
  const users = await s.listUsers("Ab3xyz", savedKey);
  eq("user list", JSON.stringify(users), JSON.stringify([{ name: "owner", role: 2, state: 1 }, { name: "laptop", role: 1, state: 1 }, { name: "Mom", role: 0, state: 0 }]));
}

// --- settings write ---
{
  let fields;
  const { s } = await keyed((cmd, body) => {
    fields = body;
    return [SEALED, cat(OK, cmd)];
  });
  await s.writeSettings("Ab3xyz", savedKey, { volume: "muted", autoLock: false, lockName: "Front door" });
  eq("settings fields", toHex(fields), toHex(cat(fromHex(savedKey.app_id), ascii("Ab3xyz"), ascii("Ab3xyz"), 0x02 | 5, 0xff, 0xff, 0xff, 0xff, t.encodeLockName("Front door"), 0)));
}

// --- errors reported inside the encrypted channel ---
{
  const { s } = await keyed(() => [SEALED, cat(102, 1, 7, 0)]);
  let code = null;
  await s.listUsers("Ab3xyz", savedKey).catch((e) => (code = e.code));
  eq("encrypted error frame", code, 7);
  const { s: s2 } = await keyed((cmd) => [SEALED, cat(OK, cmd)]);
  await s2.setAdminCode(savedKey, "Ab3xyz");
  const { s: s3 } = await keyed(() => [SEALED, cat(99)]);
  let refused = false;
  await s3.setAdminCode(savedKey, "Ab3xyz").catch(() => (refused = true));
  eq("admin password needs confirmation", refused, true);
}

console.log(failures ? `${failures} FAILED` : "SESSION OK");
process.exitCode = failures ? 1 : 0;
