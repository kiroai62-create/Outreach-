---
title: Set up the phone
description: Install the VaaniFlow app, pair it, enable call audio and keep it online.
---

The phone is the line. It needs Android 12 or newer, a SIM that can make calls, and the VaaniFlow
app. The phone's own dialer stays the default phone app: it rings and shows calls as usual, and
VaaniFlow handles the calls the AI takes in the background.

## Setup steps in the app

1. **Connect to your gateway.** Scan the QR code from the console's **Connection** page. The app
   exchanges the one-time code for its own credentials and connects to
   `wss://<public address>/v1/device-channel`.
2. **Call audio.** A one-time pairing with Android's Wireless debugging. The app uses it to start
   a small helper with the permissions needed to capture and play call audio, so no root or PC is
   needed. Tap **Set up**, turn on **Wireless debugging**, tap **Pair device with pairing code**,
   and type the 6-digit code into the app's notification. After pairing the app also grants
   itself the rest it needs (seeing calls next to the dialer, the floating **Give to AI** button,
   contacts and call history), so there are no more prompts.
3. **Stay online in the background.** Allow the app to ignore battery optimisation. On Vivo,
   also set **Battery → Background power consumption → Allow** for VaaniFlow.

## Wi-Fi and mobile data

Android only runs Wireless debugging while the phone is **connected to a Wi-Fi network**. The
call-audio helper is started through it, so:

- The first start needs Wi-Fi (any network, including another phone's hotspot). The app shows a
  **Connect to a Wi-Fi network** prompt when it needs it.
- On that first start the app also switches Android's debugging to a mode that works on any
  network. After that, calls and call audio work on mobile data until the phone restarts.
- After a reboot without Wi-Fi the app tries to start it anyway for up to two minutes (it keeps
  switching Wireless debugging on while a local-only hotspot gives it a network). This works on
  many phones but not all. If it fails, calls ring normally, the app shows **VaaniFlow AI is
  paused**, and the helper starts by itself as soon as the phone joins any Wi-Fi.

The connection to the server itself works on any network, and the app reconnects by itself
when the phone switches between Wi-Fi and mobile data.

## Give to AI and missed-call callback

- While a call rings or you are talking, a floating **Give to AI** button sits over the phone's
  call screen (also in the call notification). Tap it and the AI takes the call.
- If a call the AI was allowed to answer ends before anyone picked up, the AI calls the number
  back from the same SIM about 15 seconds later. Not for saved contacts, declined calls or hidden
  numbers, at most once an hour per number. Switch it off in the AI tab under **Missed calls**.

## Silent by design

During calls the phone puts the call in "audio processing" mode: the caller hears your agent,
your agent hears the caller, and nothing plays through the phone's speaker or earpiece.

## Health

The console's **Connection** page shows, for each phone: online state, response time, network,
signal and carrier, battery, and whether call audio is ready. The same data is in
`GET /v1/devices` under `health` and `latencyMs`.

## Vendor notes

Call audio depends on Android behaviour that differs between manufacturers. It's tested on a
Vivo V40 with Android 16. Other phones may need tweaks; check
[Troubleshooting](../../self-hosting/troubleshooting/).
