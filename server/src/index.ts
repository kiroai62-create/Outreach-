import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEVSARUN } from "./clinic.js";
import { createGatewayServer } from "./server.js";

// Railway: the attached volume holds the data wherever it is mounted, and the generated domain is
// the public address (phone pairing QR). Elsewhere nothing changes.
const onRailway = Boolean(process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_PROJECT_ID);
const railwayVolume = process.env.RAILWAY_VOLUME_MOUNT_PATH?.trim();
const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN?.trim();
const dataDir = railwayVolume || process.env.DATA_DIR || "data";
const apiKey = process.env.HTTP_GATEWAY_API_KEY?.trim() || savedOrNewApiKey(dataDir);

// Bot-Hosting / Pterodactyl hand the app its port in SERVER_PORT.
const port = parsePort(process.env.SERVER_PORT ?? process.env.PORT ?? "8787");
const host = process.env.HOST ?? "0.0.0.0";
const saas = process.env.SAAS_MODE === "true";
// CLIENT_NAME makes this deployment speak for another business instead of DevsArun.
const otherClient = Boolean(process.env.CLIENT_NAME) && !/devs\s*arun/i.test(process.env.CLIENT_NAME ?? "");
const gateway = createGatewayServer({
  apiKey,
  webhookSecret: process.env.WEBHOOK_SECRET,
  defaultWebhookUrl: process.env.WEBHOOK_URL,
  geminiApiKey: process.env.GEMINI_API_KEY,
  agentModel: process.env.GEMINI_LIVE_MODEL,
  agentOwnerName: process.env.AGENT_OWNER_NAME,
  dataDir,
  publicUrl: process.env.PUBLIC_URL || (railwayDomain ? `https://${railwayDomain}` : undefined),
  docsUrl: process.env.DOCS_URL,
  whatsappGatewayUrl: process.env.WHATSAPP_GATEWAY_URL,
  whatsappApiSecret: process.env.WHATSAPP_API_SECRET,
  saas,
  // This deployment speaks for DevsArun (calls and WhatsApp) unless CLINIC=none (or the SaaS is on).
  clinic: saas || otherClient || process.env.CLINIC === "none" ? undefined : { ...DEVSARUN, bookingUrl: process.env.SITE_URL?.trim() || DEVSARUN.bookingUrl },
  siteUrl: process.env.SITE_URL,
  razorpayKeyId: process.env.RAZORPAY_KEY_ID,
  razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET,
  razorpayWebhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
  multiClient: process.env.MULTI_CLIENT === "true",
  clientName: process.env.CLIENT_NAME,
  bookingUrl: process.env.BOOKING_URL,
});

const login = consoleLogin();

gateway.httpServer.listen(port, host, () => {
  const brand = gateway.config.get("brandName") ?? "DevsArun Outreach";
  console.log(`${brand} server listening on http://${host}:${port}`);
  console.log(
    gateway.agents.configured
      ? `AI assistant ready (${gateway.agents.model}); console: /console`
      : "AI assistant off until an AI key is set (GEMINI_API_KEY, or console → AI providers / Settings)",
  );
  if (onRailway && !railwayVolume) {
    console.warn("WARNING: no volume is attached. Everything (login, phone pairing, WhatsApp, campaigns) is lost on the next deploy.");
    console.warn("Railway: right-click the service → Attach volume (any mount path), then redeploy.");
  }
  if (login) printLogin(login);
});

// Docker/systemd stop: close the WhatsApp sockets and the HTTP server cleanly.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    gateway.whatsapp.stopAll();
    gateway.httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}

/**
 * The first console login without a browser setup step:
 *  - ADMIN_EMAIL + ADMIN_PASSWORD (any host): that admin is made, or gets this password.
 *  - Railway with no account yet: an admin with a random password is made and shown in the log once.
 */
function consoleLogin(): { email: string; password?: string; action: string } | undefined {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase() || "";
  const password = process.env.ADMIN_PASSWORD ?? "";
  if (email && password) {
    if (password.length < 8 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      console.error("ADMIN_EMAIL / ADMIN_PASSWORD ignored: use a valid email and a password of at least 8 characters.");
      return undefined;
    }
    const action = gateway.auth.ensureAdmin(email, password);
    return { email, action };
  }
  if (!onRailway || !gateway.auth.setupRequired) return undefined;
  const made = { email: email || "admin@devsarun.io", password: randomBytes(12).toString("base64url") };
  gateway.auth.ensureAdmin(made.email, made.password);
  return { ...made, action: "created" };
}

function printLogin(login: { email: string; password?: string; action: string }): void {
  const url = process.env.PUBLIC_URL || (railwayDomain ? `https://${railwayDomain}` : "");
  const line = "=".repeat(64);
  console.log(line);
  console.log(`Console login ${login.action === "created" ? "created" : login.action === "updated" ? "password updated" : "ready"}`);
  if (url) console.log(`  Open:     ${url.replace(/\/+$/, "")}/console`);
  else console.log("  Open:     your app address + /console (Railway: Settings → Networking → Generate Domain)");
  console.log(`  Email:    ${login.email}`);
  console.log(`  Password: ${login.password ?? "the ADMIN_PASSWORD variable"}`);
  if (login.password) console.log("  Shown only now. Change it in the console (Account), or set ADMIN_EMAIL and ADMIN_PASSWORD.");
  console.log(line);
}

/**
 * Hosts where setting environment variables is awkward: make a strong key once, keep it in the
 * data folder, and show it in the log the first time so the owner can create the console account.
 */
function savedOrNewApiKey(dir: string): string {
  const file = join(dir, "api-key.txt");
  if (existsSync(file)) {
    const saved = readFileSync(file, "utf8").trim();
    if (saved) {
      console.log(`Using the API key saved in ${file} (set HTTP_GATEWAY_API_KEY to choose your own).`);
      return saved;
    }
  }
  const key = randomBytes(24).toString("base64url");
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${key}\n`, { mode: 0o600 });
  console.log("No HTTP_GATEWAY_API_KEY set, so one was created and saved in " + file + ":");
  console.log(`  ${key}`);
  console.log("Use it as the setup key when you create the console account, and as X-API-KEY for the API.");
  return key;
}

function parsePort(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`invalid PORT: ${value}`);
  }
  return parsed;
}
