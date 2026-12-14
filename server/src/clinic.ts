import type { ConfigKey, ConfigStore } from "./config.js";
import type { SettingsStore } from "./db.js";
import type { WaAutomationSettings } from "./whatsapp/manager.js";

/**
 * The one business this deployment speaks for. On first start it fills the call assistant, the
 * WhatsApp assistant and the brand name, so the AI knows the business without any setup. Everything stays editable in the console; saved edits are never overwritten.
 */
export interface ClinicProfile {
  name: string;
  /** The person behind the business, as the AI names them ("Arun"). Defaults to the business name. */
  ownerName?: string;
  /** Everything the AI may tell callers and WhatsApp customers. Its only source of facts. */
  about: string;
  bookingUrl: string;
  voice: string;
  /** Extra rules for the WhatsApp assistant. */
  whatsappInstructions: string;
  /** Ready-made replies shown in the WhatsApp inbox. */
  quickReplies: string[];
  /** Message sent with the booking link after a call ({name}, {business}, {link}). */
  bookingMessage: string;
  countryCode: string;
}

export const SITE_URL = "https://devsarun.io";

const ABOUT = `ABOUT
- DevsArun (website: devsarun.io) is a small tech studio run by Arun. Arun builds technology for local businesses and is the person who talks to customers about projects.
- You are Arun's virtual (AI) assistant. You speak on Arun's behalf, you are not Arun.
- Languages: Hindi, Hinglish and English.

SERVICES (these are the services Arun offers)
1. Websites: a professional website for a business (company, shop, clinic, coaching, restaurant, service business), mobile friendly, with the business's services, photos, contact details and a Google Maps location, so customers who search the business online can trust it and contact it.
2. AI calling agent / AI receptionist: an assistant that answers or makes phone calls for a business in Hindi, 24 hours a day, politely and professionally. It answers common questions, takes messages, sends details and booking links on WhatsApp, and keeps a record of every call, so no customer call is missed.
3. WhatsApp automation: automatic replies to customers on WhatsApp, sending details, price lists and booking links, and passing serious enquiries to the owner.
4. Other tech services: custom software, business dashboards, mobile apps and other technology work. Arun discusses the need and suggests a solution.

HOW IT WORKS
- Arun first talks to the business owner for a few minutes to understand what is needed. A quote is shared after that discussion.
- To see Arun's work and details, the business can open devsarun.io. You can send this link on WhatsApp.

PRICES
- Never quote a price, a range, or a discount. Say Arun shares a fair quote after understanding the need.
- Never invent client names, results, numbers, delivery times or guarantees.

BOOKING
- The next step is a short call or WhatsApp chat with Arun. On a call, offer to send the website link and Arun's details on WhatsApp.

DO NOT
- Do not claim to be human. If asked, say you are Arun's AI assistant.
- Do not pressure anyone. If the person is not interested, thank them and end the call politely.
- Do not discuss anything outside these services.`;

const WHATSAPP_INSTRUCTIONS = `- Reply as the DevsArun assistant: polite, warm and short, in the customer's language (Hindi, Hinglish or English). Start with "Namaste" on the first message of a chat.
- You help businesses understand DevsArun's services: websites, AI calling agent, WhatsApp automation and other tech services. Share devsarun.io when it helps.
- Never quote any price. Say Arun shares a quote after a short discussion.
- When someone is interested, ask for their business name, what they need and a good time to talk, then say Arun will contact them. Never promise a time yourself.
- Never invent clients, results or guarantees.`;

export const DEVSARUN: ClinicProfile = {
  name: "DevsArun",
  ownerName: "Arun",
  about: ABOUT,
  bookingUrl: SITE_URL,
  voice: "Kore",
  whatsappInstructions: WHATSAPP_INSTRUCTIONS,
  quickReplies: [
    "Namaste! DevsArun mein aapka swagat hai. Bataiye, aapko website, AI calling agent ya kisi aur tech service mein madad chahiye?",
    "Hamari services aur kaam yahan dekhiye: https://devsarun.io",
    "Aapka business naam, aapko kya chahiye aur baat karne ka sahi samay bata dijiye, Arun ji aapse sampark karenge.",
    "Price aapki zaroorat samajhne ke baad Arun ji batayenge.",
  ],
  bookingMessage:
    "Namaste {name}! DevsArun (Arun ji ki team) se baat karne ke liye dhanyavaad.\n\n" +
    "Hamari services aur kaam yahan dekh sakte hain: {link}\n\n" +
    "Website, AI calling agent, WhatsApp automation ya kisi bhi tech service ke liye isi WhatsApp par reply kar dijiye. Arun ji khud aapse baat karenge.",
  countryCode: "91",
};

/**
 * Fills in the clinic wherever nothing is saved yet: the receptionist settings, the brand name,
 * the booking message and the WhatsApp assistant's rules. Values edited in the console stay.
 */
export function seedClinic(settings: SettingsStore, config: ConfigStore, clinic: ClinicProfile): void {
  const agent = settings.get<Record<string, unknown>>("agent") ?? {};
  if (!agent.about || !String(agent.about).trim()) {
    settings.set("agent", {
      autoAnswer: true,
      voice: clinic.voice,
      ...agent,
      mode: "receptionist",
      ownerName: (agent.ownerName as string) || clinic.ownerName || clinic.name,
      businessName: (agent.businessName as string) || clinic.name,
      bookingUrl: (agent.bookingUrl as string) || clinic.bookingUrl,
      about: clinic.about,
    });
  }
  const patch: Partial<Record<ConfigKey, string>> = {};
  if (!config.get("brandName")) patch.brandName = clinic.name;
  if (!config.get("whatsappMessage")) patch.whatsappMessage = clinic.bookingMessage;
  if (!config.get("whatsappCountryCode")) patch.whatsappCountryCode = clinic.countryCode;
  if (Object.keys(patch).length) config.update(patch);

  const wa = settings.get<Partial<WaAutomationSettings>>("whatsapp:default") ?? {};
  if (!wa.instructions?.trim()) {
    settings.set("whatsapp:default", {
      ...wa,
      instructions: clinic.whatsappInstructions,
      quickReplies: wa.quickReplies?.length ? wa.quickReplies : clinic.quickReplies,
    });
  }
}
