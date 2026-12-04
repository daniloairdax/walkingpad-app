# walkingpad-app

A single static web page that talks Bluetooth LE directly to a treadmill and a
heart-rate strap. No backend, no build step, no app store, no network access.

Live: <https://daniloairdax.github.io/walkingpad-app/> — open it in **Bluefy**
on iOS, or in Chrome/Edge on a desktop. Safari cannot do Bluetooth.

**Verified working** against a **WP901F** walking pad on 2026-11-29 from Chrome
on Windows: connect, request control, start, set speed, stop — all acknowledged
by the pad.

## The pad

Read from the device itself, not from a datasheet:

| | |
|---|---|
| Advertised name | `FS-976E8E` |
| Manufacturer | `FITSHOW` |
| Model (BLE module) | `FS-BT-C1` |
| Hardware / firmware | `1.0` / `1.3.8` |
| Services | `0x1826` FTMS, `0xfff0` vendor, `0x180a` device info, `0x1800` |
| Speed range | **1.0 – 12.0 km/h in 0.1 steps** (from `0x2AD4`) |
| Reports | distance, elapsed time, energy, heart rate, step count flag |
| Accepts | speed, inclination, resistance, power targets |

The decisive finding is that this pad implements **standard FTMS**
(Fitness Machine Service, `0x1826`). That is a published Bluetooth SIG profile,
so the driver is written from a specification and the pad acknowledges every
command. No reverse engineering was needed.

The pad also exposes a FitShow vendor channel on `0xfff0`, which emits
`02 51 00 51 03` roughly once a second. That revealed the real vendor framing to
be `02 <cmd> <data...> <xor> 03` — with **no length byte**, contrary to the
initial assumption. It is not used: everything needed is available through
FTMS, and a second control path built on reverse-engineered bytes would be a
liability rather than a feature.

## Why a web page instead of an iOS app

Publishing to the App Store needs a Mac and $99/year. Web Bluetooth lets a web
page use the phone's Bluetooth radio directly instead.

iOS Safari does **not** implement Web Bluetooth, and Chrome and Firefox on iOS
are Safari underneath, so they can't either. The escape hatch is a browser that
ships its own implementation: **Bluefy – Web BLE Browser** (free, App Store).

On Windows, Chrome and Edge support Web Bluetooth natively, so the whole app
can be developed and tested on a PC.

## Running it

On the PC, in Chrome or Edge:

```
npm run serve     # then open http://localhost:8080
npm test          # protocol unit tests
```

`localhost` is a secure origin, so Web Bluetooth works without certificates.
Reaching this server from a phone over the LAN will **not** work — that is a
plain `http://` origin, which Web Bluetooth refuses. For the phone, deploy to
GitHub Pages.

## Deploying for the phone

1. Create an empty GitHub repo (public — Pages on a private repo needs a paid
   plan, and there is nothing secret here).
2. `git remote add origin <url> && git push -u origin main`
3. Repo → Settings → Pages → Source: `main`, folder `/ (root)`.
4. Open `https://<user>.github.io/walkingpad-app/` **in Bluefy**.

## Home-screen shortcut on iPhone

Safari's "Add to Home Screen" opens the page in a mode without Bluetooth, so
use Bluefy's link scheme instead: replace `https://` with `bluefy://`.

1. Shortcuts app → **+** → Add Action → **Open URLs**
2. URL: `bluefy://daniloairdax.github.io/walkingpad-app/`
3. Rename it, then share icon → **Add to Home Screen**

One tap then opens the app directly in Bluefy (confirmed on Bluefy 3.9.3).

## Privacy

The page has no backend, no analytics, no cookies. It stores only which profile is selected, the
walk in progress and your walk history, in this browser's local storage on
your device, and a
Content Security Policy with `connect-src 'none'` makes it browser-enforced
that it cannot open a network connection at all. Bluetooth is a local radio
link; nothing about your devices or workouts leaves the phone.

## Layout

```
index.html          markup
app.css             styles
assets/bg.svg       background scene
app.js              UI wiring only; never builds a protocol frame
js/log.js           in-memory session log
js/ble.js           UUID helpers and the GATT probe
js/heartrate.js     standard Heart Rate Service client
js/hrzone.js        heart-rate zone maths and the pacing rule
js/session.js       walk totals, resume after reload, history
js/pad/index.js     chooser + confirms the pad speaks FTMS
js/pad/ftms.js      Fitness Machine Service driver
test/protocol.test.mjs
tools/serve.mjs     local static server
```

Tests marked CAPTURED use byte strings recorded from the real pad, so they are
regression tests against hardware rather than against assumptions.

## Heart-rate zone pacing

Optional, off every time the app opens, and available only while a
heart-rate band is connected. The selected profile's age and sex give a fat-burn
zone of 60-70% of estimated maximum heart rate (Tanaka for men, Gulati for
women; about 10 bpm of individual error). When switched on, it takes the
median heart rate of the last 5 seconds. Within 10 bpm of the zone it adjusts
gently (up 0.2 or down 0.3 km/h, at most every 30 s); further out it acts
sooner and more (0.5 km/h, at most every 20 s). Any manual speed change
restarts that wait. Automatic speed-up never exceeds 7.5 km/h (or the pad's
own maximum). It never starts or stops the belt, does nothing when the
heart-rate signal is missing or implausible, and switches itself off if the
band disconnects. Stop the belt before stepping off: with the band still on,
falling heart rate would slowly speed the belt up. The decision rule lives in
`js/hrzone.js` and is unit-tested.

## Walks and history

A walk starts when the belt starts (from the app or the remote) and ends on
Stop, or after the belt has stood still for two minutes. Totals come from the
pad's own counters, measured from where they stood when the walk began, and
survive the pad resetting its counters mid-walk. The walk in progress is saved
every five seconds and whenever the page hides, so if iOS reloads the page it
can be continued: a banner offers to resume (tap the treadmill icon) or end
it. A saved walk older than six hours is filed to history instead.

History keeps, per walk, the date, duration, distance, calories, average and
maximum heart rate, and time in the fat-burn zone, with this week's totals
(Monday to Sunday) on top. Walks under a minute are not saved. History lives
only in this browser on this device; deleting the browser's data deletes it.

## Safety

The app confirms before starting the belt and keeps Stop enabled whenever
connected. The pad's physical remote and power switch remain the real
emergency stop.

## Open items

- [ ] **Mute the pad's beeper — no software route exists.** Researched and
      verified. The beep comes from the pad's console MCU, not the BLE module
      (FS-BT-C1 is a UART-to-BLE bridge with no buzzer), and it fires on
      physical key presses that involve no Bluetooth at all. FTMS has no sound
      opcode, and the official FitShow vendor protocol defines exactly four
      commands — `0x50` SYS_INFO, `0x51` SYS_STATUS, `0x52` SYS_DATA, `0x53`
      SYS_CONTROL — none sound-related. The FitShow app's sound settings are
      phone-side text-to-speech only.

      That research also confirmed the framing read off the wire here:
      `02 <cmd> <data...> <xor> 03`, no length byte, and the observed
      `02 51 00 51 03` is SYS_STATUS / STATUS_NORMAL, a 1 Hz idle heartbeat.

      `FITSHOW_SYS_KEY = 0x54` appears in one community header but is never
      referenced and its meaning is unknown. **Do not write it.** `fff2` is
      write-without-response into a motor-controller parser with no length
      field and no acknowledgement, so a wrong byte is accepted silently and
      interpreted as something. If it is ever worth settling, do it
      notify-only: subscribe to `fff1`, write nothing, press physical keys.

      **The remote has no mute key either** (checked on the unit, 2026-11-29),
      so this pad has no mute function at all. The only remaining reduction
      is external damping: press silicone earplug putty or Blu-Tack flat over
      the buzzer's dedicated sound hole, optionally with a felt pad on top.
      Never cover a vent grille: on at least one sibling pad the beep exits
      through the motor cooling vents. Opening the casing to remove the
      piezo voids the warranty and has documented failures, including a dead
      console.
- [x] ~~**Reduce beeps from the app side**~~ — done. Speed writes are debounced
      (600 ms) so a burst of taps sends one write, deduped against the last
      target sent, and quantised to the pad's 0.1 km/h grid. The connection is
      held open for the session with no auto-reconnect loop, since connecting
      beeps. This cannot touch start, stop or physical-button beeps.
- [x] ~~**Xiaomi Mi Smart Band 4C**~~ — ruled out, verified 2026-11-29. Probed
      twice, idle and with a workout active on the band: it exposes only
      `0x1800` and `0x1801`, the mandatory GAP/GATT services. `0x180D` was
      explicitly probed and is absent, as are `0x180F` battery and the Huami
      `fee0`/`fee1` services. The 4C is a Redmi rebrand outside the Huami
      lineage, so the community key-extraction work for Mi Band 2-6 does not
      apply. It is built to talk to Mi Fitness and nothing else. Mi Fitness
      "sync" transfers stored history, not live data, and Apple Health is not
      readable from a web page, so there is no route to live heart rate.
- [ ] **Heart-rate source.** Use any standard BLE strap (approx EUR 20-30,
      e.g. Coospo or Magene): `js/heartrate.js` already implements `0x180D`
      and needs no changes. Alternatively pair a strap to the pad itself — the
      pad carries a heart-rate field in its FTMS telemetry (currently `0`),
      which the app already reads and displays.
- [ ] **Step count.** The pad sets the step-count feature bit, but FTMS
      Treadmill Data has no step field, so the walk screen shows calories
      (which the pad does send) alongside distance and time. Steps may be on
      the vendor channel.
- [x] ~~Deploy to GitHub Pages and confirm the same flow works in Bluefy on iOS.~~
