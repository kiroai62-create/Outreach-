import type { OutcomeArgs } from "../agent/gemini-call-agent.js";
import type { OutreachBridge, OutreachLead } from "../agent/agent-manager.js";
import type { Lead, OutreachStore } from "./store.js";
import { OUTCOMES, type Outcome } from "./store.js";

const oneLine = (value: string | undefined, max = 300) => (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** The facts about the business being called, as plain text for the AI. */
export function leadBrief(lead: Lead, campaignCity: string): string {
  const lines: string[] = [];
  lines.push(`Business name: ${oneLine(lead.name) || "not known (ask politely whom you are speaking with)"}`);
  if (lead.category) lines.push(`Type of business: ${oneLine(lead.category, 120)}`);
  const city = lead.city || campaignCity;
  if (city) lines.push(`City: ${oneLine(city, 80)}`);
  if (lead.address) lines.push(`Address: ${oneLine(lead.address, 200)}`);
  lines.push(lead.website ? `Website: ${lead.website} (they have a website)` : "Website: none listed (they may not have a website)");
  const digits = lead.phone.replace(/\D/g, "");
  lines.push(`Number dialed: ${lead.waNumber ? "a mobile" : "a landline"} ending in ${digits.slice(-4)}${lead.waNumber ? "" : " (ask for a WhatsApp number before sending anything)"}`);
  if (lead.attempts > 1) lines.push(`This is call number ${lead.attempts} to this business.`);
  if (lead.notes && lead.outcome === "call_back_later") lines.push(`Earlier call: ${oneLine(lead.notes)}${lead.bestTime ? ` (they asked for: ${oneLine(lead.bestTime, 80)})` : ""}`);
  const extra = Object.entries(lead.extra)
    .slice(0, 25)
    .map(([k, v]) => `${oneLine(k, 40)}: ${oneLine(v, 120)}`);
  if (extra.length) lines.push(`Other details from the list: ${extra.join("; ")}`);
  return lines.join("\n").slice(0, 2200);
}

/** Connects the call assistant to campaigns: which lead a call is for, and where its result is saved. */
export function createOutreachBridge(store: OutreachStore, knowledge: () => string): OutreachBridge {
  const forCall = (callId: string) => {
    const lead = store.leadByCall(callId);
    return lead ? { lead, campaign: store.getCampaign(lead.campaignId) } : undefined;
  };
  return {
    leadForCall(callId): OutreachLead | undefined {
      const found = forCall(callId);
      if (!found) return undefined;
      const { lead, campaign } = found;
      return {
        name: lead.name,
        brief: leadBrief(lead, campaign?.city ?? ""),
        offer: campaign?.offer ?? "",
        waNumber: lead.waNumber,
        contactName: lead.contactName,
        outcome: lead.outcome,
        linkSent: lead.linkSent,
      };
    },
    knowledge,
    recordOutcome(callId: string, args: OutcomeArgs): string {
      const found = forCall(callId);
      if (!found) return "This call is not part of a campaign; nothing was saved.";
      const { lead } = found;
      const outcome: Outcome = (OUTCOMES as readonly string[]).includes(args.outcome) ? (args.outcome as Outcome) : "no_decision";
      const notes = [oneLine(args.notes, 600), args.email ? `Email: ${oneLine(args.email, 120)}` : ""].filter(Boolean).join(" | ");
      store.updateLead(lead.id, {
        outcome,
        notes: notes || lead.notes,
        bestTime: oneLine(args.bestTime, 120) || lead.bestTime,
        contactName: oneLine(args.contactName, 120) || lead.contactName,
        interestedIn: oneLine(args.interestedIn, 160) || lead.interestedIn,
      });
      // Never call this number again, in any campaign, from this moment.
      if (outcome === "do_not_call") store.addDnc(lead.phoneKey, "asked on the call not to be called again");
      return "Saved. Say a short goodbye now, then call end_call.";
    },
    linkSent(callId: string): void {
      const found = forCall(callId);
      if (found) store.updateLead(found.lead.id, { linkSent: true });
    },
  };
}
