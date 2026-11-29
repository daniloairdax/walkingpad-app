# walkingpad-app

A single static web page that talks Bluetooth LE directly to a treadmill and a
heart-rate strap. No backend, no build step, no app store.

Target hardware: **WP901F** treadmill (advertises as `FS-976E8E`, FitShow
platform) and a Xiaomi wrist strap.

## Why a web page instead of an iOS app

Publishing to the App Store needs a Mac and $99/year. The workaround is that
Web Bluetooth lets a web page use the phone's Bluetooth radio directly.

iOS Safari does **not** implement Web Bluetooth and Apple has declined to.
Chrome and Firefox on iOS are Safari underneath, so they can't either. The
escape hatch is a third-party browser that ships its own implementation:

- **Bluefy – Web BLE Browser** — free, App Store. This is the one to use.
- WebBLE — paid, same idea.

On Windows, Chrome and Edge support Web Bluetooth natively, so the whole app
can be developed and tested on the PC first.

## Status

| Part | State |
|---|---|
| GATT explorer | Works. Use this first. |
| Heart Rate Service (0x180D) client | Written to the published spec, unit-tested, untested on hardware. |
| FTMS treadmill driver (0x1826) | Written to the published spec, unit-tested, untested on hardware. |
| FitShow driver (fff0) | Transport likely right, **command numbers are guesses**. Listen-first. |
| KingSmith driver (fe00) | Community protocol. Not what a FitShow pad speaks; kept as a fallback. |

Nothing here has been verified against a real device yet. The unit tests check
that the encoders and decoders are self-consistent and match the Bluetooth SIG
specs — they cannot prove the pad accepts any of it.

## Running it

On the PC, in Chrome or Edge:

```
npm run serve
```

Then open <http://localhost:8080>. `localhost` counts as a secure origin, so
Web Bluetooth works without certificates. Reaching this server from the phone
over the LAN will **not** work — that is a plain `http://` origin and Web
Bluetooth refuses it. For the phone, deploy to GitHub Pages (below).

```
npm test
```

runs the protocol unit tests.

## Deploying for the phone

Web Bluetooth requires HTTPS. GitHub Pages is free and serves HTTPS:

1. `git init && git add . && git commit -m "initial"`
2. Create an empty GitHub repo and push to it.
3. Repo → Settings → Pages → Source: `main`, folder `/ (root)`.
4. Open the resulting `https://<user>.github.io/walkingpad-app/` **in Bluefy**.

The repo can be private; Pages on a private repo needs a paid plan, so use a
public repo or accept that cost. There is nothing secret in this code.

## Finding out what the pad actually speaks

This is the next step, and it needs the real hardware.

1. Make sure the FitShow app is **fully closed** — two apps cannot hold the
   same BLE peripheral at once.
2. Open the page in Bluefy → **Explore** tab → *Pick device & probe*.
3. Choose `FS-976E8E`.
4. While the 20-second listen window runs, press buttons on the pad or its
   remote so it emits status frames.
5. Go to the **Log** tab → *Copy all*, and send that text back.

That log gives the real service and characteristic list plus live frames,
which is what turns the FitShow guesses into a working driver.

## Layout

```
index.html          markup
app.css             styles
app.js              UI wiring only; no protocol logic
js/log.js           in-memory session log
js/ble.js           UUID helpers and the GATT probe
js/heartrate.js     standard Heart Rate Service client
js/pad/index.js     opens the chooser, detects which protocol the pad speaks
js/pad/ftms.js      standard Fitness Machine Service driver
js/pad/fitshow.js   FitShow vendor driver (fff0)
js/pad/kingsmith.js KingSmith vendor driver (fe00)
test/protocol.test.mjs
tools/serve.mjs     local static server
```

`app.js` never builds a frame; the drivers never touch the DOM.

## Safety

The app asks for confirmation before starting the belt and keeps Stop enabled
whenever connected. The pad's physical remote and power switch remain the real
emergency stop. When first testing unverified commands, stand off the belt.

## The Xiaomi strap

Mi Band 2 and later keep heart rate behind Xiaomi's own authenticated service
(`fee0`/`fee1`), which is why third-party apps can't see it. The workaround is
the band's heart-rate broadcast mode in Zepp Life / Mi Fit, which exposes the
standard `0x180D` service that this app reads. If the band has no such setting,
the Explore tab will show what it does expose.
