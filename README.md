# PhoneView — Wireless Smart Monitor

Phone (Samsung Galaxy A36) = controller + screen source. Projector (Android 9, 2GB RAM) = display only, using its **existing browser**. No app install on projector.

## Parts
- `android-app/` — native Android app (MediaProjection + WebRTC). Built APK: `PhoneView.apk`. Manual build: `python3 android-app/build.py` (JDK17 + Android build-tools in `~/workspace/tools`), or open in Android Studio (Gradle files included).
- `projector-receiver/` — static web receiver (deploy to Cloudflare Pages / GitHub Pages).
- `cloudflare-worker/` — signaling (WebSocket rooms by pairing code, Durable Object).
- `shared/protocol.md` — exact message protocol.
- `docs/` — deployment, installation, compatibility, testing reports.

## Quick start
1. Deploy worker: `cd cloudflare-worker && npx wrangler deploy` → note `wss://…workers.dev`.
2. Put that address in `projector-receiver/config.js`, deploy receiver to Cloudflare Pages.
3. Install `PhoneView.apk` on Galaxy A36.
4. Projector browser: open receiver URL → shows pairing code + QR.
5. Phone app: enter server address + code → Connect → Start mirroring (allow screen capture).

## Honest limits
- Android app source is Java (not Kotlin) for reliable manual build here; Gradle/Kotlin plugin config included for Android Studio.
- Touchpad/keyboard control the PhoneView receiver page only; inside YouTube/Facebook the browser may block remote control — use mirroring there.
- QR scan in app: manual code entry (no ML Kit bundled).
- STUN included; TURN configurable, not bundled (needs a TURN provider account).
- Not yet tested on the real A36 + projector hardware.

## Phone controller (no APK needed for control)
Open the same receiver link on the phone: tap **Control from phone**, or scan
the projector QR (it opens `?mode=phone&room=CODE` and auto-connects), or type
the 6-character code. Touchpad, keyboard, URL/YouTube, presentation, media,
volume and file sending work in the phone browser. Screen mirroring uses
`getDisplayMedia` where available (desktop Chrome); Android Chrome does not
offer it, so full phone-screen mirroring still needs the APK.
