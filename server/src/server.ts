import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { AgentManager } from "./agent/agent-manager.js";
import { createApp } from "./app.js";
import { AuthService } from "./auth.js";
import { ConfigStore } from "./config.js";
import { openDatabase, SettingsStore, type Database } from "./db.js";
import { DeviceWebSocketHub } from "./device-channel.js";
import { DeviceEventService } from "./events.js";
import { MediaRelay } from "./media-relay.js";
import { StateStore } from "./state.js";
import { StreamManager } from "./stream/stream-manager.js";
import { ClientStore, clientAiProviders } from "./clients.js";
import { Analytics } from "./analytics.js";
import { AiRouter } from "./ai/router.js";
import { FallbackAudio } from "./ai/fallback-audio.js";
import { SaasStore } from "./saas.js";
import { Billing } from "./billing.js";
import { HttpWebhookDispatcher, type WebhookDispatcher } from "./webhooks.js";
import { seedClinic, type ClinicProfile } from "./clinic.js";
import { Insights } from "./insights.js";
import { Patients } from "./patients.js";
import { WhatsAppStore } from "./whatsapp/store.js";
import { WhatsAppManager, type WaSocketFactory } from "./whatsapp/manager.js";
import { OutreachStore } from "./outreach/store.js";
import { OutreachDialer } from "./outreach/dialer.js";
import { SiteKnowledge, DEFAULT_SITE_URL } from "./outreach/site.js";
import { createOutreachBridge, leadBrief } from "./outreach/bridge.js";

export interface GatewayServerOptions {
  /** Root API key from server/.env; also the one-time setup key for the console password. */
  apiKey: string;
  webhookSecret?: string;
  webhookDispatcher?: WebhookDispatcher;
  /** Defaults from server/.env; the console's Settings page overrides them. */
  defaultWebhookUrl?: string;
  geminiApiKey?: string;
  agentModel?: string;
  agentOwnerName?: string;
  publicUrl?: string;
  docsUrl?: string;
  whatsappGatewayUrl?: string;
  whatsappApiSecret?: string;
  razorpayKeyId?: string;
  razorpayKeySecret?: string;
  razorpayWebhookSecret?: string;
  razorpayApiBase?: string;
  /** One deployment serves several businesses (Clients page). Default: one deployment per client. */
  multiClient?: boolean;
  /**
   * Central SaaS (customers, plans, Razorpay billing, licences). Off by default: one deployment
   * answers for one business.
   */
  saas?: boolean;
  /** The business this deployment answers for: seeds the receptionist and WhatsApp on first start. */
  clinic?: ClinicProfile;
  /** This deployment's client: seeds the receptionist on first start. */
  clientName?: string;
  bookingUrl?: string;
  /** Your own website, read so the AI can explain your services from it. */
  siteUrl?: string;
  /** Directory of the SQLite database. Without it everything is kept in memory (tests). */
  dataDir?: string;
  /** Tests: a fake WhatsApp socket instead of Baileys, and no reply delay. */
  whatsappSocketFactory?: WaSocketFactory;
  /** Tests: fake download of WhatsApp photos, PDFs and voice notes. */
  whatsappMediaDownloader?: (message: any) => Promise<Buffer | undefined>;
  whatsappDelayScale?: number;
  /** Wait after a missed call before the AI calls back (default 15 s; tests use less). */
  callbackDelayMs?: number;
}

export interface GatewayServer {
  httpServer: HttpServer;
  db: Database;
  state: StateStore;
  config: ConfigStore;
  auth: AuthService;
  deviceHub: DeviceWebSocketHub;
  events: DeviceEventService;
  media: MediaRelay;
  agents: AgentManager;
  streams: StreamManager;
  clients: ClientStore;
  router: AiRouter;
  fallback: FallbackAudio;
  saas: SaasStore;
  billing: Billing;
  whatsapp: WhatsAppManager;
  insights: Insights;
  outreach: { store: OutreachStore; dialer: OutreachDialer; site: SiteKnowledge };
}

/** Call states in which the phone is in use. */
const LIVE_CALL_STATES = new Set(["queued", "dialing", "ringing", "active", "held"]);

export function createGatewayServer(options: GatewayServerOptions): GatewayServer {
  const db = openDatabase(options.dataDir);
  const settings = new SettingsStore(db);
  const config = new ConfigStore(settings, {
    geminiApiKey: options.geminiApiKey,
    geminiModel: options.agentModel,
    publicUrl: options.publicUrl,
    webhookUrl: options.defaultWebhookUrl,
    docsUrl: options.docsUrl,
    whatsappGatewayUrl: options.whatsappGatewayUrl,
    whatsappApiSecret: options.whatsappApiSecret,
  });
  const auth = new AuthService(db, options.apiKey);
  const state = new StateStore(db);
  const dispatcher =
    options.webhookDispatcher ?? new HttpWebhookDispatcher(options.webhookSecret ?? options.apiKey);
  const events = new DeviceEventService(state, dispatcher, () => config.get("webhookUrl"), db);
  const deviceHub = new DeviceWebSocketHub(state, (deviceId, event) => events.ingest(deviceId, event));
  const media = new MediaRelay(state, auth);
  let httpServer: HttpServer | undefined;
  const mediaUrl = (callId: string) => {
    const { port } = httpServer!.address() as AddressInfo;
    return `ws://127.0.0.1:${port}/v1/calls/${encodeURIComponent(callId)}/media`;
  };
  const streams = new StreamManager({ state, deviceChannel: deviceHub, config, apiKey: options.apiKey, mediaUrl });
  const clients = new ClientStore(db);
  const saasOn = options.saas ?? false;
  const saas = new SaasStore(db);
  if (options.dataDir && saasOn) saas.seedPlans();
  const billing = new Billing(saas, config, {
    keyId: options.razorpayKeyId,
    keySecret: options.razorpayKeySecret,
    webhookSecret: options.razorpayWebhookSecret,
    apiBase: options.razorpayApiBase ?? "https://api.razorpay.com",
  });
  const router = new AiRouter(settings, config);
  if (options.clinic) seedClinic(settings, config, options.clinic);
  // First start of a per-client deployment: the receptionist answers for CLIENT_NAME.
  if (options.clientName && !settings.get("agent")) {
    settings.set("agent", {
      mode: "receptionist",
      autoAnswer: true,
      businessName: options.clientName,
      ownerName: options.clientName,
      bookingUrl: options.bookingUrl ?? "",
    });
    if (!config.get("brandName")) config.update({ brandName: options.clientName });
  }
  const fallback = new FallbackAudio(settings, router);
  const outreachStore = new OutreachStore(db);
  const site = new SiteKnowledge(settings, options.siteUrl || DEFAULT_SITE_URL);
  const outreachBridge = createOutreachBridge(outreachStore, () => site.forPrompt());
  // The treatment report (a dental-clinic feature) is not scheduled: campaign results live on the Outreach page.
  const insights = new Insights(db, settings, router);
  // Record the "please hold" / "call later" phrases while providers work, and keep them fresh.
  if (options.dataDir) {
    setTimeout(() => void fallback.refresh(), 3_000).unref();
    setInterval(() => void fallback.refresh(), 6 * 60 * 60_000).unref();
  }
  const entitledClient = (clientId: string | undefined) => {
    if (!clientId || !saasOn) return { ok: true };
    const customer = saas.customerByClient(clientId);
    if (!customer) return { ok: true };
    const ent = saas.entitlement(customer);
    return { ok: ent.entitled, message: ent.message };
  };
  // Built-in WhatsApp: each business links its own number; the AI answers from its information.
  let agentsRef: AgentManager | undefined;
  const whatsapp: WhatsAppManager = new WhatsAppManager({
    store: new WhatsAppStore(db),
    settings,
    router,
    socketFactory: options.whatsappSocketFactory,
    // A business called by a campaign writes back on WhatsApp: the AI knows who they are.
    leadBrief: (scope, phone) => {
      if (scope !== "default") return undefined;
      const lead = outreachStore.leadByPhone(phone);
      return lead ? leadBrief(lead, outreachStore.getCampaign(lead.campaignId)?.city ?? "") : undefined;
    },
    mediaDownloader: options.whatsappMediaDownloader,
    delayScale: options.whatsappDelayScale,
    entitled: (scope) => {
      if (scope === "default" || !saasOn) return { ok: true };
      const customer = saas.customerByClient(scope);
      if (!customer) return { ok: true };
      const ent = saas.entitlement(customer);
      // Call minutes don't limit chat.
      return { ok: ent.entitled || ent.reason === "minutes_exhausted", message: ent.message };
    },
    business: (scope) => {
      const wa: { instructions: string } = whatsapp.settings(scope);
      if (scope === "default") {
        const a = agentsRef?.settings;
        return {
          name: a?.businessName || a?.ownerName || config.get("brandName") || "our team",
          // The same facts the AI uses on outreach calls: the notes plus the website text.
          about: [a?.about ?? "", site.forPrompt()].map((x) => x.trim()).filter(Boolean).join("\n\n"),
          bookingUrl: a?.bookingUrl ?? "",
          instructions: wa.instructions,
          countryCode: config.get("whatsappCountryCode") || "91",
        };
      }
      const client = clients.get(scope);
      if (!client) return undefined;
      return {
        name: client.name,
        about: client.about,
        bookingUrl: client.bookingUrl,
        instructions: wa.instructions,
        countryCode: client.whatsappCountryCode || "91",
        providers: clientAiProviders(client),
      };
    },
  });
  if (options.dataDir && !options.whatsappSocketFactory) setTimeout(() => void whatsapp.resumeAll(), 1_500).unref();
  const agents = new AgentManager({
    state,
    deviceChannel: deviceHub,
    apiKey: options.apiKey,
    db,
    settings,
    config,
    ownerName: options.agentOwnerName,
    mediaUrl,
    clients,
    router,
    fallback,
    entitled: entitledClient,
    whatsapp,
    callbackDelayMs: options.callbackDelayMs,
    outreach: outreachBridge,
  });
  agentsRef = agents;
  // Campaign calls: one at a time from the phone, inside the calling hours.
  const dialer = new OutreachDialer({
    store: outreachStore,
    devices: () => state.listDevices().map((d) => ({ id: d.id, connected: deviceHub.isConnected(d.id) })),
    deviceBusy: (deviceId) =>
      state
        .listCalls({ deviceId, limit: 20 })
        // A record left "live" by a phone that lost its connection mid-call does not block for ever.
        .some((c) => LIVE_CALL_STATES.has(c.state) && Date.now() - Date.parse(c.updatedAt) < 2 * 60 * 60_000),
    placeCall: (deviceId, to, metadata) => {
      const call = state.createOutgoingCall({ deviceId, to, metadata });
      agents.requestAgent(call.id);
      try {
        deviceHub.send(deviceId, { action: "dial", callId: call.id, payload: { to: call.remoteNumber } });
      } catch (error) {
        agents.release(call.id);
        state.setCallState(call.id, "failed");
        throw error;
      }
      return call.id;
    },
    hangup: (deviceId, callId) => void deviceHub.send(deviceId, { action: "hangup", callId }),
    wrapUp: (callId) =>
      void agents.cue(
        callId,
        `[About a minute is left for this call. Finish politely now: in one or two sentences agree the next step (WhatsApp details or a time for ${agents.settings.ownerName || "the owner"} to call), call record_outcome, say a warm goodbye and call end_call. Do not start a new topic.]`,
      ),
    getCall: (callId) => state.getCall(callId),
  });
  if (options.dataDir) {
    dialer.start();
    site.start();
  }
  events.onAiRequest = (call, wanted) => {
    if (wanted) {
      try {
        agents.takeOver(call.id);
      } catch (error) {
        console.warn(`call ${call.id}: AI hand-over refused: ${error instanceof Error ? error.message : error}`);
      }
    } else {
      agents.release(call.id);
    }
  };
  events.onCallEvent = (call, event, payload) => {
    const streamed = streams.onCallEvent(call, event, payload);
    agents.onCallEvent(state.getCall(call.id) ?? call, event, streamed, payload);
    dialer.onCallUpdate(call.id);
    // Central SaaS: bill a connected call's minutes to its customer, once, when it ends.
    const latest = state.getCall(call.id) ?? call;
    const ended = latest.state === "ended" || latest.state === "rejected" || latest.state === "failed";
    if (saasOn && ended && latest.answeredAt && latest.endedAt) {
      const client = clients.forDevice(latest.deviceId);
      const customer = client ? saas.customerByClient(client.id) : undefined;
      // Only calls the AI actually talked on count (staff-answered calls are free).
      if (customer && agents.transcript(latest.id).length > 0) {
        const seconds = Math.max(0, (Date.parse(latest.endedAt) - Date.parse(latest.answeredAt)) / 1000);
        if (seconds > 0) saas.addCallUsage(customer.id, latest.id, seconds);
      }
    }
  };
  const app = createApp({ auth, config, state, deviceChannel: deviceHub, events, media, agents, streams, clients, analytics: new Analytics(db, insights), insights, patients: new Patients(db, insights), router, fallback, saas: saasOn ? saas : undefined, billing: saasOn ? billing : undefined, whatsapp, multiClient: options.multiClient || clients.list().length > 0, outreach: { store: outreachStore, dialer, site } });
  httpServer = createServer(app);
  deviceHub.attach(httpServer);
  media.attach(httpServer);
  return { httpServer, db, state, config, auth, deviceHub, events, media, agents, streams, clients, router, fallback, saas, billing, whatsapp, insights, outreach: { store: outreachStore, dialer, site } };
}
