<h1 align="center">DevsArun Outreach</h1>

<p align="center"><b>An AI caller that finds clients for you.</b><br>
Upload a CSV of businesses. The AI calls each number from your own Android phone in polite Hindi,
explains your services, sends your website on WhatsApp, and records the result of every call.</p>

---

## What it does

1. You export businesses from Google Maps (or any list) as a CSV: name, phone, address, website and any other columns.
2. You upload it on the **Outreach** page of the dashboard, with a city (for example Patna) and optional pitch focus.
3. The server places calls one at a time through your Android phone (your SIM, your number), inside calling hours you set.
4. The AI speaks Hindi (or English if the person does), adapts to what the CSV says about each business
   (website or not, type of business, city, any extra column), and aims for a clear next step on every call.
5. If the person agrees, it sends your website and details on WhatsApp from your linked number.
6. Every call ends with a saved result: interested, call back later (with the time they gave), not interested,
   wrong number or do-not-call, plus notes, the person's name, the service they liked, and the full transcript.
7. You see everything on the dashboard and download the results as CSV.

The AI introduces itself as your AI assistant, never quotes prices, never invents clients or results,
and stops at once if someone asks not to be called. Its knowledge of your services comes from your
website (read by the server) and the notes you write on the Outreach page.

## Parts

| Part | What it does |
|---|---|
| **Dashboard** (`/console`) | **Outreach** (campaigns, CSV upload, results, do-not-call list, your website text), WhatsApp inbox, Phones, AI providers, Live calls, Settings. |
| **Outreach engine** (`server/src/outreach/`) | CSV import with automatic column detection, campaign dialer (one call at a time, calling hours, retries, time limit), website reader, result tracking. |
| **AI calls** | Gemini Live for natural voice; a speech pipeline (STT, chat model, TTS) as backup. |
| **AI providers** | Gemini, Groq, Cloudflare, OpenRouter, Cerebras, Mistral, Sarvam, or **any OpenAI-compatible API by Base URL + API key**. Automatic failover and a **Test** button. |
| **WhatsApp** | Your number linked by QR. Sends the website link after calls and replies to people who write back. |
| **Phone app** (`android/`) | Runs on the Android phone with the SIM: dials, answers and carries the call audio. |

## Run it

**Bot-Hosting.net** (recommended here): follow [BOT_HOSTING.md](BOT_HOSTING.md).

**Any machine with Node.js 22.13 or newer**

```bash
npm install
cp .env.example .env     # optional: GEMINI_API_KEY, PUBLIC_URL
node index.js            # opens on SERVER_PORT or 8787, console at /console
```

**Docker**: see `deploy/docker/` (Caddy gives HTTPS).

## Phone app

Every push builds the APK. Download `DevsArun-Outreach.apk` from **Releases → Latest Android app**, install it
on the phone with the SIM (Android 12+), and scan the QR on the dashboard's **Phones** page.
Poco/Xiaomi settings are in [BOT_HOSTING.md](BOT_HOSTING.md#6-android-app-poco-phone). Details: [android/README.md](android/README.md).

## Repository

| Folder | Contents |
|---|---|
| [`server/`](server/) | Node.js + TypeScript server: REST API, WebSockets, outreach engine, WhatsApp (Baileys), AI routing, dashboard, SQLite |
| [`android/`](android/) | Phone app (Kotlin, Jetpack Compose) |
| [`deploy/`](deploy/) | Docker Compose + Caddy |
| [`docs-site/`](docs-site/) | API documentation site (Astro Starlight) |
| [`simulator/`](simulator/) | Mock phone and example agents for development |

## Responsible use

You are responsible for the calls and messages you send. Follow local law on automated and promotional
calls (in India: TRAI telemarketing rules and the DND list), say that the caller is an AI when asked,
and respect WhatsApp's terms. The WhatsApp link is an unofficial linked-device client; do not send
bulk or unsolicited messages.

## License

MIT. Built on the open-source OpenLine / VaaniFlow project; see [LICENSE](LICENSE).
