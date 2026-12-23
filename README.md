<p align="center">
  <img src="web/icon.svg" width="96" alt="ENTR Lock">
</p>

<h1 align="center">ENTR Lock</h1>

<p align="center">
  <b>Your ENTR smart lock, right in the browser.</b><br>
  Unlock, lock, check status, manage users and set up Mul-T-Lock · Yale · TESA · Vachette ENTR locks
  over Web Bluetooth. No official app, no cloud, no hub, no install.<br>
  An open-source <b>ENTR app alternative</b> for Mul-T-Lock ENTR on Android, iPhone and computers.
</p>

<p align="center">
  <a href="https://alexeym2012.github.io/entr-lock-web/"><b>Open the app</b></a> ·
  <a href="https://alexeym2012.github.io/entr-lock-web/?demo">Try the demo</a> ·
  <a href="https://alexeym2012.github.io/entr-lock-web/help.html">Help</a> · <a href="https://alexeym2012.github.io/entr-lock-web/help-ru.html">Справка на русском</a> · <a href="https://alexeym2012.github.io/entr-lock-web/help-he.html">עזרה בעברית</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="#entr-lock-vs-the-official-app">vs. the official app</a>
</p>

<p align="center">
  <a href="https://github.com/alexeym2012/entr-lock-web/actions/workflows/pages.yml"><img src="https://github.com/alexeym2012/entr-lock-web/actions/workflows/pages.yml/badge.svg" alt="Deploy"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/Web%20Bluetooth-BLE-0082FC.svg" alt="Web Bluetooth">
  <img src="https://img.shields.io/badge/dependencies-none-brightgreen.svg" alt="No dependencies">
  <img src="https://img.shields.io/badge/backend-none-brightgreen.svg" alt="No backend">
</p>

<p align="center">
  <img src="docs/screenshot.png" width="360" alt="ENTR Lock: lock status, unlock and lock buttons, your locks with signal strength">
</p>

## Why

The ENTR lock is great hardware with a frustrating app: the official iPhone app hasn't been updated
in years, is rated 1.7★ on the App Store, and often fails to find the lock. ENTR has no Wi-Fi bridge
and no smart-home integration.

**ENTR Lock** is a web page that talks to the lock directly over Bluetooth Low Energy, using the
lock's own protocol. Open it, tap **Unlock**, done. Everything runs in your browser.

## Features

- 🔓 **Unlock and lock** with one tap, with live status: locked or unlocked, door open or closed,
  battery %, charging, auto-lock
- 🔑 **Join with an activation code** from the ENTR app (the app stays the owner), **set up a new lock**,
  or **recover owner access** with the master password
- 👥 **Manage users**: list keys, invite people with activation codes, disable, enable or remove them,
  add **remote controls** and other accessories, set your admin password
- ⚙️ **Settings and maintenance**: sound, auto-lock, lock name, master password, **lock and door-magnet
  calibration**, factory reset
- 📡 **Your own locks in one list**: live signal strength, the closest lock first and one-tap connect
  (in Bluefy, or with Chrome's advanced Bluetooth, see below)
- 🔎 **Know which lock you picked**: serial number, type, protocol version, whether your key fits and its
  full state, before any command; it never sends a command to a lock your key doesn't belong to
- 🗂️ **Remembers your locks** with their names, serial numbers and last state
- 🔒 **Private by design**: no account, no cloud, no server. Keys never leave your browser
- 📱 **Installable**: add it to your home screen like an app
- ✈️ **Works offline**: after the first visit the page opens without internet, in browsers with service workers
  (the bottom of the page says whether yours can)
- 🧪 **Demo mode** to try everything without a lock: [open the demo](https://alexeym2012.github.io/entr-lock-web/?demo)
- 🌍 **English, Russian and Hebrew** (right-to-left), chosen in the menu
- 🪶 **Zero dependencies**: plain HTML, CSS and JavaScript

## ENTR Lock vs. the official app

| | ENTR app | ENTR Lock |
|---|:---:|:---:|
| Unlock, lock, status | ✅ | ✅ |
| Join with an activation code | ✅ | ✅ |
| Set up a new lock, recover owner access | ✅ | ✅ |
| Users, accessories, admin password | ✅ | ✅ |
| Sound, auto-lock, lock name, master password | ✅ | ✅ |
| Calibration, factory reset | ✅ | ✅ |
| Runs on | iPhone, Android | Android, Windows, macOS, ChromeOS (Chrome or Edge), iPhone via Bluefy |
| Install from an app store | required | not needed |
| Open source | ❌ | ✅ |
| Firmware updates | ✅ | ❌ |

## Supported browsers

| Platform | Browser | Works |
|---|---|---|
| Android | Chrome, Edge, Samsung Internet | ✅ |
| macOS, Windows, ChromeOS | Chrome, Edge | ✅ |
| Linux | Chrome | ⚠️ may need `chrome://flags/#enable-experimental-web-platform-features` |
| iPhone, iPad | [Bluefy](https://apps.apple.com/app/bluefy-web-ble-browser/id1492822055) (free) | ✅ remembers your lock (no Bluetooth list after the first time) and shows its live signal |
| iPhone, iPad | Safari and other browsers | ❌ Apple doesn't support Web Bluetooth |
| Any | Firefox | ❌ no Web Bluetooth |

The page must be opened over HTTPS (as on GitHub Pages) or from `localhost`; browsers turn
Bluetooth off for plain-HTTP pages.

## Supported locks

| Lock | Firmware | Status |
|---|---|---|
| Mul-T-Lock ENTR EURO | ENTR_EURO, communication version 1.29r5 | ✅ unlock, lock, status, activation code and one-tap connect tested on a real lock (Chrome on macOS, Bluefy on iPhone) |
| Yale ENTR, TESA ENTR, Vachette ENTR, other ENTR variants | — | ❔ likely, not confirmed yet |

Lock setup, owner recovery, user management, settings, calibration and factory reset are implemented
from the protocol and checked against a simulated lock, but not yet on every firmware. Tried one?
Please [report how it went](https://github.com/alexeym2012/entr-lock-web/issues/new?template=lock-report.yml).

## Getting started

1. **Open the app**: <https://alexeym2012.github.io/entr-lock-web/> (on iPhone, in Bluefy).
2. **Get a key** in the menu **☰ → Keys**, in one of three ways:
   - **Activation code**: in the official ENTR app, the lock's owner adds a user and gets a
     6-character code. Enter it and tap **Redeem code**. The ENTR app stays the owner.
   - **Set up a new lock** that has never been set up (or was factory reset): choose its name and a
     master password, then calibrate it in **☰ → Settings**.
   - **Recover owner access** if you know the lock's master password. The device that was the owner
     (usually the ENTR app) loses owner access.
3. Tap **↻** in the status card and pick your lock in the browser's Bluetooth dialog. ENTR locks show up as
   **“E”** (or **“entr”** after the first connection). The app shows the lock's details and checks
   that your key belongs to it.
4. Tap **Unlock** or **Lock**.

You need to be within Bluetooth range of the door, just like with the official app.

## Advanced Bluetooth (optional)

Chrome has two experimental Web Bluetooth features that make the app nicer. Open each address in
Chrome, set it to **Enabled**, and relaunch:

```
chrome://flags/#enable-experimental-web-platform-features
chrome://flags/#enable-web-bluetooth-new-permissions-backend
```

With them, your locks show their live signal and the names set in the ENTR app, and
locks you've connected to once connect with one tap, without Chrome's Bluetooth dialog. The app
detects each feature by itself (the version and the features it found are listed in the page's Log);
without them it works as usual. Bluefy on iPhone remembers locks out of the box.

The list shows only your own locks, in every browser. Add another one with **Find a new lock**, through
the browser's Bluetooth dialog.

## How it works

ENTR locks speak a custom protocol over Bluetooth Low Energy: a P-256 ECDH key exchange,
AES-128-CBC encrypted commands, and framed messages with checksums. `web/entr.js` implements it in
plain JavaScript on top of the browser's Web Bluetooth and Web Crypto APIs:

| Layer | What it does |
|---|---|
| Frames | 6-byte headers, inline bodies or 18-byte numbered chunks, folded checksums |
| `Cipher` | AES-128-CBC with a per-message IV byte and a per-session IV tail |
| `Link` | GATT characteristics and an inbox of decoded messages |
| `EntrSession` | key exchange, resume with a saved key, status, lock, unlock, users, settings, setup, calibration |

`node test/session.mjs` drives every command against a simulated lock: it decrypts what the app
sends, checks each field and feeds back the lock's replies. `node test/offline.mjs` checks that the offline copy
(`web/sw.js`) has every file and that all version numbers match.

Run it locally:

```sh
python3 -m http.server 8765 --bind 127.0.0.1 --directory web
# open http://127.0.0.1:8765/ in Chrome
```

## Security and privacy

- Keys are stored **only in your browser** (`localStorage`, unencrypted). Anyone with access to that
  browser profile can open your door, so treat it like a physical key.
- Admin and master passwords are used for the current session only and never saved.
- The page has no backend and sends nothing anywhere. It's static files on GitHub Pages; read the source.
- Each key can be disabled or removed from the ENTR app or from **☰ → Users** at any time.
- Protocol limitation (applies to the official app too): the lock can't be authenticated and messages
  carry no MAC, so a nearby attacker could impersonate the lock.

## Contributing

Issues and pull requests are welcome, especially:

- reports from other ENTR models and firmware versions
- testing on more browsers and phones
- translations (strings live in `web/i18n.js`)

If this project saved you from the ENTR app, please give it a ⭐. It helps other ENTR owners find it.

## Contact

Questions or suggestions? Write to Alexey Murashkevich: <alexeym.bpsys@gmail.com>.

## License

[MIT](LICENSE)

ENTR, Mul-T-Lock, Yale, TESA, Vachette and ASSA ABLOY are trademarks of their respective owners.
This is an independent project, not affiliated with or endorsed by ASSA ABLOY or its brands.
