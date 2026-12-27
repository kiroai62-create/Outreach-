# Deploy on Railway

The repository deploys on Railway as it is: Railway finds the `Dockerfile`, builds it and redeploys on
every push to `main`. The app reads Railway's variables by itself (port, domain, volume).

## Steps

1. [railway.com](https://railway.com) → sign in with GitHub → **New Project** → **Deploy from GitHub repo**
   → choose this repository. The first build takes a few minutes.
2. **Attach a volume** (the only step Railway cannot take from the repository): right-click the service
   on the canvas → **Attach volume**. Any mount path works, for example `/data`. Without it the login,
   phone pairing, WhatsApp link and campaigns are lost on every deploy (the log warns about it).
3. Service → **Settings → Networking → Generate Domain**.
4. Service → **Variables**, add `GEMINI_API_KEY` (from https://aistudio.google.com/apikey). Optional:
   `SITE_URL` (default https://devsarun.io).
5. Railway redeploys after these changes. Open **Deployments → View logs**. The first start prints:

   ```
   Console login created
     Open:     https://<your-app>.up.railway.app/console
     Email:    admin@devsarun.io
     Password: <random>
   ```

   The password is shown once. Change it in the console under Account.

## Choose your own login, or get back in

Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` (at least 8 characters) in Variables. On the next start that admin
is created, or its password is set to this one. Remove `ADMIN_PASSWORD` afterwards if you like; the
account stays.

## Plan

Use **Hobby** ($5 a month, $5 of usage included, charged by card each month; nothing to renew by hand).
On the Free plan services sleep when idle and stop when the monthly $5 is used up, which breaks the
phone connection and WhatsApp.

## Moving from Bot-Hosting

A new deployment starts empty: pair the phone again (Phones → QR), scan the WhatsApp QR again and upload
the CSV again. To keep the old data, copy `data/gateway.db` from Bot-Hosting into the volume (for
example with `railway volume` / `railway ssh`) while the service is stopped.
