import type { Campaign, CampaignSettings, Lead, LeadPatch, OutreachStore } from "./store.js";

/** The slice of the call state the dialer needs. */
export interface CallView {
  state: string;
  createdAt: string;
  answeredAt?: string | null;
  endedAt?: string | null;
}

export interface DialerDeps {
  store: OutreachStore;
  devices(): { id: string; connected: boolean }[];
  /** True while the phone is on any call (also a personal one): campaigns never interrupt it. */
  deviceBusy(deviceId: string): boolean;
  /** Creates the call, asks the AI to handle it, and tells the phone to dial. Returns the call id. */
  placeCall(deviceId: string, to: string, metadata: Record<string, unknown>): string;
  hangup(deviceId: string, callId: string): void;
  /** Asks the AI to wrap the call up politely (time is almost over). */
  wrapUp?(callId: string): void;
  getCall(callId: string): CallView | undefined;
  now?(): Date;
  log?(message: string): void;
}

const TERMINAL = new Set(["ended", "rejected", "failed"]);
/** A call still ringing after this long is cut. */
const RING_LIMIT_MS = 75_000;
/** Nothing should stay "calling" longer than this, whatever the phone reported. */
const STUCK_MS = 25 * 60_000;
/** The AI is asked to wrap up this long before the time limit; the line is cut this long after it. */
const WRAP_UP_BEFORE_MS = 45_000;
const HARD_CUT_AFTER_MS = 30_000;
/** A call answered and hung up faster than this was most likely not a real conversation. */
const TOO_SHORT_S = 8;

/** Is `date` inside the campaign's calling hours and days? */
export function inCallingWindow(settings: CampaignSettings, date: Date): boolean {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: settings.timezone, hour: "numeric", hourCycle: "h23", weekday: "short" }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.find((p) => p.type === "weekday")?.value ?? "");
  return settings.days.includes(weekday) && hour >= settings.startHour && hour < settings.endHour;
}

/**
 * Calls the numbers of running campaigns one at a time from the campaign's phone, inside the
 * calling hours. Never calls while the phone is busy, waits between calls, retries numbers that
 * did not answer, and stops on its own when nobody is left to call.
 */
export class OutreachDialer {
  private timer?: NodeJS.Timeout;
  private ticking = false;
  /** Phone each live outreach call was placed from. */
  private readonly deviceOfCall = new Map<string, string>();
  private readonly lastEnd = new Map<string, number>();
  private readonly cut = new Set<string>();
  private readonly wrapped = new Set<string>();

  constructor(private readonly deps: DialerDeps) {}

  start(intervalMs = 4000): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private log(message: string): void {
    (this.deps.log ?? ((m: string) => console.log(`outreach: ${m}`)))(message);
  }

  /** Called when a call changes: a finished outreach call is settled right away. */
  onCallUpdate(callId: string): void {
    const lead = this.deps.store.leadByCall(callId);
    if (!lead || lead.status !== "calling") return;
    const call = this.deps.getCall(callId);
    if (call && TERMINAL.has(call.state)) this.finish(lead, call);
  }

  /** One pass: settle finished calls, cut overlong ones, and place the next call where allowed. */
  tick(): void {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      this.reap(now);
      const used = new Set<string>(this.deviceOfCall.values());
      for (const campaign of this.deps.store.runningCampaigns()) {
        if (!this.deps.store.hasOpenLeads(campaign.id)) {
          this.deps.store.setCampaignStatus(campaign.id, "completed");
          this.log(`campaign "${campaign.name}" finished`);
          continue;
        }
        if (!inCallingWindow(campaign.settings, now)) continue;
        const deviceId = this.pickDevice(campaign);
        if (!deviceId || used.has(deviceId)) continue;
        if (this.deps.deviceBusy(deviceId)) continue;
        const ended = this.lastEnd.get(deviceId);
        if (ended !== undefined && now.getTime() - ended < campaign.settings.gapSeconds * 1000) continue;
        if (this.dial(campaign, deviceId, now)) used.add(deviceId);
      }
    } finally {
      this.ticking = false;
    }
  }

  private pickDevice(campaign: Campaign): string | undefined {
    const devices = this.deps.devices();
    if (campaign.deviceId) return devices.find((d) => d.id === campaign.deviceId && d.connected)?.id;
    return devices.find((d) => d.connected)?.id;
  }

  private dial(campaign: Campaign, deviceId: string, now: Date): boolean {
    const store = this.deps.store;
    // A number can be skipped (do-not-call) a moment before its turn: look at the next one.
    for (let guard = 0; guard < 20; guard++) {
      const lead = store.nextLead(campaign.id, now.toISOString());
      if (!lead) return false;
      if (store.dncKeys().has(lead.phoneKey)) {
        store.updateLead(lead.id, { status: "skipped", outcome: "do_not_call" });
        continue;
      }
      try {
        const callId = this.deps.placeCall(deviceId, lead.phone, { outreach: true, leadId: lead.id, campaignId: campaign.id });
        this.deviceOfCall.set(callId, deviceId);
        store.updateLead(lead.id, { status: "calling", attempts: lead.attempts + 1, callId, lastCallAt: now.toISOString(), nextAttemptAt: null });
        this.log(`calling lead ${lead.row} "${lead.name || lead.phone}" (try ${lead.attempts + 1}) from ${deviceId}`);
        return true;
      } catch (error) {
        this.log(`could not place the call: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    }
    return false;
  }

  private reap(now: Date): void {
    for (const lead of this.deps.store.callingLeads()) {
      const call = lead.callId ? this.deps.getCall(lead.callId) : undefined;
      const since = Date.parse(lead.lastCallAt ?? lead.updatedAt);
      if (!call) {
        if (now.getTime() - since > 2 * 60_000) this.finish(lead, undefined);
        continue;
      }
      if (TERMINAL.has(call.state)) {
        this.finish(lead, call);
        continue;
      }
      const deviceId = this.deviceOfCall.get(lead.callId!);
      const settings = this.deps.store.getCampaign(lead.campaignId)?.settings;
      const age = now.getTime() - Date.parse(call.answeredAt ?? call.createdAt);
      const answered = Boolean(call.answeredAt);
      const limitMs = (settings?.maxCallSeconds ?? 480) * 1000;
      // Never cut someone off mid-sentence: first the AI is asked to finish politely.
      if (answered && age > limitMs - WRAP_UP_BEFORE_MS && !this.wrapped.has(lead.callId!)) {
        this.wrapped.add(lead.callId!);
        this.log(`call ${lead.callId}: time almost up, asking the AI to wrap up`);
        try {
          this.deps.wrapUp?.(lead.callId!);
        } catch (error) {
          this.log(`wrap-up failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const tooLong = answered ? age > limitMs + (this.deps.wrapUp ? HARD_CUT_AFTER_MS : 0) : age > RING_LIMIT_MS;
      if (tooLong && deviceId && !this.cut.has(lead.callId!)) {
        this.cut.add(lead.callId!);
        this.log(`ending call ${lead.callId} (${answered ? "time limit" : "no answer"})`);
        try {
          this.deps.hangup(deviceId, lead.callId!);
        } catch (error) {
          this.log(`hangup failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (now.getTime() - since > STUCK_MS) this.finish(lead, { ...call, state: "failed" });
    }
  }

  /** Decides what happens to a number after its call: done, call again later, or give up. */
  finish(lead: Lead, call: CallView | undefined): void {
    const store = this.deps.store;
    const current = store.getLead(lead.id);
    if (!current || current.status !== "calling") return;
    const campaign = store.getCampaign(current.campaignId);
    const settings = campaign?.settings;
    const now = this.now();
    const answered = Boolean(call?.answeredAt);
    const durationS = answered && call?.endedAt ? Math.max(0, Math.round((Date.parse(call.endedAt) - Date.parse(call.answeredAt!)) / 1000)) : undefined;
    const patch: LeadPatch = { lastCallAt: now.toISOString(), durationS: durationS ?? null };
    const maxAttempts = settings?.maxAttempts ?? 3;
    const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000).toISOString();

    const deviceId = this.deviceOfCall.get(current.callId ?? "") ?? this.currentDeviceFor(campaign);
    if (current.callId) {
      this.deviceOfCall.delete(current.callId);
      this.cut.delete(current.callId);
      this.wrapped.delete(current.callId);
    }
    if (deviceId) this.lastEnd.set(deviceId, now.getTime());

    if (!answered) {
      if (current.attempts >= maxAttempts) {
        Object.assign(patch, { status: "unreached" });
      } else {
        Object.assign(patch, { status: "queued", nextAttemptAt: later(settings?.retryMinutes ?? 120), outcome: null });
      }
    } else {
      const outcome = current.outcome ?? "no_decision";
      patch.outcome = outcome;
      if (outcome === "do_not_call") {
        store.addDnc(current.phoneKey, "asked on the call not to be called again");
        patch.status = "done";
      } else if (outcome === "call_back_later" && current.attempts < maxAttempts) {
        patch.status = "queued";
        patch.nextAttemptAt = later(settings?.callbackMinutes ?? 180);
      } else if (outcome === "no_decision" && (durationS ?? 0) < TOO_SHORT_S && current.attempts < maxAttempts) {
        // Picked up and dropped at once: most likely not a conversation, try again later.
        patch.status = "queued";
        patch.nextAttemptAt = later(settings?.retryMinutes ?? 120);
        patch.outcome = null;
      } else {
        patch.status = "done";
      }
    }
    store.updateLead(current.id, patch);
  }

  private currentDeviceFor(campaign: Campaign | undefined): string | undefined {
    return campaign ? this.pickDevice(campaign) : undefined;
  }
}
