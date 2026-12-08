# WalkingPad Web

Control a KingSmith WalkingPad treadmill from your browser. No app, no account, no server: the page talks to the
treadmill directly over Bluetooth using [Web Bluetooth](https://developer.mozilla.org/docs/Web/API/Web_Bluetooth_API).
It's a static site, so it can be hosted on GitHub Pages and opened from any supported browser.

**[Open the app](https://fexiven.github.io/walkingpad-web/)** · [Try the demo](https://fexiven.github.io/walkingpad-web/?demo) (simulated pad, no hardware needed)

<p>
  <img src="docs/screenshot-light.png" width="300" alt="Walking at 3.5 km/h with session stats">
  <img src="docs/screenshot-dark.png" width="300" alt="The same screen in dark mode">
</p>

## Features

- Start, pause, resume and stop the belt; set the speed with +/−, a slider or presets
- Live speed, time, distance, steps (and calories on pads that report them)
- **Session totals that survive pauses.** Step off, pause, or let the pad reset its own counter, and the session keeps adding up
- Manual / auto / standby mode on WiLink pads
- km/h or mph, configurable speed step, max speed and presets
- Keeps the screen awake while you walk
- Keyboard shortcuts: <kbd>Space</kbd> start/pause, <kbd>↑</kbd>/<kbd>↓</kbd> speed, <kbd>Esc</kbd> stop
- Bluetooth log you can copy into an issue when a model misbehaves
- Works on phones; can be installed as an app from the browser menu

## Supported treadmills

| Protocol | Bluetooth service | Typical models | Status |
|---|---|---|---|
| **WiLink** (KingSmith legacy) | `0xFE00` (`FE01` notify, `FE02` write) | WalkingPad A1, A1 Pro, C1, R1, R1 Pro and other pads with a WiLink WLT8266 Bluetooth module, usually named `WalkingPad` | Implemented from ph4-walkingpad |
| **FTMS** (Bluetooth Fitness Machine) | `0x1826` | Newer KingSmith pads named `KS-HD-*`, `KS-MC21-*`, `KS-SMC21C-*`, `ZP-ZEALR1-*`, `KS-AP-*` (R3) | Experimental |

The protocol is detected automatically after connecting. If your pad doesn't appear in the device list, tick
**List all Bluetooth devices**. If it connects but misbehaves, open **Bluetooth log**, copy it and open an issue.

## Browser support

Web Bluetooth only exists in Chromium-based browsers, and only on `https://` pages or `localhost`.

| Platform | Works with |
|---|---|
| Windows, macOS, ChromeOS | Chrome, Edge, Opera |
| Android | Chrome, Edge, Opera, Samsung Internet |
| Linux | Chrome / Chromium **with a flag**: enable `chrome://flags/#enable-web-bluetooth` and restart. If the pad still isn't found, also enable `chrome://flags/#enable-experimental-web-platform-features`. BlueZ must be running. |
| iPhone / iPad | [Bluefy](https://apps.apple.com/app/bluefy-web-ble-browser/id1492822055) (Safari and Chrome on iOS don't support Web Bluetooth) |
| Firefox, Safari | Not supported |

The pad accepts only one Bluetooth connection at a time, so close the KS Fit app (or switch off Bluetooth on your
phone) before connecting.

## Safety

This is an unofficial project, not affiliated with KingSmith. Use it at your own risk. If the browser tab closes or
the connection drops, the belt keeps doing whatever it was doing. Always keep the remote or the pad's own stop
control within reach.

## Hosting your own copy

It's plain HTML, CSS and JavaScript modules with no build step.

1. Fork or copy this repository.
2. In **Settings → Pages**, set the source to **Deploy from a branch**, branch `main`, folder `/ (root)`.
3. Open `https://<your-user>.github.io/<repo>/`.

Any static host with HTTPS works the same way.

## Development

```sh
python3 -m http.server 8000      # then open http://localhost:8000/?demo
node --test tests/*.test.mjs     # protocol and simulator tests
```

`?demo` opens a simulated WiLink pad and `?demo=ftms` a simulated FTMS pad. Both speak the real byte-level
protocol, so the same drivers run against them as against hardware.

| File | What it does |
|---|---|
| `js/wilink.js` | WiLink driver: frame building, status parsing, 700 ms command spacing, polling |
| `js/ftms.js` | FTMS driver: treadmill data parsing, control point, KingSmith quirks |
| `js/connection.js` | Device chooser, protocol detection, connection retries |
| `js/sim.js` | Simulated pads for the demo and tests |
| `js/app.js` | User interface |

### WiLink protocol in brief

Commands are written to `FE02` as `F7 <cmd> <args…> <checksum> FD`, where the checksum is the sum of the bytes
between `F7` and the checksum, modulo 256. The pad answers on `FE01` notifications.

| Command | Bytes |
|---|---|
| Ask for status | `F7 A2 00 00 A2 FD` |
| Set speed (km/h × 10) | `F7 A2 01 <speed> <sum> FD` (speed 0 stops the belt) |
| Set mode (0 auto, 1 manual, 2 standby) | `F7 A2 02 <mode> <sum> FD` |
| Start belt | `F7 A2 04 01 A7 FD` |

Status (`F8 A2 …`): byte 2 belt state (0 idle, 1 running, 5 standby, 9 starting), byte 3 speed × 10, byte 4 mode,
bytes 5–7 time in s, bytes 8–10 distance in units of 10 m, bytes 11–13 steps (all big-endian). Commands sent closer
than about 0.7 s apart are dropped, so the app queues them.

On the pads checked so far, the Bluetooth chip is a WiLink WLT8266M (Telink TLSR8266) that only bridges Bluetooth to
the motor controller's serial port. The protocol above is handled by the motor controller, not the Bluetooth chip.

## Credits

- [ph4-walkingpad](https://github.com/ph4r05/ph4-walkingpad) (MIT) reverse-engineered the WiLink protocol.
- [walkingpad-controller](https://github.com/mcdax/walkingpad-controller) (MIT) documented the FTMS behaviour of
  KingSmith firmware: subscription timing, the MC-21 pre-amble, the step-count extension and the R3 stop sequence.

## License

[MIT](LICENSE)
