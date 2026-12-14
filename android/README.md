# VaaniFlow Android app

The VaaniFlow AI receptionist for the business SIM. The phone's own dialer stays the default phone
app: it rings and shows calls as always. VaaniFlow sees the same calls in the background, lets the
AI answer the ones it may, and streams them silently to the VaaniFlow server.

Client setup: install the APK, allow the permissions, scan the QR from the dashboard, and pair
Wireless debugging once on Wi-Fi. Nothing else changes on the phone.

## Screens

- **Favourites**: starred contacts and people you call often.
- **Recents**: call history grouped by day, missed calls in red, SIM label on dual-SIM phones, tap to expand (message, add contact).
- **Contacts**: A-Z list, create contact, open in the contacts app.
- **Keypad**: bottom sheet with T9 contact suggestions, long-press 0 for `+`.
- **VaaniFlow AI** (opens first): AI on/off, when the AI answers (ring first / instantly / off), ring seconds, AI calls back missed calls, saved contacts ring normally, SIM the AI handles, business hours, setup checklist (QR pairing, call audio, battery) and advanced settings.
- **Give to AI**: a floating button over the phone's own call screen while a call rings or the owner is talking. The same button is in the call notification (also on the lock screen), next to **Take over** and **Hang up** while the AI talks.
- **Notifications**: the call controls above, a status notification with **Turn AI off/on**, and problem alerts (below). The phone's dialer keeps posting missed calls.
- **Problem alerts** (`health/`): every minute, on app open and after each call-audio start the app checks everything the AI needs: Android 12+, notifications on, QR connected, server reachable (2 min grace), licence active, phone/contacts/call-log permissions, call-audio setup, helper running (2.5 min grace; "join Wi-Fi once" or "stopped" with the reason), call access (`MANAGE_ONGOING_CALLS`), "Display over other apps" and battery exemption. Each problem gets its own notification with numbered fix steps and a fix button. It stays until the problem is gone; swiped away, it comes back (quietly). Tapping it opens the app straight at the fix (QR scanner, Wi-Fi panel, setup guide, permission prompt, battery or overlay screen, restart/repair). The AI tab lists the same problems under **Needs attention**, other tabs show a banner. The app also fixes some by itself: it restarts call audio (on Wi-Fi or mobile data, with a full no-Wi-Fi start every 20 minutes) and re-grants call access when the phone is idle. With the AI switched off, no alerts are posted.

## Wi-Fi only once

The call-audio helper is started through the phone's own adbd (Wireless debugging), which Android
only runs on Wi-Fi. After the first start the app switches adbd to TCP mode on 127.0.0.1:5555 and
keeps **USB debugging on**: without it, Android stops adbd (and the helper) the moment Wi-Fi
disconnects. It also turns off the 7-day adb authorization timeout so the pairing isn't forgotten.
Result: after pairing on Wi-Fi once, call audio keeps working on mobile data until the next
reboot. After a reboot without Wi-Fi the app tries to start without it (up to 2 minutes); if the
phone refuses, it asks to join any Wi-Fi (a hotspot without internet is enough) for a moment.

Finding Wireless debugging: the port that worked last time, then mDNS, then (Oppo/Realme/OnePlus
and other phones where mDNS is unreliable, often while mobile data is on next to Wi-Fi) a scan
of 127.0.0.1's ephemeral ports with an adb handshake on each open one. On ColorOS, Developer
options → **Disable permission monitoring** must be on for the app to grant itself the settings
permission it needs to keep working without Wi-Fi; the app says so when it is missing.

## Personal calls vs AI calls

For every incoming call `ai/AiSettings.kt` decides on the phone:

| Decision | Sent as | What happens |
|---|---|---|
| Saved contact, personal SIM, or AI off | `never` | Rings normally, the AI never answers |
| Ring first | `after:<seconds>` | Rings; the server answers after the delay if nobody did |
| Instant, closed hours, or already on a call | `now` | Silent, the AI answers at once |

If the phone is offline or unlicensed, or call audio is down, calls just ring. If the AI doesn't pick
up in time, the call stays with the owner. Only calls the server answers or places (or that the
owner hands over) go into background audio processing; personal calls use the earpiece and
microphone normally.

**Missed-call callback.** When a call the AI was allowed to answer ends before anyone picked up
(the caller hung up during "ring first", or nobody answered), the server has the phone call that
number back about 15 seconds later from the same SIM, and the AI opens with "you called a moment
ago". Never for saved contacts, personal-SIM calls, declined calls, hidden numbers or while the
phone is on another call; at most once an hour per number; cancelled if the caller rings again.
Switch: AI tab → **Missed calls**. The phone sends it as `"callback": "true" | "false"`.

## Without being the default phone app

`telecom/GatewayInCallService.kt` is a non-UI `InCallService`. Telecom binds it next to the phone's
own dialer because the app holds the `MANAGE_ONGOING_CALLS` app-op (Android 12+), which the app
grants itself over adb after pairing, together with "Display over other apps" for the floating
button. Through it the app answers, places and ends calls and moves AI calls into background audio
processing, as before. Versions that made VaaniFlow the default phone app give that role back to
the phone's own dialer on the next start. Android 10 and 11 install but don't run the AI.

Number blocking stays in the phone's own dialer (Android only lets the default phone app write
the blocked list).

## Design

Looks like the Google Phone app so it feels part of the system: Material You colours from the
wallpaper (Android 12+, Google's baseline blue before that), the phone's own font, Google's search
bar, segmented lists, keypad and call screen. The only addition is the **AI** tab on the right.
Theme in `ui/Theme.kt`, shared pieces in `ui/Components.kt`. Screenshots: `docs/screenshots/`.

## Battery

The status connection is the main background cost, so it wakes the radio as little as possible:
the server pings every 45 s, the phone's own ping is only a 120 s dead-socket check, and health
reports go every 5 minutes plus on connect and network changes. The "Stay online in the
background" step asks for the battery exemption and then opens the maker's own background or
autostart screen (Vivo, iQOO, Xiaomi, Oppo/Realme, Huawei, Samsung).

## Build

```bash
./gradlew :app:assembleDebug                 # app/build/outputs/apk/debug/app-debug.apk
./gradlew :protocol:test :app:testDebugUnitTest
./gradlew :app:testDebugUnitTest -Droborazzi.test.record=true   # screenshots in app/build/outputs/roborazzi
```

Needs JDK 17 and the Android SDK (platform 36.1, build-tools 36.1.0). Installs on Android 10+; the
AI needs Android 12+.

## How AI call audio works

Ordinary apps can't capture or play call audio. The app pairs once with the phone's own Wireless
debugging (via [libadb-android](https://github.com/MuntashirAkon/libadb-android)) and starts a
small helper process with Android's `shell` permissions. The helper captures the downlink, plays
the agent's audio into the call and streams both to the server. No root, Shizuku or PC needed.

**After a restart.** Pairing is remembered. Each start also switches adbd to classic TCP mode, which
works on mobile data until the next reboot. After a reboot without Wi-Fi, `shell/OfflineWirelessDebugging.kt`
tries for up to two minutes to start Wireless debugging anyway: it writes the setting every 20 ms
while a local-only hotspot (no data) gives mDNS an interface, the approach Shizuku-Next uses for
its "start without Wi-Fi" ([rushiranpise/Shizuku-Next](https://github.com/rushiranpise/Shizuku-Next),
Apache-2.0). It is best effort and depends on the phone. If it fails, calls ring normally, the
owner sees "VaaniFlow AI is paused", and the helper starts by itself the moment the phone joins any
Wi-Fi (a hotspot works too). The owner can also tap **Start** on the AI tab to try again.

| Package | What |
|---|---|
| `ui/` | Compose screens and theme (brand: Vaani Indigo `#5B47FB`, Flow Teal `#14C8B0`) |
| `ai/` | When the AI may answer |
| `data/` | Contacts, call log and SIMs |
| `telecom/` | Non-UI `InCallService`, "Give to AI" overlay, notifications, call actions, call registry |
| `transport/` | Server connection, foreground service, health reports |
| `shell/`, `audio/` | Wireless-debugging helper and call audio bridge |
| `config/`, `license/` | QR pairing, credentials and licence |
| `protocol/` (module) | Wire format shared with the server |
