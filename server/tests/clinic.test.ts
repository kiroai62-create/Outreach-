import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { buildInstructions } from "../src/agent/gemini-call-agent.js";
import { DEVSARUN } from "../src/clinic.js";
import { createGatewayServer } from "../src/server.js";
import { systemPrompt } from "../src/whatsapp/prompt.js";

const API_KEY = "test-api-key";
const root = { "x-api-key": API_KEY };

describe("DevsArun outreach deployment", () => {
  it("knows the business on calls and on WhatsApp from the first start", async () => {
    const gateway = createGatewayServer({ apiKey: API_KEY, clinic: DEVSARUN });
    const http = gateway.httpServer;

    const agent = (await request(http).get("/v1/agent").set(root).expect(200)).body.settings;
    expect(agent).toMatchObject({ mode: "receptionist", autoAnswer: true, businessName: "DevsArun", ownerName: "Arun", bookingUrl: "https://devsarun.io", voice: "Kore" });
    expect(agent.about).toContain("AI calling agent");
    expect(agent.about).toContain("Never give a final price");
    expect(agent.about).toContain("Rs 3,500");

    const callPrompt = buildInstructions({ mode: "receptionist", businessName: agent.businessName, ownerName: agent.ownerName, about: agent.about, sendBookingLink: true });
    expect(callPrompt).toContain("receptionist of DevsArun");
    expect(callPrompt).not.toContain("TODO");

    const wa = gateway.whatsapp.settings("default");
    expect(wa.instructions).toContain("Never give a final price");
    expect(wa.quickReplies.length).toBeGreaterThan(0);
    const waPrompt = systemPrompt({ name: agent.businessName, about: agent.about, bookingUrl: agent.bookingUrl, instructions: wa.instructions }, { id: "c", jid: "j", phone: "919812345678" } as never);
    expect(waPrompt).toContain("WhatsApp assistant of DevsArun");

    const settings = (await request(http).get("/v1/settings").set(root).expect(200)).body.settings;
    expect(settings.brandName).toBe("DevsArun");
    expect(settings.whatsappMessage).toContain("{link}");
  });

  it("builds the sales prompt for outbound calls from the details of each business", () => {
    const prompt = buildInstructions({
      mode: "outreach",
      businessName: "DevsArun",
      ownerName: "Arun",
      about: DEVSARUN.about,
      voice: "Kore",
      leadBrief: "Business name: Raj Sweets\nCity: Patna\nWebsite: none listed (they may not have a website)",
      sendBookingLink: true,
      onOutcome: () => "ok",
    });
    expect(prompt).toContain("AI phone assistant of Arun from DevsArun");
    expect(prompt).toContain("Business name: Raj Sweets");
    expect(prompt).toContain("record_outcome");
    expect(prompt).toContain("send_booking_link");
    expect(prompt).toContain("main bol rahi hoon");
    const male = buildInstructions({ mode: "outreach", businessName: "DevsArun", ownerName: "Arun", about: "x", voice: "Puck" });
    expect(male).toContain("main bol raha hoon");
    expect(male).toContain("WhatsApp is not available right now");
  });

  it("runs without the SaaS: no customers, plans, billing or licences", async () => {
    const { httpServer: http } = createGatewayServer({ apiKey: API_KEY, clinic: DEVSARUN });
    expect((await request(http).get("/v1/server").set(root)).body).toMatchObject({ saas: false, brandName: "DevsArun" });
    expect((await request(http).get("/v1/customers").set(root)).status).toBe(404);
    expect((await request(http).get("/v1/plans").set(root)).status).toBe(404);
    expect((await request(http).get("/v1/pricing")).body.plans).toEqual([]);
    expect((await request(http).post("/v1/license/activate").send({ key: "OL-OLD-KEY-1234" })).body).toMatchObject({ valid: true });
    const home = await request(http).get("/");
    expect(home.status).toBe(302);
    expect(home.headers.location).toBe("/console");
    expect((await request(http).get("/console")).status).toBe(200);
    expect((await request(http).get("/health")).body.ok).toBe(true);
  });

  it("keeps what you edit in the console across restarts", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "clinic-db-"));
    const first = createGatewayServer({ apiKey: API_KEY, dataDir, clinic: DEVSARUN });
    await request(first.httpServer).put("/v1/agent").set(root).send({ about: "Open 10 am to 8 pm." }).expect(200);
    first.whatsapp.updateSettings("default", { instructions: "Reply in Hindi." });

    const second = createGatewayServer({ apiKey: API_KEY, dataDir, clinic: DEVSARUN });
    expect(second.agents.settings.about).toBe("Open 10 am to 8 pm.");
    expect(second.agents.settings.businessName).toBe("DevsArun");
    expect(second.whatsapp.settings("default").instructions).toBe("Reply in Hindi.");
  });
});
